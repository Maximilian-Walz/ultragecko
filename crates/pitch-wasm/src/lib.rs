//! Raw C-ABI wasm wrapper around [`ultragecko_core::pitch`].
//!
//! No wasm-bindgen: the module needs no imports and only exchanges numbers and
//! linear-memory pointers, so it can be instantiated inside an
//! `AudioWorkletGlobalScope` (which lacks `TextDecoder`, `fetch`, ...).
//!
//! Usage from JS:
//! 1. `init(sampleRate)` (returns 0 on success). All allocation happens here,
//!    so typed-array views created afterwards stay valid.
//! 2. Write up to `input_capacity()` mono samples to the `Float32Array` at
//!    `input_ptr()` and call `process(len)`; it returns the number of frames
//!    produced.
//! 3. Read them from the `Float64Array` at `frames_ptr()`: `FRAME_STRIDE` (4)
//!    values per frame: `[time_secs, frequency_hz (0 = unvoiced), clarity, rms]`.
//!    `time_secs` is the analysis window centre relative to the first sample
//!    ever passed to `process`.

use std::cell::UnsafeCell;

use ultragecko_core::pitch::PitchDetector;

const INPUT_CAPACITY: usize = 4096;
const FRAME_STRIDE: usize = 4;

struct State {
    detector: PitchDetector,
    input: Vec<f32>,
    frames: Vec<f64>,
}

/// Single-threaded global; wasm32-unknown-unknown has no threads here.
struct Global(UnsafeCell<Option<State>>);
unsafe impl Sync for Global {}
static STATE: Global = Global(UnsafeCell::new(None));

fn state() -> Option<&'static mut State> {
    // SAFETY: single-threaded, and no export holds the reference across calls.
    unsafe { (*STATE.0.get()).as_mut() }
}

/// Creates the detector. Returns 0 on success, -1 for an invalid rate.
#[unsafe(no_mangle)]
pub extern "C" fn init(sample_rate: u32) -> i32 {
    if !(8_000..=384_000).contains(&sample_rate) {
        return -1;
    }
    let detector = PitchDetector::new(sample_rate);
    let max_frames = INPUT_CAPACITY / detector.hop_len() + 1;
    let st = State {
        detector,
        input: vec![0.0; INPUT_CAPACITY],
        frames: vec![0.0; max_frames * FRAME_STRIDE],
    };
    // SAFETY: see `state`.
    unsafe { *STATE.0.get() = Some(st) };
    0
}

#[unsafe(no_mangle)]
pub extern "C" fn input_ptr() -> *mut f32 {
    state().map_or(std::ptr::null_mut(), |s| s.input.as_mut_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn input_capacity() -> u32 {
    INPUT_CAPACITY as u32
}

#[unsafe(no_mangle)]
pub extern "C" fn frames_ptr() -> *const f64 {
    state().map_or(std::ptr::null(), |s| s.frames.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn frame_stride() -> u32 {
    FRAME_STRIDE as u32
}

#[unsafe(no_mangle)]
pub extern "C" fn window_len() -> u32 {
    state().map_or(0, |s| s.detector.window_len() as u32)
}

#[unsafe(no_mangle)]
pub extern "C" fn hop_len() -> u32 {
    state().map_or(0, |s| s.detector.hop_len() as u32)
}

/// Analyses the first `len` samples of the input buffer (clamped to its
/// capacity) and returns how many frames were written to the frame buffer.
#[unsafe(no_mangle)]
pub extern "C" fn process(len: u32) -> u32 {
    let Some(st) = state() else { return 0 };
    let len = (len as usize).min(INPUT_CAPACITY);
    let frames = &mut st.frames;
    let mut count = 0;
    st.detector.process(&st.input[..len], |f| {
        let out = &mut frames[count * FRAME_STRIDE..][..FRAME_STRIDE];
        out[0] = f.time;
        out[1] = f.frequency.map_or(0.0, f64::from);
        out[2] = f64::from(f.clarity);
        out[3] = f64::from(f.rms);
        count += 1;
    });
    count as u32
}
