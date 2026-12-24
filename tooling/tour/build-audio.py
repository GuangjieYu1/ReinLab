#!/usr/bin/env python3
"""Build all audio assets for the ReinLab Cinematic Walkthrough v4 (Director's Cut).

Generates:
  - public/tour/vo-01.mp3                          (Act 01 ACCESS — Narrator, en-GB-RyanNeural)
  - public/tour/vo-02.mp3                          (Act 02 ARCHIVE — Narrator, en-GB-RyanNeural)
  - public/tour/vo-03a.mp3, public/tour/vo-03b.mp3 (Act 03 RSCH — Swarm Bus/Board/Synth -> Master Draft -> Evidence Vault)
  - public/tour/vo-04a.mp3, public/tour/vo-04b.mp3 (Act 04 CURR — Archive Transit, 6-Course Shelf, 01-04 Read-Aloud -> Companion/Exam/Hermes)
  - public/tour/vo-05a.mp3, vo-05b.mp3, vo-05c.mp3 (Act 05 CRTV — World/Script/3D/Shot 6 -> Shot 8 Pre-vis vs Final -> Curated Vault)
  - public/tour/vo-06a.mp3, public/tour/vo-06b.mp3 (Act 06 EXPL — Companion/3D Whitebox -> Field/Review/Live Rehearsal Swell)
  - public/tour/vo-07a.mp3, vo-07b.mp3, vo-07c.mp3 (Act 07 ENGR — Arch Map/Video -> CodeGraph/Iron Laws/Plan/Build -> Live Verify)
  - public/tour/vo-08a.mp3                         (Act 08 OPEN JAW — Narrator convergence hook)
  - public/tour/vo-08b.mp3                         (Act 08 OPEN JAW — System signal interruption, en-US-AriaNeural 380-3200Hz)
  - public/tour/bgm.mp3                            (112 BPM D Dorian Rhine-Lab Director's Cut score, 152 bars = ~325.7s)
  - public/tour/manifest.json                      (Measured ffprobe durations, levels, BPM, and act metadata)

Run with:
  /Users/guangjieyu/miniconda3/bin/python tooling/tour/build-audio.py
  /Users/guangjieyu/miniconda3/bin/python tooling/tour/build-audio.py --vo-only
  /Users/guangjieyu/miniconda3/bin/python tooling/tour/build-audio.py --bgm-only
"""

from __future__ import annotations

