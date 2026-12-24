#!/usr/bin/env python3
"""Build all audio assets for the ReinLab Cinematic Walkthrough.

Generates:
  - public/tour/vo-01.mp3 .. public/tour/vo-09.mp3  (Narrator, edge-tts en-GB-RyanNeural)
  - public/tour/vo-10a.mp3                          (Security alert, en-US-AriaNeural + telephony bandpass)
  - public/tour/vo-10b.mp3                          (Narrator finale, en-GB-RyanNeural)
  - public/tour/bgm.mp3                             (112 BPM Rhine-Lab precision electronic score, ~205.7s loopable)
  - public/tour/manifest.json                       (Measured ffprobe durations, levels, BPM, and act metadata)

Run with:
  /Users/guangjieyu/miniconda3/bin/python tooling/tour/build-audio.py
"""

from __future__ import annotations

import json
import math
import os
import subprocess
import tempfile
import wave
from pathlib import Path
import numpy as np

ROOT = Path(__file__).resolve().parents[2]
OUT_DIR = ROOT / "public" / "tour"
EDGE_TTS = "/Users/guangjieyu/miniconda3/bin/edge-tts"
FFMPEG = "/opt/homebrew/bin/ffmpeg"
FFPROBE = "/opt/homebrew/bin/ffprobe"

BPM = 112.0
BEAT_SEC = 60.0 / BPM
BAR_SEC = BEAT_SEC * 4.0
SAMPLE_RATE = 44100

NARRATOR_VOICE = "en-GB-RyanNeural"
SECURITY_VOICE = "en-US-AriaNeural"

VO_CLIPS = [
    {
        "id": "vo-01",
        "act": 1,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "-4%",
        "pitch": "-2Hz",
        "text": (
            "Welcome to ReinLab LLC. ReinLab is a personal AI research and creation operating system, "
            "where seven specialized workbenches share one archive, one memory, and one disciplined design language."
        ),
    },
    {
        "id": "vo-02",
        "act": 2,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "-4%",
        "pitch": "-2Hz",
        "text": (
            "Every workflow begins at the Möbius selector. Orbit across seven departments, "
            "step into the three-dimensional archive field, extract dossier X zero one three, "
            "and descend directly into live execution."
        ),
    },
    {
        "id": "vo-03",
        "act": 3,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "-4%",
        "pitch": "-2Hz",
        "text": (
            "Section one: Curriculum Studio. Self-directed mastery built on gated preparation pipelines "
            "and independent review. Patch only what fails, verify every source, "
            "then enter the classroom with unit-scoped memory."
        ),
    },
    {
        "id": "vo-04",
        "act": 4,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "-4%",
        "pitch": "-2Hz",
        "text": (
            "Section two: Research Workbench. Dissect foundational papers layer by layer, "
            "manipulate live attention geometry, verify reproducible baselines, "
            "and dispatch multi-agent swarms or autonomous experiment loops—every claim anchored to evidence."
        ),
    },
    {
        "id": "vo-05",
        "act": 5,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "-4%",
        "pitch": "-2Hz",
        "text": (
            "Section three: Engineering Studio. One dossier, one Git repository, four synchronized faces: "
            "Requirements, Development, Testing, and Ontology. Every issue, commit, test case, "
            "and architectural concept stays traceable."
        ),
    },
    {
        "id": "vo-06",
        "act": 6,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "-4%",
        "pitch": "-2Hz",
        "text": (
            "Section four: Creative Studio. Build a living canon first—entity graphs, timelines, "
            "and continuity audits—then draft manuscripts against world rules "
            "and hand scene beats straight into visual storyboards."
        ),
    },
    {
        "id": "vo-07",
        "act": 7,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "-4%",
        "pitch": "-2Hz",
        "text": (
            "Section five: Automation Studio. Turn plain-language routines and visual node graphs "
            "into reliable background operations, complete with live telemetry, self-healing diagnostics, "
            "and human approval before any write."
        ),
    },
    {
        "id": "vo-08",
        "act": 8,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "-4%",
        "pitch": "-2Hz",
        "text": (
            "Section six: Exploration Studio. Compute true solar azimuth across vector maps, "
            "preview shadows in studio models, replan schedules on location when weather shifts, "
            "and map every frame back for review."
        ),
    },
    {
        "id": "vo-09",
        "act": 9,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "-4%",
        "pitch": "-2Hz",
        "text": (
            "Section seven: Data Engineering Lab. Ask questions to branch visual data threads, "
            "inspect derived tables and charts, and govern every model, budget, "
            "and connector through one unified gateway."
        ),
    },
    {
        "id": "vo-10a",
        "act": 10,
        "role": "security",
        "voice": SECURITY_VOICE,
        "rate": "+8%",
        "pitch": "-4Hz",
        "text": (
            "Cross-checking authorization key. Warning: archive X zero zero zero is classified. "
            "Illicit access detected. Permission denied. Returning to public channel."
        ),
    },
    {
        "id": "vo-10b",
        "act": 10,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "-2%",
        "pitch": "-2Hz",
        "text": (
            "Precision without clutter. Add knowledge. Subtract limits. Welcome to ReinLab."
        ),
    },
]


