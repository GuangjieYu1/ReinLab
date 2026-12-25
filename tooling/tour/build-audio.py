#!/usr/bin/env python3
"""Build all audio assets for ReinLab Cinematic Walkthrough v5 (Dual-Language Female + 112 BPM Score).

Generates:
  - English Female Pack (public/tour/vo-*.mp3 + public/tour/manifest.json):
      * Narrator : en-GB-SoniaNeural (crisp, cool, composed British studio chain, -16 LUFS)
      * System   : en-US-AriaNeural (380-3200Hz cold transmission bandpass, -16 LUFS)
  - Japanese EVA NERV Operator Pack (public/tour/ja/vo-*.mp3 + public/tour/ja/manifest.json):
      * Operator : ja-JP-NanamiNeural (dry clinical MAGI/NERV broadcast chain, -16 LUFS)
      * Bridge PA: ja-JP-NanamiNeural (420-3100Hz surgical PA bandpass + crisp radio squelch, -16 LUFS)
  - Score (public/tour/bgm.mp3):
      * 112 BPM D Dorian Rhine-Lab score aligned to exact v5 beat-locked Act downbeats.

Run with:
  /Users/guangjieyu/miniconda3/bin/python tooling/tour/build-audio.py
  /Users/guangjieyu/miniconda3/bin/python tooling/tour/build-audio.py --vo-only
  /Users/guangjieyu/miniconda3/bin/python tooling/tour/build-audio.py --bgm-only
  /Users/guangjieyu/miniconda3/bin/python tooling/tour/build-audio.py --lang en
  /Users/guangjieyu/miniconda3/bin/python tooling/tour/build-audio.py --lang ja
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import math
import subprocess
import tempfile
import wave
from pathlib import Path
import numpy as np

ROOT = Path(__file__).resolve().parents[2]
OUT_DIR = ROOT / "public" / "tour"
JA_OUT_DIR = OUT_DIR / "ja"
EDGE_TTS = "/Users/guangjieyu/miniconda3/bin/edge-tts"
FFMPEG = "/opt/homebrew/bin/ffmpeg"
FFPROBE = "/opt/homebrew/bin/ffprobe"

BPM = 112.0
BEAT_SEC = 60.0 / BPM
BAR_SEC = BEAT_SEC * 4.0
SAMPLE_RATE = 44100

EN_NARRATOR_VOICE = "en-GB-SoniaNeural"
EN_SECURITY_VOICE = "en-US-AriaNeural"
JA_NARRATOR_VOICE = "ja-JP-NanamiNeural"
JA_SECURITY_VOICE = "ja-JP-NanamiNeural"

VO_CLIPS = [
    {
        "id": "vo-01",
        "act": 1,
        "role": "narrator",
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+3%",
            "pitch": "-1Hz",
            "text": (
                "Welcome to ReinLab LLC. ReinLab is a personal AI research and creation operating system—"
                "intelligence operating inside specialized labs, unified under one archive."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+9%",
            "pitch": "-1Hz",
            "text": (
                "ReinLab LLC へようこそ。ReinLab は、個人向けの AI 研究・創造オペレーティングシステム。"
                "専門ラボごとに知能を配置し、単一アーカイブで統合します。"
            ),
        },
    },
    {
        "id": "vo-02",
        "act": 2,
        "role": "narrator",
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+4%",
            "pitch": "-1Hz",
            "text": (
                "Seven specialized laboratories, unified under one archive—each inquiry, discipline, film, journey, and codebase in its own dedicated workspace."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+11%",
            "pitch": "-1Hz",
            "text": (
                "単一アーカイブで統合された七つの専門ラボ。調査、学習、映像、探索、開発が専用の知能環境で稼働する。"
            ),
        },
    },
    {
        "id": "vo-03a",
        "act": 3,
        "role": "narrator",
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+7%",
            "pitch": "-1Hz",
            "text": (
                "To deliver high-stakes deep research without blind spots: set a budget, let a multi-agent team investigate and cross-audit autonomously, and output a traceable report. "
                "A youth gaming policy brief and budget cap dispatch to Lead AI; six specialist agents mobilize instantly. "
                "Across the Communication Bus, two hundred sixty-four messages debate and verify claims, locking Audit Board conclusions under budget."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+16%",
            "pitch": "-1Hz",
            "text": (
                "失敗の許されない徹底調査のため、予算上限の下でマルチエージェントが自律調査と相互監査を実行し、全論拠を追跡可能な報告を出力する。"
                "群研ワークスペースで未成年ネットゲーム対策と予算を統括 AI へ下達、六席編成が即応。"
                "通信バス二百六十四件の検証を経て、監査ボードへ結論を記録、予算内で要旨を統合。"
            ),
        },
    },
    {
        "id": "vo-03b",
        "act": 3,
        "role": "narrator",
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+5%",
            "pitch": "-1Hz",
            "text": (
                "On the Final Deliverable page, AI refines the manuscript while inline citations reveal exact provenance. "
                "In the Evidence Vault, every paragraph aligns one-to-one with primary sources."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+14%",
            "pitch": "-1Hz",
            "text": (
                "最終稿ページで正式報告を精査し、文中引用から原文出典を即座に照合。"
                "証拠アーカイブでは全段落が一次ソースと一対一で対応。"
            ),
        },
    },
    {
        "id": "vo-04a",
        "act": 4,
        "role": "narrator",
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+7%",
            "pitch": "-1Hz",
            "text": (
                "To build systematic mastery of any discipline from zero: gather global courses, learn interactively, and verify with strict exams and profiling. "
                "The shelf spans Statistics alongside Quant Trading, ATPCO airfares, and Ancient Sumerian. "
                "Goal Clarification turns a target into a structured charter. "
                "The Research Library unites three experts across world syllabi, open PDFs, YouTube, GitHub, and research dispatches. "
                "Beyond the Skill Map, Deep Learning begins with live narration."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+15%",
            "pitch": "-1Hz",
            "text": (
                "ゼロから一分野の体系的知見を築くため、世界中の教材を集約し柔軟に対話学習、試験と測写で厳格に検証する。"
                "数理統計などの王道学科からクオンツ取引、ATPCO 運賃、古シュメール語まで網羅。"
                "目標定義で学習計画を構造化し、資料ライブラリでは三名の専門家が名門シラバス、公開 PDF、YouTube、GitHub、研究連携を統合。"
                "スキルマップを経て、深層学習の本文朗読が始まる。"
            ),
        },
    },
    {
        "id": "vo-04b",
        "act": 4,
        "role": "narrator",
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-1Hz",
            "text": (
                "When a passage stalls, the Companion Tutor renders complete whiteboard diagrams, interactive grammar machines, and cuneiform tablet drills. "
                "Mastery concludes in the Exam Room—unsealing a strict test packet while Hermes profiles learning patterns."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+14%",
            "pitch": "-1Hz",
            "text": (
                "疑問点は伴走チューターが完全な板書図解、対話型原理機、楔形文字タブレット演習で可視化。"
                "仕上げに試験室で封印試験を検証し、エルメスが学習特性を記録する。"
            ),
        },
    },
    {
        "id": "vo-05a",
        "act": 5,
        "role": "narrator",
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-1Hz",
            "text": (
                "To shoot a controllable promo film or short: stage one-to-one 3D sets and decompose craft, ending gacha for precise final video. "
                "In World and Sets for the National Maritime Museum film, a one-to-one brief activates exhibition halls and swarm scouting. "
                "Script locks narrative beats. On the 3D Storyboard, live Blender architecture orbits while configuring shot pre-visualization and adjusting character orientation."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+15%",
            "pitch": "-1Hz",
            "text": (
                "高精度に制御された映像制作のため、一対一三次元セットと素材分解でガチャ依存を排し狙い通りに出力する。"
                "天津国家海洋博物館の世界観・セットでは、建築指示により展示ホール群と群研ロケ調査が即応。"
                "脚本で展開を確定し、3D絵コンテで実寸 Blender 空間を周回——ショットのプリビズを設定しキャラクターの向きを調整する。"
            ),
        },
    },
    {
        "id": "vo-05b",
        "act": 5,
        "role": "narrator",
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+5%",
            "pitch": "-1Hz",
            "text": (
                "Compare the 3D pre-vis video directly against the final rendered film—exact one-to-one framing and blocking, zero guesswork."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+13%",
            "pitch": "-1Hz",
            "text": (
                "3Dプリビズ映像と最終本編を直接比較。構図も動線も一対一で完全に一致する。"
            ),
        },
    },
    {
        "id": "vo-05c",
        "act": 5,
        "role": "narrator",
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-1Hz",
            "text": (
                "In the Asset Vault, footage decomposes into characters, scenes, camera paths, twenty-four-frame acting beats, and character walk motions—ready for video direction."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+13%",
            "pitch": "-1Hz",
            "text": (
                "アセット庫で参考映像を人物、背景、カメラワーク、二十四フレーム演技、キャラクター歩行モーションへ分解し、そのまま映像演出へ再利用できる。"
            ),
        },
    },
    {
        "id": "vo-06a",
        "act": 6,
        "role": "narrator",
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-1Hz",
            "text": (
                "To execute a high-craft travel or location shoot: collect real spots, rehearse lighting in a 3D whitebox, and unite scouting with review. "
                "On Dalian's winter coast, Itinerary pairs the Travel Companion with Xiaohongshu spots and sheltered routes. "
                "In Vantage Spots and 3D Whitebox, sweeping solar time reveals light shifts while camera view refines yaw and pitch."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+15%",
            "pitch": "-1Hz",
            "text": (
                "高品質な旅撮影や商業ロケのため、実在スポット収集と三次元白模型の事前検証でロケハンから振り返りまで一貫統合する。"
                "大連の冬海岸の行程計画で、旅拍パートナーが小紅書スポットと防風ルートを即座に編成。"
                "ロケ地・3D白模型で太陽時刻の明暗を走査し、カメラ視点から方位と仰角を事前調整。"
            ),
        },
    },
    {
        "id": "vo-06b",
        "act": 6,
        "role": "narrator",
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-1Hz",
            "text": (
                "Field Kit supports offline capture and notes. Post-Shoot Review unifies photos and travelogue. Finally, aerial rehearsal glides across the coastline."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+12%",
            "pitch": "-1Hz",
            "text": (
                "現場キットがオフライン記録を支え、振り返りで実写ギャラリーと紀行を統合。"
                "最後は海岸線上空のライブ・リハーサルへ。"
            ),
        },
    },
    {
        "id": "vo-07a",
        "act": 7,
        "role": "narrator",
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+7%",
            "pitch": "-1Hz",
            "text": (
                "To automate multi-repo software development: map cross-repo architecture, let Lead decide and ship code, and run natural-language verification. "
                "Across twenty-six Smart Tourism repos, Architecture Map lights up call chains alongside an Explainer Video."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+15%",
            "pitch": "-1Hz",
            "text": (
                "実運用マルチリポジトリ開発の全自動化のため、横断構造可視化、主控による実装、自然言語自動検証を統合。"
                "二十六リポジトリの全体構成図が呼び出し連鎖を点灯し、構成解説映像を生成。"
            ),
        },
    },
    {
        "id": "vo-07b",
        "act": 7,
        "role": "narrator",
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-1Hz",
            "text": (
                "CodeGraph maps AST dependencies alongside nineteen System Iron Laws. "
                "On the Decision Board, a layout defect brief and live screenshot route to DSH Lead for diagnosis. "
                "In Task Execution, the dispatched fix flows from queued and running through code build to ready-for-verification—with stage traces, Git Diff, and logs."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+15%",
            "pitch": "-1Hz",
            "text": (
                "コードグラフが AST 依存を可視化し、十九のシステム鉄則が品質を防衛。"
                "仕様決定で画面崩れと実機スクショを受け、DSH 主控が原因を特定し修正を指令。"
                "実装フローでは派発タスクが待機、実行、ビルド、検証待ちへ遷移する全工程を段階軌跡、Git Diff、実行ログで追跡。"
            ),
        },
    },
    {
        "id": "vo-07c",
        "act": 7,
        "role": "narrator",
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-1Hz",
            "text": (
                "On the Verification Page, inside the authenticated admin editing workspace, "
                "a natural-language test card drives the real browser with step telemetry, captures live traffic, and seals a green pass. "
                "Five laboratories, one operating system."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+15%",
            "pitch": "-1Hz",
            "text": (
                "検証ページでは、認証済みの実稼働管理編集画面上で自然言語テストカードが実ブラウザを自動駆動。"
                "ステップ計測と実通信ログを捕捉し緑の通過を確定。五つのラボ、単一のオペレーティングシステム。"
            ),
        },
    },
    {
        "id": "vo-08a",
        "act": 8,
        "role": "narrator",
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+7%",
            "pitch": "-1Hz",
            "text": (
                "Five labs online. Two converging: Automation, turning repeat work into autonomous workflows—"
                "and Data, turning operational data into traceable decisions."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+17%",
            "pitch": "-1Hz",
            "text": (
                "五つのラボ稼働中。残る二部門が接続待機。"
                "オートメーション部門は反復業務を自律化、データ解析部門は業務データを追跡可能な判断根拠へ。"
            ),
        },
    },
    {
        "id": "vo-08b",
        "act": 8,
        "role": "security",
        "en": {
            "voice": EN_SECURITY_VOICE,
            "rate": "+10%",
            "pitch": "-3Hz",
            "text": (
                "Signal suspended. Automation sector and Data sector awaiting link. Next chapter pending."
            ),
        },
        "ja": {
            "voice": JA_SECURITY_VOICE,
            "rate": "+12%",
            "pitch": "-2Hz",
            "text": (
                "信号保留。オートメーション部門、データ解析部門——接続待機中。次章、待機。"
            ),
        },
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


def make_nerv_squelch_wav(path: Path, dur_sec: float = 0.055, tail: bool = False) -> None:
    """Synthesize a crisp surgical NERV bridge PA intercom squelch chirp/burst."""
    rng = np.random.default_rng(707 if tail else 505)
    n = int(round(dur_sec * SAMPLE_RATE))
    t = np.arange(n, dtype=np.float64) / SAMPLE_RATE
    noise = rng.standard_normal(n)
    # Band-limited crisp static burst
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


def build_voiceovers_for_lang(
    lang: str,
    tmp_dir: Path,
    only_ids: set[str] | None = None,
    prev_vo: dict[str, dict] | None = None,
) -> dict[str, dict]:
    out_dir = OUT_DIR if lang == "en" else JA_OUT_DIR
    out_dir.mkdir(parents=True, exist_ok=True)
    url_prefix = "/tour" if lang == "en" else "/tour/ja"

    expected_files = {f"{clip['id']}.mp3" for clip in VO_CLIPS}
    for stale in out_dir.glob("vo-*.mp3"):
        if stale.name not in expected_files:
            print(f"[VO:{lang}] Removing stale clip {stale.name}")
            stale.unlink()

    squelch_in = tmp_dir / "nerv_sq_in.wav"
    squelch_out = tmp_dir / "nerv_sq_out.wav"
    if lang == "ja":
        make_nerv_squelch_wav(squelch_in, dur_sec=0.048, tail=False)
        make_nerv_squelch_wav(squelch_out, dur_sec=0.058, tail=True)

    def synth_one(clip: dict) -> tuple[str, dict]:
        cid = clip["id"]
        spec = clip[lang]
        out_path = out_dir / f"{cid}.mp3"
        if only_ids is not None and cid not in only_ids and out_path.exists():
            meta = dict((prev_vo or {}).get(cid) or probe_audio(out_path))
            meta["id"] = cid
            meta["url"] = f"{url_prefix}/{cid}.mp3"
            meta["act"] = clip["act"]
            meta["role"] = clip["role"]
            meta["voice"] = spec["voice"]
            meta["text"] = spec["text"]
            return cid, meta

        raw_path = tmp_dir / f"{lang}-{cid}.raw.mp3"
        print(f"[VO:{lang}] Synthesizing {cid} ({spec['voice']} {spec['rate']} {spec['pitch']})...")
        run(
            [
                EDGE_TTS,
                "--voice",
                spec["voice"],
                f"--rate={spec['rate']}",
                f"--pitch={spec['pitch']}",
                "--text",
                spec["text"],
                "--write-media",
                str(raw_path),
            ]
        )

        if lang == "en":
            if clip["role"] == "security":
                af = (
                    "highpass=f=380,lowpass=f=3200,"
                    "equalizer=f=1550:t=q:w=1.8:g=4.2,"
                    "acompressor=threshold=-18dB:ratio=4.5:attack=4:release=55:makeup=2,"
                    "loudnorm=I=-16:TP=-1.5:LRA=6"
                )
            else:
                af = (
                    "highpass=f=95,"
                    "equalizer=f=3000:t=q:w=1.4:g=1.8,"
                    "acompressor=threshold=-19dB:ratio=2.8:attack=8:release=95,"
                    "loudnorm=I=-16:TP=-1.5:LRA=7"
                )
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
                    "48k",
                    str(out_path),
                ]
            )
        else:
            if clip["role"] == "security":
                mid_wav = tmp_dir / f"ja-{cid}.pa.wav"
                af = (
                    "highpass=f=420,lowpass=f=3100,"
                    "equalizer=f=1750:t=q:w=1.6:g=4.4,"
                    "acompressor=threshold=-19dB:ratio=5.0:attack=4:release=50:makeup=2.2,"
                    "loudnorm=I=-16:TP=-1.5:LRA=5"
                )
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
                        str(mid_wav),
                    ]
                )
                run(
                    [
                        FFMPEG,
                        "-y",
                        "-i",
                        str(squelch_in),
                        "-i",
                        str(mid_wav),
                        "-i",
                        str(squelch_out),
                        "-filter_complex",
                        "[0:a][1:a][2:a]concat=n=3:v=0:a=1,loudnorm=I=-16:TP=-1.5:LRA=5[out]",
                        "-map",
                        "[out]",
                        "-ar",
                        "44100",
                        "-ac",
                        "1",
                        "-c:a",
                        "libmp3lame",
                        "-b:a",
                        "48k",
                        str(out_path),
                    ]
                )
            else:
                af = (
                    "highpass=f=145,"
                    "equalizer=f=240:t=q:w=1.2:g=-1.5,"
                    "equalizer=f=3300:t=q:w=1.4:g=2.4,"
                    "acompressor=threshold=-20dB:ratio=3.5:attack=6:release=80:makeup=1.5,"
                    "loudnorm=I=-16:TP=-1.5:LRA=6"
                )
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
                        "48k",
                        str(out_path),
                    ]
                )

        meta = probe_audio(out_path)
        meta["id"] = cid
        meta["url"] = f"{url_prefix}/{cid}.mp3"
        meta["act"] = clip["act"]
        meta["role"] = clip["role"]
        meta["voice"] = spec["voice"]
        meta["text"] = spec["text"]
        print(f"     -> {out_path.relative_to(ROOT)}: {meta['durationSec']:.3f}s ({meta['bytes'] / 1024:.1f} KB)")
        return cid, meta

    raw_results: dict[str, dict] = {}
    with ThreadPoolExecutor(max_workers=6) as pool:
        futs = [pool.submit(synth_one, clip) for clip in VO_CLIPS]
        for fut in as_completed(futs):
            cid, meta = fut.result()
            raw_results[cid] = meta

    results: dict[str, dict] = {clip["id"]: raw_results[clip["id"]] for clip in VO_CLIPS}
    return results


# ---------------------------------------------------------------------------
# 112 BPM Rhine-Lab v5 Score Generator
# Beat-locked Act downbeats (synchronized with src/tour/script.ts)
# ---------------------------------------------------------------------------

ACT_BARS = {
    "access": (0, 7),        #   0.000s –  15.000s ( 7 bars)
    "archive": (7, 13),      #  15.000s –  27.857s ( 6 bars)
    "rsch": (13, 32),        #  27.857s –  68.571s (19 bars)
    "curr": (32, 59),        #  68.571s – 126.429s (27 bars)
    "crtv": (59, 84),        # 126.429s – 180.000s (25 bars)
    "expl": (84, 105),       # 180.000s – 225.000s (21 bars)
    "engr": (105, 135),      # 225.000s – 289.286s (30 bars)
    "open_jaw": (135, 146),  # 289.286s – 312.857s (Bar 146.0 = open-jaw-cut, ends 146.5 = 313.929s)
}
TOTAL_BGM_BARS = 150  # 321.429s (>= TOUR_TOTAL_SEC + 7.50s)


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


def build_bgm(tmp_dir: Path) -> dict:
    total_bars = TOTAL_BGM_BARS
    total_sec = total_bars * BAR_SEC
    print(f"[BGM] Composing 112 BPM D Dorian v5 score ({total_bars} bars = {total_sec:.2f}s)...")
    rng = np.random.default_rng(11220265)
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

    b_acc_s, b_acc_e = ACT_BARS["access"]
    b_arc_s, b_arc_e = ACT_BARS["archive"]
    b_rsch_s, b_rsch_e = ACT_BARS["rsch"]
    b_curr_s, b_curr_e = ACT_BARS["curr"]
    b_crtv_s, b_crtv_e = ACT_BARS["crtv"]
    b_expl_s, b_expl_e = ACT_BARS["expl"]
    b_engr_s, b_engr_e = ACT_BARS["engr"]
    b_oj_s, b_oj_e = ACT_BARS["open_jaw"]

    # Deep opening drone and Act 08 cliffhanger drone
    add_stereo(bass_bus, 0, make_sub_drone(SAMPLE_RATE, 26, BAR_SEC * float(b_acc_e)), pan=0.0, gain=0.22)
    cliff_start_bar = max(0.0, b_oj_s - 0.5)
    cliff_start_idx = int(round(cliff_start_bar * BAR_SEC * SAMPLE_RATE))
    add_stereo(
        bass_bus,
        cliff_start_idx,
        make_sub_drone(SAMPLE_RATE, 26, BAR_SEC * float(total_bars - cliff_start_bar)),
        pan=0.0,
        gain=0.28,
    )

    transition_bars = [
        (b_rsch_s, False, False),  # Act 02 -> Act 03 RSCH
        (b_curr_s, False, True),   # Act 03 -> Act 04 CURR (3D ArchiveField jump)
        (b_crtv_s, True, True),    # Act 04 -> Act 05 CRTV (grand 2-bar riser + 3D ArchiveField jump)
        (b_expl_s, False, True),   # Act 05 -> Act 06 EXPL (3D ArchiveField jump)
        (b_engr_s, True, True),    # Act 06 -> Act 07 ENGR (2-bar drive riser + 3D ArchiveField jump)
        (b_oj_s, False, False),    # Act 07 -> Act 08 OPEN JAW
    ]
    pre_transition_set = {tbar for tbar, _, _ in transition_bars}

    for tbar, long_rise, is_archive_jump in transition_bars:
        r_dur = 2 if long_rise else 1
        r_idx = int(round((tbar - r_dur) * BAR_SEC * SAMPLE_RATE))
        add_stereo(fx_bus, r_idx, riser_2bar if long_rise else riser_1bar, gain=0.22 if long_rise else 0.17)
        b_idx = int(round(tbar * BAR_SEC * SAMPLE_RATE))
        add_stereo(fx_bus, b_idx, boom, pan=0.0, gain=0.38 if tbar in (b_crtv_s, b_engr_s, b_oj_s) else 0.28)
        if is_archive_jump:
            add_stereo(fx_bus, b_idx, archive_shimmer, gain=0.58)
            land_idx = int(round((tbar + 2.5) * BAR_SEC * SAMPLE_RATE))
            add_stereo(fx_bus, land_idx, boom, pan=0.0, gain=0.20)

    kick_bars_for_sidechain: list[int] = []

    for bar in range(total_bars):
        bar_t = bar * BAR_SEC
        bar_idx = int(round(bar_t * SAMPLE_RATE))

        if bar < b_acc_e:
            section = "access"
            prog = prog_boot
            kick_on = bar >= (b_acc_s + 2)
            snare_on = False
            bass_on = bar >= (b_acc_s + 2)
            arp_on = False
            rim_on = False
            motif_on = False
            pad_gain = 0.29
            pad_warmth = 0.52
            pad_width = 0.85
            bass_bright = 0.36
        elif bar < b_arc_e:
            section = "archive"
            prog = prog_boot
            kick_on = True
            snare_on = False
            bass_on = True
            arp_on = bar >= (b_arc_s + 2)
            rim_on = bar >= (b_arc_s + 4)
            motif_on = False
            pad_gain = 0.31
            pad_warmth = 0.58
            pad_width = 0.95
            bass_bright = 0.52
        elif bar < b_rsch_e:
            section = "rsch"
            prog = prog_rsch
            rel = bar - b_rsch_s
            kick_on = True
            snare_on = rel >= 5
            bass_on = True
            arp_on = True
            rim_on = (bar % 4) >= 1
            motif_on = rel in (4, 13)
            pad_gain = 0.31
            pad_warmth = 0.62
            pad_width = 1.0
            bass_bright = 0.65 if rel >= 5 else 0.55
        elif bar < b_curr_e:
            section = "curr"
            prog = prog_curr
            rel = bar - b_curr_s
            in_transit = rel < 2
            kick_on = not in_transit
            snare_on = rel >= 11
            bass_on = rel >= 1
            arp_on = True
            rim_on = rel >= 2
            motif_on = rel in (6, 18)
            pad_gain = 0.34
            pad_warmth = 0.72
            pad_width = 1.12
            bass_bright = 0.58
        elif bar < b_crtv_e:
            section = "crtv"
            prog = prog_crtv
            rel = bar - b_crtv_s
            in_transit = rel < 2
            kick_on = not in_transit
            snare_on = rel >= 7
            bass_on = rel >= 1
            arp_on = True
            rim_on = rel >= 2
            motif_on = rel in (5, 13, 20)
            pad_gain = 0.38
            pad_warmth = 0.80
            pad_width = 1.25
            bass_bright = 0.72
        elif bar < b_expl_e:
            section = "expl"
            prog = prog_expl
            rel = bar - b_expl_s
            in_transit = rel < 2
            # Soaring coastal swell during 01 计划 ▶ 预演 flythrough (last 4 bars of EXPL!)
            is_coastal_swell = bar >= (b_expl_e - 4)
            kick_on = not in_transit
            snare_on = rel >= 12
            bass_on = rel >= 1
            arp_on = True
            rim_on = rel >= 3
            motif_on = rel in (6, (b_expl_e - b_expl_s) - 4, (b_expl_e - b_expl_s) - 2)
            pad_gain = 0.44 if is_coastal_swell else 0.38
            pad_warmth = 0.86 if is_coastal_swell else 0.78
            pad_width = 1.35 if is_coastal_swell else 1.25
            bass_bright = 0.62 if is_coastal_swell else 0.56
        elif bar < b_engr_e:
            section = "engr"
            prog = prog_engr
            rel = bar - b_engr_s
            in_transit = rel < 2
            kick_on = not in_transit
            snare_on = rel >= 4
            bass_on = rel >= 1
            arp_on = True
            rim_on = rel >= 2
            motif_on = rel in (9, 20)
            pad_gain = 0.34
            pad_warmth = 0.68
            pad_width = 1.15
            bass_bright = 0.78
        elif bar < b_oj_e:
            section = "open_jaw"
            prog = prog_cliff
            rel = bar - b_oj_s
            kick_on = True
            snare_on = False
            bass_on = True
            arp_on = rel < 6  # Drops out right at Bar 141 (~12.86s) when 440Hz muffle hits
            rim_on = True
            motif_on = rel == 7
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
            rim_on = bar < (b_oj_e + 3)
            motif_on = False
            pad_gain = 0.24
            pad_warmth = 0.42
            pad_width = 0.8
            bass_bright = 0.35

        if kick_on:
            kick_bars_for_sidechain.append(bar)

        chord_idx = (bar // 2) % len(prog)
        bass_root, chord_notes, arp_notes = prog[chord_idx]

        if bar % 2 == 0:
            pad_dur = BAR_SEC * 2.0 + 0.16
            pad = make_pad_chord(SAMPLE_RATE, chord_notes, pad_dur, warmth=pad_warmth, width=pad_width)
            add_stereo(melodic_bus, bar_idx, pad, gain=pad_gain)

        if motif_on:
            seq = motif_cliff if section == "open_jaw" else motif_notes
            offsets = [0, 3, 6, 10]
            for idx_m, st in enumerate(offsets):
                m_idx = int(round((bar_t + st * sixteenth) * SAMPLE_RATE))
                bell = make_motif_bell(SAMPLE_RATE, seq[idx_m], BEAT_SEC * 1.45)
                add_stereo(melodic_bus, m_idx, bell, pan=-0.22 if idx_m % 2 == 0 else 0.22, gain=0.145)

        for step in range(16):
            st_idx = int(round((bar_t + step * sixteenth) * SAMPLE_RATE))

            if kick_on and step in (0, 4, 8, 12):
                is_pre_transition = (bar + 1) in pre_transition_set
                if not (is_pre_transition and step == 12):
                    g = 0.58 if section in ("crtv", "engr") else (0.40 if section == "access" else 0.54)
                    add_stereo(drums_bus, st_idx, kick, pan=0.0, gain=g)

            if snare_on and step in (4, 12):
                g = 0.24 if section in ("crtv", "engr") else 0.18
                add_stereo(drums_bus, st_idx, snare, pan=0.04 if step == 4 else -0.04, gain=g)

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

            if rim_on and step in (3, 11) and (bar % 2 == 1 or step == 11 or section == "open_jaw"):
                add_stereo(drums_bus, st_idx, rim, pan=-0.30 if step == 3 else 0.30, gain=0.115)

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

            if arp_on and step in (0, 3, 6, 10, 12):
                a_note = arp_notes[(step + bar) % len(arp_notes)]
                shimmer = 1.15 if section in ("crtv", "expl", "engr") else 0.92
                pluck = make_glass_pluck(SAMPLE_RATE, a_note, sixteenth * 2.25, shimmer=shimmer)
                pan = -0.38 if (step % 2 == 0) else 0.38
                g = 0.145 if section in ("crtv", "expl", "engr") else 0.115
                add_stereo(melodic_bus, st_idx, pluck, pan=pan, gain=g)

    melodic_wet = apply_ping_pong_delay(melodic_bus, SAMPLE_RATE, BEAT_SEC, feedback=0.36, wet=0.32)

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

    fi = int(0.015 * SAMPLE_RATE)
    fo = int(0.060 * SAMPLE_RATE)
    mix[:fi] *= np.linspace(0.0, 1.0, fi, dtype=np.float32)[:, None]
    mix[-fo:] *= np.linspace(1.0, 0.0, fo, dtype=np.float32)[:, None]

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
    parser = argparse.ArgumentParser(description="Build ReinLab Walkthrough v5 dual-language audio assets.")
    parser.add_argument("--vo-only", action="store_true", help="Rebuild only neural VO clips and update manifests")
    parser.add_argument("--bgm-only", action="store_true", help="Rebuild only bgm.mp3 and update manifests")
    parser.add_argument("--lang", choices=["all", "en", "ja"], default="all", help="Which VO language pack(s) to build")
    parser.add_argument("--clips", type=str, default="", help="Comma-separated VO clip IDs to rebuild (implies --vo-only)")
    args = parser.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    JA_OUT_DIR.mkdir(parents=True, exist_ok=True)
    en_manifest_path = OUT_DIR / "manifest.json"
    ja_manifest_path = JA_OUT_DIR / "manifest.json"

    prev_en = json.loads(en_manifest_path.read_text(encoding="utf-8")) if en_manifest_path.exists() else {}
    prev_ja = json.loads(ja_manifest_path.read_text(encoding="utf-8")) if ja_manifest_path.exists() else {}
    only_ids = {s.strip() for s in args.clips.split(",") if s.strip()} if args.clips else None

    with tempfile.TemporaryDirectory(prefix="reinlab-tour-audio-v5-") as tmp:
        tmp_dir = Path(tmp)
        if args.bgm_only:
            en_vo = prev_en.get("voiceovers", {})
            ja_vo = prev_ja.get("voiceovers", {})
            bgm_meta = build_bgm(tmp_dir)
        elif args.vo_only or only_ids is not None:
            en_vo = (
                build_voiceovers_for_lang("en", tmp_dir, only_ids=only_ids, prev_vo=prev_en.get("voiceovers"))
                if args.lang in ("all", "en")
                else prev_en.get("voiceovers", {})
            )
            ja_vo = (
                build_voiceovers_for_lang("ja", tmp_dir, only_ids=only_ids, prev_vo=prev_ja.get("voiceovers"))
                if args.lang in ("all", "ja")
                else prev_ja.get("voiceovers", {})
            )
            bgm_meta = prev_en.get("bgm") or (probe_audio(OUT_DIR / "bgm.mp3") if (OUT_DIR / "bgm.mp3").exists() else {})
        else:
            en_vo = build_voiceovers_for_lang("en", tmp_dir) if args.lang in ("all", "en") else prev_en.get("voiceovers", {})
            ja_vo = build_voiceovers_for_lang("ja", tmp_dir) if args.lang in ("all", "ja") else prev_ja.get("voiceovers", {})
            bgm_meta = build_bgm(tmp_dir)

    # Cross-link jaUrl and jaDurationSec into the primary EN manifest for single-source tooling verification
    merged_en_vo: dict[str, dict] = {}
    for cid, meta in en_vo.items():
        entry = dict(meta)
        ja_entry = ja_vo.get(cid)
        if ja_entry:
            entry["jaUrl"] = ja_entry["url"]
            entry["jaDurationSec"] = ja_entry["durationSec"]
        merged_en_vo[cid] = entry

    ja_total_bytes = sum(v.get("bytes", 0) for v in ja_vo.values())
    ja_manifest = {
        "version": 5,
        "lang": "ja",
        "bpm": BPM,
        "beatSec": round(BEAT_SEC, 6),
        "barSec": round(BAR_SEC, 6),
        "voiceovers": ja_vo,
        "totalBytes": ja_total_bytes,
        "totalMB": round(ja_total_bytes / (1024 * 1024), 3),
    }
    ja_manifest_path.write_text(json.dumps(ja_manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    en_total_bytes = bgm_meta.get("bytes", 0) + sum(v.get("bytes", 0) for v in merged_en_vo.values())
    en_manifest = {
        "version": 5,
        "lang": "en",
        "bpm": BPM,
        "beatSec": round(BEAT_SEC, 6),
        "barSec": round(BAR_SEC, 6),
        "bgm": bgm_meta,
        "jaManifestUrl": "/tour/ja/manifest.json",
        "voiceovers": merged_en_vo,
        "totalBytes": en_total_bytes,
        "totalMB": round(en_total_bytes / (1024 * 1024), 3),
        "combinedTotalMB": round((en_total_bytes + ja_total_bytes) / (1024 * 1024), 3),
    }
    en_manifest_path.write_text(json.dumps(en_manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    print("\n[SUMMARY] Dual-Language Measured Durations (EN vs JA):")
    for clip in VO_CLIPS:
        cid = clip["id"]
        d_en = merged_en_vo.get(cid, {}).get("durationSec", 0.0)
        d_ja = ja_vo.get(cid, {}).get("durationSec", 0.0)
        print(f"  {cid:<7} | EN={d_en:6.3f}s | JA={d_ja:6.3f}s | MAX={max(d_en, d_ja):6.3f}s | diff={d_ja - d_en:+6.3f}s")

    print(
        f"[DONE] Wrote {en_manifest_path.relative_to(ROOT)} & {ja_manifest_path.relative_to(ROOT)} "
        f"(EN+BGM: {en_manifest['totalMB']:.2f} MB, JA: {ja_manifest['totalMB']:.2f} MB, Total: {en_manifest['combinedTotalMB']:.2f} MB)"
    )


if __name__ == "__main__":
    main()
