//! Monophonic pitch detection for sung voice.
//!
//! Implements the McLeod Pitch Method (MPM, "A Smarter Way to Find Pitch",
//! McLeod & Wyvill 2005): the normalized square difference function (NSDF) is
//! computed for each analysis window, its "key maxima" are collected and the
//! first one within `k` of the highest is taken as the period. Preferring the
//! *first* strong peak is what keeps MPM from the octave-down errors plain
//! autocorrelation makes; the clarity value (NSDF height at the chosen peak) is
//! a cheap voicing confidence.
//!
//! The detector is streaming: feed mono `f32` samples in chunks of any size and
//! it emits one [`PitchFrame`] every hop (~10 ms). All buffers are allocated in
//! [`PitchDetector::new`]; [`PitchDetector::process`] does not allocate.
//!
//! Autocorrelation is computed through a small built-in radix-2 FFT so the
//! cost per frame is O(N log N) rather than O(N * max_lag); this matters on
//! low-end phones running the wasm build.

/// Tuning parameters. [`PitchConfig::default`] is tuned for sung voice.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PitchConfig {
    /// Lowest detectable frequency in Hz. Also determines the window length.
    pub min_hz: f32,
    /// Highest detectable frequency in Hz.
    pub max_hz: f32,
    /// Frames whose window RMS is below this are reported unvoiced.
    pub min_rms: f32,
    /// Frames whose NSDF peak ("clarity", 0..=1) is below this are unvoiced.
    pub min_clarity: f32,
    /// MPM peak-picking constant: the first key maximum reaching
    /// `k * highest_maximum` wins.
    pub k: f32,
    /// Hop between frames in seconds.
    pub hop_secs: f32,
}

impl Default for PitchConfig {
    fn default() -> Self {
        Self {
            min_hz: 65.0,   // ~C2
            max_hz: 1100.0, // a bit above C6 (1046.5 Hz)
            min_rms: 0.003, // about -50 dBFS
            min_clarity: 0.8,
            k: 0.9,
            hop_secs: 0.01,
        }
    }
}

/// One analysis result.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PitchFrame {
    /// Time of the analysis window's centre in seconds, relative to the first
    /// sample ever fed to the detector. Negative for the first few frames,
    /// whose window still reaches before the stream start (zero padded).
    pub time: f64,
    /// Detected fundamental in Hz, or `None` for silence, noise or unclear
    /// input.
    pub frequency: Option<f32>,
    /// NSDF value at the chosen peak (0..=1, higher means more periodic).
    /// Zero when no candidate peak exists.
    pub clarity: f32,
    /// RMS level of the analysis window (DC removed), linear full scale.
    pub rms: f32,
}

/// Streaming McLeod pitch detector.
pub struct PitchDetector {
    config: PitchConfig,
    sample_rate: f32,
    window: usize,
    hop: usize,
    min_lag: usize,
    max_lag: usize,
    /// Circular buffer of the most recent `window` samples.
    ring: Vec<f32>,
    ring_pos: usize,
    /// Samples received since the last frame.
    since_hop: usize,
    /// Total samples received.
    total: u64,
    // Analysis scratch space.
    frame: Vec<f32>,
    nsdf: Vec<f32>,
    peaks: Vec<usize>,
    fft: Fft,
}

impl PitchDetector {
    /// Detector with [`PitchConfig::default`].
    pub fn new(sample_rate: u32) -> Self {
        Self::with_config(sample_rate, PitchConfig::default())
    }

    pub fn with_config(sample_rate: u32, config: PitchConfig) -> Self {
        assert!(sample_rate > 0, "sample rate must be positive");
        assert!(
            0.0 < config.min_hz && config.min_hz < config.max_hz,
            "need 0 < min_hz < max_hz"
        );
        let sr = sample_rate as f32;
        // The window must hold at least two periods of the lowest note.
        let window = ((2.0 * sr / config.min_hz).ceil() as usize)
            .next_power_of_two()
            .max(64);
        let hop = ((config.hop_secs * sr).round() as usize).max(1);
        let max_lag = ((sr / config.min_hz).ceil() as usize + 1).min(window - 2);
        let min_lag = ((sr / config.max_hz).floor() as usize).max(2);
        Self {
            config,
            sample_rate: sr,
            window,
            hop,
            min_lag,
            max_lag,
            ring: vec![0.0; window],
            ring_pos: 0,
            since_hop: 0,
            total: 0,
            frame: vec![0.0; window],
            nsdf: vec![0.0; max_lag + 2],
            peaks: Vec::with_capacity(max_lag + 2),
            fft: Fft::new(2 * window),
        }
    }

