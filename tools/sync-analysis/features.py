"""Audio side: vocal separation (Demucs htdemucs) + vocal pitch/voicing track.

Cache layout (keyed by sha1 of the audio file bytes, so renamed/moved files reuse it):
  .data/sync-analysis/stems/<sha1>/vocals.opus        separated vocals (stereo, 44.1k source, Opus 128k)
  .data/sync-analysis/stems/<sha1>/instrumental.opus  mix minus vocals
  .data/sync-analysis/stems/<sha1>/features.npz       10 ms frames: f0 (Hz), periodicity, rms (vocals), rms_mix
  .data/sync-analysis/stems/<sha1>/meta.json          source path, durations, timings, device

Features can also be computed for an arbitrary audio file (used by validation for
ffmpeg-edited audio) via features_for_file(path, cache=False).
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import time

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DATA = os.path.join(ROOT, ".data", "sync-analysis")
STEMS = os.path.join(DATA, "stems")
HOP_S = 0.01
SR_MODEL = 44100
SR_PITCH = 16000

_model = None
_device = None


def device():
    global _device
    if _device is None:
        import torch
        _device = "cuda" if torch.cuda.is_available() else "cpu"
    return _device


def sha1_file(path: str) -> str:
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def decode(path: str, sr: int = SR_MODEL, channels: int = 2) -> np.ndarray:
    """Decode any audio file to float32 [channels, samples] with ffmpeg (read-only)."""
    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-i", path, "-vn", "-f", "f32le",
           "-ac", str(channels), "-ar", str(sr), "-"]
    raw = subprocess.run(cmd, capture_output=True, check=True).stdout
    return np.frombuffer(raw, dtype=np.float32).reshape(-1, channels).T.copy()


def encode_opus(wav: np.ndarray, sr: int, out: str, bitrate: str = "128k") -> None:
    data = np.ascontiguousarray(wav.T.astype(np.float32)).tobytes()
    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "f32le", "-ac", str(wav.shape[0]),
           "-ar", str(sr), "-i", "-", "-c:a", "libopus", "-b:a", bitrate, out]
    subprocess.run(cmd, input=data, check=True)


def get_model():
    global _model
    if _model is None:
        from demucs.pretrained import get_model as gm
        _model = gm("htdemucs")
        _model.to(device()).eval()
    return _model


def is_oom(e: BaseException) -> bool:
    """CUDA out-of-memory, whichever way torch/cuDNN/cuBLAS reports it."""
    import torch
    if isinstance(e, getattr(torch.cuda, "OutOfMemoryError", ())):
        return True
    s = str(e)
    return isinstance(e, RuntimeError) and ("out of memory" in s or "CUBLAS_STATUS_ALLOC_FAILED" in s
                                            or "CUDNN_STATUS_NOT_ENOUGH_WORKSPACE" in s)


def _free_gpu():
    import gc
    import torch
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


def separate(wav: np.ndarray, dev: str | None = None) -> tuple[np.ndarray, np.ndarray]:
    """Return (vocals, instrumental) as float32 [2, n] at 44.1 kHz."""
    import torch
    from demucs.apply import apply_model
    model = get_model()
    dev = dev or device()
    x = torch.from_numpy(wav)
    ref = x.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    x = (x - mean) / std
    with torch.no_grad():
        out = apply_model(model, x[None], device=dev, split=True, overlap=0.25,
                          shifts=0, progress=False)[0]
    out = out * std + mean
    vi = model.sources.index("vocals")
    vocals = out[vi].cpu().numpy()
    inst = (out.sum(0) - out[vi]).cpu().numpy()
    return vocals.astype(np.float32), inst.astype(np.float32)


def _resample(x: np.ndarray, sr_in: int, sr_out: int) -> np.ndarray:
    import torch
    import torchaudio.functional as AF
    return AF.resample(torch.from_numpy(x), sr_in, sr_out).numpy()


def frame_rms(x: np.ndarray, sr: int) -> np.ndarray:
    hop = int(round(sr * HOP_S))
    n = len(x) // hop
    x = x[: n * hop].reshape(n, hop)
    return np.sqrt((x.astype(np.float64) ** 2).mean(1) + 1e-12).astype(np.float32)


def pitch_track(vocals_mono_16k: np.ndarray, dev: str | None = None,
                batch_size: int = 1024) -> tuple[np.ndarray, np.ndarray]:
    """torchcrepe 'full' at 10 ms hop. Returns (f0 Hz, periodicity)."""
    import torch
    import torchcrepe
    audio = torch.from_numpy(vocals_mono_16k)[None]
    with torch.no_grad():
        f0, per = torchcrepe.predict(audio, SR_PITCH, hop_length=160, fmin=60.0, fmax=1100.0,
                                     model="full", batch_size=batch_size, device=dev or device(),
                                     return_periodicity=True, decoder=torchcrepe.decode.viterbi)
    return f0[0].cpu().numpy().astype(np.float32), per[0].cpu().numpy().astype(np.float32)


def _with_oom_fallback(name, fn, attempts, notes: list):
    """Run fn(**kw) for each kw in attempts until one does not hit CUDA OOM.
    Batch size / device only change speed and memory, not the numbers (up to float noise)."""
    for i, kw in enumerate(attempts):
        try:
            return fn(**kw)
        except Exception as e:  # noqa: BLE001
            if not is_oom(e) or i == len(attempts) - 1:
                raise
            notes.append(f"{name}: CUDA OOM with {attempts[i]}, retrying with {attempts[i + 1]}")
            _free_gpu()


def compute(wav: np.ndarray) -> tuple[dict, np.ndarray, np.ndarray, dict]:
    notes: list = []
    gpu = device() == "cuda"
    t0 = time.time()
    vocals, inst = _with_oom_fallback(
        "separate", lambda dev=None: separate(wav, dev),
        [{}, {"dev": "cpu"}] if gpu else [{}], notes)
    t1 = time.time()
    vmono = vocals.mean(0)
    v16 = _resample(vmono, SR_MODEL, SR_PITCH)
    f0, per = _with_oom_fallback(
        "pitch", lambda batch_size=1024, dev=None: pitch_track(v16, dev, batch_size),
        [{}, {"batch_size": 256}, {"batch_size": 256, "dev": "cpu"}] if gpu else [{}], notes)
    t2 = time.time()
    rms = frame_rms(v16, SR_PITCH)
    rms_mix = frame_rms(_resample(wav.mean(0), SR_MODEL, SR_PITCH), SR_PITCH)
    n = min(len(f0), len(rms), len(rms_mix))
    feats = {"f0": f0[:n], "periodicity": per[:n], "rms": rms[:n], "rms_mix": rms_mix[:n]}
    timing = {"separate_s": round(t1 - t0, 2), "pitch_s": round(t2 - t1, 2)}
    if notes:
        timing["oom_fallbacks"] = notes
    if gpu:
        _free_gpu()
    return feats, vocals, inst, timing


def cache_dir_for(audio_path: str, sha: str | None = None) -> str:
    return os.path.join(STEMS, sha or sha1_file(audio_path))


def load_cached(d: str) -> tuple[dict, dict] | None:
    fz = os.path.join(d, "features.npz")
    mj = os.path.join(d, "meta.json")
    if os.path.exists(fz) and os.path.exists(mj):
        z = np.load(fz)
        return {k: z[k] for k in z.files}, json.load(open(mj))
    return None


def save(d: str, audio_path: str, wav_len: int, feats: dict, vocals, inst, timing: dict,
         keep_stems: bool = True) -> dict:
    """Write stems + features + meta into cache dir d. meta.json is written last and atomically,
    so a crash part-way leaves an entry that load_cached() treats as missing."""
    os.makedirs(d, exist_ok=True)
    t1 = time.time()
    if keep_stems:
        for name, x in (("vocals", vocals), ("instrumental", inst)):
            tmp = os.path.join(d, f".{name}.tmp.opus")
            encode_opus(x, SR_MODEL, tmp)
            os.replace(tmp, os.path.join(d, name + ".opus"))
    timing["encode_s"] = round(time.time() - t1, 2)
    meta = {"source": os.path.relpath(audio_path, ROOT), "duration_s": wav_len / SR_MODEL,
            "device": device(), "timing": timing, "hop_s": HOP_S}
    tmp = os.path.join(d, ".features.tmp.npz")
    np.savez_compressed(tmp, **feats)
    os.replace(tmp, os.path.join(d, "features.npz"))
    tmp = os.path.join(d, ".meta.tmp.json")
    with open(tmp, "w") as f:
        json.dump(meta, f, indent=1)
    os.replace(tmp, os.path.join(d, "meta.json"))
    return meta


def load_or_compute(audio_path: str, keep_stems: bool = True, sha: str | None = None) -> tuple[dict, dict]:
    """Features for a library audio file, cached by content hash. Returns (features, meta)."""
    d = cache_dir_for(audio_path, sha)
    hit = load_cached(d)
    if hit:
        return hit
    t0 = time.time()
    wav = decode(audio_path)
    tdec = time.time() - t0
    feats, vocals, inst, timing = compute(wav)
    timing["decode_s"] = round(tdec, 2)
    meta = save(d, audio_path, wav.shape[1], feats, vocals, inst, timing, keep_stems)
    return feats, meta


def features_for_wav(wav: np.ndarray) -> dict:
    feats, _, _, _ = compute(wav)
    return feats
