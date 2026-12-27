#!/usr/bin/env python3
"""ReinLab Walkthrough v7 — Offline 48kHz Studio Broadcast Audio Mastering Engine.

Renders sample-accurate 48kHz stereo 256kbps AAC (-14 LUFS) broadcast master soundtracks
for ALL 3 tiers x ALL 3 languages (9 master tracks + optional clean no-bgm stems):
  - Full Walkthrough  : out/promo/audio/full-{zh,en,ja}.m4a     (354.643s)
  - 90s Hero Promo    : out/promo/audio/hero90-{zh,en,ja}.m4a   ( 90.000s)
  - 40s Sizzle Trailer: out/promo/audio/sizzle40-{zh,en,ja}.m4a ( 40.000s)

Features:
  - 100% timeline-locked to src/tour/script.ts (Full) and tooling/tour/astra-promo-blueprint.json (90s / 40s)
  - Dedicated 48kHz 112 BPM D Dorian studio scores for 90s Hero Launch & 40s Sizzle Trailer
  - Red Queen (zh / en) & EVA NERV (ja) broadcast VO synthesis with automatic zero-overlap fit protection
  - Sample-accurate procedural Rhine Lab SFX (exact audio.ts parity) + curated shotcraft SFX layering
  - Smooth composable BGM ducking (VO lookahead ducking + live-media ducking windows)
  - Real embedded clip audio splicing (CRTV Shot 8 final cut MP4, ENGR Explainer MP4, CURR read-aloud)
  - Smooth Act 08 440Hz lowpass muffle sweep + dead-cut Open-Jaw cliffhanger shear
  - Two-pass EBU R128 broadcast loudnorm (-14.0 LUFS, -1.0 dBTP true peak ceiling, zero clipping)

Usage:
  /Users/guangjieyu/miniconda3/bin/python tooling/tour/render-master-audio.py --tier all --lang all
  /Users/guangjieyu/miniconda3/bin/python tooling/tour/render-master-audio.py --tier full --lang zh
  /Users/guangjieyu/miniconda3/bin/python tooling/tour/render-master-audio.py --tier hero90 --lang all --stems
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import math
import re
import subprocess
import tempfile
import time
import wave
from pathlib import Path
from typing import Any

import numpy as np
from scipy import signal as scipy_signal

ROOT = Path(__file__).resolve().parents[2]
PUBLIC_TOUR_DIR = ROOT / "public" / "tour"
DEFAULT_BLUEPRINT = ROOT / "tooling" / "tour" / "astra-promo-blueprint.json"
OUT_AUDIO_DIR = ROOT / "out" / "promo" / "audio"
SHOTCRAFT_SFX_DIR = Path("/Users/guangjieyu/.agents/skills/video-shotcraft/assets/audio/sfx")

SHOT8_FINAL_MP4 = (
    Path.home()
    / ".local/state/reinlab/creative-assets/e301c349-5854-4f83-b307-7b578bcfe779"
    / "34dfb53f-e4b0-5f07-bcb3-942390f93fcd/92bcbff28a87bd38e55af3425942981403a47c65.mp4"
)
ENGR_EXPLAINER_MP4 = Path(
    "/Users/guangjieyu/Documents/DeepSeekPlugin/ReinLab/demos/engr-v2/.data/projects"
    "/eng2_d2fecb68/.engr/media/__panorama__-explainer.mp4"
)
CURR_COURSE_JSON = (
    Path.home()
    / ".local/state/reinlab/803a04fcd69a/kernel/curriculum/e301c349-5854-4f83-b307-7b578bcfe779"
    / "e91910ff-c0a0-5d24-afb3-68793b302963.json"
)

EDGE_TTS = "/Users/guangjieyu/miniconda3/bin/edge-tts"
FFMPEG = "/opt/homebrew/bin/ffmpeg"
FFPROBE = "/opt/homebrew/bin/ffprobe"

SAMPLE_RATE = 48000
BPM = 112.0
BEAT_SEC = 60.0 / BPM
BAR_SEC = BEAT_SEC * 4.0

# Verified zero-AI-timbre broadcast voices
ZH_NARRATOR_VOICE = "zh-CN-XiaoyiNeural"
ZH_SECURITY_VOICE = "zh-CN-XiaoyiNeural"
EN_NARRATOR_VOICE = "en-US-EmmaMultilingualNeural"
EN_SECURITY_VOICE = "en-US-AriaNeural"
JA_NARRATOR_VOICE = "ja-JP-NanamiNeural"
JA_SECURITY_VOICE = "ja-JP-NanamiNeural"
CURR_LECTURER_VOICE = "zh-CN-YunxiNeural"

RED_QUEEN_NARRATOR_AF = (
    "highpass=f=135,"
    "equalizer=f=240:t=q:w=1.2:g=-1.8,"
    "equalizer=f=3100:t=q:w=1.4:g=2.4,"
    "acompressor=threshold=-20dB:ratio=4.2:attack=5:release=60,"
    "aecho=0.92:0.95:9:0.11,"
    "loudnorm=I=-16:TP=-1.5:LRA=6"
)


# ---------------------------------------------------------------------------
# Subprocess & Audio Decoding / Encoding Helpers
# ---------------------------------------------------------------------------

def run_cmd(cmd: list[str], cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=str(cwd) if cwd else None, check=True, capture_output=True, text=True)


def run_edge_tts_with_retry(cmd: list[str], attempts: int = 4) -> None:
    last_err: Exception | None = None
    for i in range(attempts):
        try:
            run_cmd(cmd)
            return
        except subprocess.CalledProcessError as exc:
            last_err = exc
            if i < attempts - 1:
                time.sleep(1.2 * (i + 1))
    if last_err is not None:
        raise last_err


def probe_audio_file(path: Path) -> dict[str, Any]:
    res = run_cmd(
        [
            FFPROBE,
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            str(path),
        ]
    )
    info = json.loads(res.stdout)
    fmt = info.get("format", {})
    streams = [s for s in info.get("streams", []) if s.get("codec_type") == "audio"]
    s0 = streams[0] if streams else {}
    return {
        "path": str(path),
        "durationSec": round(float(fmt.get("duration", s0.get("duration", 0.0))), 3),
        "bytes": int(fmt.get("size", path.stat().st_size)),
        "bitRate": int(fmt.get("bit_rate", s0.get("bit_rate", 0)) or 0),
        "sampleRate": int(s0.get("sample_rate", 0) or 0),
        "channels": int(s0.get("channels", 0) or 0),
        "codec": str(s0.get("codec_name", "")),
    }


def measure_ebur128(path: Path) -> dict[str, float]:
    """Measure integrated LUFS, LRA, and True Peak dBTP via ffmpeg ebur128."""
    proc = subprocess.run(
        [FFMPEG, "-hide_banner", "-nostats", "-i", str(path), "-af", "ebur128=peak=true", "-f", "null", "-"],
        capture_output=True,
        text=True,
        check=True,
    )
    stderr = proc.stderr
    summary_idx = stderr.rfind("Summary:")
    tail = stderr[summary_idx:] if summary_idx >= 0 else stderr[-1800:]

    def _extract(pattern: str, default: float = -99.0) -> float:
        m = re.search(pattern, tail)
        return float(m.group(1)) if m else default

    return {
        "integratedLufs": round(_extract(r"I:\s*([-+]?\d+(?:\.\d+)?)\s*LUFS"), 2),
        "lraLu": round(_extract(r"LRA:\s*([-+]?\d+(?:\.\d+)?)\s*LU"), 2),
        "truePeakDbtp": round(_extract(r"Peak:\s*([-+]?\d+(?:\.\d+)?)\s*dBFS"), 2),
    }


def decode_audio_stereo(
    path: Path,
    start_sec: float = 0.0,
    duration_sec: float | None = None,
    sr: int = SAMPLE_RATE,
) -> np.ndarray:
    """Decode any audio/video file via ffmpeg directly to float32 stereo [N, 2] at sr."""
    cmd = [FFMPEG, "-v", "error"]
    if start_sec > 0.0:
        cmd += ["-ss", f"{start_sec:.6f}"]
    cmd += ["-i", str(path), "-vn"]
    if duration_sec is not None:
        cmd += ["-t", f"{duration_sec:.6f}"]
    cmd += ["-ac", "2", "-ar", str(sr), "-f", "f32le", "-acodec", "pcm_f32le", "pipe:1"]
    proc = subprocess.run(cmd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    raw = np.frombuffer(proc.stdout, dtype="<f4")
    if raw.size == 0:
        return np.zeros((0, 2), dtype=np.float32)
    frames = raw.size // 2
    return raw[: frames * 2].reshape(frames, 2).copy()


def write_wav_f32(path: Path, stereo: np.ndarray, sr: int = SAMPLE_RATE) -> None:
    """Write float32 stereo PCM as clean 24-bit or 16-bit WAV (32-bit float via ffmpeg stdin avoids overflow)."""
    clamped = np.clip(stereo, -0.9999, 0.9999).astype("<f4")
    subprocess.run(
        [
            FFMPEG,
            "-v",
            "error",
            "-y",
            "-f",
            "f32le",
            "-ar",
            str(sr),
            "-ac",
            "2",
            "-i",
            "pipe:0",
            "-c:a",
            "pcm_f32le",
            str(path),
        ],
        input=clamped.tobytes(),
        check=True,
    )


def master_to_m4a(
    stereo: np.ndarray,
    out_path: Path,
    exact_dur_sec: float,
    target_i: float = -14.0,
    target_tp: float = -1.0,
    target_lra: float = 7.0,
    tmp_dir: Path | None = None,
) -> dict[str, Any]:
    """Two-pass EBU R128 broadcast loudnorm (-14 LUFS) + 48kHz stereo 256kbps AAC (.m4a)."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    exact_samples = int(round(exact_dur_sec * SAMPLE_RATE))
    buf = np.zeros((exact_samples, 2), dtype=np.float32)
    copy_n = min(exact_samples, stereo.shape[0])
    buf[:copy_n] = stereo[:copy_n]

    # Gentle master bus safety polish (protects loudnorm linear pass from harsh transients)
    peak = float(np.max(np.abs(buf)))
    if peak > 0.96:
        buf = np.tanh(buf * (0.96 / peak) * 1.06) / np.tanh(1.06)

    own_tmp = tmp_dir is None
    td = tempfile.TemporaryDirectory(prefix="reinlab-master-") if own_tmp else None
    work_dir = Path(td.name) if td else tmp_dir
    assert work_dir is not None
    try:
        raw_wav = work_dir / f"{out_path.stem}.premaster.wav"
        write_wav_f32(raw_wav, buf, SAMPLE_RATE)

        # Pass 1: Measure loudness stats accurately
        pass1 = subprocess.run(
            [
                FFMPEG,
                "-hide_banner",
                "-i",
                str(raw_wav),
                "-af",
                f"highpass=f=24,loudnorm=I={target_i}:TP={target_tp}:LRA={target_lra}:print_format=json",
                "-f",
                "null",
                "-",
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        m = re.search(r"\{[^{}]*\"input_i\"[^{}]*\}", pass1.stderr, re.DOTALL)
        if m:
            stats = json.loads(m.group(0))
            in_i = float(stats["input_i"])
            in_tp = float(stats["input_tp"])
            in_lra = float(stats["input_lra"])
            in_thresh = float(stats["input_thresh"])
            offset = float(stats["target_offset"])
            # Linear two-pass loudnorm preserves cinematic dynamic arcs & Open-Jaw black silence!
            use_linear = "true" if (in_tp + (target_i - in_i)) <= (target_tp + 0.6) else "false"
            af = (
                f"highpass=f=24,"
                f"loudnorm=I={target_i}:TP={target_tp}:LRA={target_lra}:"
                f"measured_I={in_i}:measured_TP={in_tp}:measured_LRA={in_lra}:"
                f"measured_thresh={in_thresh}:offset={offset}:linear={use_linear},"
                f"alimiter=limit={10 ** (target_tp / 20.0):.5f}:attack=3:release=40:level=disabled"
            )
        else:
            af = (
                f"highpass=f=24,"
                f"loudnorm=I={target_i}:TP={target_tp}:LRA={target_lra},"
                f"alimiter=limit={10 ** (target_tp / 20.0):.5f}:attack=3:release=40:level=disabled"
            )

        # Pass 2: Render exact-duration 48kHz stereo 256k AAC
        run_cmd(
            [
                FFMPEG,
                "-y",
                "-v",
                "error",
                "-i",
                str(raw_wav),
                "-af",
                f"{af},apad=whole_dur={exact_dur_sec:.6f},atrim=0:{exact_dur_sec:.6f}",
                "-ar",
                str(SAMPLE_RATE),
                "-ac",
                "2",
                "-c:a",
                "aac",
                "-b:a",
                "256k",
                "-movflags",
                "+faststart",
                str(out_path),
            ]
        )
    finally:
        if td is not None:
            td.cleanup()

    info = probe_audio_file(out_path)
    loud = measure_ebur128(out_path)
    info.update(loud)
    return info


# ---------------------------------------------------------------------------
# Signal Mixing, Fades, Ducking, and Time-Varying Filter DSP
# ---------------------------------------------------------------------------

def mix_add(
    buf: np.ndarray,
    start_sec: float,
    sig: np.ndarray,
    gain: float = 1.0,
    pan: float = 0.0,
    sr: int = SAMPLE_RATE,
) -> None:
    if sig.size == 0 or gain == 0.0:
        return
    start_idx = int(round(start_sec * sr))
    n = sig.shape[0]
    if start_idx >= buf.shape[0] or start_idx + n <= 0:
        return
    src_s = max(0, -start_idx)
    dst_s = max(0, start_idx)
    length = min(n - src_s, buf.shape[0] - dst_s)
    if length <= 0:
        return
    if sig.ndim == 1:
        angle = (max(-1.0, min(1.0, pan)) + 1.0) * (math.pi * 0.25)
        gl = math.cos(angle) * gain
        gr = math.sin(angle) * gain
        chunk = sig[src_s : src_s + length]
        buf[dst_s : dst_s + length, 0] += chunk * gl
        buf[dst_s : dst_s + length, 1] += chunk * gr
    else:
        buf[dst_s : dst_s + length] += sig[src_s : src_s + length] * gain


def apply_fade(sig: np.ndarray, fade_in_sec: float = 0.01, fade_out_sec: float = 0.02, sr: int = SAMPLE_RATE) -> np.ndarray:
    out = sig.copy()
    n = out.shape[0]
    if n <= 2:
        return out
    fi = min(n // 2, int(round(fade_in_sec * sr)))
    fo = min(n // 2, int(round(fade_out_sec * sr)))
    if fi > 1:
        ramp = 0.5 - 0.5 * np.cos(np.linspace(0.0, math.pi, fi, dtype=np.float32))
        out[:fi] *= ramp[:, None] if out.ndim == 2 else ramp
    if fo > 1:
        ramp = 0.5 + 0.5 * np.cos(np.linspace(0.0, math.pi, fo, dtype=np.float32))
        out[-fo:] *= ramp[:, None] if out.ndim == 2 else ramp
    return out


def rbj_lowpass_ba(fc: float, q: float, sr: int = SAMPLE_RATE) -> tuple[np.ndarray, np.ndarray]:
    """Audio EQ Cookbook 2nd-order lowpass filter matching Web Audio BiquadFilterNode."""
    fc_c = max(20.0, min(sr * 0.46, fc))
    w0 = 2.0 * math.pi * fc_c / sr
    cos_w0 = math.cos(w0)
    alpha = math.sin(w0) / (2.0 * max(0.2, q))
    b0 = (1.0 - cos_w0) * 0.5
    b1 = 1.0 - cos_w0
    b2 = (1.0 - cos_w0) * 0.5
    a0 = 1.0 + alpha
    a1 = -2.0 * cos_w0
    a2 = 1.0 - alpha
    b = np.array([b0 / a0, b1 / a0, b2 / a0], dtype=np.float64)
    a = np.array([1.0, a1 / a0, a2 / a0], dtype=np.float64)
    return b, a


def rbj_bandpass_ba(fc: float, q: float, sr: int = SAMPLE_RATE) -> tuple[np.ndarray, np.ndarray]:
    """Audio EQ Cookbook constant-0dB-peak bandpass filter matching Web Audio BiquadFilterNode."""
    fc_c = max(20.0, min(sr * 0.46, fc))
    w0 = 2.0 * math.pi * fc_c / sr
    cos_w0 = math.cos(w0)
    alpha = math.sin(w0) / (2.0 * max(0.2, q))
    b0 = alpha
    b1 = 0.0
    b2 = -alpha
    a0 = 1.0 + alpha
    a1 = -2.0 * cos_w0
    a2 = 1.0 - alpha
    b = np.array([b0 / a0, b1 / a0, b2 / a0], dtype=np.float64)
    a = np.array([1.0, a1 / a0, a2 / a0], dtype=np.float64)
    return b, a


def apply_swept_biquad(
    sig: np.ndarray,
    mode: str,
    f_curve: np.ndarray,
    q_curve: np.ndarray,
    sr: int = SAMPLE_RATE,
    block_size: int = 128,
) -> np.ndarray:
    """Zero-artifact block-swept biquad filter for mono or stereo signals."""
    mono = sig.ndim == 1
    x = sig[:, None].astype(np.float64) if mono else sig.astype(np.float64)
    n, ch = x.shape
    y = np.zeros_like(x)
    zi = np.zeros((2, ch), dtype=np.float64)
    ba_fn = rbj_lowpass_ba if mode == "lowpass" else rbj_bandpass_ba

    for s in range(0, n, block_size):
        e = min(n, s + block_size)
        mid = (s + e) // 2
        b, a = ba_fn(float(f_curve[mid]), float(q_curve[mid]), sr)
        for c in range(ch):
            out_c, zi[:, c] = scipy_signal.lfilter(b, a, x[s:e, c], zi=zi[:, c])
            y[s:e, c] = out_c
    return y[:, 0].astype(np.float32) if mono else y.astype(np.float32)


def apply_muffle_sweep(
    bgm: np.ndarray,
    start_sec: float,
    sweep_sec: float = 0.35,
    f_start: float = 18000.0,
    f_end: float = 440.0,
    q_start: float = 0.9,
    q_end: float = 2.4,
    sr: int = SAMPLE_RATE,
) -> np.ndarray:
    """Smooth Act 08 Open-Jaw lowpass muffle (18 kHz -> 440 Hz over sweep_sec, held to end)."""
    n = bgm.shape[0]
    s_idx = int(round(start_sec * sr))
    if s_idx >= n:
        return bgm
    out = bgm.copy()
    seg_len = n - s_idx
    sw_len = max(1, int(round(sweep_sec * sr)))
    idx = np.arange(seg_len, dtype=np.float64)
    p = np.clip(idx / sw_len, 0.0, 1.0)
    f_curve = f_start * ((f_end / f_start) ** p)
    q_curve = q_start + (q_end - q_start) * p
    # Pre-roll 256 samples to initialize filter state seamlessly
    pre = min(256, s_idx)
    full_f = np.concatenate([np.full(pre, f_start, dtype=np.float64), f_curve])
    full_q = np.concatenate([np.full(pre, q_start, dtype=np.float64), q_curve])
    filtered = apply_swept_biquad(bgm[s_idx - pre :], "lowpass", full_f, full_q, sr=sr, block_size=128)
    out[s_idx:] = filtered[pre:]
    return out


def build_ducking_envelope(
    total_samples: int,
    windows: list[tuple[float, float, float, float, float]],
    base_gain: float = 0.78,
    sr: int = SAMPLE_RATE,
) -> np.ndarray:
    """Build smooth composable ducking gain curve.

    Each window is (start_sec, end_sec, target_gain, attack_sec, release_sec).
    Multiple overlapping windows take their smooth minimum.
    """
    env = np.full(total_samples, base_gain, dtype=np.float32)
    for start_s, end_s, target_g, atk_s, rel_s in windows:
        if end_s <= start_s or target_g >= base_gain:
            continue
        w_env = np.full(total_samples, base_gain, dtype=np.float32)
        a_start = max(0, int(round((start_s - atk_s) * sr)))
        a_end = min(total_samples, int(round(start_s * sr)))
        r_start = max(0, int(round(end_s * sr)))
        r_end = min(total_samples, int(round((end_s + rel_s) * sr)))

        if a_end > a_start:
            t = np.linspace(0.0, math.pi, a_end - a_start, dtype=np.float32)
            ramp = 0.5 * (1.0 + np.cos(t))  # 1 -> 0
            w_env[a_start:a_end] = target_g + (base_gain - target_g) * ramp
        hold_s = max(0, a_end)
        hold_e = min(total_samples, r_start)
        if hold_e > hold_s:
            w_env[hold_s:hold_e] = target_g
        if r_end > r_start:
            t = np.linspace(0.0, math.pi, r_end - r_start, dtype=np.float32)
            ramp = 0.5 * (1.0 - np.cos(t))  # 0 -> 1
            w_env[r_start:r_end] = target_g + (base_gain - target_g) * ramp
        env = np.minimum(env, w_env)
    return env


# ---------------------------------------------------------------------------
# Procedural Rhine Lab SFX Bank (48kHz Stereo — Exact src/tour/audio.ts Parity)
# ---------------------------------------------------------------------------

class SfxLibrary:
    def __init__(self, sr: int = SAMPLE_RATE, seed: int = 20261225):
        self.sr = sr
        self.rng = np.random.default_rng(seed)
        self._file_cache: dict[str, np.ndarray] = {}

    def _load_shotcraft(self, rel_path: str, max_dur: float | None = None) -> np.ndarray:
        key = f"{rel_path}:{max_dur}"
        if key in self._file_cache:
            return self._file_cache[key]
        full = SHOTCRAFT_SFX_DIR / rel_path
        if not full.exists():
            arr = np.zeros((0, 2), dtype=np.float32)
        else:
            arr = decode_audio_stereo(full, duration_sec=max_dur, sr=self.sr)
            if arr.shape[0] > 0:
                peak = float(np.max(np.abs(arr))) or 1.0
                arr = (arr / peak) * 0.85
                arr = apply_fade(arr, 0.004, min(0.08, arr.shape[0] / self.sr * 0.15), self.sr)
        self._file_cache[key] = arr
        return arr

    def _to_stereo(self, mono: np.ndarray, pan: float = 0.0) -> np.ndarray:
        angle = (pan + 1.0) * (math.pi * 0.25)
        out = np.zeros((mono.shape[0], 2), dtype=np.float32)
        out[:, 0] = mono * math.cos(angle)
        out[:, 1] = mono * math.sin(angle)
        return out

    def sfx_click(self) -> np.ndarray:
        dur = 0.032
        t = np.arange(int(self.sr * dur), dtype=np.float64) / self.sr
        f = 2200.0 * ((680.0 / 2200.0) ** np.clip(t / 0.022, 0.0, 1.0))
        phase = 2.0 * np.pi * np.cumsum(f) / self.sr
        tri = (2.0 / np.pi) * np.arcsin(np.sin(phase))
        env = 0.18 * ((0.0008 / 0.18) ** np.clip(t / 0.028, 0.0, 1.0))
        return self._to_stereo((tri * env).astype(np.float32))

    def sfx_key(self) -> np.ndarray:
        dur = 0.024
        t = np.arange(int(self.sr * dur), dtype=np.float64) / self.sr
        jitter = 0.92 + float(self.rng.random()) * 0.16
        f = (1480.0 * jitter) * ((420.0 / 1480.0) ** np.clip(t / 0.016, 0.0, 1.0))
        phase = 2.0 * np.pi * np.cumsum(f) / self.sr
        env = 0.12 * ((0.0008 / 0.12) ** np.clip(t / 0.020, 0.0, 1.0))
        return self._to_stereo((np.sin(phase) * env).astype(np.float32))

    def sfx_enter(self) -> np.ndarray:
        dur = 0.28
        n = int(self.sr * dur)
        out = np.zeros((n, 2), dtype=np.float32)
        # 1. Tactile keycap thock 340 -> 92Hz
        t1 = np.arange(int(self.sr * 0.046), dtype=np.float64) / self.sr
        f1 = 340.0 * ((92.0 / 340.0) ** np.clip(t1 / 0.032, 0.0, 1.0))
        tri1 = (2.0 / np.pi) * np.arcsin(np.sin(2.0 * np.pi * np.cumsum(f1) / self.sr))
        g1 = 0.28 * ((0.0008 / 0.28) ** np.clip(t1 / 0.042, 0.0, 1.0))
        mix_add(out, 0.0, (tri1 * g1).astype(np.float32), gain=1.0, sr=self.sr)
        # 2. Stem click 2150 -> 760Hz
        t2 = np.arange(int(self.sr * 0.022), dtype=np.float64) / self.sr
        f2 = 2150.0 * ((760.0 / 2150.0) ** np.clip(t2 / 0.014, 0.0, 1.0))
        g2 = 0.18 * ((0.0008 / 0.18) ** np.clip(t2 / 0.018, 0.0, 1.0))
        mix_add(out, 0.0, (np.sin(2.0 * np.pi * np.cumsum(f2) / self.sr) * g2).astype(np.float32), gain=1.0, sr=self.sr)
        # 3. Architectural rising fifth send confirmation (A5 -> D6)
        for freq, delay, peak, pdur in [(880.0, 0.028, 0.12, 0.14), (1174.66, 0.068, 0.105, 0.18)]:
            tp = np.arange(int(self.sr * (pdur + 0.02)), dtype=np.float64) / self.sr
            env = np.where(
                tp < 0.008,
                tp / 0.008 * peak,
                peak * ((0.0008 / peak) ** np.clip((tp - 0.008) / pdur, 0.0, 1.0)),
            )
            mix_add(out, delay, (np.sin(2.0 * np.pi * freq * tp) * env).astype(np.float32), gain=1.0, sr=self.sr)
        return out

    def sfx_shutter(self, layered: bool = True) -> np.ndarray:
        dur = 0.18
        n = int(self.sr * dur)
        t = np.arange(n, dtype=np.float64) / self.sr
        noise = self.rng.standard_normal(n) * np.sin(np.clip(t / 0.16, 0.0, 1.0) * np.pi)
        f_curve = np.where(
            t < 0.09,
            900.0 * ((3400.0 / 900.0) ** (t / 0.09)),
            3400.0 * ((1100.0 / 3400.0) ** np.clip((t - 0.09) / 0.07, 0.0, 1.0)),
        )
        bp = apply_swept_biquad(noise.astype(np.float32), "bandpass", f_curve, np.full(n, 2.6), sr=self.sr, block_size=64)
        ng = 0.22 * ((0.001 / 0.22) ** np.clip(t / 0.16, 0.0, 1.0))
        sig = bp * ng.astype(np.float32)

        # Mechanical lock thump at +0.06s
        th_mask = t >= 0.06
        th_t = np.maximum(0.0, t - 0.06)
        f_th = 185.0 * ((68.0 / 185.0) ** np.clip(th_t / 0.09, 0.0, 1.0))
        th = np.sin(2.0 * np.pi * np.cumsum(f_th * th_mask) / self.sr) * th_mask
        tg = 0.18 * ((0.0008 / 0.18) ** np.clip(th_t / 0.10, 0.0, 1.0))
        out = self._to_stereo((sig + (th * tg).astype(np.float32)))
        if layered:
            sc = self._load_shotcraft("camera/camera-lens-shutter.mp3", max_dur=0.22)
            if sc.shape[0] > 0:
                mix_add(out, 0.0, sc, gain=0.14, sr=self.sr)
        return out

    def sfx_extract(self) -> np.ndarray:
        dur = 0.36
        out = np.zeros((int(self.sr * dur), 2), dtype=np.float32)
        for freq, delay in [(587.33, 0.0), (880.0, 0.075)]:
            t = np.arange(int(self.sr * 0.26), dtype=np.float64) / self.sr
            env = np.where(
                t < 0.012,
                (t / 0.012) * 0.18,
                0.18 * ((0.0008 / 0.18) ** np.clip((t - 0.012) / 0.23, 0.0, 1.0)),
            )
            mix_add(out, delay, (np.sin(2.0 * np.pi * freq * t) * env).astype(np.float32), gain=1.0, sr=self.sr)
        return out

    def sfx_transit(self, dur: float = 0.72) -> np.ndarray:
        dur = max(0.35, min(1.6, dur))
        n = int(self.sr * dur)
        t = np.arange(n, dtype=np.float64) / self.sr
        p = t / dur
        noise = self.rng.standard_normal(n) * (np.sin(p * np.pi) ** 1.4)
        f_curve = np.where(
            p < 0.55,
            520.0 * ((2600.0 / 520.0) ** (p / 0.55)),
            2600.0 * ((840.0 / 2600.0) ** ((p - 0.55) / 0.45)),
        )
        bp = apply_swept_biquad(noise.astype(np.float32), "bandpass", f_curve, np.full(n, 3.0), sr=self.sr, block_size=96)
        ng = np.where(
            p < 0.32,
            (p / 0.32) * 0.18,
            0.18 * ((0.0008 / 0.18) ** ((p - 0.32) / 0.68)),
        )
        out = self._to_stereo(bp * ng.astype(np.float32))
        for freq, delay in [(587.33, 0.04), (880.0, 0.16)]:
            tn = np.arange(int(self.sr * 0.36), dtype=np.float64) / self.sr
            env = np.where(
                tn < 0.025,
                (tn / 0.025) * 0.14,
                0.14 * ((0.0008 / 0.14) ** np.clip((tn - 0.025) / 0.315, 0.0, 1.0)),
            )
            mix_add(out, delay, (np.sin(2.0 * np.pi * freq * tn) * env).astype(np.float32), gain=1.0, sr=self.sr)
        return out

    def sfx_tear(self) -> np.ndarray:
        dur = 0.35
        n = int(self.sr * dur)
        t = np.arange(n, dtype=np.float64) / self.sr
        p = t / dur
        rip = 0.55 + 0.45 * np.sin(p * np.pi * 26.0)
        env = np.minimum(1.0, p / 0.08) * ((1.0 - p) ** 0.75)
        noise = self.rng.standard_normal(n) * rip * env
        f_curve = np.where(
            p < 0.7,
            1650.0 * ((4200.0 / 1650.0) ** (p / 0.7)),
            4200.0 * ((2400.0 / 4200.0) ** ((p - 0.7) / 0.3)),
        )
        bp = apply_swept_biquad(noise.astype(np.float32), "bandpass", f_curve, np.full(n, 1.4), sr=self.sr, block_size=64)
        out = self._to_stereo(bp * 0.30)
        sc = self._load_shotcraft("paper/paper-slice-quick.mp3", max_dur=0.35)
        if sc.shape[0] > 0:
            mix_add(out, 0.0, sc, gain=0.18, sr=self.sr)
        return out

    def sfx_orbit(self, dur: float = 1.15) -> np.ndarray:
        dur = max(0.45, min(2.4, dur))
        n = int(self.sr * dur)
        t = np.arange(n, dtype=np.float64) / self.sr
        p = t / dur
        env_n = np.sin(p * np.pi) ** 1.35
        raw = np.stack([self.rng.standard_normal(n) * env_n, self.rng.standard_normal(n) * env_n], axis=1)
        f_curve = np.where(
            p < 0.48,
            310.0 * ((1480.0 / 310.0) ** (p / 0.48)),
            1480.0 * ((420.0 / 1480.0) ** ((p - 0.48) / 0.52)),
        )
        bp = apply_swept_biquad(raw.astype(np.float32), "bandpass", f_curve, np.full(n, 2.2), sr=self.sr, block_size=128)
        ng = np.where(p < 0.35, (p / 0.35) * 0.20, 0.20 * ((0.0008 / 0.20) ** ((p - 0.35) / 0.65)))
        pan = -0.55 + 1.10 * p
        ang = (pan + 1.0) * (math.pi * 0.25)
        out = np.zeros((n, 2), dtype=np.float32)
        out[:, 0] = bp[:, 0] * (ng * np.cos(ang)).astype(np.float32)
        out[:, 1] = bp[:, 1] * (ng * np.sin(ang)).astype(np.float32)

        f_d = np.where(
            p < 0.5,
            293.66 * ((329.63 / 293.66) ** (p / 0.5)),
            329.63 * ((293.66 / 329.63) ** ((p - 0.5) / 0.5)),
        )
        tri = (2.0 / np.pi) * np.arcsin(np.sin(2.0 * np.pi * np.cumsum(f_d) / self.sr))
        sg = np.where(p < 0.32, (p / 0.32) * 0.065, 0.065 * ((0.0008 / 0.065) ** ((p - 0.32) / 0.68)))
        mix_add(out, 0.0, (tri * sg).astype(np.float32), gain=1.0, sr=self.sr)
        return out

    def sfx_glitch(self, layered: bool = True) -> np.ndarray:
        dur = 0.44
        out = np.zeros((int(self.sr * dur), 2), dtype=np.float32)
        # 1. Sample-and-hold stepped digital tear (110ms)
        nb = int(self.sr * 0.11)
        step_vals = self.rng.uniform(-1.0, 1.0, (nb // 9) + 2)
        stepped = np.repeat(step_vals, 9)[:nb] * np.linspace(1.0, 0.0, nb)
        bp = apply_swept_biquad(stepped.astype(np.float32), "bandpass", np.full(nb, 1900.0), np.full(nb, 1.6), sr=self.sr)
        mix_add(out, 0.0, bp * 0.34, gain=1.0, sr=self.sr)
        # 2. Cold twin warning pulses (D5 -> Ab4 tritone)
        for freq, start, pdur in [(880.0, 0.08, 0.11), (622.25, 0.22, 0.18)]:
            np_len = int(self.sr * (pdur + 0.02))
            tp = np.arange(np_len, dtype=np.float64) / self.sr
            saw = 2.0 * ((freq * tp) % 1.0) - 1.0
            lp = apply_swept_biquad(saw.astype(np.float32), "lowpass", np.full(np_len, 2200.0), np.full(np_len, 0.9), sr=self.sr)
            env = np.where(
                tp < 0.01,
                (tp / 0.01) * 0.18,
                0.18 * ((0.001 / 0.18) ** np.clip((tp - 0.01) / pdur, 0.0, 1.0)),
            )
            mix_add(out, start, (lp * env).astype(np.float32), gain=1.0, sr=self.sr)
        if layered:
            sc = self._load_shotcraft("data/break-glitch-digital.mp3", max_dur=0.40)
            if sc.shape[0] > 0:
                mix_add(out, 0.0, sc, gain=0.22, sr=self.sr)
        return out

    def sfx_resolve(self) -> np.ndarray:
        dur = 0.85
        out = np.zeros((int(self.sr * dur), 2), dtype=np.float32)
        for idx, f in enumerate([293.66, 440.0, 659.25, 739.99]):
            delay = idx * 0.045
            t = np.arange(int(self.sr * 0.66), dtype=np.float64) / self.sr
            peak = 0.14 / (1.0 + idx * 0.15)
            env = np.where(
                t < 0.04,
                (t / 0.04) * peak,
                peak * ((0.0008 / peak) ** np.clip((t - 0.04) / 0.58, 0.0, 1.0)),
            )
            mix_add(out, delay, (np.sin(2.0 * np.pi * f * t) * env).astype(np.float32), pan=-0.2 + idx * 0.13, sr=self.sr)
        return out

    def sfx_open_jaw_cut(self) -> np.ndarray:
        """Exact Act 08 Open-Jaw cliffhanger shear (dead-cut at 0.72s to obsidian silence)."""
        dur = 0.74
        n = int(self.sr * dur)
        t = np.arange(n, dtype=np.float64) / self.sr
        out = np.zeros((n, 2), dtype=np.float32)

        # 1. Sub-bass impact drop (118 -> 34 -> 30Hz), cliffhanger gate cut dead at 0.72s
        f_sub = np.where(
            t < 0.28,
            118.0 * ((34.0 / 118.0) ** (t / 0.28)),
            34.0 + (30.0 - 34.0) * np.clip((t - 0.28) / 0.42, 0.0, 1.0),
        )
        sub_osc = np.sin(2.0 * np.pi * np.cumsum(f_sub) / self.sr)
        sub_g = np.where(
            t < 0.008,
            0.001 + (0.62 - 0.001) * (t / 0.008),
            np.where(
                t < 0.69,
                0.62 * ((0.24 / 0.62) ** ((t - 0.008) / 0.682)),
                np.where(t < 0.72, 0.24 * (1.0 - (t - 0.69) / 0.03), 0.0),
            ),
        )
        mix_add(out, 0.0, (sub_osc * sub_g).astype(np.float32), gain=1.0, sr=self.sr)

        # 2. Tape-stop motor dive on A4/E5/G5 sawtooth cluster (cuts dead at 0.35s)
        nt = int(self.sr * 0.37)
        tt = np.arange(nt, dtype=np.float64) / self.sr
        tape_sum = np.zeros(nt, dtype=np.float64)
        for f0 in (440.0, 659.25, 783.99):
            f_dive = f0 * (0.21 ** np.clip(tt / 0.34, 0.0, 1.0))
            ph = np.cumsum(f_dive) / self.sr
            tape_sum += 2.0 * (ph % 1.0) - 1.0
        f_lp = 3800.0 * ((180.0 / 3800.0) ** np.clip(tt / 0.34, 0.0, 1.0))
        tape_filt = apply_swept_biquad(tape_sum.astype(np.float32), "lowpass", f_lp, np.full(nt, 2.8), sr=self.sr, block_size=64)
        tg = np.where(
            tt < 0.012,
            0.22 * (tt / 0.012),
            np.where(
                tt < 0.32,
                0.22 + (0.14 - 0.22) * ((tt - 0.012) / 0.308),
                np.where(tt < 0.35, 0.14 * (1.0 - (tt - 0.32) / 0.03), 0.0),
            ),
        )
        mix_add(out, 0.0, (tape_filt * tg).astype(np.float32), gain=1.0, sr=self.sr)

        # 3. Unresolved high harmonic tension hang (A5 + E6 + F6 minor-2nd razor edge) cut dead at 0.72s
        for idx, f0 in enumerate((880.0, 1318.51, 1396.91)):
            drift = 1.003 if idx == 2 else 0.999
            f_h = f0 * (1.0 + (drift - 1.0) * np.clip(t / 0.70, 0.0, 1.0))
            osc = np.sin(2.0 * np.pi * np.cumsum(f_h) / self.sr)
            peak = 0.13 if idx == 0 else 0.075
            hg = np.where(
                t < 0.03,
                peak * (t / 0.03),
                np.where(
                    t < 0.70,
                    peak * (1.0 - 0.28 * ((t - 0.03) / 0.67)),
                    np.where(t < 0.72, (peak * 0.72) * (1.0 - (t - 0.70) / 0.02), 0.0),
                ),
            )
            mix_add(out, 0.0, (osc * hg).astype(np.float32), pan=-0.18 if idx == 1 else (0.18 if idx == 2 else 0.0), sr=self.sr)
        return out

    def get(self, kind: str, duration_sec: float | None = None) -> np.ndarray:
        """Resolve either a Rhine Lab TourSfxKind or a descriptive Astra promo SFX name."""
        k = (kind or "").strip().lower().replace("_", "-")
        if k in ("open-jaw-cut", "open-jaw", "jaw-cut", "cliffhanger-cut", "hard-silence-cut", "tape-stop"):
            return self.sfx_open_jaw_cut()
        if k == "click":
            return self.sfx_click()
        if k == "key":
            return self.sfx_key()
        if k == "enter":
            return self.sfx_enter()
        if k in ("shutter", "camera-shutter", "lens-shutter"):
            return self.sfx_shutter(layered=True)
        if k == "extract":
            return self.sfx_extract()
        if k == "transit":
            return self.sfx_transit(duration_sec or 0.72)
        if k in ("tear", "paper-tear", "seal-tear", "unseal"):
            return self.sfx_tear()
        if k in ("orbit", "orbit-whoosh", "3d-orbit"):
            return self.sfx_orbit(duration_sec or 1.15)
        if k in ("glitch", "glitch-alarm", "signal-glitch", "breach"):
            return self.sfx_glitch(layered=True)
        if k == "resolve":
            return self.sfx_resolve()

        # Sizzle40 & Hero90 precision sound-design vocabulary (6.3 Astra High blueprint)
        if any(w in k for w in ("steel-lock", "lens-mount-impact", "execution-impact")):
            hit = self._load_shotcraft("impact/bass-hit-short.mp3", max_dur=1.1) * 0.62
            lock = self._load_shotcraft("mech/gear-lock-metallic.mp3", max_dur=0.45) * 0.44
            n = max(hit.shape[0], lock.shape[0])
            res = np.zeros((n, 2), dtype=np.float32)
            mix_add(res, 0.0, hit, 1.0, sr=self.sr)
            mix_add(res, 0.0, lock, 1.0, sr=self.sr)
            return res
        if "film-gate-strike" in k:
            hit = self._load_shotcraft("impact/bass-hit-futuristic.mp3", max_dur=1.45) * 0.70
            snap = self._load_shotcraft("transition/transition-snap.mp3", max_dur=0.45) * 0.52
            n = max(hit.shape[0], snap.shape[0])
            res = np.zeros((n, 2), dtype=np.float32)
            mix_add(res, 0.0, hit, 1.0, sr=self.sr)
            mix_add(res, 0.0, snap, 1.0, sr=self.sr)
            return res
        if any(w in k for w in ("signal-rupture", "magnetic-lockdown")):
            return self.sfx_glitch(layered=True)
        if "muffled-440hz-carrier" in k:
            # Restrained 440Hz narrow carrier tone sustaining through cold containment until razor cut
            dur = duration_sec or 2.55
            n = int(self.sr * dur)
            t = np.arange(n, dtype=np.float64) / self.sr
            carrier = (np.sin(2.0 * np.pi * 440.0 * t) * 0.35 + np.sin(2.0 * np.pi * 110.0 * t) * 0.45).astype(np.float32)
            env = np.minimum(1.0, t / 0.06) * np.minimum(1.0, np.maximum(0.0, (dur - t) / 0.015))
            return self._to_stereo(carrier * env.astype(np.float32) * 0.38)
        if any(w in k for w in ("pa-channel", "relay", "cassette", "node-seat", "node-lock", "focus-lock", "diagnostic-lock", "binding-close")):
            sc = self._load_shotcraft("mech/lock-digital.mp3", max_dur=0.28)
            click = self.sfx_click()
            n = max(sc.shape[0], click.shape[0])
            res = np.zeros((n, 2), dtype=np.float32)
            mix_add(res, 0.0, click, 0.9, sr=self.sr)
            if sc.shape[0] > 0:
                mix_add(res, 0.0, sc, 0.32, sr=self.sr)
            return res
        if any(w in k for w in ("verification-stamp", "evidence-stamp", "diff-resolve")):
            ch = self._load_shotcraft("ui/ui-confirm-tone.mp3", max_dur=0.65) * 0.45
            lk = self._load_shotcraft("mech/gear-lock-metallic.mp3", max_dur=0.40) * 0.45
            n = max(ch.shape[0], lk.shape[0])
            res = np.zeros((n, 2), dtype=np.float32)
            mix_add(res, 0.0, lk, 1.0, sr=self.sr)
            mix_add(res, 0.03, ch, 1.0, sr=self.sr)
            return res
        if any(w in k for w in ("paper", "document", "map-unfold")):
            sc = self._load_shotcraft("paper/paper-slide.mp3", max_dur=0.45)
            return sc * 0.42 if sc.shape[0] > 0 else self.sfx_shutter(layered=False)
        if "map-pin" in k:
            return self._load_shotcraft("ui/ui-select-click.mp3", max_dur=0.22) * 0.55
        if any(w in k for w in ("archive-gate", "film-transport", "camera-rail", "model-extrusion", "browser-engage", "network-engage", "task-transfer", "connection-route", "signal-route", "message-transfer")):
            return self._load_shotcraft("transition/transition-tech-slide.mp3", max_dur=0.42) * 0.36
        if any(w in k for w in ("air-pressure", "coastal-air", "shadow-sweep", "cinema-pressure")):
            return self._load_shotcraft("transition/air-woosh-quick.mp3", max_dur=0.95) * 0.38
        if any(w in k for w in ("percussion-gate", "mechanical-intake")):
            return self.sfx_shutter(layered=False) * 0.55

        # Descriptive promo SFX routing (layered shotcraft + procedural craft)
        if any(w in k for w in ("riser", "swell", "build")):
            dur = duration_sec or 2.14
            sc = self._load_shotcraft("riser/riser-cine.mp3")
            if sc.shape[0] > 0:
                want = int(round(dur * self.sr))
                # Use the dramatic tail of riser-cine so peak lands right at the end!
                chunk = sc[-want:] if sc.shape[0] >= want else sc
                return apply_fade(chunk * 0.42, 0.15, 0.025, self.sr)
        if any(w in k for w in ("match-cut", "hard-cut", "snap", "slam")):
            out = self._load_shotcraft("transition/transition-snap.mp3", max_dur=0.58) * 0.50
            hit = self._load_shotcraft("impact/bass-hit-short.mp3", max_dur=0.95) * 0.55
            n = max(out.shape[0], hit.shape[0])
            res = np.zeros((n, 2), dtype=np.float32)
            mix_add(res, 0.0, out, 1.0, sr=self.sr)
            mix_add(res, 0.0, hit, 1.0, sr=self.sr)
            return res
        if any(w in k for w in ("epic", "big-impact", "hero-boom", "heavy-hit", "sub-drop")):
            return self._load_shotcraft("impact/bass-hit-futuristic.mp3", max_dur=1.7) * 0.58
        if any(w in k for w in ("impact", "boom", "hit", "punch", "downbeat", "thump")):
            return self._load_shotcraft("impact/bass-hit-short.mp3", max_dur=1.1) * 0.54
        if any(w in k for w in ("zoom", "push")):
            return self._load_shotcraft("camera/ui-zoom-in.mp3", max_dur=0.66) * 0.42
        if any(w in k for w in ("whoosh", "swipe", "sweep", "fly", "glide")):
            return self._load_shotcraft("transition/air-woosh-quick.mp3", max_dur=0.95) * 0.40
        if any(w in k for w in ("scan", "bus", "data", "compute", "telemetry")):
            return self._load_shotcraft("data/data-scan.mp3", max_dur=1.1) * 0.30
        if any(w in k for w in ("lock", "clamp", "seal", "mech")):
            return self._load_shotcraft("mech/lock-digital.mp3", max_dur=0.65) * 0.38
        if any(w in k for w in ("pass", "green", "confirm", "chime", "ping")):
            return self._load_shotcraft("ui/ui-confirm-tone.mp3", max_dur=0.8) * 0.34
        if any(w in k for w in ("power", "boot", "ignite")):
            return self._load_shotcraft("data/power-up-electronic.mp3", max_dur=1.5) * 0.36
        # Clean fallback
        return self.sfx_click()


# ---------------------------------------------------------------------------
# Dedicated 48kHz 112 BPM D Dorian Broadcast Score Synthesizer (Hero90 & Sizzle40)
# ---------------------------------------------------------------------------

def _midi_to_hz(midi: float) -> float:
    return 440.0 * (2.0 ** ((midi - 69.0) / 12.0))


def _make_kick_48k(sr: int = SAMPLE_RATE, punch: float = 1.0) -> np.ndarray:
    dur = 0.28
    t = np.arange(int(sr * dur), dtype=np.float64) / sr
    f_end = 43.0
    f_span = 115.0 * punch
    tau_f = 0.024
    phase = 2.0 * np.pi * (f_end * t + f_span * tau_f * (1.0 - np.exp(-t / tau_f)))
    body = np.sin(phase) * np.exp(-t / 0.105)
    click = np.sin(2.0 * np.pi * 1950.0 * t) * np.exp(-t / 0.0028) * 0.24 * punch
    env_in = np.minimum(1.0, t / 0.0012)
    return (np.tanh((body + click) * 1.42) * env_in).astype(np.float32)


def _make_snare_48k(sr: int, rng: np.random.Generator) -> np.ndarray:
    dur = 0.15
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    noise = rng.standard_normal(n)
    bp = apply_swept_biquad(noise.astype(np.float32), "bandpass", np.full(n, 2400.0), np.full(n, 0.9), sr=sr)
    env = np.exp(-t / 0.030) + 0.45 * np.exp(-np.maximum(0.0, t - 0.010) / 0.022) * (t >= 0.010)
    body = np.sin(2.0 * np.pi * (225.0 * np.exp(-t / 0.036) + 140.0) * t) * np.exp(-t / 0.036) * 0.48
    sig = np.tanh((bp * 0.58 * env + body) * 1.25) * np.minimum(1.0, t / 0.001)
    return sig.astype(np.float32)


def _make_hat_48k(sr: int, rng: np.random.Generator, open_hat: bool = False) -> np.ndarray:
    dur = 0.165 if open_hat else 0.044
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    noise = rng.standard_normal(n)
    hp = np.diff(noise, n=2, prepend=[0.0, 0.0])
    metal = np.sin(2.0 * np.pi * 5640.0 * t) * 0.16 + np.sin(2.0 * np.pi * 8420.0 * t) * 0.11
    decay = 0.054 if open_hat else 0.0105
    env = np.minimum(1.0, t / 0.001) * np.exp(-t / decay)
    return ((hp * 0.26 + metal) * env).astype(np.float32)


def _make_rim_48k(sr: int) -> np.ndarray:
    dur = 0.072
    t = np.arange(int(sr * dur), dtype=np.float64) / sr
    sig = (
        np.sin(2.0 * np.pi * 960.0 * t) * np.exp(-t / 0.011)
        + np.sin(2.0 * np.pi * 1920.0 * t) * np.exp(-t / 0.0065) * 0.48
        + np.sin(2.0 * np.pi * 430.0 * t) * np.exp(-t / 0.016) * 0.34
    )
    return (sig * np.minimum(1.0, t / 0.0007)).astype(np.float32)


def _make_boom_48k(sr: int, dur: float = 1.45) -> np.ndarray:
    t = np.arange(int(sr * dur), dtype=np.float64) / sr
    f = 41.0 + 74.0 * np.exp(-t / 0.085)
    phase = 2.0 * np.pi * np.cumsum(f) / sr
    sub = np.sin(phase) * np.exp(-t / 0.46)
    fifth = np.sin(2.0 * np.pi * 110.0 * t) * np.exp(-t / 0.25) * 0.26
    att = np.minimum(1.0, t / 0.006)
    rel = np.minimum(1.0, np.maximum(0.0, (dur - t) / 0.12))
    return (np.tanh((sub + fifth) * 1.28) * att * rel).astype(np.float32)


def _make_riser_48k(sr: int, rng: np.random.Generator, dur: float) -> np.ndarray:
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    p = t / max(0.001, dur)
    nl = rng.standard_normal(n)
    nr = rng.standard_normal(n)
    f_bp = 320.0 * ((4800.0 / 320.0) ** (p ** 1.4))
    raw = np.stack([nl, nr], axis=1).astype(np.float32)
    air = apply_swept_biquad(raw, "bandpass", f_bp, np.full(n, 1.8), sr=sr, block_size=128)
    env = (p ** 2.3) * np.minimum(1.0, np.maximum(0.0, (dur - t) / 0.035))
    f_glide = 146.83 * (2.0 ** (p * 1.5))
    phase = 2.0 * np.pi * np.cumsum(f_glide) / sr
    tone = (np.sin(phase) * 0.48 + np.sin(phase * 1.5) * 0.28).astype(np.float32)
    out = np.zeros((n, 2), dtype=np.float32)
    out[:, 0] = (air[:, 0] * 0.34 + tone * 0.52) * env.astype(np.float32)
    out[:, 1] = (air[:, 1] * 0.34 + tone * 0.52) * env.astype(np.float32)
    return out


def _make_bass_48k(sr: int, midi: float, dur: float, brightness: float = 0.68) -> np.ndarray:
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    f = _midi_to_hz(midi)
    fenv = 0.34 + 0.66 * brightness * np.exp(-t / 0.12)
    w = 2.0 * np.pi * f * t
    sig = (
        1.00 * np.sin(w)
        + 0.48 * fenv * np.sin(2.0 * w)
        + 0.26 * (fenv ** 1.35) * np.sin(3.0 * w)
        + 0.13 * (fenv ** 1.75) * np.sin(4.0 * w)
    )
    att = np.minimum(1.0, t / 0.005)
    rel = np.minimum(1.0, np.maximum(0.0, (dur - t) / 0.028))
    decay = 0.50 + 0.50 * np.exp(-t / 0.16)
    return (np.tanh(sig * 0.96) * att * rel * decay).astype(np.float32)


def _make_pluck_48k(sr: int, midi: float, dur: float, shimmer: float = 1.05) -> np.ndarray:
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    f = _midi_to_hz(midi)
    mod_idx = 0.92 * shimmer * np.exp(-t / 0.06)
    carrier = np.sin(2.0 * np.pi * f * t + mod_idx * np.sin(2.0 * np.pi * (f * 2.0) * t))
    overtone = 0.18 * shimmer * np.sin(2.0 * np.pi * (f * 3.0) * t) * np.exp(-t / 0.045)
    att = np.minimum(1.0, t / 0.0025)
    env = np.exp(-t / 0.24) * np.minimum(1.0, np.maximum(0.0, (dur - t) / 0.018))
    return ((carrier + overtone) * att * env).astype(np.float32)


def _make_bell_48k(sr: int, midi: float, dur: float) -> np.ndarray:
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    f = _midi_to_hz(midi)
    vib = 1.0 + 0.0018 * np.sin(2.0 * np.pi * 4.6 * t) * np.minimum(1.0, t / 0.20)
    phase = 2.0 * np.pi * np.cumsum(f * vib) / sr
    fm = 0.48 * np.exp(-t / 0.13) * np.sin(phase * 2.0)
    tone = np.sin(phase + fm) + 0.20 * np.sin(phase * 2.0) * np.exp(-t / 0.34)
    att = np.minimum(1.0, t / 0.010)
    rel = np.minimum(1.0, np.maximum(0.0, (dur - t) / 0.10))
    return (tone * att * rel * np.exp(-t / 0.80)).astype(np.float32)


def _make_pad_48k(sr: int, midis: list[float], dur: float, warmth: float = 0.72, width: float = 1.15) -> np.ndarray:
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    out = np.zeros((n, 2), dtype=np.float64)
    att = np.minimum(1.0, t / min(0.55, dur * 0.22))
    rel = np.minimum(1.0, np.maximum(0.0, (dur - t) / min(0.65, dur * 0.24)))
    lfo_l = 1.0 + 0.09 * np.sin(2.0 * np.pi * 0.42 * t)
    lfo_r = 1.0 + 0.09 * np.sin(2.0 * np.pi * 0.42 * t + 1.15)
    env_l = (att ** 1.2) * (rel ** 1.3) * lfo_l
    env_r = (att ** 1.2) * (rel ** 1.3) * lfo_r
    detune = 0.0018 * width

    for idx, m in enumerate(midis):
        f = _midi_to_hz(m)
        fl = f * (1.0 - detune)
        fr = f * (1.0 + detune)
        mod_l = 0.36 * warmth * np.exp(-t / 0.95) * np.sin(2.0 * np.pi * (fl * 2.0) * t)
        mod_r = 0.36 * warmth * np.exp(-t / 0.95) * np.sin(2.0 * np.pi * (fr * 2.0) * t)
        vl = (
            np.sin(2.0 * np.pi * fl * t + mod_l)
            + 0.24 * warmth * np.sin(2.0 * np.pi * (fl * 2.0) * t)
            + 0.09 * warmth * np.sin(2.0 * np.pi * (fl * 3.0) * t)
        )
        vr = (
            np.sin(2.0 * np.pi * fr * t + mod_r)
            + 0.24 * warmth * np.sin(2.0 * np.pi * (fr * 2.0) * t)
            + 0.09 * warmth * np.sin(2.0 * np.pi * (fr * 3.0) * t)
        )
        w = 0.96 if idx == 0 else (0.78 if idx < 3 else 0.58)
        out[:, 0] += vl * w
        out[:, 1] += vr * w

    norm = max(1.0, len(midis) * 0.72)
    out[:, 0] *= env_l / norm
    out[:, 1] *= env_r / norm
    return out.astype(np.float32)


def _apply_ping_pong_48k(sig: np.ndarray, sr: int, beat_sec: float, feedback: float = 0.36, wet: float = 0.32) -> np.ndarray:
    d_l = int(round(beat_sec * 0.75 * sr))
    d_r = int(round(beat_sec * 1.0 * sr))
    out = sig.copy().astype(np.float64)
    tap_l = sig[:, 0].astype(np.float64)
    tap_r = sig[:, 1].astype(np.float64)
    g = wet
    for k in range(1, 5):
        off_l = d_l * k
        off_r = d_r * k
        if off_l < out.shape[0]:
            src = tap_r if k % 2 == 1 else tap_l
            damped = np.concatenate(([src[0]], 0.5 * src[:-1] + 0.5 * src[1:]))
            out[off_l:, 0] += damped[: out.shape[0] - off_l] * g
        if off_r < out.shape[0]:
            src = tap_l if k % 2 == 1 else tap_r
            damped = np.concatenate(([src[0]], 0.5 * src[:-1] + 0.5 * src[1:]))
            out[off_r:, 1] += damped[: out.shape[0] - off_r] * g
        g *= feedback
    return out.astype(np.float32)


def compose_promo_score(
    tier: str,
    total_sec: float,
    hit_times: list[float],
    muffle_start_sec: float,
    cut_sec: float,
    swell_window: tuple[float, float] | None = None,
) -> np.ndarray:
    """Compose dedicated 48kHz stereo 112 BPM D Dorian score for hero90 (90s) or sizzle40 (40s)."""
    is_sizzle = tier == "sizzle40"
    seed = 401122026 if is_sizzle else 901122026
    rng = np.random.default_rng(seed)
    total_samples = int(round(total_sec * SAMPLE_RATE))
    total_bars = int(math.ceil(total_sec / BAR_SEC)) + 1

    drums = np.zeros((total_samples, 2), dtype=np.float32)
    bass = np.zeros((total_samples, 2), dtype=np.float32)
    melodic = np.zeros((total_samples, 2), dtype=np.float32)
    fx = np.zeros((total_samples, 2), dtype=np.float32)

    kick = _make_kick_48k(SAMPLE_RATE, punch=1.18 if is_sizzle else 1.05)
    snare = _make_snare_48k(SAMPLE_RATE, rng)
    hat_c = _make_hat_48k(SAMPLE_RATE, rng, False)
    hat_o = _make_hat_48k(SAMPLE_RATE, rng, True)
    rim = _make_rim_48k(SAMPLE_RATE)
    boom = _make_boom_48k(SAMPLE_RATE, 1.35 if is_sizzle else 1.5)
    riser_1 = _make_riser_48k(SAMPLE_RATE, rng, BAR_SEC)
    riser_half = _make_riser_48k(SAMPLE_RATE, rng, BAR_SEC * 0.5)

    # D Dorian cinematic launch progressions
    prog_drive = [
        (38, [50, 57, 60, 64, 69], [74, 69, 65, 64, 74, 72, 69, 65]),
        (34, [46, 53, 57, 62, 69], [77, 74, 69, 65, 70, 74, 77, 74]),
        (36, [48, 55, 60, 64, 69], [76, 72, 67, 64, 72, 74, 79, 76]),
        (43, [50, 55, 59, 62, 67], [76, 74, 71, 67, 74, 76, 74, 71]),
    ]
    prog_soar = [
        (34, [46, 53, 57, 62, 69], [77, 74, 69, 65, 74, 77, 81, 77]),
        (36, [48, 55, 60, 64, 67], [79, 76, 72, 67, 74, 76, 79, 76]),
        (38, [50, 57, 60, 64, 69], [81, 77, 74, 69, 74, 77, 76, 74]),
        (41, [53, 57, 60, 64, 69], [79, 76, 72, 69, 74, 76, 74, 72]),
    ]
    prog_cliff = [
        (38, [50, 57, 62, 64], [69, 65, 64, 62, 69, 65, 64, 60]),
        (38, [50, 56, 62, 65], [69, 65, 62, 60, 68, 65, 62, 57]),
        (33, [45, 52, 57, 62, 64], [74, 69, 64, 62, 74, 69, 67, 64]),
        (33, [45, 52, 56, 62, 64], [74, 68, 64, 62, 74, 68, 64, 62]),
    ]

    motif_main = [74, 77, 81, 76]
    motif_cliff = [74, 77, 81, 80]
    sixteenth = BEAT_SEC / 4.0

    # Place sharp hit booms & risers locked to Astra's scene cuts!
    dedup_hits: list[float] = []
    for ht in sorted(hit_times):
        if ht < 0.0 or ht >= cut_sec - 0.5:
            continue
        if not dedup_hits or (ht - dedup_hits[-1]) >= (2.8 if is_sizzle else 4.0):
            dedup_hits.append(ht)

    for idx_h, ht in enumerate(dedup_hits):
        if ht < 0.15:
            mix_add(fx, 0.0, boom, gain=0.46 if is_sizzle else 0.34, sr=SAMPLE_RATE)
            continue
        r_sig = riser_half if (is_sizzle or (ht - (dedup_hits[idx_h - 1] if idx_h > 0 else 0.0)) < 4.5) else riser_1
        r_dur = r_sig.shape[0] / SAMPLE_RATE
        if ht - r_dur >= 0.0:
            mix_add(fx, ht - r_dur, r_sig, gain=0.26 if is_sizzle else 0.21, sr=SAMPLE_RATE)
        mix_add(fx, ht, boom, gain=0.40 if is_sizzle else 0.35, sr=SAMPLE_RATE)

    # Pre-muffle tension riser right into Open-Jaw transition
    if muffle_start_sec > BAR_SEC:
        mix_add(fx, muffle_start_sec - BAR_SEC, riser_1, gain=0.28, sr=SAMPLE_RATE)
        mix_add(fx, muffle_start_sec, boom, gain=0.44, sr=SAMPLE_RATE)

    kick_times: list[float] = []

    for bar in range(total_bars):
        bar_t = bar * BAR_SEC
        if bar_t >= cut_sec:
            break

        in_cliff = bar_t >= (muffle_start_sec - 0.15)
        in_swell = bool(swell_window and swell_window[0] <= bar_t < swell_window[1])
        is_intro = (not is_sizzle) and bar < 2
        # 6.3 Astra High Hero90 dramatic pauses:
        #   - 33.214..36.429s: strip drums into CRTV 1:1 Pre-Vis -> Final match cut!
        #   - 88.393..88.929s: suspend all rhythmic movement before Bar 41.5 razor cut!
        hero_previs_strip = (not is_sizzle) and (33.0 <= bar_t < 36.2)
        hero_precut_suspend = (not is_sizzle) and (bar_t >= (cut_sec - 0.60))
        # Sizzle40 precision breaks:
        #   - 35.357s+: strip kick into signal rupture & cold containment
        sizzle_precut_strip = is_sizzle and (bar_t >= 35.2)

        if in_cliff:
            prog = prog_cliff
            kick_on = (not is_sizzle) and (not hero_precut_suspend) and (bar_t < cut_sec - 0.7)
            snare_on = False
            bass_on = (not hero_precut_suspend) and (not (is_sizzle and bar_t >= 36.3))
            arp_on = (not is_sizzle) and (bar_t < (muffle_start_sec + 1.8))
            rim_on = (not is_sizzle) and (not hero_precut_suspend)
            pad_gain = 0.34 if not is_sizzle else 0.24
            pad_warmth = 0.54
            pad_width = 0.55 if is_sizzle else 0.85
            bass_bright = 0.48
        elif hero_previs_strip:
            prog = prog_drive
            kick_on = False
            snare_on = False
            bass_on = bar_t < 35.2
            arp_on = bar_t < 35.2
            rim_on = False
            pad_gain = 0.34
            pad_warmth = 0.68
            pad_width = 1.10
            bass_bright = 0.56
        elif in_swell:
            prog = prog_soar
            kick_on = True if is_sizzle else (bar_t < 58.5)
            snare_on = True if is_sizzle else (bar_t < 56.5)
            bass_on = True
            arp_on = True
            rim_on = True if is_sizzle else (bar_t < 58.5)
            pad_gain = 0.48
            pad_warmth = 0.92
            pad_width = 1.45
            bass_bright = 0.76
        elif is_intro:
            prog = prog_drive
            kick_on = bar >= 1
            snare_on = False
            bass_on = True
            arp_on = True
            rim_on = bar >= 1
            pad_gain = 0.30
            pad_warmth = 0.58
            pad_width = 0.75
            bass_bright = 0.56
        else:
            prog = prog_drive
            kick_on = not sizzle_precut_strip
            snare_on = (is_sizzle and not sizzle_precut_strip) or (bar >= 4)
            bass_on = True
            arp_on = True
            rim_on = not sizzle_precut_strip
            pad_gain = 0.38 if is_sizzle else 0.36
            pad_warmth = 0.80 if is_sizzle else 0.74
            pad_width = 1.28
            bass_bright = 0.82 if is_sizzle else 0.72

        chord_idx = (bar // (1 if is_sizzle else 2)) % len(prog)
        bass_root, chord_notes, arp_notes = prog[chord_idx]

        # Pads every 1 bar (sizzle) or 2 bars (hero90)
        pad_step = 1 if is_sizzle else 2
        if bar % pad_step == 0:
            pad_dur = BAR_SEC * pad_step + 0.14
            pad = _make_pad_48k(SAMPLE_RATE, chord_notes, pad_dur, warmth=pad_warmth, width=pad_width)
            mix_add(melodic, bar_t, pad, gain=pad_gain, sr=SAMPLE_RATE)

        # Signature bell motif on climax / swell / cliff accents
        if in_swell or (not is_intro and bar % (4 if is_sizzle else 6) == 2) or (in_cliff and bar_t < muffle_start_sec + 2.5):
            seq = motif_cliff if in_cliff else motif_main
            for idx_m, st in enumerate((0, 3, 6, 10)):
                bell = _make_bell_48k(SAMPLE_RATE, seq[idx_m], BEAT_SEC * 1.35)
                mix_add(
                    melodic,
                    bar_t + st * sixteenth,
                    bell,
                    pan=-0.24 if idx_m % 2 == 0 else 0.24,
                    gain=0.16 if in_swell else 0.13,
                    sr=SAMPLE_RATE,
                )

        for step in range(16):
            st_t = bar_t + step * sixteenth
            if st_t >= cut_sec:
                break
            # Sample-accurate percussion gates matching 6.3 Astra High cues:
            #   - Hero90: 35.357..36.429s full rhythmic suspension before CRTV final render arrival
            #   - Sizzle40: 16.875..17.143s final 8th-note percussion gate before film-gate-strike
            if (not is_sizzle) and (35.34 <= st_t < 36.41):
                continue
            if is_sizzle and (16.86 <= st_t < 17.13):
                continue
            if (not is_sizzle) and st_t >= 88.38:
                continue
            if is_sizzle and st_t >= 36.40:
                continue

            if kick_on and step in (0, 4, 8, 12):
                # Punchy extra syncopated kick pickup in sizzle!
                g = 0.64 if is_sizzle else (0.58 if not is_intro else 0.44)
                mix_add(drums, st_t, kick, pan=0.0, gain=g, sr=SAMPLE_RATE)
                kick_times.append(st_t)
            elif is_sizzle and kick_on and not in_cliff and step == 14 and bar % 2 == 1:
                mix_add(drums, st_t, kick, pan=0.0, gain=0.40, sr=SAMPLE_RATE)
                kick_times.append(st_t)

            if snare_on and step in (4, 12):
                g = 0.29 if is_sizzle else 0.23
                mix_add(drums, st_t, snare, pan=0.05 if step == 4 else -0.05, gain=g, sr=SAMPLE_RATE)

            # Crisp 16th kinetic hi-hat grid
            if step % 4 == 2:
                use_open = step == 10 and not is_intro and not in_cliff
                mix_add(drums, st_t, hat_o if use_open else hat_c, pan=0.18, gain=0.21 if is_sizzle else 0.17, sr=SAMPLE_RATE)
            elif step % 2 == 0:
                mix_add(drums, st_t, hat_c, pan=-0.15, gain=0.105 if is_sizzle else 0.088, sr=SAMPLE_RATE)
            else:
                mix_add(drums, st_t, hat_c, pan=0.09 if step % 4 == 1 else -0.09, gain=0.068 if is_sizzle else 0.052, sr=SAMPLE_RATE)

            if rim_on and step in (3, 11):
                mix_add(drums, st_t, rim, pan=-0.30 if step == 3 else 0.30, gain=0.13 if is_sizzle else 0.11, sr=SAMPLE_RATE)

            if bass_on:
                bass_steps = (0, 2, 3, 6, 8, 10, 11, 14) if (is_sizzle or in_swell) else (0, 3, 6, 8, 11, 14)
                if step in bass_steps:
                    note_midi = bass_root
                    if step == 14 and bar % 2 == 1:
                        note_midi = bass_root + (7 if in_cliff else 12)
                    elif step in (6, 10):
                        note_midi = bass_root + 7
                    bdur = sixteenth * (1.75 if step in (0, 8) else 1.15)
                    vel = 0.44 if step in (0, 8) else (0.26 if step in (2, 10) else 0.32)
                    mix_add(bass, st_t, _make_bass_48k(SAMPLE_RATE, note_midi, bdur, bass_bright), pan=0.0, gain=vel, sr=SAMPLE_RATE)

            if arp_on and step in (0, 3, 6, 10, 12):
                a_note = arp_notes[(step + bar) % len(arp_notes)]
                pluck = _make_pluck_48k(SAMPLE_RATE, a_note, sixteenth * 2.1, shimmer=1.22 if (is_sizzle or in_swell) else 1.0)
                mix_add(melodic, st_t, pluck, pan=-0.40 if step % 2 == 0 else 0.40, gain=0.16 if is_sizzle else 0.14, sr=SAMPLE_RATE)

    melodic_wet = _apply_ping_pong_48k(melodic, SAMPLE_RATE, BEAT_SEC, feedback=0.35, wet=0.30)

    # Tight musical kick sidechain
    sc_env = np.ones(total_samples, dtype=np.float32)
    duck_len = int(round(0.135 * SAMPLE_RATE))
    duck_curve = 1.0 - 0.32 * np.exp(-np.arange(duck_len, dtype=np.float32) / (0.042 * SAMPLE_RATE))
    for kt in kick_times:
        idx = int(round(kt * SAMPLE_RATE))
        end = min(total_samples, idx + duck_len)
        if end > idx:
            sc_env[idx:end] = np.minimum(sc_env[idx:end], duck_curve[: end - idx])

    mix = drums + fx + (bass * sc_env[:, None]) + (melodic_wet * sc_env[:, None])
    mix = apply_fade(mix, 0.012, 0.015, SAMPLE_RATE)

    # Apply Act 08 / Open-Jaw 440Hz lowpass muffle before cut_sec
    if 0.0 < muffle_start_sec < cut_sec:
        mix = apply_muffle_sweep(mix, muffle_start_sec, sweep_sec=0.35, sr=SAMPLE_RATE)

    # Hard cut dead to silence right on Open-Jaw downbeat (with 6ms de-click tail)
    cut_idx = int(round(cut_sec * SAMPLE_RATE))
    if 0 < cut_idx < total_samples:
        fade_n = min(int(0.006 * SAMPLE_RATE), cut_idx)
        mix[cut_idx - fade_n : cut_idx] *= np.linspace(1.0, 0.0, fade_n, dtype=np.float32)[:, None]
        mix[cut_idx:] = 0.0

    # Gentle bus glue + normalize to ~-18 LUFS equivalent bed peak
    mix = np.tanh(mix * 1.12)
    peak = float(np.max(np.abs(mix))) or 1.0
    mix = (mix / peak) * 0.72
    return mix.astype(np.float32)


# ---------------------------------------------------------------------------
# Voiceover Synthesis Helper (Hero90 / Sizzle40 / CURR Read-Aloud)
# ---------------------------------------------------------------------------

def _make_nerv_squelch_wav_48k(path: Path, dur_sec: float = 0.052, tail: bool = False) -> None:
    rng = np.random.default_rng(707 if tail else 505)
    n = int(round(dur_sec * SAMPLE_RATE))
    t = np.arange(n, dtype=np.float64) / SAMPLE_RATE
    noise = rng.standard_normal(n)
    bp = np.diff(noise, n=1, prepend=[0.0])
    bp = 0.55 * bp + 0.45 * np.roll(bp, 1)
    if tail:
        env = np.minimum(1.0, t / 0.004) * np.exp(-t / 0.018)
        tone = np.sin(2.0 * np.pi * (1780.0 - 520.0 * (t / dur_sec)) * t) * 0.22
    else:
        env = np.minimum(1.0, t / 0.003) * np.exp(-t / 0.015)
        tone = np.sin(2.0 * np.pi * (1420.0 + 760.0 * (t / dur_sec)) * t) * 0.30
    sig = np.tanh((bp * 0.22 + tone) * env * 1.4) * 0.28
    pcm16 = np.clip(sig * 32767.0, -32768.0, 32767.0).astype("<i2")
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        wf.writeframes(pcm16.tobytes())


def _parse_rate_pct(rate_str: str) -> int:
    m = re.search(r"([-+]?\d+)", rate_str or "+8%")
    return int(m.group(1)) if m else 8


def synthesize_broadcast_vo(
    text: str,
    lang: str,
    role: str,
    out_path: Path,
    tmp_dir: Path,
    rate_str: str | None = None,
    max_duration_sec: float | None = None,
) -> dict[str, Any]:
    """Synthesize a single broadcast VO MP3 with Red Queen (zh/en) or EVA NERV (ja) chain.

    Automatically tightens speech rate if max_duration_sec is exceeded (0 VO overlap guarantee!).
    """
    out_path.parent.mkdir(parents=True, exist_ok=True)
    is_sec = role == "security"

    if lang == "zh":
        voice = ZH_SECURITY_VOICE if is_sec else ZH_NARRATOR_VOICE
        default_rate = "+8%" if is_sec else "+10%"
        pitch = "-3Hz" if is_sec else "-2Hz"
    elif lang == "ja":
        voice = JA_SECURITY_VOICE if is_sec else JA_NARRATOR_VOICE
        default_rate = "+12%" if is_sec else "+15%"
        pitch = "-2Hz" if is_sec else "-1Hz"
    else:
        voice = EN_SECURITY_VOICE if is_sec else EN_NARRATOR_VOICE
        default_rate = "+10%" if is_sec else "+8%"
        pitch = "-3Hz" if is_sec else "-2Hz"

    rate_pct = _parse_rate_pct(rate_str or default_rate)
    sq_in = tmp_dir / "nerv_sq_in_48k.wav"
    sq_out = tmp_dir / "nerv_sq_out_48k.wav"
    if lang == "ja" and is_sec and not sq_in.exists():
        _make_nerv_squelch_wav_48k(sq_in, 0.048, False)
        _make_nerv_squelch_wav_48k(sq_out, 0.058, True)

    best_meta: dict[str, Any] = {}
    for attempt in range(4):
        cur_rate = f"{rate_pct:+d}%"
        raw_path = tmp_dir / f"{lang}_{out_path.stem}_a{attempt}.raw.mp3"
        run_edge_tts_with_retry(
            [
                EDGE_TTS,
                "--voice",
                voice,
                f"--rate={cur_rate}",
                f"--pitch={pitch}",
                "--text",
                text,
                "--write-media",
                str(raw_path),
            ]
        )

        # Strip tiny leading/trailing edge-tts silence for razor-crisp promo cueing
        trim_af = "silenceremove=start_periods=1:start_duration=0.02:start_threshold=-46dB:detection=peak,areverse,silenceremove=start_periods=1:start_duration=0.02:start_threshold=-46dB:detection=peak,areverse"

        if lang == "zh":
            if is_sec:
                af = (
                    f"{trim_af},highpass=f=420,lowpass=f=3100,"
                    "equalizer=f=1700:t=q:w=1.6:g=4.2,"
                    "acompressor=threshold=-19dB:ratio=4.8:attack=4:release=50:makeup=2.0,"
                    "aecho=0.90:0.94:10:0.13,loudnorm=I=-16:TP=-1.5:LRA=5"
                )
            else:
                af = f"{trim_af},{RED_QUEEN_NARRATOR_AF}"
            run_cmd([FFMPEG, "-y", "-v", "error", "-i", str(raw_path), "-af", af, "-ar", str(SAMPLE_RATE), "-ac", "1", "-c:a", "libmp3lame", "-b:a", "96k", str(out_path)])
        elif lang == "en":
            if is_sec:
                af = (
                    f"{trim_af},highpass=f=380,lowpass=f=3200,"
                    "equalizer=f=1550:t=q:w=1.8:g=4.2,"
                    "acompressor=threshold=-18dB:ratio=4.5:attack=4:release=55:makeup=2,"
                    "loudnorm=I=-16:TP=-1.5:LRA=6"
                )
            else:
                af = f"{trim_af},{RED_QUEEN_NARRATOR_AF}"
            run_cmd([FFMPEG, "-y", "-v", "error", "-i", str(raw_path), "-af", af, "-ar", str(SAMPLE_RATE), "-ac", "1", "-c:a", "libmp3lame", "-b:a", "96k", str(out_path)])
        else:
            if is_sec:
                mid_wav = tmp_dir / f"{lang}_{out_path.stem}_a{attempt}.pa.wav"
                af = (
                    f"{trim_af},highpass=f=420,lowpass=f=3100,"
                    "equalizer=f=1750:t=q:w=1.6:g=4.4,"
                    "acompressor=threshold=-19dB:ratio=5.0:attack=4:release=50:makeup=2.2,"
                    "loudnorm=I=-16:TP=-1.5:LRA=5"
                )
                run_cmd([FFMPEG, "-y", "-v", "error", "-i", str(raw_path), "-af", af, "-ar", str(SAMPLE_RATE), "-ac", "1", str(mid_wav)])
                run_cmd(
                    [
                        FFMPEG,
                        "-y",
                        "-v",
                        "error",
                        "-i",
                        str(sq_in),
                        "-i",
                        str(mid_wav),
                        "-i",
                        str(sq_out),
                        "-filter_complex",
                        "[0:a][1:a][2:a]concat=n=3:v=0:a=1,loudnorm=I=-16:TP=-1.5:LRA=5[out]",
                        "-map",
                        "[out]",
                        "-ar",
                        str(SAMPLE_RATE),
                        "-ac",
                        "1",
                        "-c:a",
                        "libmp3lame",
                        "-b:a",
                        "96k",
                        str(out_path),
                    ]
                )
            else:
                af = (
                    f"{trim_af},highpass=f=145,"
                    "equalizer=f=240:t=q:w=1.2:g=-1.5,"
                    "equalizer=f=3300:t=q:w=1.4:g=2.4,"
                    "acompressor=threshold=-20dB:ratio=3.5:attack=6:release=80:makeup=1.5,"
                    "loudnorm=I=-16:TP=-1.5:LRA=6"
                )
                run_cmd([FFMPEG, "-y", "-v", "error", "-i", str(raw_path), "-af", af, "-ar", str(SAMPLE_RATE), "-ac", "1", "-c:a", "libmp3lame", "-b:a", "96k", str(out_path)])

        best_meta = probe_audio_file(out_path)
        best_meta["rate"] = cur_rate
        best_meta["voice"] = voice
        best_meta["text"] = text
        if max_duration_sec is None or best_meta["durationSec"] <= max_duration_sec:
            break
        # Compute needed rate bump cleanly
        ratio = best_meta["durationSec"] / max(0.4, max_duration_sec)
        bump = max(4, int(math.ceil((ratio - 1.0) * 105)))
        next_rate = min(32, rate_pct + bump)
        if next_rate == rate_pct:
            # Final safety atempo trim so zero-overlap invariant is mathematically guaranteed
            tempo = min(1.22, best_meta["durationSec"] / max(0.35, max_duration_sec - 0.04))
            fixed_path = tmp_dir / f"{lang}_{out_path.stem}_fit.mp3"
            run_cmd(
                [
                    FFMPEG,
                    "-y",
                    "-v",
                    "error",
                    "-i",
                    str(out_path),
                    "-af",
                    f"atempo={tempo:.4f},loudnorm=I=-16:TP=-1.5:LRA=6",
                    "-ar",
                    str(SAMPLE_RATE),
                    "-ac",
                    "1",
                    "-c:a",
                    "libmp3lame",
                    "-b:a",
                    "96k",
                    str(fixed_path),
                ]
            )
            fixed_path.replace(out_path)
            best_meta = probe_audio_file(out_path)
            best_meta["rate"] = f"{cur_rate}*{tempo:.2f}x"
            best_meta["voice"] = voice
            best_meta["text"] = text
            break
        rate_pct = next_rate
    return best_meta


def ensure_curr_read_aloud_clip(cache_path: Path, tmp_dir: Path) -> Path | None:
    """Synthesize a crisp 3.5s authentic classroom read-aloud excerpt from Ancient Sumerian U1."""
    if cache_path.exists() and cache_path.stat().st_size > 4096:
        return cache_path
    if not CURR_COURSE_JSON.exists():
        return None
    try:
        course = json.loads(CURR_COURSE_JSON.read_text(encoding="utf-8"))
        actions = course["nodes"][0]["lessons"][0]["classroom"]["scenes"][0].get("actions", [])
        speech = next((a.get("text", "") for a in actions if a.get("type") == "speech" and a.get("text")), "")
        if not speech:
            return None
        # Take the natural opening sentence (~3.5s) so it fits cleanly inside the 3.8s `curr-read-aloud` window
        first_part = speech[:48]
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        raw = tmp_dir / "curr_read_aloud.raw.mp3"
        run_edge_tts_with_retry(
            [
                EDGE_TTS,
                "--voice",
                CURR_LECTURER_VOICE,
                "--rate=+6%",
                "--pitch=+0Hz",
                "--text",
                first_part,
                "--write-media",
                str(raw),
            ]
        )
        run_cmd(
            [
                FFMPEG,
                "-y",
                "-v",
                "error",
                "-i",
                str(raw),
                "-af",
                "highpass=f=110,lowpass=f=7200,acompressor=threshold=-20dB:ratio=3:attack=8:release=80,loudnorm=I=-17:TP=-1.5:LRA=6",
                "-t",
                "3.75",
                "-ar",
                str(SAMPLE_RATE),
                "-ac",
                "1",
                "-c:a",
                "libmp3lame",
                "-b:a",
                "96k",
                str(cache_path),
            ]
        )
        return cache_path
    except Exception as exc:
        print(f"[WARN] Could not synthesize CURR read-aloud clip: {exc}")
        return None


# ---------------------------------------------------------------------------
# Full Walkthrough Timeline Loader & Offline Broadcast Mixer (354.643s)
# ---------------------------------------------------------------------------

def load_full_script_timeline() -> dict[str, Any]:
    """Load exact TOUR_ACTS & TOUR_TOTAL_SEC directly from src/tour/script.ts via node --import tsx."""
    js = (
        "import { TOUR_ACTS, TOUR_TOTAL_SEC } from './src/tour/script.ts';"
        "console.log(JSON.stringify({ TOUR_TOTAL_SEC, TOUR_ACTS }));"
    )
    res = run_cmd(["node", "--import", "tsx", "-e", js], cwd=ROOT)
    return json.loads(res.stdout)


def extract_full_sfx_and_media_events(acts: list[dict[str, Any]]) -> tuple[list[tuple[float, str, float | None, float]], list[tuple[float, float, float, float, float]], list[dict[str, Any]], float | None, float | None]:
    """Extract deterministic SFX events, explicit media duck windows, embedded media splices, muffle time, and open-jaw cut time."""
    sfx_events: list[tuple[float, str, float | None, float]] = []
    media_ducks: list[tuple[float, float, float, float, float]] = []
    embedded_media: list[dict[str, Any]] = []
    muffle_at: float | None = None
    open_jaw_cut_at: float | None = None

    pending_duck: tuple[float, float, float] | None = None

    for act in acts:
        base = float(act["startSec"])
        for cue in act.get("cues", []):
            t = base + float(cue["atSec"])
            action = cue["action"]
            atype = action.get("type")

            if atype == "sfx":
                kind = action.get("kind", "click")
                if kind == "open-jaw-cut":
                    open_jaw_cut_at = t
                sfx_events.append((t, kind, None, 0.92 if kind == "open-jaw-cut" else 0.72))
            elif atype == "audio-muffle" and action.get("muffled"):
                muffle_at = t
            elif atype == "audio-duck":
                g = action.get("gain")
                fade_s = max(0.04, float(action.get("fadeMs", 240)) / 1000.0)
                if g is not None and float(g) < 0.78:
                    pending_duck = (t, float(g), fade_s)
                elif pending_duck is not None:
                    d_start, d_gain, d_atk = pending_duck
                    media_ducks.append((d_start, t, d_gain, d_atk, fade_s))
                    pending_duck = None
            elif atype in ("navigate", "navigate-showcase", "click", "click-tour", "click-button", "spotlight", "replay"):
                if action.get("sfx"):
                    sfx_events.append((t, str(action["sfx"]), None, 0.62))
            elif atype == "click-tab":
                sfx_events.append((t, "click", None, 0.52))
            elif atype == "archive-transit":
                dwell = float(action.get("fieldDwellMs", 1100)) / 1000.0
                sfx_events.append((t + 0.25, "shutter", None, 0.56))
                sfx_events.append((t + dwell + 0.65, "transit", 0.78, 0.72))
            elif atype == "orbit-3d":
                dur = float(action.get("durationMs", 1800)) / 1000.0
                sfx_events.append((t, "orbit", min(1.8, dur * 0.75), 0.70))
            elif atype == "select-shot":
                sfx_events.append((t, "shutter", None, 0.55))
            elif atype == "operate-character":
                sfx_events.append((t + 0.2, "click", None, 0.45))
                sfx_events.append((t + 1.4, "orbit", 0.9, 0.45))
            elif atype == "inspect-vault":
                sfx_events.append((t, "click", None, 0.52))
            elif atype == "login-type":
                dur = float(action.get("durationMs", 900)) / 1000.0
                steps = max(4, min(10, int(dur / 0.11)))
                for i in range(steps):
                    sfx_events.append((t + (i + 0.5) * (dur / steps), "key", None, 0.36))
            elif atype == "login-submit":
                sfx_events.append((t, "enter", None, 0.68))
            elif atype == "simulate-chat-turn":
                tdur = float(action.get("typeDurationMs", 1800)) / 1000.0
                steps = max(5, min(14, int(tdur / 0.16)))
                for i in range(steps):
                    sfx_events.append((t + 0.45 + i * (tdur / steps), "key", None, 0.30))
                enter_t = t + 0.50 + tdur
                sfx_events.append((enter_t, "enter", None, 0.72))
                for k in range(4):
                    sfx_events.append((enter_t + 0.32 + k * 0.16, "click", None, 0.34))
            elif atype == "rsch-bus-animate":
                for k in range(6):
                    sfx_events.append((t + 0.4 + k * 0.95, "key", None, 0.28))
            elif atype == "rsch-board-pop":
                for k in range(5):
                    sfx_events.append((t + 0.25 + k * 0.42, "click", None, 0.36))
            elif atype == "curr-swarm-peek":
                sfx_events.append((t + 0.15, "transit", 0.65, 0.60))
                sfx_events.append((t + float(action.get("durationMs", 4600)) / 1000.0 - 0.35, "extract", None, 0.58))
            elif atype == "curr-skillmap-reveal":
                stagger = float(action.get("nodeStaggerMs", 280)) / 1000.0
                for k in range(5):
                    sfx_events.append((t + 0.35 + k * stagger, "click", None, 0.42))
                sfx_events.append((t + 0.35 + 5 * stagger + 0.45, "extract", None, 0.55))
            elif atype == "curr-read-aloud":
                dur = float(action.get("durationMs", 3800)) / 1000.0
                sfx_events.append((t, "click", None, 0.45))
                embedded_media.append({"kind": "curr-read-aloud", "startSec": t + 0.12, "durationSec": max(1.0, dur - 0.2)})
            elif atype == "curr-companion-demo":
                wb_d = float(action.get("whiteboardDrawMs", 2600)) / 1000.0
                wb_h = float(action.get("whiteboardHoldMs", 2000)) / 1000.0
                an_h = float(action.get("anatomyHoldMs", 3600)) / 1000.0
                sfx_events.append((t + 0.2, "extract", None, 0.52))
                sfx_events.append((t + wb_d + wb_h + 0.3, "extract", None, 0.52))
                sfx_events.append((t + wb_d + wb_h + an_h + 0.4, "extract", None, 0.52))
            elif atype == "curr-exam-unseal":
                sfx_events.append((t + 0.2, "shutter", None, 0.56))
                sfx_events.append((t + 1.05, "tear", None, 0.80))
                sfx_events.append((t + 4.4, "extract", None, 0.52))
            elif atype == "expl-whitebox-demo":
                t_sw = float(action.get("timeSweepMs", 3400)) / 1000.0
                sfx_events.append((t + 0.3, "extract", None, 0.55))
                sfx_events.append((t + 0.8, "orbit", 1.15, 0.55))
                sfx_events.append((t + t_sw + 1.2, "shutter", None, 0.54))
                sfx_events.append((t + t_sw + 1.6, "orbit", 1.05, 0.55))
            elif atype == "crtv-stage-mode":
                mode = action.get("mode")
                dur = float(action.get("playMs", 4500)) / 1000.0
                sfx_events.append((t, "shutter", None, 0.56))
                if mode == "final-cut" and not action.get("muted", False):
                    embedded_media.append({"kind": "shot8-final", "startSec": t + 0.08, "durationSec": dur})
            elif atype == "engr-arch-sweep":
                sfx_events.append((t + 0.4, "click", None, 0.40))
                sfx_events.append((t + 3.2, "extract", None, 0.50))
            elif atype == "engr-play-video":
                dur = float(action.get("playMs", 3600)) / 1000.0
                sfx_events.append((t, "shutter", None, 0.55))
                embedded_media.append({"kind": "engr-explainer", "startSec": t + 0.10, "durationSec": dur})
            elif atype == "engr-plan-demo":
                comp = float(action.get("composeMs", 3800)) / 1000.0
                sfx_events.append((t + 0.25, "click", None, 0.45))
                for i in range(6):
                    sfx_events.append((t + 0.8 + i * 0.32, "key", None, 0.28))
                sfx_events.append((t + comp, "enter", None, 0.65))
            elif atype == "engr-build-flow":
                sfx_events.append((t + 0.4, "shutter", None, 0.52))
                sfx_events.append((t + 2.8, "extract", None, 0.52))
            elif atype == "engr-verify-run":
                sfx_events.append((t + 0.4, "click", None, 0.48))
                sfx_events.append((t + 2.0, "extract", None, 0.54))
                sfx_events.append((t + 11.5, "resolve", None, 0.68))

    if pending_duck is not None:
        d_start, d_gain, d_atk = pending_duck
        media_ducks.append((d_start, d_start + 5.0, d_gain, d_atk, 0.25))

    return sfx_events, media_ducks, embedded_media, muffle_at, open_jaw_cut_at


def render_full_master(
    lang: str,
    timeline: dict[str, Any],
    sfx_lib: SfxLibrary,
    tmp_dir: Path,
    write_stems: bool = False,
) -> dict[str, Any]:
    total_sec = float(timeline["TOUR_TOTAL_SEC"])
    acts = timeline["TOUR_ACTS"]
    total_samples = int(round(total_sec * SAMPLE_RATE))

    sfx_events, media_ducks, embedded_media, muffle_at, cut_at = extract_full_sfx_and_media_events(acts)

    # 1. Decode BGM (112 BPM D Dorian)
    bgm_path = PUBLIC_TOUR_DIR / "bgm.mp3"
    bgm_raw = decode_audio_stereo(bgm_path, duration_sec=total_sec, sr=SAMPLE_RATE)
    bgm = np.zeros((total_samples, 2), dtype=np.float32)
    bgm[: min(total_samples, bgm_raw.shape[0])] = bgm_raw[: min(total_samples, bgm_raw.shape[0])]

    # Act 08 smooth 440Hz lowpass muffle
    if muffle_at is not None:
        bgm = apply_muffle_sweep(bgm, muffle_at, sweep_sec=0.35, sr=SAMPLE_RATE)

    # Hard cut BGM dead on Bar 165.0 open-jaw-cut downbeat (353.571s)
    if cut_at is not None:
        cut_idx = int(round(cut_at * SAMPLE_RATE))
        if 0 < cut_idx < total_samples:
            fn = min(int(0.006 * SAMPLE_RATE), cut_idx)
            bgm[cut_idx - fn : cut_idx] *= np.linspace(1.0, 0.0, fn, dtype=np.float32)[:, None]
            bgm[cut_idx:] = 0.0

    # 2. Place all 16 language VO clips + build VO ducking windows
    vo_bus = np.zeros((total_samples, 2), dtype=np.float32)
    vo_windows: list[tuple[float, float, float, float, float]] = []

    for act in acts:
        base = float(act["startSec"])
        for clip in act.get("voClips", []):
            url = clip["zhUrl"] if lang == "zh" else (clip["jaUrl"] if lang == "ja" else clip["url"])
            rel = url.lstrip("/")
            mp3_path = ROOT / "public" / rel
            if not mp3_path.exists():
                raise FileNotFoundError(f"Missing VO MP3 for full-{lang}: {mp3_path}")
            vo_sig = decode_audio_stereo(mp3_path, sr=SAMPLE_RATE)
            t_start = base + float(clip["atSec"])
            dur_s = vo_sig.shape[0] / SAMPLE_RATE
            mix_add(vo_bus, t_start, apply_fade(vo_sig, 0.008, 0.018, SAMPLE_RATE), gain=1.08, sr=SAMPLE_RATE)
            vo_windows.append((t_start, t_start + dur_s, 0.36, 0.16, 0.34))

    # 3. Splice real embedded clip audio (Shot 8 Final Cut, ENGR Explainer, CURR Read-Aloud)
    media_bus = np.zeros((total_samples, 2), dtype=np.float32)
    curr_clip = ensure_curr_read_aloud_clip(OUT_AUDIO_DIR / "cache" / "curr-read-aloud.mp3", tmp_dir)

    for ev in embedded_media:
        kind = ev["kind"]
        t_start = float(ev["startSec"])
        dur_s = float(ev["durationSec"])
        if kind == "shot8-final" and SHOT8_FINAL_MP4.exists():
            seg = decode_audio_stereo(SHOT8_FINAL_MP4, start_sec=0.0, duration_sec=dur_s, sr=SAMPLE_RATE)
            if seg.shape[0] > 0:
                # Shot 8 film audio is quiet ambient (-32 dB RMS); gentle lift + subtle duck under vo-05b
                seg = apply_fade(seg, 0.05, 0.16, SAMPLE_RATE) * 2.1
                # Subtle duck during overlap with vo-05b, swell in clean tail
                seg_env = build_ducking_envelope(
                    seg.shape[0],
                    [(max(0.0, vs - t_start), max(0.0, ve - t_start), 0.42, 0.12, 0.25) for vs, ve, _, _, _ in vo_windows if ve > t_start and vs < t_start + dur_s],
                    base_gain=1.0,
                    sr=SAMPLE_RATE,
                )
                mix_add(media_bus, t_start, seg * seg_env[:, None], gain=0.85, sr=SAMPLE_RATE)
        elif kind == "engr-explainer" and ENGR_EXPLAINER_MP4.exists():
            seg = decode_audio_stereo(ENGR_EXPLAINER_MP4, start_sec=0.0, duration_sec=dur_s, sr=SAMPLE_RATE)
            if seg.shape[0] > 0:
                seg = apply_fade(seg, 0.03, 0.18, SAMPLE_RATE)
                mix_add(media_bus, t_start, seg, gain=0.92, sr=SAMPLE_RATE)
        elif kind == "curr-read-aloud" and curr_clip and curr_clip.exists():
            seg = decode_audio_stereo(curr_clip, start_sec=0.0, duration_sec=dur_s, sr=SAMPLE_RATE)
            if seg.shape[0] > 0:
                seg = apply_fade(seg, 0.02, 0.18, SAMPLE_RATE)
                mix_add(media_bus, t_start, seg, gain=0.88, sr=SAMPLE_RATE)

    # 4. Synthesize exact cue-synced procedural SFX bus
    sfx_bus = np.zeros((total_samples, 2), dtype=np.float32)
    for t_s, kind, dur_opt, g in sfx_events:
        sig = sfx_lib.get(kind, dur_opt)
        mix_add(sfx_bus, t_s, sig, gain=g * 0.68, sr=SAMPLE_RATE)

    # 5. Apply composable BGM ducking envelope & sum broadcast mix
    duck_env = build_ducking_envelope(total_samples, vo_windows + media_ducks, base_gain=0.78, sr=SAMPLE_RATE)
    bgm_ducked = bgm * duck_env[:, None]

    # Balance: BGM bed sits sleekly under crystal-clear Red Queen / EVA NERV narration
    full_mix = (bgm_ducked * 0.62) + vo_bus + media_bus + sfx_bus
    out_path = OUT_AUDIO_DIR / f"full-{lang}.m4a"
    info = master_to_m4a(full_mix, out_path, exact_dur_sec=total_sec, tmp_dir=tmp_dir)

    if write_stems:
        stem_path = OUT_AUDIO_DIR / "stems" / f"full-{lang}-nobgm.m4a"
        master_to_m4a(vo_bus + media_bus + sfx_bus, stem_path, exact_dur_sec=total_sec, tmp_dir=tmp_dir)
        info["noBgmStem"] = str(stem_path)

    print(
        f"[MASTER] full-{lang}.m4a | dur={info['durationSec']:.3f}s | "
        f"LUFS={info['integratedLufs']:.2f} | TP={info['truePeakDbtp']:.2f} dBTP | "
        f"{info['bytes'] / 1024:.1f} KB"
    )
    return info


# ---------------------------------------------------------------------------
# Promo Blueprint Normalizer & Renderer (Hero90 90.000s + Sizzle40 40.000s)
# ---------------------------------------------------------------------------

def _pick(obj: dict[str, Any], *keys: str, default: Any = None) -> Any:
    for k in keys:
        if k in obj and obj[k] is not None:
            return obj[k]
    return default


def normalize_promo_tier(blueprint: dict[str, Any], tier: str) -> dict[str, Any]:
    """Flexibly parse hero90 / sizzle40 structure from tooling/tour/astra-promo-blueprint.json."""
    node = _pick(blueprint, tier, "tiers", default=None)
    if isinstance(node, dict) and tier in node:
        node = node[tier]
    if not isinstance(node, dict):
        raise KeyError(f"Blueprint missing tier '{tier}'")

    default_dur = 90.0 if tier == "hero90" else 40.0
    total_sec = float(_pick(node, "durationSec", "totalSec", "duration", default=default_dur))
    scenes = list(_pick(node, "scenes", "shots", default=[]))

    # Gather VO clips either from tier-level voClips/voiceovers OR embedded inside scenes[]
    vo_list: list[dict[str, Any]] = []
    raw_vos = _pick(node, "voClips", "voiceovers", "vo", "narration", default=None)
    if isinstance(raw_vos, list) and raw_vos:
        for idx, item in enumerate(raw_vos):
            cid = str(_pick(item, "id", "clipId", default=f"{tier}-vo-{idx+1:02d}"))
            at_s = float(_pick(item, "atSec", "startSec", "start", default=0.0))
            end_s = _pick(item, "endSec", "end", default=None)
            max_dur_s = _pick(item, "maxDurationSec", default=None)
            role = str(_pick(item, "role", "voice", default="narrator")).lower()
            if role not in ("narrator", "security"):
                role = "security" if any(w in role for w in ("sec", "pa", "sys", "open")) else "narrator"

            def _get_lang_text(lk: str) -> tuple[str, str | None]:
                v = item.get(lk)
                if isinstance(v, dict):
                    return str(_pick(v, "text", "line", "copy", default="")).strip(), v.get("rate")
                if isinstance(v, str):
                    return v.strip(), item.get("rate")
                alt = _pick(item, f"text{lk.capitalize()}", f"vo{lk.capitalize()}", f"{lk}Text", default="")
                return str(alt or "").strip(), item.get("rate")

            zh_t, zh_r = _get_lang_text("zh")
            en_t, en_r = _get_lang_text("en")
            ja_t, ja_r = _get_lang_text("ja")
            if zh_t or en_t or ja_t:
                vo_list.append(
                    {
                        "id": cid,
                        "atSec": at_s,
                        "endSec": float(end_s) if end_s is not None else None,
                        "maxDurationSec": float(max_dur_s) if max_dur_s is not None else None,
                        "role": role,
                        "zh": {"text": zh_t, "rate": zh_r},
                        "en": {"text": en_t, "rate": en_r},
                        "ja": {"text": ja_t, "rate": ja_r},
                    }
                )
    elif isinstance(raw_vos, dict):
        # Language-keyed dict: { zh: [...], en: [...], ja: [...] }
        zh_arr = raw_vos.get("zh", [])
        en_arr = raw_vos.get("en", [])
        ja_arr = raw_vos.get("ja", [])
        n_v = max(len(zh_arr), len(en_arr), len(ja_arr))
        for idx in range(n_v):
            z = zh_arr[idx] if idx < len(zh_arr) else {}
            e = en_arr[idx] if idx < len(en_arr) else {}
            j = ja_arr[idx] if idx < len(ja_arr) else {}
            ref = z or e or j
            cid = str(_pick(ref, "id", "clipId", default=f"{tier}-vo-{idx+1:02d}"))
            at_s = float(_pick(ref, "atSec", "startSec", "start", default=0.0))
            end_s = _pick(ref, "endSec", "end", default=None)
            role = str(_pick(ref, "role", "voice", default="narrator")).lower()
            role = "security" if any(w in role for w in ("sec", "pa", "sys", "open")) else "narrator"
            vo_list.append(
                {
                    "id": cid,
                    "atSec": at_s,
                    "endSec": float(end_s) if end_s is not None else None,
                    "role": role,
                    "zh": {"text": str(_pick(z, "text", "line", default="")).strip(), "rate": z.get("rate")},
                    "en": {"text": str(_pick(e, "text", "line", default="")).strip(), "rate": e.get("rate")},
                    "ja": {"text": str(_pick(j, "text", "line", default="")).strip(), "rate": j.get("rate")},
                }
            )
    else:
        # Fallback: extract per-scene VO fields
        for idx, sc in enumerate(scenes):
            vo_obj = sc.get("vo") if isinstance(sc.get("vo"), dict) else {}
            zh_t = str(_pick(vo_obj, "zh", default=_pick(sc, "voZh", "narrationZh", default="")) or "").strip()
            en_t = str(_pick(vo_obj, "en", default=_pick(sc, "voEn", "narrationEn", default="")) or "").strip()
            ja_t = str(_pick(vo_obj, "ja", default=_pick(sc, "voJa", "narrationJa", default="")) or "").strip()
            if zh_t or en_t or ja_t:
                at_s = float(_pick(vo_obj, "atSec", "startSec", default=float(sc.get("startSec", 0.0)) + 0.15))
                end_s = float(_pick(vo_obj, "endSec", default=float(sc.get("endSec", at_s + 4.0))))
                role = str(_pick(vo_obj, "role", default=sc.get("voice", "narrator"))).lower()
                if "open" in str(sc.get("id", "")).lower() or "jaw" in str(sc.get("id", "")).lower():
                    role = "security"
                role = "security" if any(w in role for w in ("sec", "pa", "sys")) else "narrator"
                vo_list.append(
                    {
                        "id": f"{tier}-vo-{idx+1:02d}",
                        "atSec": at_s,
                        "endSec": end_s,
                        "role": role,
                        "zh": {"text": zh_t, "rate": None},
                        "en": {"text": en_t, "rate": None},
                        "ja": {"text": ja_t, "rate": None},
                    }
                )

    vo_list.sort(key=lambda x: x["atSec"])

    # Gather SFX hits & structural markers from scenes
    sfx_hits: list[tuple[float, str, float | None, float]] = []
    hit_times: list[float] = []
    cut_sec: float | None = _pick(node, "openJawCutSec", "cutSec", default=None)
    if cut_sec is not None:
        cut_sec = float(cut_sec)
    muffle_sec: float | None = _pick(node, "muffleStartSec", "muffleSec", default=None)
    if muffle_sec is not None:
        muffle_sec = float(muffle_sec)
    swell_win: tuple[float, float] | None = None

    for sc in scenes:
        s0 = float(_pick(sc, "startSec", "start", default=0.0))
        s1 = float(_pick(sc, "endSec", "end", default=s0 + 4.0))
        sid = str(_pick(sc, "id", "label", "eyebrow", default="")).lower()
        cam = str(_pick(sc, "cameraMotion", "motion", default="")).lower()
        hit_times.append(s0)

        if any(w in sid for w in ("flight", "coastal")):
            swell_win = (s0, s1)

        if any(w in sid for w in ("open-jaw", "open_jaw", "openjaw", "cliff", "suspend", "ending", "outro")):
            if muffle_sec is None and ("cut" in sid or tier == "hero90"):
                muffle_sec = 84.643 if tier == "hero90" else s0

        for hit in _pick(sc, "sfxHits", "sfx", default=[]) or []:
            if isinstance(hit, str):
                ht = s0
                hk = hit
                hg = 0.74
                if "open-jaw" in hk.lower() or "jaw-cut" in hk.lower():
                    ht = max(s0, min(total_sec - 0.85, s1 - 0.85))
                    cut_sec = ht
                elif "riser" in hk.lower():
                    ht = max(0.0, s1 - 1.8)
                sfx_hits.append((ht, hk, None, hg))
            elif isinstance(hit, dict):
                hk = str(_pick(hit, "kind", "type", "sfx", "name", default="click"))
                # Support absolute atSec/timeSec OR scene-relative offsetSec
                if "atSec" in hit and hit["atSec"] is not None:
                    ht = float(hit["atSec"])
                    if ht < s0 and (s0 + ht) <= s1 + 0.5 and s0 > 0.5:
                        ht = s0 + ht
                elif "offsetSec" in hit and hit["offsetSec"] is not None:
                    ht = s0 + float(hit["offsetSec"])
                else:
                    ht = s0
                hd = float(hit["durationSec"]) if hit.get("durationSec") is not None else None
                if hit.get("gainDb") is not None:
                    # Map dB relative to 0 dBFS into clean linear bus multiplier
                    hg = min(1.05, max(0.10, (10.0 ** (float(hit["gainDb"]) / 20.0)) * 1.45))
                else:
                    hg = float(hit.get("gain", 0.76))
                if "glitch" in hk.lower() or "rupture" in hk.lower():
                    if muffle_sec is None or tier == "hero90":
                        muffle_sec = ht
                if "muffled-440hz" in hk.lower():
                    muffle_sec = ht
                    hd = max(0.5, (cut_sec or (total_sec - 1.0)) - ht)
                if any(w in hk.lower() for w in ("open-jaw", "jaw-cut", "tape-stop")):
                    cut_sec = ht
                sfx_hits.append((ht, hk, hd, hg))

    # Sensible beat-locked defaults for Open-Jaw cut & muffle if blueprint didn't spell out exact timestamps
    if cut_sec is None:
        cut_sec = round(total_sec - 1.0, 3)  # 89.0s for hero90, 39.0s for sizzle40
    if muffle_sec is None:
        muffle_sec = max(0.0, round(cut_sec - (7.5 if tier == "hero90" else 4.2), 3))
    if not any("open-jaw" in k.lower() for _, k, _, _ in sfx_hits):
        sfx_hits.append((cut_sec, "open-jaw-cut", None, 0.94))
    if not any(("glitch" in k.lower() or "rupture" in k.lower()) for _, k, _, _ in sfx_hits) and muffle_sec > 1.0:
        sfx_hits.append((max(0.0, muffle_sec - 0.38), "glitch", None, 0.72))

    # Clamp riser SFX durations so every riser peaks cleanly on the next hit/cut without spilling over
    sorted_hits = sorted(set(hit_times + [muffle_sec, cut_sec]))
    shaped_sfx: list[tuple[float, str, float | None, float]] = []
    for t_s, hk, hd, hg in sfx_hits:
        if "riser" in hk.lower() and hd is None:
            nxt = next((x for x in sorted_hits if x > t_s + 0.15), None)
            if nxt is not None:
                hd = max(0.35, min(2.4, nxt - t_s))
        shaped_sfx.append((t_s, hk, hd, hg))
    sfx_hits = shaped_sfx

    return {
        "tier": tier,
        "durationSec": total_sec,
        "scenes": scenes,
        "voClips": vo_list,
        "sfxHits": sfx_hits,
        "hitTimes": hit_times,
        "muffleStartSec": muffle_sec,
        "openJawCutSec": cut_sec,
        "swellWindow": swell_win,
    }


def render_promo_tier(
    blueprint: dict[str, Any],
    tier: str,
    langs: list[str],
    sfx_lib: SfxLibrary,
    tmp_dir: Path,
    write_stems: bool = False,
) -> dict[str, dict[str, Any]]:
    spec = normalize_promo_tier(blueprint, tier)
    total_sec = spec["durationSec"]
    total_samples = int(round(total_sec * SAMPLE_RATE))
    cut_sec = spec["openJawCutSec"]
    muffle_sec = spec["muffleStartSec"]

    print(
        f"\n[SCORE] Composing dedicated 48kHz 112 BPM {tier} score "
        f"(dur={total_sec:.3f}s, muffle={muffle_sec:.3f}s, open-jaw-cut={cut_sec:.3f}s)..."
    )
    score_buf = compose_promo_score(
        tier=tier,
        total_sec=total_sec,
        hit_times=spec["hitTimes"],
        muffle_start_sec=muffle_sec,
        cut_sec=cut_sec,
        swell_window=spec["swellWindow"],
    )
    score_dir = OUT_AUDIO_DIR / "scores"
    score_dir.mkdir(parents=True, exist_ok=True)
    write_wav_f32(score_dir / f"{tier}-score-48k.wav", score_buf, SAMPLE_RATE)

    # Pre-build SFX bus (shared across languages, sample-accurate)
    sfx_bus = np.zeros((total_samples, 2), dtype=np.float32)
    for t_s, kind, dur_opt, g in spec["sfxHits"]:
        if tier == "sizzle40" and "open-jaw" in kind.lower():
            # Sizzle40 spec: razor shear builds into 39.000s and HARD-MUTES at frame 2340 (39.000s) -> 60 frames digital silence!
            sig = sfx_lib.sfx_open_jaw_cut()
            shear_start = max(0.0, cut_sec - 0.36)
            mix_add(sfx_bus, shear_start, sig, gain=g * 0.90, sr=SAMPLE_RATE)
        else:
            sig = sfx_lib.get(kind, dur_opt)
            mix_add(sfx_bus, t_s, sig, gain=g * 0.74, sr=SAMPLE_RATE)

    if tier == "sizzle40":
        # Enforce 6.3 Astra High's exact 60-frame digital silence (39.000s..40.000s)
        c_idx = int(round(cut_sec * SAMPLE_RATE))
        if 0 < c_idx < total_samples:
            fn = min(int(0.004 * SAMPLE_RATE), c_idx)
            sfx_bus[c_idx - fn : c_idx] *= np.linspace(1.0, 0.0, fn, dtype=np.float32)[:, None]
            sfx_bus[c_idx:] = 0.0

    # Synthesize language-specific VO clips in parallel & check ZERO overlaps!
    clips_manifest: dict[str, Any] = {"tier": tier, "durationSec": total_sec, "openJawCutSec": cut_sec, "langs": {}}
    results: dict[str, dict[str, Any]] = {}

    for lang in langs:
        clip_dir = OUT_AUDIO_DIR / "clips" / tier / lang
        clip_dir.mkdir(parents=True, exist_ok=True)
        vo_entries = spec["voClips"]

        def _synth_idx(idx: int) -> tuple[int, dict[str, Any]]:
            v = vo_entries[idx]
            text = v[lang]["text"]
            rate = v[lang].get("rate")
            t_start = float(v["atSec"])
            # Compute tight ceiling respecting blueprint maxDurationSec & next VO clip (>= 0.14s breath!)
            next_start = float(vo_entries[idx + 1]["atSec"]) if idx + 1 < len(vo_entries) else (cut_sec - 0.12)
            explicit_end = v.get("endSec")
            ceiling_end = min(next_start - 0.14, float(explicit_end)) if explicit_end else (next_start - 0.14)
            ceiling_end = min(ceiling_end, cut_sec - 0.12)
            max_dur = max(0.50, ceiling_end - t_start)
            if v.get("maxDurationSec") is not None:
                max_dur = min(max_dur, float(v["maxDurationSec"]))
            out_mp3 = clip_dir / f"{v['id']}.mp3"
            meta = synthesize_broadcast_vo(
                text=text,
                lang=lang,
                role=v["role"],
                out_path=out_mp3,
                tmp_dir=tmp_dir,
                rate_str=rate,
                max_duration_sec=max_dur,
            )
            meta["id"] = v["id"]
            meta["atSec"] = round(t_start, 3)
            meta["endSec"] = round(t_start + meta["durationSec"], 3)
            meta["role"] = v["role"]
            return idx, meta

        lang_metas: list[dict[str, Any]] = [{}] * len(vo_entries)
        with ThreadPoolExecutor(max_workers=4) as pool:
            futs = [pool.submit(_synth_idx, i) for i in range(len(vo_entries)) if vo_entries[i][lang]["text"]]
            for fut in as_completed(futs):
                i, m = fut.result()
                lang_metas[i] = m
        lang_metas = [m for m in lang_metas if m]

        # Mix VO + verify 0 overlaps
        vo_bus = np.zeros((total_samples, 2), dtype=np.float32)
        vo_windows: list[tuple[float, float, float, float, float]] = []
        overlaps = 0
        for idx, m in enumerate(lang_metas):
            t_start = float(m["atSec"])
            vo_sig = decode_audio_stereo(Path(m["path"]), sr=SAMPLE_RATE)
            dur_s = vo_sig.shape[0] / SAMPLE_RATE
            if idx + 1 < len(lang_metas):
                nxt_start = float(lang_metas[idx + 1]["atSec"])
                if t_start + dur_s > nxt_start - 0.01:
                    overlaps += 1
                    # Hard-protect zero overlap by trimming trailing tail cleanly
                    keep_n = max(1, int(round((nxt_start - 0.04 - t_start) * SAMPLE_RATE)))
                    vo_sig = apply_fade(vo_sig[:keep_n], 0.006, 0.04, SAMPLE_RATE)
                    dur_s = vo_sig.shape[0] / SAMPLE_RATE
            mix_add(vo_bus, t_start, apply_fade(vo_sig, 0.006, 0.014, SAMPLE_RATE), gain=1.12, sr=SAMPLE_RATE)
            vo_windows.append((t_start, t_start + dur_s, 0.34 if tier == "sizzle40" else 0.36, 0.12, 0.26))

        clips_manifest["langs"][lang] = {"clips": lang_metas, "overlaps": overlaps}

        # Duck score smoothly around punchy promo narration & mix master
        duck_env = build_ducking_envelope(total_samples, vo_windows, base_gain=0.84, sr=SAMPLE_RATE)
        bgm_ducked = score_buf * duck_env[:, None]
        promo_mix = (bgm_ducked * 0.70) + vo_bus + sfx_bus
        if tier == "sizzle40":
            c_idx = int(round(cut_sec * SAMPLE_RATE))
            if 0 < c_idx < total_samples:
                fn = min(int(0.004 * SAMPLE_RATE), c_idx)
                promo_mix[c_idx - fn : c_idx] *= np.linspace(1.0, 0.0, fn, dtype=np.float32)[:, None]
                promo_mix[c_idx:] = 0.0

        out_path = OUT_AUDIO_DIR / f"{tier}-{lang}.m4a"
        info = master_to_m4a(promo_mix, out_path, exact_dur_sec=total_sec, tmp_dir=tmp_dir)
        info["voClipsCount"] = len(lang_metas)
        info["voOverlaps"] = overlaps

        if write_stems:
            stem_path = OUT_AUDIO_DIR / "stems" / f"{tier}-{lang}-nobgm.m4a"
            master_to_m4a(vo_bus + sfx_bus, stem_path, exact_dur_sec=total_sec, tmp_dir=tmp_dir)
            info["noBgmStem"] = str(stem_path)

        print(
            f"[MASTER] {tier}-{lang}.m4a | dur={info['durationSec']:.3f}s | "
            f"LUFS={info['integratedLufs']:.2f} | TP={info['truePeakDbtp']:.2f} dBTP | "
            f"VO={len(lang_metas)} clips (overlaps={overlaps}) | {info['bytes'] / 1024:.1f} KB"
        )
        results[lang] = info

    manifest_path = OUT_AUDIO_DIR / "clips" / tier / "manifest.json"
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(json.dumps(clips_manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return results


# ---------------------------------------------------------------------------
# CLI Entrypoint
# ---------------------------------------------------------------------------

def main() -> None:
    parser = argparse.ArgumentParser(description="Render ReinLab v7 48kHz -14 LUFS broadcast master soundtracks.")
    parser.add_argument("--tier", choices=["all", "full", "hero90", "sizzle40"], default="all")
    parser.add_argument("--lang", choices=["all", "zh", "en", "ja"], default="all")
    parser.add_argument("--blueprint", type=Path, default=DEFAULT_BLUEPRINT)
    parser.add_argument("--stems", action="store_true", help="Also export clean no-bgm (VO+SFX) stems")
    args = parser.parse_args()

    langs = ["zh", "en", "ja"] if args.lang == "all" else [args.lang]
    tiers = ["full", "hero90", "sizzle40"] if args.tier == "all" else [args.tier]

    OUT_AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    manifest_out = OUT_AUDIO_DIR / "master-manifest.json"
    prev_manifest = json.loads(manifest_out.read_text(encoding="utf-8")) if manifest_out.exists() else {"masters": {}}
    masters: dict[str, Any] = prev_manifest.get("masters", {})

    sfx_lib = SfxLibrary(SAMPLE_RATE)

    with tempfile.TemporaryDirectory(prefix="reinlab-master-audio-v7-") as tmp:
        tmp_dir = Path(tmp)

        if "full" in tiers:
            print("\n=== RENDERING FULL WALKTHROUGH MASTERS (354.643s @ 48kHz Stereo -14 LUFS) ===")
            timeline = load_full_script_timeline()
            for lang in langs:
                masters[f"full-{lang}"] = render_full_master(
                    lang=lang,
                    timeline=timeline,
                    sfx_lib=sfx_lib,
                    tmp_dir=tmp_dir,
                    write_stems=args.stems,
                )

        if "hero90" in tiers or "sizzle40" in tiers:
            if not args.blueprint.exists():
                raise FileNotFoundError(f"Blueprint not found: {args.blueprint}")
            blueprint = json.loads(args.blueprint.read_text(encoding="utf-8"))

            if "hero90" in tiers:
                print("\n=== RENDERING 90s HERO PROMO MASTERS (90.000s @ 48kHz Stereo -14 LUFS) ===")
                res_90 = render_promo_tier(blueprint, "hero90", langs, sfx_lib, tmp_dir, write_stems=args.stems)
                for lang, info in res_90.items():
                    masters[f"hero90-{lang}"] = info

            if "sizzle40" in tiers:
                print("\n=== RENDERING 40s SIZZLE TRAILER MASTERS (40.000s @ 48kHz Stereo -14 LUFS) ===")
                res_40 = render_promo_tier(blueprint, "sizzle40", langs, sfx_lib, tmp_dir, write_stems=args.stems)
                for lang, info in res_40.items():
                    masters[f"sizzle40-{lang}"] = info

    summary = {
        "version": 7,
        "sampleRate": SAMPLE_RATE,
        "bpm": BPM,
        "targetLufs": -14.0,
        "masters": masters,
    }
    manifest_out.write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    print("\n=== BROADCAST MASTER QA SUMMARY ===")
    for key in sorted(masters.keys()):
        m = masters[key]
        ok_lufs = -15.2 <= m.get("integratedLufs", -99) <= -12.8
        ok_tp = m.get("truePeakDbtp", 0.0) <= -0.3
        status = "PASS" if (ok_lufs and ok_tp) else "CHECK"
        print(
            f"  [{status}] {key:<12} | {m.get('durationSec', 0):7.3f}s | "
            f"{m.get('sampleRate', 0)}Hz {m.get('channels', 0)}ch | "
            f"{m.get('integratedLufs', 0):6.2f} LUFS | TP {m.get('truePeakDbtp', 0):5.2f} dBTP | "
            f"{m.get('bytes', 0) / (1024 * 1024):.2f} MB"
        )
    print(f"Manifest saved: {manifest_out}")


if __name__ == "__main__":
    main()