    pub fn config(&self) -> &PitchConfig {
        &self.config
    }

    pub fn sample_rate(&self) -> f32 {
        self.sample_rate
    }

    /// Analysis window length in samples.
    pub fn window_len(&self) -> usize {
        self.window
    }

    /// Samples between consecutive frames.
    pub fn hop_len(&self) -> usize {
        self.hop
    }

    /// Feeds samples; `on_frame` is called once per completed hop, in order.
    pub fn process(&mut self, samples: &[f32], mut on_frame: impl FnMut(PitchFrame)) {
        for &s in samples {
            // Guard the analysis against NaN/inf from broken inputs.
            self.ring[self.ring_pos] = if s.is_finite() { s } else { 0.0 };
            self.ring_pos += 1;
            if self.ring_pos == self.window {
                self.ring_pos = 0;
            }
            self.total += 1;
            self.since_hop += 1;
            if self.since_hop == self.hop {
                self.since_hop = 0;
                on_frame(self.analyze());
            }
        }
    }

    fn analyze(&mut self) -> PitchFrame {
        let w = self.window;
        let time = (self.total as f64 - w as f64 / 2.0) / self.sample_rate as f64;

        // Unroll the ring buffer (oldest first) and remove DC.
        let (newer, older) = self.ring.split_at(self.ring_pos);
        self.frame[..older.len()].copy_from_slice(older);
        self.frame[older.len()..].copy_from_slice(newer);
        let mean = self.frame.iter().sum::<f32>() / w as f32;
        let mut energy = 0.0f32;
        for x in &mut self.frame {
            *x -= mean;
            energy += *x * *x;
        }
        let rms = (energy / w as f32).sqrt();
        let unvoiced = PitchFrame {
            time,
            frequency: None,
            clarity: 0.0,
            rms,
        };
        if rms < self.config.min_rms || energy <= f32::MIN_POSITIVE {
            return unvoiced;
        }

        self.compute_nsdf();
        self.find_key_maxima();

        let highest = self
            .peaks
            .iter()
            .map(|&p| self.nsdf[p])
            .fold(f32::NEG_INFINITY, f32::max);
        let threshold = self.config.k * highest;
        let Some(&tau) = self.peaks.iter().find(|&&p| self.nsdf[p] >= threshold) else {
            return unvoiced;
        };

        let (period, clarity) = parabolic_peak(&self.nsdf, tau);
        let clarity = clarity.min(1.0);
        let freq = self.sample_rate / period;
        let voiced = clarity >= self.config.min_clarity
            && freq >= self.config.min_hz
            && freq <= self.config.max_hz;
        PitchFrame {
            time,
            frequency: voiced.then_some(freq),
            clarity,
            rms,
        }
    }

    /// nsdf[tau] = 2 r(tau) / m(tau) for tau in 0..nsdf.len(), with r the
    /// autocorrelation (via FFT) and m the summed squares of both overlapping
    /// parts (updated incrementally).
    fn compute_nsdf(&mut self) {
        let w = self.window;
        let n = self.fft.len();
        let (re, im) = (&mut self.fft.re, &mut self.fft.im);
        re[..w].copy_from_slice(&self.frame);
        re[w..].fill(0.0);
        im.fill(0.0);
        self.fft.forward();
        let (re, im) = (&mut self.fft.re, &mut self.fft.im);
        for (r, i) in re.iter_mut().zip(im.iter_mut()) {
            *r = *r * *r + *i * *i;
            *i = 0.0;
        }
        // The power spectrum is real and even, so a forward transform equals
        // the inverse up to the 1/n scale.
        self.fft.forward();
        let scale = 1.0 / n as f32;

        let mut m = 2.0 * self.frame.iter().map(|x| x * x).sum::<f32>();
        for tau in 0..self.nsdf.len() {
            if tau > 0 {
                let a = self.frame[tau - 1];
                let b = self.frame[w - tau];
                m -= a * a + b * b;
            }
            let r = self.fft.re[tau] * scale;
            self.nsdf[tau] = if m > 1e-12 { 2.0 * r / m } else { 0.0 };
        }
    }