def run(cmd: list[str]) -> str:
    res = subprocess.run(cmd, check=True, capture_output=True, text=True)
    return res.stdout


def probe_audio(path: Path) -> dict:
    out = run(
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
    info = json.loads(out)
    fmt = info.get("format", {})
    duration = float(fmt.get("duration", 0.0))
    size_bytes = int(fmt.get("size", path.stat().st_size))
    bitrate = int(fmt.get("bit_rate", 0))
    return {
        "durationSec": round(duration, 3),
        "bytes": size_bytes,
        "bitRate": bitrate,
    }


def build_voiceovers(tmp_dir: Path) -> dict[str, dict]:
    results: dict[str, dict] = {}
    for clip in VO_CLIPS:
        cid = clip["id"]
        raw_path = tmp_dir / f"{cid}.raw.mp3"
        out_path = OUT_DIR / f"{cid}.mp3"

        print(f"[VO] Synthesizing {cid} ({clip['voice']})...")
        run(
            [
                EDGE_TTS,
                "--voice",
                clip["voice"],
                f"--rate={clip['rate']}",
                f"--pitch={clip['pitch']}",
                "--text",
                clip["text"],
                "--write-media",
                str(raw_path),
            ]
        )

        if clip["role"] == "security":
            # Cold facility intercom bandpass + crisp compression + subtle metallic presence
            af = (
                "highpass=f=380,lowpass=f=3200,"
                "equalizer=f=1450:t=q:w=1.8:g=4.5,"
                "acompressor=threshold=-18dB:ratio=4.5:attack=4:release=55:makeup=2,"
                "loudnorm=I=-15:TP=-1.5:LRA=6"
            )
            bitrate = "48k"
        else:
            # Clean broadcast documentary polish: trim sub-rumble, gentle warmth & presence, broadcast loudnorm
            af = (
                "highpass=f=75,"
                "equalizer=f=220:t=q:w=1.2:g=1.2,"
                "equalizer=f=3200:t=q:w=1.4:g=1.5,"
                "acompressor=threshold=-19dB:ratio=2.5:attack=10:release=110,"
                "loudnorm=I=-15:TP=-1.5:LRA=8"
            )
            bitrate = "48k"

        run(
            [
                FFMPEG,
                "-y",
                "-i",
                str(raw_path),
                "-af",
                af,
                "-ar",
                "44100",
                "-ac",
                "1",
                "-c:a",
                "libmp3lame",
                "-b:a",
                bitrate,
                str(out_path),
            ]
        )

        meta = probe_audio(out_path)
        meta["id"] = cid
        meta["url"] = f"/tour/{cid}.mp3"
        meta["act"] = clip["act"]
        meta["role"] = clip["role"]
        meta["voice"] = clip["voice"]
        meta["text"] = clip["text"]
        results[cid] = meta
        print(f"     -> {out_path.name}: {meta['durationSec']:.3f}s ({meta['bytes'] / 1024:.1f} KB)")
    return results


# ---------------------------------------------------------------------------
# 112 BPM Rhine-Lab Precision Electronic Score Generator
# ---------------------------------------------------------------------------

def midi_to_hz(midi: float) -> float:
    return 440.0 * (2.0 ** ((midi - 69.0) / 12.0))


def add_stereo(buf: np.ndarray, start_idx: int, sig: np.ndarray, pan: float = 0.0, gain: float = 1.0) -> None:
    """Mix mono or stereo signal into stereo buffer buf[N, 2] with constant-power pan [-1..1]."""
    n = sig.shape[0]
    if start_idx >= buf.shape[0] or start_idx + n <= 0:
        return
    src_s = max(0, -start_idx)
    dst_s = max(0, start_idx)
    length = min(n - src_s, buf.shape[0] - dst_s)
    if length <= 0:
        return
    if sig.ndim == 1:
        angle = (pan + 1.0) * (math.pi * 0.25)
        gl = math.cos(angle) * gain
        gr = math.sin(angle) * gain
        chunk = sig[src_s : src_s + length]
        buf[dst_s : dst_s + length, 0] += chunk * gl
        buf[dst_s : dst_s + length, 1] += chunk * gr
    else:
        buf[dst_s : dst_s + length] += sig[src_s : src_s + length] * gain


def make_kick(sr: int) -> np.ndarray:
    dur = 0.28
    t = np.arange(int(sr * dur), dtype=np.float64) / sr
    # Smooth pitch sweep 138 Hz -> 46 Hz
    f_end = 46.0
    f_span = 92.0
    tau_f = 0.028
    phase = 2.0 * np.pi * (f_end * t + f_span * tau_f * (1.0 - np.exp(-t / tau_f)))
    body = np.sin(phase) * np.exp(-t / 0.105)
    # Soft click transient (filtered)
    click = np.sin(2.0 * np.pi * 1650.0 * t) * np.exp(-t / 0.0035) * 0.16
    env_in = np.minimum(1.0, t / 0.0015)
    sig = np.tanh((body + click) * 1.25) * env_in
    return sig.astype(np.float32)


def make_hat(sr: int, rng: np.random.Generator, open_hat: bool = False) -> np.ndarray:
    dur = 0.14 if open_hat else 0.042
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    noise = rng.standard_normal(n)
    # Simple 2nd-order highpass difference for crisp Swiss clockwork tick
    hp = np.diff(noise, n=2, prepend=[0.0, 0.0])
    # Add subtle metallic FM partials (clockwork precision)
    metal = (
        np.sin(2.0 * np.pi * 5420.0 * t) * 0.18
        + np.sin(2.0 * np.pi * 8190.0 * t) * 0.12
    )
    decay = 0.045 if open_hat else 0.011
    env = np.minimum(1.0, t / 0.0012) * np.exp(-t / decay)
    sig = (hp * 0.28 + metal) * env
    return sig.astype(np.float32)


def make_rim(sr: int) -> np.ndarray:
    dur = 0.075
    t = np.arange(int(sr * dur), dtype=np.float64) / sr
    sig = (
        np.sin(2.0 * np.pi * 920.0 * t) * np.exp(-t / 0.012)
        + np.sin(2.0 * np.pi * 1840.0 * t) * np.exp(-t / 0.007) * 0.45
        + np.sin(2.0 * np.pi * 410.0 * t) * np.exp(-t / 0.018) * 0.35
    )
    sig *= np.minimum(1.0, t / 0.0008)
    return sig.astype(np.float32)


def make_bass_note(sr: int, midi: float, dur: float, brightness: float = 0.55) -> np.ndarray:
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    f = midi_to_hz(midi)
    # Warm low-pass-like harmonic stack with dynamic filter envelope
    fenv = 0.35 + 0.65 * brightness * np.exp(-t / 0.14)
    w = 2.0 * np.pi * f * t
    sig = (
        1.00 * np.sin(w)
        + 0.42 * fenv * np.sin(2.0 * w)
        + 0.20 * (fenv ** 1.4) * np.sin(3.0 * w)
        + 0.09 * (fenv ** 1.8) * np.sin(4.0 * w)
    )
    att = np.minimum(1.0, t / 0.008)
    rel = np.minimum(1.0, np.maximum(0.0, (dur - t) / 0.035))
    decay = 0.45 + 0.55 * np.exp(-t / 0.19)
    sig = np.tanh(sig * 0.85) * att * rel * decay
    return sig.astype(np.float32)


def make_glass_pluck(sr: int, midi: float, dur: float) -> np.ndarray:
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    f = midi_to_hz(midi)
    # Crisp glassy FM Rhodes / telemetry bell pluck
    mod_idx = 0.9 * np.exp(-t / 0.065)
    carrier = np.sin(2.0 * np.pi * f * t + mod_idx * np.sin(2.0 * np.pi * (f * 2.0) * t))
    overtone = 0.16 * np.sin(2.0 * np.pi * (f * 3.0) * t) * np.exp(-t / 0.045)
    att = np.minimum(1.0, t / 0.003)
    env = np.exp(-t / 0.24) * np.minimum(1.0, np.maximum(0.0, (dur - t) / 0.02))
    return ((carrier + overtone) * att * env).astype(np.float32)


def make_pad_chord(sr: int, midis: list[float], dur: float, warmth: float = 0.6) -> np.ndarray:
    """Lush stereo chorus-detuned FM/Rhodes glass pad chord."""
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    out = np.zeros((n, 2), dtype=np.float64)
    # Slow breathing swell envelope
    att = np.minimum(1.0, t / min(0.85, dur * 0.25))
    rel = np.minimum(1.0, np.maximum(0.0, (dur - t) / min(0.95, dur * 0.28)))
    lfo = 1.0 + 0.08 * np.sin(2.0 * np.pi * 0.45 * t)
    env = (att ** 1.3) * (rel ** 1.4) * lfo

    for idx, m in enumerate(midis):
        f = midi_to_hz(m)
        # Subtle L/R stereo detune for silky width
        fl = f * 0.9986
        fr = f * 1.0014
        mod_l = 0.32 * warmth * np.exp(-t / 0.9) * np.sin(2.0 * np.pi * (fl * 2.0) * t)
        mod_r = 0.32 * warmth * np.exp(-t / 0.9) * np.sin(2.0 * np.pi * (fr * 2.0) * t)
        vl = np.sin(2.0 * np.pi * fl * t + mod_l) + 0.18 * warmth * np.sin(2.0 * np.pi * (fl * 2.0) * t)
        vr = np.sin(2.0 * np.pi * fr * t + mod_r) + 0.18 * warmth * np.sin(2.0 * np.pi * (fr * 2.0) * t)
        # Weight lower notes slightly warmer
        w = 0.95 if idx == 0 else (0.78 if idx < 3 else 0.58)
        out[:, 0] += vl * w
        out[:, 1] += vr * w

    out *= env[:, None] / max(1.0, len(midis) * 0.72)
    return out.astype(np.float32)


def apply_ping_pong_delay(sig: np.ndarray, sr: int, beat_sec: float, feedback: float = 0.34, wet: float = 0.32) -> np.ndarray:
    """Tempo-synced dotted-eighth (L) & quarter (R) stereo delay for spacious lab telemetry."""
    d_l = int(round(beat_sec * 0.75 * sr))
    d_r = int(round(beat_sec * 1.0 * sr))
    out = sig.copy().astype(np.float64)
    # 4 taps via vectorized slicing (ultra fast, no Python sample loop)
    tap_l = sig[:, 0].astype(np.float64)
    tap_r = sig[:, 1].astype(np.float64)
    g = wet
    for k in range(1, 5):
        off_l = d_l * k
        off_r = d_r * k
        if off_l < out.shape[0]:
            # Subtle high-frequency damping via 2-tap moving average
            src = tap_r if k % 2 == 1 else tap_l
            damped = 0.5 * src[:-1] + 0.5 * src[1:]
            damped = np.concatenate(([src[0]], damped))
            out[off_l:, 0] += damped[: out.shape[0] - off_l] * g
        if off_r < out.shape[0]:
            src = tap_l if k % 2 == 1 else tap_r
            damped = 0.5 * src[:-1] + 0.5 * src[1:]
            damped = np.concatenate(([src[0]], damped))
            out[off_r:, 1] += damped[: out.shape[0] - off_r] * g
        g *= feedback
    return out.astype(np.float32)


def build_bgm(tmp_dir: Path) -> dict:
    print("[BGM] Composing 112 BPM Rhine-Lab electronic score (96 bars = 205.71s)...")
    rng = np.random.default_rng(1122026)
    total_bars = 96
    total_sec = total_bars * BAR_SEC
    total_samples = int(round(total_sec * SAMPLE_RATE))

    drums_bus = np.zeros((total_samples, 2), dtype=np.float32)
    bass_bus = np.zeros((total_samples, 2), dtype=np.float32)
    melodic_bus = np.zeros((total_samples, 2), dtype=np.float32)

    kick = make_kick(SAMPLE_RATE)
    hat_c = make_hat(SAMPLE_RATE, rng, open_hat=False)
    hat_o = make_hat(SAMPLE_RATE, rng, open_hat=True)
    rim = make_rim(SAMPLE_RATE)

    # Chord progressions (D minor / D Dorian architectural palettes)
    # Each tuple: (bass_root_midi, chord_midis, arp_midis)
    prog_a = [
        (38, [50, 57, 60, 64, 65], [74, 69, 65, 64, 69, 72, 69, 65]),  # Dm9
        (34, [46, 53, 57, 62, 65], [74, 69, 65, 62, 69, 70, 69, 65]),  # Bbmaj7
        (36, [48, 55, 60, 62, 64], [72, 67, 64, 62, 67, 74, 72, 67]),  # C6/9
        (33, [45, 52, 55, 60, 64], [72, 67, 64, 60, 67, 71, 67, 64]),  # Am7
    ]
    prog_b = [
        (43, [50, 55, 58, 62, 65], [74, 70, 67, 65, 70, 74, 72, 69]),  # Gm9
        (38, [50, 57, 60, 64, 65], [76, 72, 69, 65, 72, 74, 69, 65]),  # Dm9
        (39, [51, 55, 58, 62, 67], [74, 70, 67, 62, 70, 74, 75, 70]),  # Ebmaj7
        (33, [45, 52, 57, 62, 64], [74, 69, 64, 62, 69, 73, 69, 64]),  # A7sus4->A
    ]
    prog_c = [
        (38, [50, 57, 60, 64, 69], [77, 74, 69, 65, 72, 74, 76, 72]),  # Dm9 high
        (41, [53, 57, 60, 64, 67], [76, 72, 69, 67, 72, 76, 74, 72]),  # Fmaj9
        (36, [48, 55, 58, 62, 64], [74, 70, 67, 64, 70, 72, 74, 67]),  # C9
        (43, [50, 55, 58, 62, 65], [74, 69, 65, 62, 69, 70, 67, 65]),  # Gm9
    ]
    prog_lock = [
        (38, [50, 57, 62, 64], [69, 65, 64, 62, 69, 65, 64, 60]),  # Dm(add9) tense pedal
        (38, [50, 56, 62, 65], [69, 65, 62, 60, 68, 65, 62, 57]),  # Dm(b5) tension
        (38, [50, 57, 60, 64], [72, 69, 65, 64, 69, 65, 64, 62]),  # Dm9
        (33, [45, 52, 57, 64], [69, 64, 62, 57, 64, 69, 67, 64]),  # A5/sus
    ]

    sixteenth = BEAT_SEC / 4.0

    # Pre-render 2-bar chord pads and bar-by-bar rhythm
    for bar in range(total_bars):
        bar_t = bar * BAR_SEC
        bar_idx = int(round(bar_t * SAMPLE_RATE))

        # Choose harmonic palette & section intensity
        if bar < 8:
            # Intro (Act 01): atmospheric boot, gentle clockwork
            section = "intro"
            prog = prog_a
            kick_on = bar >= 4
            bass_on = bar >= 4
            arp_on = False
            rim_on = False
            pad_gain = 0.28
            bass_bright = 0.35
        elif bar < 16:
            # Archive entry (Act 02): lock in groove
            section = "entry"
            prog = prog_a
            kick_on = True
            bass_on = True
            arp_on = bar >= 12
            rim_on = False
            pad_gain = 0.31
            bass_bright = 0.50
        elif bar < 40:
            # Workbenches Part I (Acts 03–05): crisp Rhine Lab laboratory flow
            section = "lab_a"
            prog = prog_a if (bar % 16) < 8 else prog_b
            kick_on = True
            bass_on = True
            arp_on = True
            rim_on = (bar % 8) >= 2
            pad_gain = 0.30
            bass_bright = 0.62
        elif bar < 64:
            # Workbenches Part II (Acts 06–08): warm melodic lift
            section = "lab_b"
            prog = prog_c if (bar % 16) < 8 else prog_b
            kick_on = True
            bass_on = True
            arp_on = True
            rim_on = True
            pad_gain = 0.33
            bass_bright = 0.68
        elif bar < 82:
            # Act 09 -> Act 10 Lockdown (137s..175.7s): tight hypnotic pulse (great under 440Hz lowpass!)
            section = "lock"
            prog = prog_lock if bar >= 72 else prog_a
            kick_on = True
            bass_on = True
            arp_on = bar < 74
            rim_on = bar < 74
            pad_gain = 0.29 if bar < 74 else 0.34
            bass_bright = 0.58 if bar < 74 else 0.45
        else:
            # Finale & clean loop tail (175.7s..205.7s): warm Dorian resolution
            section = "finale"
            prog = prog_a
            kick_on = bar < 90
            bass_on = bar < 92
            arp_on = bar < 90
            rim_on = False
            pad_gain = 0.35
            bass_bright = 0.42

        chord_idx = (bar // 2) % len(prog)
        bass_root, chord_notes, arp_notes = prog[chord_idx]

        # 2-bar lush pad chord triggered on even bars
        if bar % 2 == 0:
            pad_dur = BAR_SEC * 2.0 + 0.15
            warmth = 0.72 if section in ("lab_b", "finale") else 0.54
            pad = make_pad_chord(SAMPLE_RATE, chord_notes, pad_dur, warmth=warmth)
            add_stereo(melodic_bus, bar_idx, pad, gain=pad_gain)

        # 16th-note grid per bar
        for step in range(16):
            st_idx = int(round((bar_t + step * sixteenth) * SAMPLE_RATE))

            # Sub-kick (4-on-the-floor precision pulse, drop beat 4 on every 16th bar turnaround)
            if kick_on and step in (0, 4, 8, 12):
                if not (bar % 16 == 15 and step == 12):
                    g = 0.54 if section != "intro" else 0.38
                    add_stereo(drums_bus, st_idx, kick, pan=0.0, gain=g)

            # Swiss clockwork 16th hi-hats
            if section != "finale" or bar < 92:
                if step % 4 == 2:
                    # Crisp off-beat accent
                    g = 0.17 if section != "intro" else 0.10
                    add_stereo(drums_bus, st_idx, hat_o if (step == 10 and section in ("lab_a", "lab_b")) else hat_c, pan=0.14, gain=g)
                elif step % 2 == 0:
                    g = 0.085 if section != "intro" else 0.06
                    add_stereo(drums_bus, st_idx, hat_c, pan=-0.12, gain=g)
                else:
                    # Quiet 16th clockwork ghost ticks
                    g = 0.055 if section in ("lab_a", "lab_b") else 0.035
                    add_stereo(drums_bus, st_idx, hat_c, pan=0.06 if step % 4 == 1 else -0.06, gain=g)

            # Minimalist rim / telemetry tick
            if rim_on and step in (3, 11) and (bar % 2 == 1 or step == 11):
                add_stereo(drums_bus, st_idx, rim, pan=-0.28 if step == 3 else 0.28, gain=0.11)

            # Warm bass ostinato (syncopated minimal techno pulse)
            if bass_on:
                if step in (0, 3, 6, 8, 11, 14):
                    note_midi = bass_root
                    if step == 14 and bar % 2 == 1:
                        note_midi = bass_root + 12 if section != "lock" else bass_root + 7
                    elif step == 6 and section in ("lab_a", "lab_b"):
                        note_midi = bass_root + 7
                    dur = sixteenth * (1.85 if step in (0, 8) else 1.25)
                    vel = 0.38 if step in (0, 8) else 0.27
                    bn = make_bass_note(SAMPLE_RATE, note_midi, dur, brightness=bass_bright)
                    add_stereo(bass_bus, st_idx, bn, pan=0.0, gain=vel)

            # Glassy Rhine telemetry pluck arpeggio (spaced cleanly so VO has wide room)
            if arp_on and step in (0, 3, 6, 10, 12):
                a_note = arp_notes[(step + bar) % len(arp_notes)]
                pluck = make_glass_pluck(SAMPLE_RATE, a_note, sixteenth * 2.2)
                pan = -0.35 if (step % 2 == 0) else 0.35
                g = 0.14 if section == "lab_b" else 0.11
                add_stereo(melodic_bus, st_idx, pluck, pan=pan, gain=g)

    # Apply spacious tempo-synced stereo delay to melodic bus
    melodic_wet = apply_ping_pong_delay(melodic_bus, SAMPLE_RATE, BEAT_SEC, feedback=0.34, wet=0.30)

    # Gentle sidechain-style ducking on melodic & bass buses when kick hits (keeps sub clean & musical)
    sc_env = np.ones(total_samples, dtype=np.float32)
    duck_len = int(round(0.14 * SAMPLE_RATE))
    duck_curve = 1.0 - 0.26 * np.exp(-np.arange(duck_len, dtype=np.float32) / (0.045 * SAMPLE_RATE))
    for bar in range(4, 90):
        bar_t = bar * BAR_SEC
        for step in (0, 4, 8, 12):
            idx = int(round((bar_t + step * sixteenth) * SAMPLE_RATE))
            end = min(total_samples, idx + duck_len)
            if end > idx:
                sc_env[idx:end] = np.minimum(sc_env[idx:end], duck_curve[: end - idx])

    mix = drums_bus + (bass_bus * sc_env[:, None]) + (melodic_wet * sc_env[:, None])

    # Gentle loop crossfade fade-in (15ms) / fade-out (40ms) for zero-click looping
    fi = int(0.015 * SAMPLE_RATE)
    fo = int(0.040 * SAMPLE_RATE)
    mix[:fi] *= np.linspace(0.0, 1.0, fi, dtype=np.float32)[:, None]
    mix[-fo:] *= np.linspace(1.0, 0.0, fo, dtype=np.float32)[:, None]

    # Soft master limiting & normalize peak to -1.5 dBFS before ffmpeg loudnorm
    mix = np.tanh(mix * 1.05)
    peak = float(np.max(np.abs(mix))) or 1.0
    mix = (mix / peak) * 0.84

    wav_path = tmp_dir / "bgm.raw.wav"
    pcm16 = np.clip(mix * 32767.0, -32768.0, 32767.0).astype("<i2")
    with wave.open(str(wav_path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        wf.writeframes(pcm16.tobytes())

    out_path = OUT_DIR / "bgm.mp3"
    # Master with sub-rumble filter, gentle musical glue, and -18 LUFS normalization so VO sits on top
    af = (
        "highpass=f=28,"
        "equalizer=f=2400:t=q:w=1.0:g=-1.8,"
        "acompressor=threshold=-16dB:ratio=2.2:attack=15:release=140,"
        "loudnorm=I=-18:TP=-1.5:LRA=7"
    )
    run(
        [
            FFMPEG,
            "-y",
            "-i",
            str(wav_path),
            "-af",
            af,
            "-ar",
            "44100",
            "-ac",
            "2",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "96k",
            str(out_path),
        ]
    )

    meta = probe_audio(out_path)
    meta["url"] = "/tour/bgm.mp3"
    meta["bpm"] = BPM
    meta["bars"] = total_bars
    print(f"     -> {out_path.name}: {meta['durationSec']:.3f}s ({meta['bytes'] / 1024:.1f} KB)")
    return meta


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="reinlab-tour-audio-") as tmp:
        tmp_dir = Path(tmp)
        vo_meta = build_voiceovers(tmp_dir)
        bgm_meta = build_bgm(tmp_dir)

    total_bytes = bgm_meta["bytes"] + sum(v["bytes"] for v in vo_meta.values())
    manifest = {
        "version": 1,
        "bpm": BPM,
        "beatSec": round(BEAT_SEC, 6),
        "barSec": round(BAR_SEC, 6),
        "bgm": bgm_meta,
        "voiceovers": vo_meta,
        "totalBytes": total_bytes,
        "totalMB": round(total_bytes / (1024 * 1024), 3),
    }

    manifest_path = OUT_DIR / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"[DONE] Wrote {manifest_path.relative_to(ROOT)} (total audio footprint: {manifest['totalMB']:.2f} MB)")


if __name__ == "__main__":
    main()
