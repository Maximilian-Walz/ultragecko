#!/usr/bin/env node
/**
 * Renders the demo library's backing tracks (scripts/gen-demo-library.py writes the jobs):
 * a small wavetable synth for pads, bass, arpeggio, a lead playing the sung melody, and
 * synthesized drums. No samples, nothing recorded: every sound is computed here.
 *
 *   node scripts/demo-synth.mjs jobs.json
 *
 * jobs.json: [{ "out": "song.wav", "seconds": 60, "events": [{ "i": "pad"|"bass"|"arp"|
 * "lead"|"kick"|"snare"|"hat", "t": seconds, "d": seconds, "m": midi, "v": 0..1 }] }]
 * Writes 16-bit stereo WAV at 44.1 kHz (the Python script encodes it to MP3).
 */
import { readFileSync, writeFileSync } from "node:fs";

const SR = 44100;
const TABLE = 4096;

function table(harmonics) {
  const t = new Float32Array(TABLE + 1);
  for (let i = 0; i <= TABLE; i++) {
    let v = 0;
    for (const [n, a] of harmonics) v += a * Math.sin((2 * Math.PI * n * i) / TABLE);
    t[i] = v;
  }
  let peak = 0;
  for (const v of t) peak = Math.max(peak, Math.abs(v));
  for (let i = 0; i <= TABLE; i++) t[i] /= peak;
  return t;
}
const SAW = table(Array.from({ length: 10 }, (_, k) => [k + 1, 1 / (k + 1)]));
const SQUARE = table(Array.from({ length: 6 }, (_, k) => [2 * k + 1, 1 / (2 * k + 1)]));
const SOFT = table([[1, 1], [2, 0.35], [3, 0.12], [4, 0.05]]);
const SINE = table([[1, 1]]);

const hz = (m) => 440 * 2 ** ((m - 69) / 12);

function osc(buf, start, n, tbl, f, amp, env, pan, opts = {}) {
  const L = buf[0], R = buf[1];
  const gl = amp * Math.cos((pan + 1) * Math.PI / 4), gr = amp * Math.sin((pan + 1) * Math.PI / 4);
  let ph = Math.random();
  let lp = 0;
  const cut = opts.lowpass ?? 1;
  for (let i = 0; i < n; i++) {
    const k = start + i;
    if (k < 0 || k >= L.length) continue;
    const t = i / SR;
    let ff = f;
    if (opts.vibrato) ff *= 2 ** ((opts.vibrato * Math.sin(2 * Math.PI * 5.2 * t) * Math.min(1, t / 0.25)) / 1200);
    ph += ff / SR;
    ph -= Math.floor(ph);
    const x = ph * TABLE, j = x | 0, fr = x - j;
    let v = tbl[j] + (tbl[j + 1] - tbl[j]) * fr;
    lp += cut * (v - lp);
    v = lp * env(t);
    L[k] += v * gl;
    R[k] += v * gr;
  }
}

/** Attack/decay/sustain/release envelope for a note of `d` seconds. */
function adsr(d, a, dec, s, r) {
  return (t) => {
    if (t < a) return t / a;
    if (t < a + dec) return 1 - ((1 - s) * (t - a)) / dec;
    if (t < d) return s;
    return Math.max(0, s * (1 - (t - d) / r));
  };
}

function noise(buf, start, n, amp, decay, pan, hp) {
  const L = buf[0], R = buf[1];
  const gl = amp * Math.cos((pan + 1) * Math.PI / 4), gr = amp * Math.sin((pan + 1) * Math.PI / 4);
  let prev = 0, y = 0;
  for (let i = 0; i < n; i++) {
    const k = start + i;
    if (k >= L.length) break;
    const w = Math.random() * 2 - 1;
    y = hp * (y + w - prev); // one-pole high-pass
    prev = w;
    const v = y * Math.exp(-i / SR / decay);
    L[k] += v * gl;
    R[k] += v * gr;
  }
}