    /// MPM key maxima: the highest NSDF value between each positive-going and
    /// the next negative-going zero crossing, after the first negative region.
    /// Peaks with lag below `min_lag` are dropped.
    fn find_key_maxima(&mut self) {
        let nsdf = &self.nsdf;
        let end = self.max_lag + 1; // last index that may be compared with +1
        self.peaks.clear();
        let mut pos = 1;
        while pos < end && nsdf[pos] > 0.0 {
            pos += 1;
        }
        while pos < end && nsdf[pos] <= 0.0 {
            pos += 1;
        }
        let mut best: Option<usize> = None;
        while pos < end {
            let v = nsdf[pos];
            if v > nsdf[pos - 1] && v >= nsdf[pos + 1] && best.is_none_or(|b| v > nsdf[b]) {
                best = Some(pos);
            }
            pos += 1;
            if pos < end && nsdf[pos] <= 0.0 {
                if let Some(b) = best.take() {
                    self.peaks.push(b);
                }
                while pos < end && nsdf[pos] <= 0.0 {
                    pos += 1;
                }
            }
        }
        if let Some(b) = best {
            self.peaks.push(b);
        }
        let min_lag = self.min_lag;
        self.peaks.retain(|&p| p >= min_lag);
    }
}

/// Parabolic interpolation around `data[i]`; returns (position, value).
fn parabolic_peak(data: &[f32], i: usize) -> (f32, f32) {
    let (a, b, c) = (data[i - 1], data[i], data[i + 1]);
    let denom = a - 2.0 * b + c;
    if denom.abs() < 1e-12 {
        return (i as f32, b);
    }
    let delta = 0.5 * (a - c) / denom;
    (i as f32 + delta, b - 0.25 * (a - c) * delta)
}

/// MIDI note number (69 = A4 = 440 Hz) for a frequency, fractional.
pub fn hz_to_midi(hz: f32) -> f32 {
    69.0 + 12.0 * (hz / 440.0).log2()
}

/// Frequency in Hz for a (fractional) MIDI note number.
pub fn midi_to_hz(midi: f32) -> f32 {
    440.0 * ((midi - 69.0) / 12.0).exp2()
}

/// Minimal in-place iterative radix-2 complex FFT with precomputed tables.
struct Fft {
    re: Vec<f32>,
    im: Vec<f32>,
    cos: Vec<f32>,
    sin: Vec<f32>,
    bitrev: Vec<u32>,
}

impl Fft {
    fn new(n: usize) -> Self {
        assert!(n.is_power_of_two() && n >= 2);
        let bits = n.trailing_zeros();
        let half = n / 2;
        let angle = |k: usize| -2.0 * std::f64::consts::PI * k as f64 / n as f64;
        Self {
            re: vec![0.0; n],
            im: vec![0.0; n],
            cos: (0..half).map(|k| angle(k).cos() as f32).collect(),
            sin: (0..half).map(|k| angle(k).sin() as f32).collect(),
            bitrev: (0..n as u32)
                .map(|i| i.reverse_bits() >> (32 - bits))
                .collect(),
        }
    }

    fn len(&self) -> usize {
        self.re.len()
    }