import argparse
import json
import math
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
        "rate": "+1%",
        "pitch": "-2Hz",
        "text": (
            "Welcome to ReinLab LLC. ReinLab is a personal AI research and creation operating system—"
            "where intelligence works inside specialized labs, "
            "bound by one archive and one disciplined craft."
        ),
    },
    {
        "id": "vo-02",
        "act": 2,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "+0%",
        "pitch": "-2Hz",
        "text": (
            "Every mission begins at the Möbius selector. Orbit across seven laboratories, "
            "lock onto Research, step into the three-dimensional archive field—"
            "extract dossier X zero one three, and drop straight into the swarm."
        ),
    },
    {
        "id": "vo-03a",
        "act": 3,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "+3%",
        "pitch": "-2Hz",
        "text": (
            "Laboratory one: Research. Don't ask one chatbot for a guess—"
            "hand a real policy question, youth gaming regulation, to a Lead AI with a hard budget ceiling. "
            "On the left, a six-role swarm deploys: researchers, Critic, and Verifier. "
            "Inside the Communication Bus, two hundred sixty-four messages debate, refute, and verify every claim—"
            "locking decisions on the Board and distilling verified findings under budget."
        ),
    },
    {
        "id": "vo-03b",
        "act": 3,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "+2%",
        "pitch": "-2Hz",
        "text": (
            "Now step into Master Deliverable. Refine the formal policy proposal with AI—"
            "click any inline citation to flash its provenance on the spot. "
            "Finally, open the Evidence Vault: every paragraph maps one-to-one to auditable sources."
        ),
    },
    {
        "id": "vo-04a",
        "act": 4,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "+4%",
        "pitch": "-2Hz",
        "text": (
            "Back to the 3D archive: pull Ancient Sumerian in Curriculum Studio. "
            "Clarify and master literally any subject. "
            "On the shelf, canonical degrees—Statistics, Macroeconomics, Molecular Biology—"
            "stand beside niche domains: Quant Trading, airline fares, and Ancient Sumerian. "
            "Type a goal in Contract to build a charter. "
            "In Library, three experts align top syllabi with open books, YouTube, and GitHub—plus Research Swarm dispatch. "
            "Chart the Skill Map, enter Deep Learning, and listen aloud."
        ),
    },
    {
        "id": "vo-04b",
        "act": 4,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "+3%",
        "pitch": "-2Hz",
        "text": (
            "Stuck on a passage? Ask your Companion Tutor to draw it. "
            "Live whiteboard strokes sketch the intuition, interactive anatomy machines test the grammar, "
            "and practice games drill real cuneiform. "
            "Flexible learning, strict verification: unseal the Exam Packet when ready, "
            "while Hermes continuously profiles how you learn."
        ),
    },
    {
        "id": "vo-05a",
        "act": 5,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "+3%",
        "pitch": "-2Hz",
        "text": (
            "Back through the archive to Creative Studio: a promotional film for the National Maritime Museum of China. "
            "End blind diffusion gacha—manage assets and build one-to-one 3D sets to slash video cost. "
            "Brief your companion in World, scout halls with a swarm, and lock beats in Script. "
            "On the 3D Storyboard, orbit real Blender architecture live. "
            "In Shot Six, preview Lin Xi, live-tune her heading, and re-preview on set."
        ),
    },
    {
        "id": "vo-05b",
        "act": 5,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "+2%",
        "pitch": "-2Hz",
        "text": (
            "Watch Shot Eight: first the 3D pre-vis video—"
            "now cut straight to the final rendered film. "
            "Exact one-to-one framing, zero lottery."
        ),
    },
    {
        "id": "vo-05c",
        "act": 5,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "+4%",
        "pitch": "-2Hz",
        "text": (
            "Inside the curated Creative Vault, decompose any clip into reusable craft—"
            "characters, scenes, camera moves, twenty-four-frame acting beats, "
            "and motions like Lin Xi's museum walk. "
            "One click sends them straight to Video Director: your character, your scene, their camera and performance."
        ),
    },
    {
        "id": "vo-06a",
        "act": 6,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "+1%",
        "pitch": "-2Hz",
        "text": (
            "Across the archive to Exploration Studio: a real winter coastal shoot in Dalian. "
            "Ask your Travel Companion to search Xiaohongshu for vantage points and wind-sheltered routes. "
            "In Spots, open the real 3D building whitebox: sweep the sun from morning brightness to golden hour and dusk, "
            "drop into camera view, and dial yaw and pitch to frame the coastline before you pack a lens."
        ),
    },
    {
        "id": "vo-06b",
        "act": 6,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "+0%",
        "pitch": "-2Hz",
        "text": (
            "Carry the offline kit on your phone to shoot and log notes on site. "
            "Back home, Review brings together your photographs, plan-versus-actual timeline, and illustrated travelogue. "
            "Finally, launch Live Rehearsal—and fly the entire shoreline before dawn."
        ),
    },
    {
        "id": "vo-07a",
        "act": 7,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "+4%",
        "pitch": "-2Hz",
        "text": (
            "Final archive transit: Engineering Platform, built for multi-repository production. "
            "Across twenty-six live repos, sweep the Architecture Map to light up call chains—"
            "and play the architecture explainer."
        ),
    },
    {
        "id": "vo-07b",
        "act": 7,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "+2%",
        "pitch": "-2Hz",
        "text": (
            "Drill into live AST dependencies in CodeGraph and nineteen system Iron Laws. "
            "In Plan, report a UI bug and attach a real screenshot—"
            "DSH Lead diagnoses Change zero thirteen, plans the fix, "
            "and drives task TSK two thirty-one cleanly through Build."
        ),
    },
    {
        "id": "vo-07c",
        "act": 7,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "+4%",
        "pitch": "-2Hz",
        "text": (
            "Now watch Verify. Write tests in plain natural language—"
            "ReinLab logs into the live admin console automatically, drives the real browser with spotlight telemetry, "
            "captures live traffic, and seals a green pass. "
            "Five labs, one operating system."
        ),
    },
    {
        "id": "vo-08a",
        "act": 8,
        "role": "narrator",
        "voice": NARRATOR_VOICE,
        "rate": "+0%",
        "pitch": "-2Hz",
        "text": (
            "Five laboratories online. Two more converging: Automation and Data."
        ),
    },
    {
        "id": "vo-08b",
        "act": 8,
        "role": "security",
        "voice": SECURITY_VOICE,
        "rate": "+10%",
        "pitch": "-4Hz",
        "text": (
            "Signal suspended. Sector zero six Automation, sector zero seven Data. Next chapter pending."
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


def build_voiceovers(
    tmp_dir: Path,
    only_ids: set[str] | None = None,
    prev_vo: dict[str, dict] | None = None,
) -> dict[str, dict]:
    expected_files = {f"{clip['id']}.mp3" for clip in VO_CLIPS}
    # Clean stale vo-*.mp3 files from previous versions without touching bgm.mp3 or showcase-ids.json
    for stale in OUT_DIR.glob("vo-*.mp3"):
        if stale.name not in expected_files:
            print(f"[VO] Removing stale clip {stale.name}")
            stale.unlink()

    results: dict[str, dict] = {}
    for clip in VO_CLIPS:
        cid = clip["id"]
        out_path = OUT_DIR / f"{cid}.mp3"
        if only_ids is not None and cid not in only_ids and out_path.exists():
            meta = dict((prev_vo or {}).get(cid) or probe_audio(out_path))
            meta["id"] = cid
            meta["url"] = f"/tour/{cid}.mp3"
            meta["act"] = clip["act"]
            meta["role"] = clip["role"]
            meta["voice"] = clip["voice"]
            meta["text"] = clip["text"]
            results[cid] = meta
            continue

        raw_path = tmp_dir / f"{cid}.raw.mp3"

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
            # Cold facility signal-interruption bandpass (380-3200Hz) + tight intercom compression
            af = (
                "highpass=f=380,lowpass=f=3200,"
                "equalizer=f=1500:t=q:w=1.8:g=4.5,"
                "acompressor=threshold=-18dB:ratio=4.5:attack=4:release=55:makeup=2,"
                "loudnorm=I=-15:TP=-1.5:LRA=6"
            )
            bitrate = "48k"
        else:
            # Warm, authoritative documentary promo broadcast polish
            af = (
                "highpass=f=75,"
                "equalizer=f=210:t=q:w=1.2:g=1.5,"
                "equalizer=f=3250:t=q:w=1.4:g=1.6,"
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
# 112 BPM Rhine-Lab Director's Cut Score Generator (154 bars = 330.000s)
#
# Beat-locked Act downbeats (exact integer bars @ 2.142857s/bar):
#   Act 01 ACCESS   : Bar   0 ..   7  (  0.000s –  15.000s,  7 bars = 15.000s)
#   Act 02 ARCHIVE  : Bar   7 ..  14  ( 15.000s –  30.000s,  7 bars = 15.000s)
#   Act 03 RSCH     : Bar  14 ..  36  ( 30.000s –  77.143s, 22 bars = 47.143s)
#   Act 04 CURR     : Bar  36 ..  64  ( 77.143s – 137.143s, 28 bars = 60.000s) [Bars 36-38: 3D Archive Transit]
#   Act 05 CRTV     : Bar  64 ..  93  (137.143s – 199.286s, 29 bars = 62.143s) [Bars 64-66: 3D Archive Transit]
#   Act 06 EXPL     : Bar  93 .. 116  (199.286s – 248.571s, 23 bars = 49.285s) [Bars 93-95: 3D Archive Transit]
#   Act 07 ENGR     : Bar 116 .. 143  (248.571s – 306.429s, 27 bars = 57.858s) [Bars 116-118: 3D Archive Transit]
#   Act 08 OPEN JAW : Bar 143 .. 150.5(306.429s – 322.500s,7.5 bars = 16.071s) [Bar 150.0 = open-jaw-cut]
#   Safety Tail     : Bar 150.5..154  (322.500s – 330.000s, >= TOUR_TOTAL_SEC + 7.5s)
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
    dur = 0.29
    t = np.arange(int(sr * dur), dtype=np.float64) / sr
    f_end = 44.0
    f_span = 101.0
    tau_f = 0.026
    phase = 2.0 * np.pi * (f_end * t + f_span * tau_f * (1.0 - np.exp(-t / tau_f)))
    body = np.sin(phase) * np.exp(-t / 0.11)
    click = np.sin(2.0 * np.pi * 1720.0 * t) * np.exp(-t / 0.0032) * 0.18
    env_in = np.minimum(1.0, t / 0.0014)
    sig = np.tanh((body + click) * 1.32) * env_in
    return sig.astype(np.float32)


def make_clap_snare(sr: int, rng: np.random.Generator) -> np.ndarray:
    dur = 0.145
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    noise = rng.standard_normal(n)
    bp = np.diff(noise, n=1, prepend=[0.0])
    bp = 0.65 * bp + 0.35 * np.roll(bp, 1)
    env = (
        np.exp(-t / 0.032)
        + 0.45 * np.exp(-np.maximum(0.0, t - 0.011) / 0.022) * (t >= 0.011)
    )
    body = np.sin(2.0 * np.pi * (215.0 * np.exp(-t / 0.04) + 135.0) * t) * np.exp(-t / 0.038) * 0.42
    sig = np.tanh((bp * 0.34 * env + body) * 1.15) * np.minimum(1.0, t / 0.001)
    return sig.astype(np.float32)


def make_hat(sr: int, rng: np.random.Generator, open_hat: bool = False) -> np.ndarray:
    dur = 0.16 if open_hat else 0.042
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    noise = rng.standard_normal(n)
    hp = np.diff(noise, n=2, prepend=[0.0, 0.0])
    metal = (
        np.sin(2.0 * np.pi * 5420.0 * t) * 0.17
        + np.sin(2.0 * np.pi * 8190.0 * t) * 0.11
    )
    decay = 0.052 if open_hat else 0.011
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


def make_impact_boom(sr: int) -> np.ndarray:
    dur = 1.45
    t = np.arange(int(sr * dur), dtype=np.float64) / sr
    f = 42.0 + 68.0 * np.exp(-t / 0.09)
    phase = 2.0 * np.pi * np.cumsum(f) / sr
    sub = np.sin(phase) * np.exp(-t / 0.48)
    fifth = np.sin(2.0 * np.pi * 110.0 * t) * np.exp(-t / 0.28) * 0.22
    att = np.minimum(1.0, t / 0.008)
    rel = np.minimum(1.0, np.maximum(0.0, (dur - t) / 0.12))
    return (np.tanh((sub + fifth) * 1.15) * att * rel).astype(np.float32)


def make_riser(sr: int, rng: np.random.Generator, dur: float) -> np.ndarray:
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    p = t / max(0.001, dur)
    noise_l = rng.standard_normal(n)
    noise_r = rng.standard_normal(n)
    hp_l = np.diff(noise_l, n=1, prepend=[0.0])
    hp_r = np.diff(noise_r, n=1, prepend=[0.0])
    env = (p ** 2.4) * np.minimum(1.0, np.maximum(0.0, (dur - t) / 0.04))
    f_glide = 146.83 * (2.0 ** (p * 1.0))  # D3 -> D4
    phase = 2.0 * np.pi * np.cumsum(f_glide) / sr
    tone = np.sin(phase) * 0.45 + np.sin(phase * 1.5) * 0.25
    out = np.zeros((n, 2), dtype=np.float64)
    out[:, 0] = (hp_l * 0.14 + tone * 0.55) * env
    out[:, 1] = (hp_r * 0.14 + tone * 0.55) * env
    return out.astype(np.float32)


def make_archive_shimmer(sr: int, dur: float) -> np.ndarray:
    """Spatial glass-chord transit shimmer for 3D ArchiveField jumps between laboratories."""
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    p = t / max(0.001, dur)
    env = np.sin(p * np.pi) ** 1.3
    # Open D-A-E-F# crystalline glide sweeping left -> right
    freqs = [293.66, 440.0, 659.25, 880.0]
    out = np.zeros((n, 2), dtype=np.float64)
    pan_l = np.cos(p * math.pi * 0.5)
    pan_r = np.sin(p * math.pi * 0.5)
    for idx, f in enumerate(freqs):
        w = 1.0 / (1.0 + idx * 0.35)
        sig = np.sin(2.0 * np.pi * f * (1.0 + 0.004 * np.sin(2.0 * np.pi * 2.2 * t)) * t)
        if idx % 2 == 0:
            out[:, 0] += sig * w * (0.35 + 0.65 * pan_l)
            out[:, 1] += sig * w * (0.35 + 0.65 * pan_r)
        else:
            out[:, 0] += sig * w * (0.35 + 0.65 * pan_r)
            out[:, 1] += sig * w * (0.35 + 0.65 * pan_l)
    out[:, 0] *= env * 0.24
    out[:, 1] *= env * 0.24
    return out.astype(np.float32)


def make_bass_note(sr: int, midi: float, dur: float, brightness: float = 0.58) -> np.ndarray:
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    f = midi_to_hz(midi)
    fenv = 0.34 + 0.66 * brightness * np.exp(-t / 0.13)
    w = 2.0 * np.pi * f * t
    sig = (
        1.00 * np.sin(w)
        + 0.44 * fenv * np.sin(2.0 * w)
        + 0.22 * (fenv ** 1.35) * np.sin(3.0 * w)
        + 0.10 * (fenv ** 1.75) * np.sin(4.0 * w)
    )
    att = np.minimum(1.0, t / 0.007)
    rel = np.minimum(1.0, np.maximum(0.0, (dur - t) / 0.032))
    decay = 0.48 + 0.52 * np.exp(-t / 0.18)
    sig = np.tanh(sig * 0.90) * att * rel * decay
    return sig.astype(np.float32)


def make_glass_pluck(sr: int, midi: float, dur: float, shimmer: float = 1.0) -> np.ndarray:
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    f = midi_to_hz(midi)
    mod_idx = 0.88 * shimmer * np.exp(-t / 0.065)
    carrier = np.sin(2.0 * np.pi * f * t + mod_idx * np.sin(2.0 * np.pi * (f * 2.0) * t))
    overtone = 0.16 * shimmer * np.sin(2.0 * np.pi * (f * 3.0) * t) * np.exp(-t / 0.048)
    att = np.minimum(1.0, t / 0.003)
    env = np.exp(-t / 0.25) * np.minimum(1.0, np.maximum(0.0, (dur - t) / 0.02))
    return ((carrier + overtone) * att * env).astype(np.float32)


def make_motif_bell(sr: int, midi: float, dur: float) -> np.ndarray:
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    f = midi_to_hz(midi)
    vib = 1.0 + 0.0018 * np.sin(2.0 * np.pi * 4.6 * t) * np.minimum(1.0, t / 0.22)
    phase = 2.0 * np.pi * np.cumsum(f * vib) / sr
    fm = 0.45 * np.exp(-t / 0.14) * np.sin(phase * 2.0)
    tone = np.sin(phase + fm) + 0.18 * np.sin(phase * 2.0) * np.exp(-t / 0.35)
    att = np.minimum(1.0, t / 0.012)
    rel = np.minimum(1.0, np.maximum(0.0, (dur - t) / 0.12))
    env = att * rel * np.exp(-t / 0.82)
    return (tone * env).astype(np.float32)


def make_pad_chord(sr: int, midis: list[float], dur: float, warmth: float = 0.65, width: float = 1.0) -> np.ndarray:
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    out = np.zeros((n, 2), dtype=np.float64)
    att = np.minimum(1.0, t / min(0.78, dur * 0.24))
    rel = np.minimum(1.0, np.maximum(0.0, (dur - t) / min(0.88, dur * 0.26)))
    lfo_l = 1.0 + 0.09 * np.sin(2.0 * np.pi * 0.38 * t)
    lfo_r = 1.0 + 0.09 * np.sin(2.0 * np.pi * 0.38 * t + 1.1)
    env_l = (att ** 1.25) * (rel ** 1.35) * lfo_l
    env_r = (att ** 1.25) * (rel ** 1.35) * lfo_r

    detune = 0.0016 * width
    for idx, m in enumerate(midis):
        f = midi_to_hz(m)
        fl = f * (1.0 - detune)
        fr = f * (1.0 + detune)
        mod_l = 0.34 * warmth * np.exp(-t / 1.1) * np.sin(2.0 * np.pi * (fl * 2.0) * t)
        mod_r = 0.34 * warmth * np.exp(-t / 1.1) * np.sin(2.0 * np.pi * (fr * 2.0) * t)
        vl = (
            np.sin(2.0 * np.pi * fl * t + mod_l)
            + 0.22 * warmth * np.sin(2.0 * np.pi * (fl * 2.0) * t)
            + 0.08 * warmth * np.sin(2.0 * np.pi * (fl * 3.0) * t)
        )
        vr = (
            np.sin(2.0 * np.pi * fr * t + mod_r)
            + 0.22 * warmth * np.sin(2.0 * np.pi * (fr * 2.0) * t)
            + 0.08 * warmth * np.sin(2.0 * np.pi * (fr * 3.0) * t)
        )
        w = 0.96 if idx == 0 else (0.78 if idx < 3 else 0.56)
        out[:, 0] += vl * w
        out[:, 1] += vr * w

    norm = max(1.0, len(midis) * 0.72)
    out[:, 0] *= env_l / norm
    out[:, 1] *= env_r / norm
    return out.astype(np.float32)


def make_sub_drone(sr: int, midi: float, dur: float) -> np.ndarray:
    n = int(sr * dur)
    t = np.arange(n, dtype=np.float64) / sr
    f = midi_to_hz(midi)
    pulse = 1.0 + 0.14 * np.sin(2.0 * np.pi * (BPM / 60.0 / 2.0) * t)
    sig = (np.sin(2.0 * np.pi * f * t) + 0.24 * np.sin(2.0 * np.pi * (f * 2.0) * t)) * pulse
    att = np.minimum(1.0, t / min(0.6, dur * 0.2))
    rel = np.minimum(1.0, np.maximum(0.0, (dur - t) / min(0.6, dur * 0.2)))
    return (sig * att * rel).astype(np.float32)


def apply_ping_pong_delay(sig: np.ndarray, sr: int, beat_sec: float, feedback: float = 0.35, wet: float = 0.32) -> np.ndarray:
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


# Beat-locked v4 Act boundary bars (keep synchronized with src/tour/script.ts)
ACT_BARS = {
    "access": (0, 7),      # 0.000s – 15.000s
    "archive": (7, 14),    # 15.000s – 30.000s
    "rsch": (14, 36),      # 30.000s – 77.143s
    "curr": (36, 64),      # 77.143s – 137.143s
    "crtv": (64, 93),      # 137.143s – 199.286s
    "expl": (93, 116),     # 199.286s – 248.571s
    "engr": (116, 143),    # 248.571s – 306.429s
    "open_jaw": (143, 150),# 306.429s – 321.429s (Bar 150.0 = open-jaw-cut, ends 150.5 = 322.500s)
}
TOTAL_BGM_BARS = 154  # 330.000s (>= TOUR_TOTAL_SEC + 7.5s)


def build_bgm(tmp_dir: Path) -> dict:
    total_bars = TOTAL_BGM_BARS
    total_sec = total_bars * BAR_SEC
    print(f"[BGM] Composing 112 BPM D Dorian Director's Cut score ({total_bars} bars = {total_sec:.2f}s)...")
    rng = np.random.default_rng(11220264)
    total_samples = int(round(total_sec * SAMPLE_RATE))

    drums_bus = np.zeros((total_samples, 2), dtype=np.float32)
    bass_bus = np.zeros((total_samples, 2), dtype=np.float32)
    melodic_bus = np.zeros((total_samples, 2), dtype=np.float32)
    fx_bus = np.zeros((total_samples, 2), dtype=np.float32)

    kick = make_kick(SAMPLE_RATE)
    snare = make_clap_snare(SAMPLE_RATE, rng)
    hat_c = make_hat(SAMPLE_RATE, rng, open_hat=False)
    hat_o = make_hat(SAMPLE_RATE, rng, open_hat=True)
    rim = make_rim(SAMPLE_RATE)
    boom = make_impact_boom(SAMPLE_RATE)
    riser_1bar = make_riser(SAMPLE_RATE, rng, BAR_SEC)
    riser_2bar = make_riser(SAMPLE_RATE, rng, BAR_SEC * 2.0)
    archive_shimmer = make_archive_shimmer(SAMPLE_RATE, BAR_SEC * 2.2)

    # D Dorian harmonic palettes sculpted for each Act's dramatic color
    prog_boot = [
        (38, [50, 57, 60, 64, 69], [74, 69, 65, 64, 69, 72, 69, 65]),
        (36, [48, 55, 60, 62, 67], [72, 67, 64, 62, 67, 74, 72, 67]),
        (34, [46, 53, 57, 62, 65], [74, 69, 65, 62, 69, 70, 69, 65]),
        (33, [45, 52, 57, 60, 64], [72, 67, 64, 60, 67, 71, 67, 64]),
    ]
    prog_rsch = [
        (38, [50, 57, 60, 64, 65], [74, 69, 65, 64, 69, 72, 69, 65]),
        (43, [50, 55, 59, 62, 65], [74, 71, 67, 65, 71, 74, 72, 69]),
        (36, [48, 55, 60, 62, 64], [72, 67, 64, 62, 67, 74, 72, 67]),
        (33, [45, 52, 55, 60, 64], [72, 67, 64, 60, 67, 71, 67, 64]),
    ]
    prog_curr = [
        (38, [50, 57, 60, 64, 69], [77, 74, 69, 65, 72, 74, 76, 72]),
        (41, [53, 57, 60, 64, 67], [76, 72, 69, 67, 72, 76, 74, 72]),
        (43, [50, 55, 59, 62, 67], [79, 74, 71, 67, 74, 76, 74, 71]),
        (36, [48, 55, 60, 64, 67], [76, 72, 67, 64, 72, 74, 72, 67]),
    ]
    prog_crtv = [
        (38, [50, 57, 60, 64, 69], [77, 74, 69, 64, 72, 74, 76, 72]),
        (34, [46, 53, 57, 62, 69], [77, 74, 69, 65, 70, 74, 77, 74]),
        (36, [48, 55, 60, 64, 69], [76, 72, 67, 64, 72, 74, 79, 76]),
        (43, [50, 55, 58, 62, 67], [74, 70, 67, 62, 70, 74, 76, 72]),
    ]
    prog_expl = [
        (34, [46, 53, 57, 62, 69], [74, 69, 65, 62, 69, 74, 77, 74]),
        (36, [48, 55, 60, 62, 67], [76, 72, 67, 64, 72, 74, 76, 72]),
        (38, [50, 57, 60, 64, 69], [77, 74, 69, 65, 74, 76, 74, 69]),
        (41, [53, 57, 60, 64, 67], [76, 72, 69, 65, 72, 76, 74, 72]),
    ]
    prog_engr = [
        (38, [50, 57, 60, 64, 65], [74, 69, 65, 64, 74, 72, 69, 65]),
        (43, [50, 55, 59, 62, 65], [76, 71, 67, 65, 74, 71, 67, 65]),
        (36, [48, 55, 60, 62, 64], [74, 72, 67, 64, 72, 74, 76, 72]),
        (33, [45, 52, 57, 62, 64], [74, 69, 64, 62, 72, 69, 67, 64]),
    ]
    prog_cliff = [
        (38, [50, 57, 62, 64], [69, 65, 64, 62, 69, 65, 64, 60]),
        (38, [50, 56, 62, 65], [69, 65, 62, 60, 68, 65, 62, 57]),
        (33, [45, 52, 57, 62, 64], [74, 69, 64, 62, 74, 69, 67, 64]),
        (33, [45, 52, 56, 62, 64], [74, 68, 64, 62, 74, 68, 64, 62]),
    ]

    motif_notes = [74, 77, 81, 76]
    motif_cliff = [74, 77, 81, 80]
    sixteenth = BEAT_SEC / 4.0

    # Deep opening drone (Bars 0-7) and Act 08 cliffhanger drone (Bars 142.5-154)
    add_stereo(bass_bus, 0, make_sub_drone(SAMPLE_RATE, 26, BAR_SEC * 7.0), pan=0.0, gain=0.22)
    cliff_start_idx = int(round(142.5 * BAR_SEC * SAMPLE_RATE))
    add_stereo(bass_bus, cliff_start_idx, make_sub_drone(SAMPLE_RATE, 26, BAR_SEC * 11.5), pan=0.0, gain=0.28)

    # Cinematic risers, impact booms & spatial 3D ArchiveField transit shimmers on exact Act downbeats
    transition_bars = [
        (14, False, False),   # Act 02 -> Act 03 RSCH
        (36, False, True),    # Act 03 -> Act 04 CURR (3D ArchiveField jump!)
        (64, True, True),     # Act 04 -> Act 05 CRTV (grand 2-bar riser + 3D ArchiveField jump!)
        (93, False, True),    # Act 05 -> Act 06 EXPL (3D ArchiveField jump!)
        (116, True, True),    # Act 06 -> Act 07 ENGR (2-bar drive riser + 3D ArchiveField jump!)
        (143, False, False),  # Act 07 -> Act 08 OPEN JAW (cliffhanger entry!)
    ]
    pre_transition_set = {tbar for tbar, _, _ in transition_bars}

    for tbar, long_rise, is_archive_jump in transition_bars:
        r_dur = 2 if long_rise else 1
        r_idx = int(round((tbar - r_dur) * BAR_SEC * SAMPLE_RATE))
        add_stereo(fx_bus, r_idx, riser_2bar if long_rise else riser_1bar, gain=0.22 if long_rise else 0.17)
        b_idx = int(round(tbar * BAR_SEC * SAMPLE_RATE))
        add_stereo(fx_bus, b_idx, boom, pan=0.0, gain=0.38 if tbar in (64, 116, 143) else 0.28)
        if is_archive_jump:
            # Spatial shimmer during the 2-bar 3D ArchiveField cassette extraction -> studio unfold downbeat (+2.5 bars)
            add_stereo(fx_bus, b_idx, archive_shimmer, gain=0.58)
            land_idx = int(round((tbar + 2.5) * BAR_SEC * SAMPLE_RATE))
            add_stereo(fx_bus, land_idx, boom, pan=0.0, gain=0.20)

    kick_bars_for_sidechain: list[int] = []

    for bar in range(total_bars):
        bar_t = bar * BAR_SEC
        bar_idx = int(round(bar_t * SAMPLE_RATE))

        # Section choreography matched to exact v4 8-Act Director's Cut timeline
        if bar < 7:
            section = "access"
            prog = prog_boot
            kick_on = bar >= 3
            snare_on = False
            bass_on = bar >= 3
            arp_on = False
            rim_on = False
            motif_on = False
            pad_gain = 0.29
            pad_warmth = 0.52
            pad_width = 0.85
            bass_bright = 0.36
        elif bar < 14:
            section = "archive"
            prog = prog_boot
            kick_on = True
            snare_on = False
            bass_on = True
            arp_on = bar >= 10
            rim_on = bar >= 12
            motif_on = False
            pad_gain = 0.31
            pad_warmth = 0.58
            pad_width = 0.95
            bass_bright = 0.52
        elif bar < 36:
            section = "rsch"
            prog = prog_rsch
            kick_on = True
            snare_on = bar >= 20   # Snaps in as 264-msg Communication Bus accelerates!
            bass_on = True
            arp_on = True
            rim_on = (bar % 4) >= 1
            motif_on = bar in (18, 28)
            pad_gain = 0.31
            pad_warmth = 0.62
            pad_width = 1.0
            bass_bright = 0.65 if bar >= 20 else 0.55
        elif bar < 64:
            section = "curr"
            prog = prog_curr
            in_transit = bar < 38
            kick_on = not in_transit  # Clean spatial breath across 3D ArchiveField transit!
            snare_on = bar >= 48
            bass_on = bar >= 37
            arp_on = True
            rim_on = bar >= 38
            motif_on = bar in (42, 56)
            pad_gain = 0.34
            pad_warmth = 0.72
            pad_width = 1.12
            bass_bright = 0.58
        elif bar < 93:
            section = "crtv"
            prog = prog_crtv
            in_transit = bar < 66
            kick_on = not in_transit
            snare_on = bar >= 72   # Builds into 3D Storyboard & Shot 8 Pre-vis / Final Film!
            bass_on = bar >= 65
            arp_on = True
            rim_on = bar >= 66
            motif_on = bar in (70, 79, 87)
            pad_gain = 0.38
            pad_warmth = 0.80
            pad_width = 1.25
            bass_bright = 0.72
        elif bar < 116:
            section = "expl"
            prog = prog_expl
            in_transit = bar < 95
            # Soaring coastal swell during 01 计划 ▶ 预演 flythrough (Bars 111..115)!
            is_coastal_swell = bar >= 111
            kick_on = not in_transit
            snare_on = bar >= 107
            bass_on = bar >= 94
            arp_on = True
            rim_on = bar >= 97
            motif_on = bar in (101, 111, 113)
            pad_gain = 0.44 if is_coastal_swell else 0.38
            pad_warmth = 0.86 if is_coastal_swell else 0.78
            pad_width = 1.35 if is_coastal_swell else 1.25
            bass_bright = 0.62 if is_coastal_swell else 0.56
        elif bar < 143:
            section = "engr"
            prog = prog_engr
            in_transit = bar < 118
            kick_on = not in_transit
            snare_on = bar >= 120
            bass_on = bar >= 117
            arp_on = True
            rim_on = bar >= 118
            motif_on = bar in (125, 136)
            pad_gain = 0.34
            pad_warmth = 0.68
            pad_width = 1.15
            bass_bright = 0.78
        elif bar < 150:
            section = "open_jaw"
            prog = prog_cliff
            kick_on = True
            snare_on = False
            bass_on = True
            arp_on = bar < 146  # Drops out when 440Hz muffle hits -> stark sub-pulse!
            rim_on = True
            motif_on = bar == 147
            pad_gain = 0.36
            pad_warmth = 0.56
            pad_width = 0.9
            bass_bright = 0.48
        else:
            section = "cliff_tail"
            prog = prog_cliff
            kick_on = False
            snare_on = False
            bass_on = False
            arp_on = False
            rim_on = bar < 153
            motif_on = False
            pad_gain = 0.24
            pad_warmth = 0.42
            pad_width = 0.8
            bass_bright = 0.35

        if kick_on:
            kick_bars_for_sidechain.append(bar)

        chord_idx = (bar // 2) % len(prog)
        bass_root, chord_notes, arp_notes = prog[chord_idx]

        # 2-bar lush cinematic pad chord triggered on even bars
        if bar % 2 == 0:
            pad_dur = BAR_SEC * 2.0 + 0.16
            pad = make_pad_chord(SAMPLE_RATE, chord_notes, pad_dur, warmth=pad_warmth, width=pad_width)
            add_stereo(melodic_bus, bar_idx, pad, gain=pad_gain)

        # Sparse signature ReinLab 4-note motif phrase
        if motif_on:
            seq = motif_cliff if section == "open_jaw" else motif_notes
            offsets = [0, 3, 6, 10]
            for idx_m, st in enumerate(offsets):
                m_idx = int(round((bar_t + st * sixteenth) * SAMPLE_RATE))
                bell = make_motif_bell(SAMPLE_RATE, seq[idx_m], BEAT_SEC * 1.45)
                add_stereo(melodic_bus, m_idx, bell, pan=-0.22 if idx_m % 2 == 0 else 0.22, gain=0.145)

        # 16th-note grid per bar
        for step in range(16):
            st_idx = int(round((bar_t + step * sixteenth) * SAMPLE_RATE))

            # Four-on-the-floor precision kick (clean breath before transitions)
            if kick_on and step in (0, 4, 8, 12):
                is_pre_transition = (bar + 1) in pre_transition_set
                if not (is_pre_transition and step == 12):
                    g = 0.58 if section in ("crtv", "engr") else (0.40 if section == "access" else 0.54)
                    add_stereo(drums_bus, st_idx, kick, pan=0.0, gain=g)

            # Crisp electronic backbeat snap on beats 2 & 4
            if snare_on and step in (4, 12):
                g = 0.24 if section in ("crtv", "engr") else 0.18
                add_stereo(drums_bus, st_idx, snare, pan=0.04 if step == 4 else -0.04, gain=g)

            # Swiss clockwork 16th hi-hats
            if section != "cliff_tail":
                if step % 4 == 2:
                    g = 0.19 if section in ("crtv", "engr", "expl") else (0.10 if section == "access" else 0.16)
                    use_open = (step == 10 and section in ("rsch", "curr", "crtv", "expl", "engr"))
                    add_stereo(drums_bus, st_idx, hat_o if use_open else hat_c, pan=0.16, gain=g)
                elif step % 2 == 0:
                    g = 0.088 if section != "access" else 0.058
                    add_stereo(drums_bus, st_idx, hat_c, pan=-0.14, gain=g)
                else:
                    g = 0.058 if section in ("rsch", "crtv", "engr") else 0.036
                    add_stereo(drums_bus, st_idx, hat_c, pan=0.08 if step % 4 == 1 else -0.08, gain=g)

            # Minimalist laboratory rim / telemetry tick
            if rim_on and step in (3, 11) and (bar % 2 == 1 or step == 11 or section == "open_jaw"):
                add_stereo(drums_bus, st_idx, rim, pan=-0.30 if step == 3 else 0.30, gain=0.115)

            # Propulsive syncopated D Dorian bass ostinato
            if bass_on:
                bass_steps = (0, 2, 3, 6, 8, 10, 11, 14) if section == "engr" else (0, 3, 6, 8, 11, 14)
                if step in bass_steps:
                    note_midi = bass_root
                    if step == 14 and bar % 2 == 1:
                        note_midi = bass_root + (7 if section == "open_jaw" else 12)
                    elif step in (6, 10) and section in ("rsch", "curr", "crtv", "engr"):
                        note_midi = bass_root + 7
                    dur = sixteenth * (1.85 if step in (0, 8) else 1.2)
                    vel = 0.40 if step in (0, 8) else (0.23 if step in (2, 10) else 0.29)
                    bn = make_bass_note(SAMPLE_RATE, note_midi, dur, brightness=bass_bright)
                    add_stereo(bass_bus, st_idx, bn, pan=0.0, gain=vel)

            # Glassy Rhine telemetry pluck arpeggio (clean center pocket for narrator)
            if arp_on and step in (0, 3, 6, 10, 12):
                a_note = arp_notes[(step + bar) % len(arp_notes)]
                shimmer = 1.15 if section in ("crtv", "expl", "engr") else 0.92
                pluck = make_glass_pluck(SAMPLE_RATE, a_note, sixteenth * 2.25, shimmer=shimmer)
                pan = -0.38 if (step % 2 == 0) else 0.38
                g = 0.145 if section in ("crtv", "expl", "engr") else 0.115
                add_stereo(melodic_bus, st_idx, pluck, pan=pan, gain=g)

    # Spacious tempo-synced stereo delay on melodic bus
    melodic_wet = apply_ping_pong_delay(melodic_bus, SAMPLE_RATE, BEAT_SEC, feedback=0.36, wet=0.32)

    # Musical sidechain ducking on bass & melodic buses when kick hits
    sc_env = np.ones(total_samples, dtype=np.float32)
    duck_len = int(round(0.145 * SAMPLE_RATE))
    duck_curve = 1.0 - 0.28 * np.exp(-np.arange(duck_len, dtype=np.float32) / (0.044 * SAMPLE_RATE))
    for bar in kick_bars_for_sidechain:
        bar_t = bar * BAR_SEC
        for step in (0, 4, 8, 12):
            idx = int(round((bar_t + step * sixteenth) * SAMPLE_RATE))
            end = min(total_samples, idx + duck_len)
            if end > idx:
                sc_env[idx:end] = np.minimum(sc_env[idx:end], duck_curve[: end - idx])

    mix = drums_bus + fx_bus + (bass_bus * sc_env[:, None]) + (melodic_wet * sc_env[:, None])

    # Crisp anti-click fade-in (15ms) and fade-out (60ms)
    fi = int(0.015 * SAMPLE_RATE)
    fo = int(0.060 * SAMPLE_RATE)
    mix[:fi] *= np.linspace(0.0, 1.0, fi, dtype=np.float32)[:, None]
    mix[-fo:] *= np.linspace(1.0, 0.0, fo, dtype=np.float32)[:, None]

    # Soft analog-style saturation & headroom normalize before ffmpeg mastering
    mix = np.tanh(mix * 1.08)
    peak = float(np.max(np.abs(mix))) or 1.0
    mix = (mix / peak) * 0.85

    wav_path = tmp_dir / "bgm.raw.wav"
    pcm16 = np.clip(mix * 32767.0, -32768.0, 32767.0).astype("<i2")
    with wave.open(str(wav_path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        wf.writeframes(pcm16.tobytes())

    out_path = OUT_DIR / "bgm.mp3"
    af = (
        "highpass=f=28,"
        "equalizer=f=2300:t=q:w=1.0:g=-2.4,"
        "acompressor=threshold=-16dB:ratio=2.3:attack=14:release=135,"
        "loudnorm=I=-18:TP=-1.5:LRA=8"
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
    parser = argparse.ArgumentParser(description="Build ReinLab Walkthrough v4 (Director's Cut) audio assets.")
    parser.add_argument("--vo-only", action="store_true", help="Rebuild only neural VO clips and update manifest.json")
    parser.add_argument("--bgm-only", action="store_true", help="Rebuild only bgm.mp3 and update manifest.json")
    parser.add_argument("--clips", type=str, default="", help="Comma-separated VO clip IDs to rebuild (implies --vo-only)")
    args = parser.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    manifest_path = OUT_DIR / "manifest.json"
    prev_manifest = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path.exists() else {}
    only_ids = {s.strip() for s in args.clips.split(",") if s.strip()} if args.clips else None

    with tempfile.TemporaryDirectory(prefix="reinlab-tour-audio-") as tmp:
        tmp_dir = Path(tmp)
        if args.bgm_only:
            vo_meta = prev_manifest.get("voiceovers", {})
            bgm_meta = build_bgm(tmp_dir)
        elif args.vo_only or only_ids is not None:
            vo_meta = build_voiceovers(tmp_dir, only_ids=only_ids, prev_vo=prev_manifest.get("voiceovers"))
            bgm_meta = prev_manifest.get("bgm") or probe_audio(OUT_DIR / "bgm.mp3")
        else:
            vo_meta = build_voiceovers(tmp_dir)
            bgm_meta = build_bgm(tmp_dir)

    total_bytes = bgm_meta["bytes"] + sum(v["bytes"] for v in vo_meta.values())
    manifest = {
        "version": 4,
        "bpm": BPM,
        "beatSec": round(BEAT_SEC, 6),
        "barSec": round(BAR_SEC, 6),
        "bgm": bgm_meta,
        "voiceovers": vo_meta,
        "totalBytes": total_bytes,
        "totalMB": round(total_bytes / (1024 * 1024), 3),
    }

    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"[DONE] Wrote {manifest_path.relative_to(ROOT)} (total audio footprint: {manifest['totalMB']:.2f} MB)")


if __name__ == "__main__":
    main()