function render(job) {
  const len = Math.ceil(job.seconds * SR);
  const buf = [new Float32Array(len), new Float32Array(len)];
  const lead = [new Float32Array(len), new Float32Array(len)];
  for (const e of job.events) {
    const s = Math.round(e.t * SR);
    const v = e.v ?? 1;
    switch (e.i) {
      case "pad": {
        const n = Math.round((e.d + 0.8) * SR);
        const env = adsr(e.d, 0.25, 0.4, 0.75, 0.8);
        osc(buf, s, n, SAW, hz(e.m) * 1.003, 0.05 * v, env, -0.5, { lowpass: 0.06 });
        osc(buf, s, n, SAW, hz(e.m) * 0.997, 0.05 * v, env, 0.5, { lowpass: 0.06 });
        break;
      }
      case "bass": {
        const n = Math.round((e.d + 0.1) * SR);
        osc(buf, s, n, SOFT, hz(e.m), 0.22 * v, adsr(e.d, 0.005, 0.15, 0.6, 0.08), 0, { lowpass: 0.25 });
        break;
      }
      case "arp": {
        const n = Math.round((e.d + 0.25) * SR);
        osc(buf, s, n, SQUARE, hz(e.m), 0.035 * v, adsr(e.d, 0.003, 0.12, 0.15, 0.2), (e.m % 5) / 2.5 - 0.8, { lowpass: 0.12 });
        break;
      }
      case "lead": {
        const n = Math.round((e.d + 0.15) * SR);
        osc(lead, s, n, SQUARE, hz(e.m), 0.09 * v, adsr(e.d, 0.02, 0.1, 0.8, 0.12), 0, { lowpass: 0.18, vibrato: 18 });
        osc(lead, s, n, SINE, hz(e.m + 12), 0.03 * v, adsr(e.d, 0.02, 0.1, 0.8, 0.12), 0);
        break;
      }
      case "kick": {
        const n = Math.round(0.35 * SR);
        let ph = 0;
        for (let i = 0; i < n && s + i < len; i++) {
          const t = i / SR;
          ph += (45 + 90 * Math.exp(-t / 0.03)) / SR;
          const x = 0.5 * v * Math.sin(2 * Math.PI * ph) * Math.exp(-t / 0.12);
          buf[0][s + i] += x;
          buf[1][s + i] += x;
        }
        break;
      }
      case "snare":
        noise(buf, s, Math.round(0.25 * SR), 0.16 * v, 0.06, 0.1, 0.7);
        osc(buf, s, Math.round(0.12 * SR), SINE, 190, 0.1 * v, (t) => Math.exp(-t / 0.04), 0);
        break;
      case "hat":
        noise(buf, s, Math.round(0.06 * SR), 0.05 * v, 0.015, 0.4, 0.15);
        break;
    }
  }
  // Echo on the lead (dotted eighth-ish), then mix.
  const dl = Math.round((job.echo ?? 0.36) * SR);
  for (let c = 0; c < 2; c++) {
    const x = lead[c];
    const off = c === 0 ? 0 : Math.round(0.011 * SR);
    for (let i = dl + off; i < len; i++) x[i] += 0.28 * x[i - dl - off];
    for (let i = 0; i < len; i++) buf[c][i] += x[i];
  }
  // Fade out the last 2.5 s, normalise, soft-clip.
  const fade = Math.round(2.5 * SR);
  let peak = 0;
  for (let c = 0; c < 2; c++)
    for (let i = 0; i < len; i++) {
      if (i > len - fade) buf[c][i] *= (len - i) / fade;
      peak = Math.max(peak, Math.abs(buf[c][i]));
    }
  const g = 0.85 / Math.max(peak, 1e-6);
  const out = Buffer.alloc(44 + len * 4);
  out.write("RIFF", 0);
  out.writeUInt32LE(36 + len * 4, 4);
  out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(2, 22);
  out.writeUInt32LE(SR, 24);
  out.writeUInt32LE(SR * 4, 28);
  out.writeUInt16LE(4, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(len * 4, 40);
  for (let i = 0; i < len; i++)
    for (let c = 0; c < 2; c++) out.writeInt16LE(Math.round(Math.tanh(buf[c][i] * g * 1.1) * 32000), 44 + i * 4 + c * 2);
  writeFileSync(job.out, out);
}

const jobs = JSON.parse(readFileSync(process.argv[2], "utf8"));
for (const job of jobs) render(job);