    fn forward(&mut self) {
        let n = self.len();
        let (re, im) = (&mut self.re, &mut self.im);
        for (i, &j) in self.bitrev.iter().enumerate() {
            let j = j as usize;
            if j > i {
                re.swap(i, j);
                im.swap(i, j);
            }
        }
        let mut size = 2;
        while size <= n {
            let half = size / 2;
            let step = n / size;
            for start in (0..n).step_by(size) {
                for k in 0..half {
                    let (wr, wi) = (self.cos[k * step], self.sin[k * step]);
                    let (a, b) = (start + k, start + k + half);
                    let tr = re[b] * wr - im[b] * wi;
                    let ti = re[b] * wi + im[b] * wr;
                    re[b] = re[a] - tr;
                    im[b] = im[a] - ti;
                    re[a] += tr;
                    im[a] += ti;
                }
            }
            size *= 2;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f64::consts::TAU;

    fn cents(a: f32, b: f32) -> f32 {
        1200.0 * (a / b).log2()
    }

    /// Runs the detector over the whole signal and returns all frames.
    fn detect(sr: u32, signal: &[f32]) -> Vec<PitchFrame> {
        let mut det = PitchDetector::new(sr);
        let mut frames = Vec::new();
        det.process(signal, |f| frames.push(f));
        frames
    }

    /// Frames whose window lies completely inside the signal.
    fn steady(frames: &[PitchFrame], sr: u32, len: usize) -> Vec<PitchFrame> {
        let half = PitchDetector::new(sr).window_len() as f64 / 2.0 / sr as f64;
        let end = len as f64 / sr as f64;
        frames
            .iter()
            .copied()
            .filter(|f| f.time - half >= 0.0 && f.time + half <= end)
            .collect()
    }

    fn harmonics(sr: u32, f0: f64, amps: &[f64], secs: f64, gain: f64) -> Vec<f32> {
        let n = (sr as f64 * secs) as usize;
        let norm: f64 = amps.iter().sum();
        (0..n)
            .map(|i| {
                let t = i as f64 / sr as f64;
                let s: f64 = amps
                    .iter()
                    .enumerate()
                    .map(|(k, a)| a * (TAU * f0 * (k + 1) as f64 * t + k as f64 * 0.7).sin())
                    .sum();
                (gain * s / norm) as f32
            })
            .collect()
    }

    fn assert_pitch(sr: u32, f0: f64, amps: &[f64], max_cents: f32) {
        let signal = harmonics(sr, f0, amps, 0.5, 0.5);
        let frames = steady(&detect(sr, &signal), sr, signal.len());
        assert!(frames.len() > 20);
        for f in &frames {
            let got = f
                .frequency
                .unwrap_or_else(|| panic!("{sr} Hz, f0 {f0}, amps {amps:?}: unvoiced frame {f:?}"));
            let err = cents(got, f0 as f32);
            assert!(
                err.abs() <= max_cents,
                "{sr} Hz, f0 {f0}, amps {amps:?}: got {got} Hz ({err:+.1} cents), {f:?}"
            );
        }
    }

    const NOTES: [f64; 9] = [
        65.41, 82.41, 110.0, 196.0, 261.63, 440.0, 659.26, 880.0, 1046.5,
    ];

    #[test]
    fn pure_sines_across_range() {
        for sr in [44_100, 48_000] {
            for f0 in NOTES {
                assert_pitch(sr, f0, &[1.0], 2.0);
            }
        }
    }

    #[test]
    fn harmonic_rich_tones() {
        // Sawtooth-like spectrum.
        let saw: Vec<f64> = (1..=12).map(|k| 1.0 / k as f64).collect();
        // Weak fundamental, energy mostly in harmonics 2..6 (typical of some
        // voices and of phone mics rolling off the low end).
        let weak_fundamental = [0.1, 1.0, 0.9, 0.7, 0.5, 0.3];
        // Fundamental entirely missing; pitch must still be the periodicity.
        let missing_fundamental = [0.0, 1.0, 0.8, 0.6, 0.4];
        for sr in [44_100, 48_000] {
            for f0 in NOTES {
                assert_pitch(sr, f0, &saw, 5.0);
                if f0 * 6.0 < sr as f64 / 2.0 {
                    assert_pitch(sr, f0, &weak_fundamental, 5.0);
                }
                if f0 < 500.0 {
                    assert_pitch(sr, f0, &missing_fundamental, 5.0);
                }
            }
        }
    }

    #[test]
    fn silence_is_unvoiced() {
        for sr in [44_100, 48_000] {
            let frames = detect(sr, &vec![0.0; sr as usize]);
            assert!(frames.len() >= 99);
            assert!(frames.iter().all(|f| f.frequency.is_none() && f.rms == 0.0));
        }
    }

    #[test]
    fn quiet_tone_is_unvoiced() {
        let signal = harmonics(48_000, 220.0, &[1.0], 0.5, 0.002);
        assert!(
            detect(48_000, &signal)
                .iter()
                .all(|f| f.frequency.is_none())
        );
    }

    #[test]
    fn white_noise_is_unvoiced() {
        for sr in [44_100, 48_000] {
            let mut state = 0x1234_5678u32;
            let noise: Vec<f32> = (0..sr * 2)
                .map(|_| {
                    // xorshift32, uniform in [-0.5, 0.5)
                    state ^= state << 13;
                    state ^= state >> 17;
                    state ^= state << 5;
                    state as f32 / u32::MAX as f32 - 0.5
                })
                .collect();
            let frames = detect(sr, &noise);
            let voiced = frames.iter().filter(|f| f.frequency.is_some()).count();
            assert_eq!(
                voiced,
                0,
                "{sr} Hz: {voiced}/{} noise frames voiced",
                frames.len()
            );
            assert!(frames.iter().skip(10).all(|f| f.rms > 0.2));
        }
    }

    #[test]
    fn tone_in_noise_is_tracked() {
        // 220 Hz voice-like tone with white noise at roughly 10 dB SNR.
        let sr = 48_000;
        let tone = harmonics(sr, 220.0, &[1.0, 0.6, 0.4, 0.2], 1.0, 0.3);
        let tone_rms = (tone.iter().map(|x| x * x).sum::<f32>() / tone.len() as f32).sqrt();
        let noise_amp = tone_rms / 10f32.sqrt() * 3f32.sqrt(); // uniform: rms = amp/sqrt(3)
        let mut state = 0x9e37_79b9u32;
        let signal: Vec<f32> = tone
            .iter()
            .map(|x| {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                x + noise_amp * (2.0 * (state as f32 / u32::MAX as f32) - 1.0)
            })
            .collect();
        let frames = steady(&detect(sr, &signal), sr, signal.len());
        let voiced: Vec<f32> = frames.iter().filter_map(|f| f.frequency).collect();
        assert!(
            voiced.len() * 10 >= frames.len() * 9,
            "{}/{} voiced",
            voiced.len(),
            frames.len()
        );
        for f in voiced {
            assert!(cents(f, 220.0).abs() < 25.0, "got {f} Hz");
        }
    }

    #[test]
    fn glide_is_tracked() {
        // Exponential glide from A2 to A4 over two seconds.
        let sr = 48_000;
        let (f_start, f_end, secs) = (110.0f64, 440.0f64, 2.0f64);
        let rate = (f_end / f_start).ln() / secs;
        let inst = |t: f64| f_start * (rate * t).exp();
        let signal: Vec<f32> = (0..(sr as f64 * secs) as usize)
            .map(|i| {
                let t = i as f64 / sr as f64;
                // Phase is the integral of the instantaneous frequency.
                let phase = TAU * f_start * ((rate * t).exp() - 1.0) / rate;
                (0.5 * phase.sin() + 0.2 * (2.0 * phase).sin()) as f32
            })
            .collect();
        let frames = steady(&detect(sr, &signal), sr, signal.len());
        let mut worst = 0.0f32;
        for f in &frames {
            let got = f
                .frequency
                .unwrap_or_else(|| panic!("unvoiced glide frame {f:?}"));
            let err = cents(got, inst(f.time) as f32);
            worst = worst.max(err.abs());
        }
        assert!(worst < 10.0, "worst glide error {worst:.1} cents");
    }

    #[test]
    fn chunking_does_not_change_output() {
        let sr = 44_100;
        let signal = harmonics(sr, 300.0, &[1.0, 0.5, 0.25], 0.3, 0.4);
        let whole = detect(sr, &signal);
        let mut det = PitchDetector::new(sr);
        let mut chunked = Vec::new();
        for chunk in signal.chunks(37) {
            det.process(chunk, |f| chunked.push(f));
        }
        assert_eq!(whole, chunked);
        // Frame timing: one frame per hop, centred half a window back.
        let hop = det.hop_len() as f64 / sr as f64;
        let half = det.window_len() as f64 / 2.0 / sr as f64;
        assert!((whole[0].time - (hop - half)).abs() < 1e-9);
        assert!((whole[1].time - whole[0].time - hop).abs() < 1e-9);
    }

    #[test]
    fn midi_conversion() {
        assert!((hz_to_midi(440.0) - 69.0).abs() < 1e-5);
        assert!((hz_to_midi(261.6256) - 60.0).abs() < 1e-4);
        assert!((midi_to_hz(48.0) - 130.8128).abs() < 1e-3);
        for m in [36.0, 57.5, 84.0] {
            assert!((hz_to_midi(midi_to_hz(m)) - m).abs() < 1e-4);
        }
    }
}
