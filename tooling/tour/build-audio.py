#!/usr/bin/env python3
"""Build all audio assets for ReinLab Cinematic Walkthrough v7 (6.3 Astra High Editorial) (Tri-Language Red Queen Female + 112 BPM Score).

Generates 49 MP3s + 3 manifest.json files:
  - Simplified Chinese Red Queen Pack (public/tour/zh/vo-*.mp3 + public/tour/zh/manifest.json):
      * Narrator : zh-CN-XiaoyiNeural (ice-cold Red Queen Studio Broadcast chain, -16 LUFS)
      * System   : zh-CN-XiaoyiNeural (420-3100Hz cold system-core bandpass, -16 LUFS)
  - English Red Queen Pack (public/tour/vo-*.mp3 + public/tour/manifest.json):
      * Narrator : en-US-EmmaMultilingualNeural (Copilot HD neural + Red Queen Studio Broadcast chain, -16 LUFS)
      * System   : en-US-AriaNeural (380-3200Hz cold transmission bandpass, -16 LUFS)
  - Japanese EVA NERV Operator Pack (public/tour/ja/vo-*.mp3 + public/tour/ja/manifest.json):
      * Operator : ja-JP-NanamiNeural (dry zero-reverb MAGI/NERV broadcast chain, -16 LUFS)
      * Bridge PA: ja-JP-NanamiNeural (420-3100Hz surgical PA bandpass + crisp radio squelch, -16 LUFS)
  - Score (public/tour/bgm.mp3):
      * 112 BPM D Dorian Rhine-Lab score aligned to exact v6 beat-locked Act downbeats (170 bars = 364.286s).

Run with:
  /Users/guangjieyu/miniconda3/bin/python tooling/tour/build-audio.py
  /Users/guangjieyu/miniconda3/bin/python tooling/tour/build-audio.py --vo-only
  /Users/guangjieyu/miniconda3/bin/python tooling/tour/build-audio.py --bgm-only
  /Users/guangjieyu/miniconda3/bin/python tooling/tour/build-audio.py --lang zh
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
import time
import wave
from pathlib import Path
import numpy as np

ROOT = Path(__file__).resolve().parents[2]
OUT_DIR = ROOT / "public" / "tour"
ZH_OUT_DIR = OUT_DIR / "zh"
JA_OUT_DIR = OUT_DIR / "ja"
EDGE_TTS = "/Users/guangjieyu/miniconda3/bin/edge-tts"
FFMPEG = "/opt/homebrew/bin/ffmpeg"
FFPROBE = "/opt/homebrew/bin/ffprobe"

BPM = 112.0
BEAT_SEC = 60.0 / BPM
BAR_SEC = BEAT_SEC * 4.0
SAMPLE_RATE = 44100

ZH_NARRATOR_VOICE = "zh-CN-XiaoyiNeural"
ZH_SECURITY_VOICE = "zh-CN-XiaoyiNeural"
# Note: edge-tts silently maps en-GB-SoniaNeural/LibbyNeural/MaisieNeural identically to en-GB-HollieNeural.
# en-US-EmmaMultilingualNeural (2nd-gen HD neural) + Red Queen Studio EQ delivers zero-AI crisp restraint.
EN_NARRATOR_VOICE = "en-US-EmmaMultilingualNeural"
EN_SECURITY_VOICE = "en-US-AriaNeural"
JA_NARRATOR_VOICE = "ja-JP-NanamiNeural"
JA_SECURITY_VOICE = "ja-JP-NanamiNeural"

VO_CLIPS = [
    {
        "id": "vo-01",
        "act": 1,
        "atSec": 0.6,
        "maxDurationSec": 12.8,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+5%",
            "pitch": "-2Hz",
            "text": "欢迎接入 ReinLab。个人智能研究与创作操作系统，已就绪。七座专业实验室，独立运转，共享同一座档案库。",
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+4%",
            "pitch": "-2Hz",
            "text": "Welcome to ReinLab. A personal AI operating system for research and creation. Seven specialized labs. One shared archive.",
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+8%",
            "pitch": "-1Hz",
            "text": "ReinLab、接続完了。個人向け研究・創作支援AIシステム、起動。七つの専門ラボを、単一のアーカイブに統合。",
        },
    },
    {
        "id": "vo-02",
        "act": 2,
        "atSec": 0.4,
        "maxDurationSec": 12.0,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-2Hz",
            "text": "从一份研究报告，到一门完整课程。从电影分镜，到实地勘景，再到软件交付。每一项工作，都有专属的实验室。",
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+4%",
            "pitch": "-2Hz",
            "text": "From research reports to complete courses. From storyboards to location scouting and software delivery. Each discipline has a dedicated laboratory.",
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+9%",
            "pitch": "-1Hz",
            "text": "調査報告から体系的な講座へ。絵コンテからロケハン、ソフトウェア開発まで。各分野に専用ラボを配置。",
        },
    },
    {
        "id": "vo-03a",
        "act": 3,
        "atSec": 0.6,
        "maxDurationSec": 30.8,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+9%",
            "pitch": "-2Hz",
            "text": "为完成一项不容有失的深度调研——先划定预算，再让六名智能体独立调查、交叉核验，交付一份有据可查的报告。本次课题，未成年人网游防沉迷政策。研究负责人接收任务与预算上限，六席研究员依次上线，分头检索。通信总线上，各方实时交换证据，彼此质询。审计留言板逐条记录核验结论。预算之内，证据先行。",
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+7%",
            "pitch": "-2Hz",
            "text": "To deliver a high-stakes investigation, set a firm budget. Six specialist agents investigate independently and cross-check their findings. The brief covers online gaming restrictions for minors. The lead assigns the work. Six researchers launch parallel searches. Across the Communication Bus, agents exchange evidence and challenge competing claims. The Audit Board records each verdict. Every finding must stand up to scrutiny, within budget.",
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+12%",
            "pitch": "-1Hz",
            "text": "失敗の許されない徹底調査には、まず予算上限を設定。六つの専門エージェントが独立して調査し、相互に検証する。対象は未成年者のオンラインゲーム依存対策。統括AIの指示で六名が並行調査を開始。通信バス上で証拠を共有し、互いの主張を検証。監査ボードに判定を記録し、予算内で調査結果を確定する。",
        },
    },
    {
        "id": "vo-03b",
        "act": 3,
        "atSec": 32.4,
        "maxDurationSec": 13.4,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-2Hz",
            "text": "报告进入定稿，智能体协同精修。调阅任一处引文，原文出处随即呈现。证据库中，每一段论述，都能追溯到原始信源。",
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+5%",
            "pitch": "-2Hz",
            "text": "Agents refine the final report together. Each inline citation opens the original source. Inside the Evidence Vault, every paragraph leads back to its supporting evidence.",
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+10%",
            "pitch": "-1Hz",
            "text": "報告書を共同で仕上げ、文中の引用から原文を照合。証拠アーカイブでは、各段落の根拠を一次資料まで追跡できる。",
        },
    },
    {
        "id": "vo-04a",
        "act": 4,
        "atSec": 0.6,
        "maxDurationSec": 35.0,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+8%",
            "pitch": "-2Hz",
            "text": "为从零建立一门学科的系统认知——从一个学习目标出发，建立课程，循序研习，直至独立应考。空白课程上，写下古苏美尔语。学习契约随即生成。研究集群跨台启动，搜集名校大纲、开放教材、教学视频与代码语料，汇入课程藏书。技能地图展开五个递进单元，将教材章节与相关语料逐一对应。第一课，从构词规律开始。随后，聆听原文。",
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+7%",
            "pitch": "-2Hz",
            "text": "To master a discipline from the ground up, start with a single learning goal. Build a course, study in sequence, then sit the exam. A blank course becomes Ancient Sumerian, complete with a learning charter. The Research Swarm gathers university syllabi, open textbooks, videos and code samples. The Skill Map connects five progressive units to their source material. The first lesson examines word structure. Then comes the reading.",
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+12%",
            "pitch": "-1Hz",
            "text": "一つの分野を基礎から体系的に学ぶため、目標を定め、講座を組み立て、試験で理解度を測る。白紙の講座に古代シュメール語を指定。学習計画が生成される。研究ラボと連携し、大学のシラバス、公開教材、講義映像、コード例を収集。スキルマップ上の五つの単元に教材を割り当てる。最初の課題は語の構造。続いて本文を読み上げる。",
        },
    },
    {
        "id": "vo-04b",
        "act": 4,
        "atSec": 44.4,
        "maxDurationSec": 26.0,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-2Hz",
            "text": "遇到难解的语法，随时向页边的伴学助手提问。互动白板上，句法结构逐笔展开。拨动原理机的参数，观察动词与论元的对应关系。再进入泥板工坊，亲手练习楔形文字。最后，考场启封。独立作答。赫尔墨斯测写师持续记录能力变化，标出下一处需要突破的难点。",
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+5%",
            "pitch": "-2Hz",
            "text": "When grammar gets difficult, the tutor is right beside the text. An Excalidraw whiteboard reveals the structure, stroke by stroke. Adjust the Interactive Principle Machine to test verb alignment. Practice cuneiform on a clay tablet. Then the Exam Room unseals the test. Hermes tracks progress and identifies the next gap in understanding.",
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+11%",
            "pitch": "-1Hz",
            "text": "難しい文法は、本文の横でチューターに相談。ホワイトボードに構文図が一筆ずつ描かれる。対話型シミュレーターで条件を変え、動詞の一致規則を検証。粘土板で楔形文字を練習する。試験室で問題を開封。エルメスが習熟度を記録し、次の課題を特定する。",
        },
    },
    {
        "id": "vo-05a",
        "act": 5,
        "atSec": 0.6,
        "maxDurationSec": 29.2,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+8%",
            "pitch": "-2Hz",
            "text": "为拍摄一部高可控的宣传片或影视短片——先在真实尺度的三维世界里，导演每一个镜头。从一份海洋博物馆的创作需求开始，展厅逐一落位，研究集群同步勘景。剧本锁定节拍，进入三维分镜。环绕实寸场景，调整机位、视线高度、视场角与角色朝向。舞台上的每一次调度，都在取景器里实时呈现。",
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+7%",
            "pitch": "-2Hz",
            "text": "To direct a promotional film or short with precision, stage every frame at full scale in Blender. A maritime museum brief brings the exhibition halls into place as location research begins. The script sets the rhythm. In the 3D storyboard, adjust camera height, aim, field of view and character orientation. Every move on stage appears instantly in the viewfinder.",
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+12%",
            "pitch": "-1Hz",
            "text": "映像を狙い通りに演出するため、ブレンダーで実寸のセットを組む。海洋博物館の企画から展示室を配置し、同時にロケ調査を開始。脚本でリズムを決め、三次元の絵コンテへ。カメラの高さ、視線、画角、人物の向きを調整。演出の変更は、その場でファインダーに反映される。",
        },
    },
    {
        "id": "vo-05b",
        "act": 5,
        "atSec": 32.8,
        "maxDurationSec": 8.6,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+5%",
            "pitch": "-2Hz",
            "text": "三维预演，最终成片。构图、景别、角色走位，逐一吻合。镜头，尽在掌控。",
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+4%",
            "pitch": "-2Hz",
            "text": "3D previs. Final render. Framing, scale and blocking match one-to-one. The director stays in control.",
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+9%",
            "pitch": "-1Hz",
            "text": "プリビズと完成映像。構図、画角、人物の動線まで、一対一で一致する。",
        },
    },
    {
        "id": "vo-05c",
        "act": 5,
        "atSec": 43.8,
        "maxDurationSec": 13.5,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-2Hz",
            "text": "互联网中的参考视频，瞬间拆解为角色、场景、运镜轨迹、表演节拍与动作资产。每一项，都能回到分镜，重新编排。",
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+5%",
            "pitch": "-2Hz",
            "text": "The Asset Vault instantly decomposes internet reference footage into characters, scenes, camera paths, performance beats and motion assets. Each element is ready for reuse in a storyboard.",
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+11%",
            "pitch": "-1Hz",
            "text": "インターネット上の参考映像を、人物、場面、カメラ軌道、演技の間、動作素材へ瞬時に分解。各素材は絵コンテで再利用できる。",
        },
    },
    {
        "id": "vo-06a",
        "act": 6,
        "atSec": 0.6,
        "maxDurationSec": 26.8,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+8%",
            "pitch": "-2Hz",
            "text": "为完成一次高质量的旅行与商业外拍——出发之前，先抵达现场。以大连冬海为目的地，空白行程逐站展开，地图上的机位同步亮起。系统依据公开地理与建筑数据，实时构建三维白模。太阳沿天际移动，楼影随之延伸。切入相机视角，在出发前，确定光线与构图。",
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+7%",
            "pitch": "-2Hz",
            "text": "To plan a travel or commercial shoot, scout the location before departure. The destination is Dalian in winter. As the itinerary takes shape, matching pins appear on the empty map. Using public geographic and building data, the system constructs a live 3D whitebox. Sunlight shifts. Shadows lengthen. From the camera position, preview the composition before arriving.",
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+12%",
            "pitch": "-1Hz",
            "text": "旅の撮影や商業ロケの質を高めるため、出発前に現地を下見する。目的地は冬の大連。行程に合わせ、白紙の地図に撮影地点が現れる。公開地理情報と建物データから三次元白模型を即時生成。太陽の動きに応じて影が伸びる。カメラ視点で光と構図を確認する。",
        },
    },
    {
        "id": "vo-06b",
        "act": 6,
        "atSec": 29.0,
        "maxDurationSec": 12.8,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+5%",
            "pitch": "-2Hz",
            "text": "离线行囊，随行记录。归来之后，实拍照片与沿途见闻汇成游记。现在，沿着预定航线，掠过冬日的大连海岸。",
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+4%",
            "pitch": "-2Hz",
            "text": "Field Kit keeps notes available offline. Review brings photographs and travel journals together. Now follow the scouting route across Dalian’s winter coastline.",
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+10%",
            "pitch": "-1Hz",
            "text": "現地キットでオフライン記録。帰着後、写真と記録を紀行にまとめる。航路に沿って、冬の大連の海岸線を飛行する。",
        },
    },
    {
        "id": "vo-07a",
        "act": 7,
        "atSec": 0.6,
        "maxDurationSec": 15.5,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-2Hz",
            "text": "为实现真实多仓软件的全自动化开发——先看清系统全貌。智慧旅游项目，二十六座代码仓。架构图贯通跨仓调用链，讲解影像同步展开。",
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+5%",
            "pitch": "-2Hz",
            "text": "To automate software development across repositories, start with the architecture. Twenty-six repositories power Smart Tourism. The Architecture Map traces calls across them. The explainer follows each connection.",
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+11%",
            "pitch": "-1Hz",
            "text": "実用システムの複数リポジトリにまたがる開発を自動化する。まずは全体構成を把握。二十六のリポジトリを結ぶ呼び出し経路を、構成図と映像で確認する。",
        },
    },
    {
        "id": "vo-07b",
        "act": 7,
        "atSec": 21.6,
        "maxDurationSec": 20.2,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+8%",
            "pitch": "-2Hz",
            "text": "代码图谱揭示跨仓依赖。将缺陷截图直接写入需求单。智能体自动识别异常，定位根因，制定修复方案，随即改写代码。任务从排队，到执行，再到待验收。每一步，都留下执行轨迹、代码差异与实时日志。",
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+7%",
            "pitch": "-2Hz",
            "text": "CodeGraph reveals dependencies across repositories. Embed a defect screenshot directly in the requirement. The agent detects the fault, diagnoses its root cause, plans the fix and edits the code automatically. Tasks move from queue to execution to verification, with live traces, diffs and logs.",
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+13%",
            "pitch": "-1Hz",
            "text": "コードグラフで依存関係を確認。不具合のスクショを要件に直接貼り付ける。エージェントが異常を認識し、根本原因を特定。修正計画を立て、コードを自動修正する。待機、実行、検証へ。履歴、差分、ログを追跡できる。",
        },
    },
    {
        "id": "vo-07c",
        "act": 7,
        "atSec": 44.6,
        "maxDurationSec": 15.4,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-2Hz",
            "text": "在已登录的管理后台，自然语言测试卡驱动真实浏览器，逐项验证编辑矩阵，捕获接口流量。绿色亮起，验收通过。五座实验室，同一套操作系统。",
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+5%",
            "pitch": "-2Hz",
            "text": "A natural-language test card drives a live browser through the signed-in admin grid. It captures API traffic. The result turns green. Verification passed. Five labs. One operating system.",
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+11%",
            "pitch": "-1Hz",
            "text": "ログイン済みの管理画面で、自然言語のテスト指示が実ブラウザを操作。編集項目を検証し、通信を記録する。判定は緑。検証完了。五つのラボ、一つのOS。",
        },
    },
    {
        "id": "vo-08a",
        "act": 8,
        "atSec": 0.15,
        "maxDurationSec": 12.1,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+8%",
            "pitch": "-2Hz",
            "text": "五座实验室，已上线。另两座正在汇合。自动化工作台，让重复业务自主运行。数据工程台，让每一次决策，都有据可循。",
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+5%",
            "pitch": "-2Hz",
            "text": "Five labs online. Two converging. Automation turns routine tasks into autonomous workflows. Data traces decisions back to their source.",
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+11%",
            "pitch": "-1Hz",
            "text": "五つのラボ、稼働中。残る二部門が合流する。自動化部門は反復業務を自律化。データ部門は判断の根拠を追跡する。",
        },
    },
    {
        "id": "vo-08b",
        "act": 8,
        "atSec": 13.5,
        "maxDurationSec": 8.6,
        "role": "security",
        "zh": {
            "voice": ZH_SECURITY_VOICE,
            "rate": "+6%",
            "pitch": "-3Hz",
            "text": "信号暂悬。自动化工作台，数据工程台。连接待命。下一章，待续。",
        },
        "en": {
            "voice": EN_SECURITY_VOICE,
            "rate": "+6%",
            "pitch": "-3Hz",
            "text": "Signal suspended. Automation and Data standing by. Next chapter pending.",
        },
        "ja": {
            "voice": JA_SECURITY_VOICE,
            "rate": "+10%",
            "pitch": "-2Hz",
            "text": "通信保留。自動化部門、データ部門。接続待機。次章へ続く。",
        },
    },
]


def run(cmd: list[str]) -> str:
    res = subprocess.run(cmd, check=True, capture_output=True, text=True)
    return res.stdout


def run_edge_tts_with_retry(cmd: list[str], attempts: int = 3) -> None:
    last_err: Exception | None = None
    for i in range(attempts):
        try:
            run(cmd)
            return
        except subprocess.CalledProcessError as exc:
            last_err = exc
            if i < attempts - 1:
                time.sleep(1.2 * (i + 1))
    if last_err is not None:
        raise last_err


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


# Red Queen Studio Broadcast ffmpeg filter chain:
# Zero warm room reverb, razor-clean 135Hz highpass, -1.8dB low-mid de-mud, +2.4dB 3.1kHz surgical presence,
# steady 4.2:1 compression, and ultra-subtle 9ms micro-metallic holographic sheen normalized to -16 LUFS.
RED_QUEEN_NARRATOR_AF = (
    "highpass=f=135,"
    "equalizer=f=240:t=q:w=1.2:g=-1.8,"
    "equalizer=f=3100:t=q:w=1.4:g=2.4,"
    "acompressor=threshold=-20dB:ratio=4.2:attack=5:release=60,"
    "aecho=0.92:0.95:9:0.11,"
    "loudnorm=I=-16:TP=-1.5:LRA=6"
)


def build_voiceovers_for_lang(
    lang: str,
    tmp_dir: Path,
    only_ids: set[str] | None = None,
    prev_vo: dict[str, dict] | None = None,
) -> dict[str, dict]:
    if lang == "zh":
        out_dir = ZH_OUT_DIR
        url_prefix = "/tour/zh"
    elif lang == "ja":
        out_dir = JA_OUT_DIR
        url_prefix = "/tour/ja"
    else:
        out_dir = OUT_DIR
        url_prefix = "/tour"
    out_dir.mkdir(parents=True, exist_ok=True)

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

        max_dur = clip.get("maxDurationSec")
        rate_pct = int(spec["rate"].replace("%", "").replace("+", ""))
        meta: dict = {}
        for attempt in range(4):
            cur_rate = f"{rate_pct:+d}%"
            raw_path = tmp_dir / f"{lang}-{cid}-a{attempt}.raw.mp3"
            print(f"[VO:{lang}] Synthesizing {cid} ({spec['voice']} {cur_rate} {spec['pitch']})...")
            run_edge_tts_with_retry(
                [
                    EDGE_TTS,
                    "--voice",
                    spec["voice"],
                    f"--rate={cur_rate}",
                    f"--pitch={spec['pitch']}",
                    "--text",
                    spec["text"],
                    "--write-media",
                    str(raw_path),
                ]
            )

            if lang == "zh":
                if clip["role"] == "security":
                    af = (
                        "highpass=f=420,lowpass=f=3100,"
                        "equalizer=f=1700:t=q:w=1.6:g=4.2,"
                        "acompressor=threshold=-19dB:ratio=4.8:attack=4:release=50:makeup=2.0,"
                        "aecho=0.90:0.94:10:0.13,"
                        "loudnorm=I=-16:TP=-1.5:LRA=5"
                    )
                else:
                    af = RED_QUEEN_NARRATOR_AF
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
            elif lang == "en":
                if clip["role"] == "security":
                    af = (
                        "highpass=f=380,lowpass=f=3200,"
                        "equalizer=f=1550:t=q:w=1.8:g=4.2,"
                        "acompressor=threshold=-18dB:ratio=4.5:attack=4:release=55:makeup=2,"
                        "loudnorm=I=-16:TP=-1.5:LRA=6"
                    )
                else:
                    af = RED_QUEEN_NARRATOR_AF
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
                    mid_wav = tmp_dir / f"ja-{cid}-a{attempt}.pa.wav"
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
            if not max_dur or meta["durationSec"] <= float(max_dur):
                break
            ratio = meta["durationSec"] / max(0.5, float(max_dur))
            bump = max(3, int(math.ceil((ratio - 1.0) * 110)))
            next_rate = min(28, rate_pct + bump)
            if next_rate == rate_pct:
                break
            print(f"     ! {cid} ({lang})={meta['durationSec']:.3f}s > max {max_dur}s -> retrying at {next_rate:+d}%")
            rate_pct = next_rate

        meta["id"] = cid
        meta["url"] = f"{url_prefix}/{cid}.mp3"
        meta["act"] = clip["act"]
        meta["role"] = clip["role"]
        meta["voice"] = spec["voice"]
        meta["rate"] = f"{rate_pct:+d}%"
        meta["text"] = spec["text"]
        print(f"     -> {out_path.relative_to(ROOT)}: {meta['durationSec']:.3f}s ({meta['bytes'] / 1024:.1f} KB)")
        return cid, meta

    raw_results: dict[str, dict] = {}
    with ThreadPoolExecutor(max_workers=4) as pool:
        futs = [pool.submit(synth_one, clip) for clip in VO_CLIPS]
        for fut in as_completed(futs):
            cid, meta = fut.result()
            raw_results[cid] = meta

    results: dict[str, dict] = {clip["id"]: raw_results[clip["id"]] for clip in VO_CLIPS}
    return results


# ---------------------------------------------------------------------------
# 112 BPM Rhine-Lab v6 Score Generator
# Beat-locked Act downbeats (synchronized with src/tour/script.ts)
# ---------------------------------------------------------------------------

ACT_BARS = {
    "access": (0, 7),         #   0.000s –  15.000s ( 7 bars)
    "archive": (7, 13),       #  15.000s –  27.857s ( 6 bars)
    "rsch": (13, 35),         #  27.857s –  75.000s (22 bars, 47.143s)
    "curr": (35, 70),         #  75.000s – 150.000s (35 bars, 75.000s)
    "crtv": (70, 98),         # 150.000s – 210.000s (28 bars, 60.000s)
    "expl": (98, 125),        # 210.000s – 267.857s (27 bars, 57.857s)
    "engr": (125, 154),       # 267.857s – 330.000s (29 bars, 62.143s)
    "open_jaw": (154, 165),   # 330.000s – 353.571s (Bar 165.0 = open-jaw-cut, ends 165.5 = 354.643s)
}
TOTAL_BGM_BARS = 170  # 364.286s (>= TOUR_TOTAL_SEC + 9.64s)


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
    """Spatial glass-chord transit shimmer for ArchiveField jumps between laboratories."""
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
    print(f"[BGM] Composing 112 BPM D Dorian v6 score ({total_bars} bars = {total_sec:.2f}s)...")
    rng = np.random.default_rng(11220266)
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
        (b_rsch_s, False, False),
        (b_curr_s, False, True),
        (b_crtv_s, True, True),
        (b_expl_s, False, True),
        (b_engr_s, True, True),
        (b_oj_s, False, False),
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
            motif_on = rel in (5, 14)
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
            snare_on = rel >= 13
            bass_on = rel >= 1
            arp_on = True
            rim_on = rel >= 2
            motif_on = rel in (7, 16, 25)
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
            snare_on = rel >= 8
            bass_on = rel >= 1
            arp_on = True
            rim_on = rel >= 2
            motif_on = rel in (6, 15, 22)
            pad_gain = 0.38
            pad_warmth = 0.80
            pad_width = 1.25
            bass_bright = 0.72
        elif bar < b_expl_e:
            section = "expl"
            prog = prog_expl
            rel = bar - b_expl_s
            in_transit = rel < 2
            # Rich soaring coastal swell across the extended 14.5s `▶ 预演` flythrough (last 7 bars of EXPL!)
            is_coastal_swell = bar >= (b_expl_e - 7)
            kick_on = not in_transit
            snare_on = rel >= 13
            bass_on = rel >= 1
            arp_on = True
            rim_on = rel >= 3
            motif_on = rel in (7, (b_expl_e - b_expl_s) - 7, (b_expl_e - b_expl_s) - 4, (b_expl_e - b_expl_s) - 2)
            pad_gain = 0.45 if is_coastal_swell else 0.38
            pad_warmth = 0.88 if is_coastal_swell else 0.78
            pad_width = 1.38 if is_coastal_swell else 1.25
            bass_bright = 0.64 if is_coastal_swell else 0.56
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
            arp_on = rel < 6  # Drops out right at Bar 160 (~12.86s) when 440Hz muffle hits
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
    parser = argparse.ArgumentParser(description="Build ReinLab Walkthrough v7 (6.3 Astra High Editorial) tri-language audio assets.")
    parser.add_argument("--vo-only", action="store_true", help="Rebuild only neural VO clips and update manifests")
    parser.add_argument("--bgm-only", action="store_true", help="Rebuild only bgm.mp3 and update manifests")
    parser.add_argument(
        "--lang",
        choices=["all", "zh", "en", "ja"],
        default="all",
        help="Which VO language pack(s) to build",
    )
    parser.add_argument("--clips", type=str, default="", help="Comma-separated VO clip IDs to rebuild (implies --vo-only)")
    args = parser.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    ZH_OUT_DIR.mkdir(parents=True, exist_ok=True)
    JA_OUT_DIR.mkdir(parents=True, exist_ok=True)

    zh_manifest_path = ZH_OUT_DIR / "manifest.json"
    en_manifest_path = OUT_DIR / "manifest.json"
    ja_manifest_path = JA_OUT_DIR / "manifest.json"

    prev_zh = json.loads(zh_manifest_path.read_text(encoding="utf-8")) if zh_manifest_path.exists() else {}
    prev_en = json.loads(en_manifest_path.read_text(encoding="utf-8")) if en_manifest_path.exists() else {}
    prev_ja = json.loads(ja_manifest_path.read_text(encoding="utf-8")) if ja_manifest_path.exists() else {}
    only_ids = {s.strip() for s in args.clips.split(",") if s.strip()} if args.clips else None

    with tempfile.TemporaryDirectory(prefix="reinlab-tour-audio-v6-") as tmp:
        tmp_dir = Path(tmp)
        if args.bgm_only:
            zh_vo = prev_zh.get("voiceovers", {})
            en_vo = prev_en.get("voiceovers", {})
            ja_vo = prev_ja.get("voiceovers", {})
            bgm_meta = build_bgm(tmp_dir)
        elif args.vo_only or only_ids is not None:
            zh_vo = (
                build_voiceovers_for_lang("zh", tmp_dir, only_ids=only_ids, prev_vo=prev_zh.get("voiceovers"))
                if args.lang in ("all", "zh")
                else prev_zh.get("voiceovers", {})
            )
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
            zh_vo = build_voiceovers_for_lang("zh", tmp_dir) if args.lang in ("all", "zh") else prev_zh.get("voiceovers", {})
            en_vo = build_voiceovers_for_lang("en", tmp_dir) if args.lang in ("all", "en") else prev_en.get("voiceovers", {})
            ja_vo = build_voiceovers_for_lang("ja", tmp_dir) if args.lang in ("all", "ja") else prev_ja.get("voiceovers", {})
            bgm_meta = build_bgm(tmp_dir)

    # Cross-link zhUrl/zhDurationSec and jaUrl/jaDurationSec into primary manifest for single-source verification
    merged_en_vo: dict[str, dict] = {}
    for cid, meta in en_vo.items():
        entry = dict(meta)
        zh_entry = zh_vo.get(cid)
        if zh_entry:
            entry["zhUrl"] = zh_entry["url"]
            entry["zhDurationSec"] = zh_entry["durationSec"]
        ja_entry = ja_vo.get(cid)
        if ja_entry:
            entry["jaUrl"] = ja_entry["url"]
            entry["jaDurationSec"] = ja_entry["durationSec"]
        merged_en_vo[cid] = entry

    zh_total_bytes = sum(v.get("bytes", 0) for v in zh_vo.values())
    zh_manifest = {
        "version": 7,
        "lang": "zh",
        "persona": "Red Queen Studio Broadcast",
        "bpm": BPM,
        "beatSec": round(BEAT_SEC, 6),
        "barSec": round(BAR_SEC, 6),
        "voiceovers": zh_vo,
        "totalBytes": zh_total_bytes,
        "totalMB": round(zh_total_bytes / (1024 * 1024), 3),
    }
    zh_manifest_path.write_text(json.dumps(zh_manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    ja_total_bytes = sum(v.get("bytes", 0) for v in ja_vo.values())
    ja_manifest = {
        "version": 7,
        "lang": "ja",
        "persona": "EVA NERV Operator",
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
        "version": 7,
        "lang": "en",
        "persona": "Red Queen Studio Broadcast",
        "bpm": BPM,
        "beatSec": round(BEAT_SEC, 6),
        "barSec": round(BAR_SEC, 6),
        "bgm": bgm_meta,
        "zhManifestUrl": "/tour/zh/manifest.json",
        "jaManifestUrl": "/tour/ja/manifest.json",
        "voiceovers": merged_en_vo,
        "totalBytes": en_total_bytes,
        "totalMB": round(en_total_bytes / (1024 * 1024), 3),
        "combinedTotalMB": round((en_total_bytes + zh_total_bytes + ja_total_bytes) / (1024 * 1024), 3),
    }
    en_manifest_path.write_text(json.dumps(en_manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    print("\n[SUMMARY] Tri-Language Measured Durations (ZH vs EN vs JA):")
    for clip in VO_CLIPS:
        cid = clip["id"]
        d_zh = zh_vo.get(cid, {}).get("durationSec", 0.0)
        d_en = merged_en_vo.get(cid, {}).get("durationSec", 0.0)
        d_ja = ja_vo.get(cid, {}).get("durationSec", 0.0)
        print(f"  {cid:<7} | ZH={d_zh:6.3f}s | EN={d_en:6.3f}s | JA={d_ja:6.3f}s | MAX={max(d_zh, d_en, d_ja):6.3f}s")

    print(
        f"[DONE] Wrote {zh_manifest_path.relative_to(ROOT)}, {en_manifest_path.relative_to(ROOT)} & {ja_manifest_path.relative_to(ROOT)} "
        f"(ZH: {zh_manifest['totalMB']:.2f} MB, EN+BGM: {en_manifest['totalMB']:.2f} MB, JA: {ja_manifest['totalMB']:.2f} MB, Total: {en_manifest['combinedTotalMB']:.2f} MB)"
    )


if __name__ == "__main__":
    main()
