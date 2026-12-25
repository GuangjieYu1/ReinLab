#!/usr/bin/env python3
"""Build all audio assets for ReinLab Cinematic Walkthrough v6 (Tri-Language Red Queen Female + 112 BPM Score).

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
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-2Hz",
            "text": (
                "欢迎接入 ReinLab。个人人工智能研究与创作操作系统已就绪——"
                "智能在各司其职的实验室中独立运转，归于同一座档案库。"
            ),
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+5%",
            "pitch": "-2Hz",
            "text": (
                "Welcome to ReinLab. A personal AI research and creation operating system—"
                "specialized intelligence operating inside dedicated labs, unified under one archive."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+9%",
            "pitch": "-1Hz",
            "text": (
                "ReinLab へ接続。個人向け AI 研究・創造オペレーティングシステム起動——"
                "専門ラボごとに知能を配置し、単一アーカイブで統合する。"
            ),
        },
    },
    {
        "id": "vo-02",
        "act": 2,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+7%",
            "pitch": "-2Hz",
            "text": (
                "七座专业实验室归于同一档案库——深度调研、学科建课、影视创作、外拍勘景与多仓工程，"
                "各自拥有独立演进的专属空间。"
            ),
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+5%",
            "pitch": "-2Hz",
            "text": (
                "Seven specialized laboratories under one unified archive—"
                "research, curriculum, cinema, field exploration, and software engineering, "
                "each evolving inside its own dedicated workspace."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+11%",
            "pitch": "-1Hz",
            "text": (
                "単一アーカイブに統合された七つの専門ラボ。"
                "調査、学習、映像、探索、開発がそれぞれの専用知能環境で独立稼働する。"
            ),
        },
    },
    {
        "id": "vo-03a",
        "act": 3,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+12%",
            "pitch": "-2Hz",
            "text": (
                "为完成一项不容有失的深度调研——设好预算，由多智能体团队自主调研、交叉审计，交付句句可溯源的定稿报告。"
                "向负责人 AI 下达未成年人网游防沉迷政策与预算上限后，六席专职研究员逐一上线、拆解任务并同步投入检索。"
                "切入通信总线，智能体之间的实时消息流逐条生长、交叉质询；"
                "审计留言板将核验结论逐条弹出落盘，最终在预算红线内汇总可信发现。"
            ),
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+10%",
            "pitch": "-2Hz",
            "text": (
                "To deliver high-stakes deep research without blind spots: set a budget, "
                "let a multi-agent team investigate and cross-audit autonomously, and deliver a fully traceable final report. "
                "Once a youth gaming policy brief and budget cap reach Lead AI, six specialist researchers come online one by one, "
                "decomposing tasks and launching parallel inquiry. "
                "Across the Communication Bus, live agent traffic streams and grows message by message "
                "while Audit Board rulings pop into place one by one—converging verified findings strictly within budget."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+16%",
            "pitch": "-1Hz",
            "text": (
                "失敗の許されない徹底調査のため、予算上限の下でマルチエージェントが自律調査と相互監査を実行し、全論拠を追跡可能な定稿報告を出力する。"
                "未成年ネットゲーム対策と予算上限を統括 AI へ下達すると、六席の専門研究員が順次起動し作業を開始。"
                "通信バスでは対話ログがリアルタイムに伸び続け、監査ボードの検証結論が順次ポップアップして予算内で要旨を統合する。"
            ),
        },
    },
    {
        "id": "vo-03b",
        "act": 3,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+7%",
            "pitch": "-2Hz",
            "text": (
                "进入定稿页面，协作精修正式报告，点击任一行内引文即可直达原文出处。"
                "切入证据库，每一段论述都与可审计的原始信源一一对应。"
            ),
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-2Hz",
            "text": (
                "On the Final Deliverable page, AI refines the formal report while every inline citation opens exact source provenance. "
                "Inside the Evidence Vault, every paragraph maps one-to-one against auditable primary sources."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+14%",
            "pitch": "-1Hz",
            "text": (
                "定稿ページで正式報告を精査し、文中引用から原文出典を即座に照合。"
                "証拠アーカイブでは全段落が一次ソースと一対一で対応する。"
            ),
        },
    },
    {
        "id": "vo-04a",
        "act": 4,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+12%",
            "pitch": "-2Hz",
            "text": (
                "为从零建立一门学科的系统认知——任选课题，全网聚课、灵活互动学透，再以考场与测写严格验收。"
                "从空白新课起步，输入目标，《古苏美尔语》与学习契约即刻生成。"
                "即刻派往研究台全网采集，带回名校大纲、开源教材、视频与代码语料，汇入群研藏书。"
                "技能地图自动拆解为五个递进单元，将前序书籍、大纲与语料切块，逐阶挂载到每个学习节点。"
                "进入深度学习，先厘清本节构词难点，随后聆听本页朗读。"
            ),
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+11%",
            "pitch": "-2Hz",
            "text": (
                "To build systematic mastery of any discipline from zero: gather global courses, "
                "learn interactively, and verify with strict exams and profiling. "
                "Starting from a blank new course, entering a goal creates Ancient Sumerian and its charter. "
                "A cross-bench Research swarm gathers world syllabi, open textbooks, videos, and code corpora into the Research Library. "
                "Next, the Skill Map unpacks five progressive units, mounting sliced books and syllabi onto each node. "
                "In Deep Learning, core cuneiform structure is framed before live narration."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+20%",
            "pitch": "-1Hz",
            "text": (
                "ゼロから一分野の体系的知見を築くため、全網教材を集約し対話学習、試験と測写で厳格に検証する。"
                "白紙の新規コースへ目標を入力すると古シュメール語と学習契約が即座に生成。"
                "直ちに研究ラボへ派発し、名門シラバス、公開教材、映像、コード語料を群研蔵書へ集約。"
                "スキルマップは五つの漸進ユニットを自動分解し、前段の書籍や語料を各ノードへ順次接続。"
                "深層学習で本節の課題を整理し、本文朗読へ進む。"
            ),
        },
    },
    {
        "id": "vo-04b",
        "act": 4,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-2Hz",
            "text": (
                "遇到晦涩概念时，直接在页边向伴学助手发问。"
                "助手展开互动白板，一笔一划实时绘制结构板书，让复杂语法直观呈现；"
                "随后打开互动原理机，亲手拨动参数验证动词对齐规律，再经楔形文字泥板工坊实战巩固。"
                "最终进入考场撕封严考，由 Hermes 测写师持续沉淀个人能力画像。"
            ),
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+5%",
            "pitch": "-2Hz",
            "text": (
                "Whenever a concept stalls, question the Companion Tutor right beside the text. "
                "The Whiteboard opens and draws structural diagrams live stroke by stroke, turning dense grammar clear; "
                "next, the Interactive Principle Machine lets rules be manipulated directly, followed by hands-on cuneiform tablet drills. "
                "Mastery concludes in the Exam Room—unsealing a strict test packet while Hermes continuously profiles learning patterns."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+13%",
            "pitch": "-1Hz",
            "text": (
                "難解な概念に詰まれば、即座に伴走チューターへ質問。"
                "ホワイトボードが開き構造図をリアルタイムに一筆ずつ描画し、複雑な文法を可視化する。"
                "続いて対話型原理機で規則を直接検証し、楔形文字タブレット演習で定着。"
                "最後は試験室で厳格な封印試験を受け、エルメスが学習特性を記録し続ける。"
            ),
        },
    },
    {
        "id": "vo-05a",
        "act": 5,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+12%",
            "pitch": "-2Hz",
            "text": (
                "为拍摄一部高可控的宣传片或影视短片——用 1:1 三维搭景预演与素材拆解，告别抽卡，精准可控地生成成片。"
                "从空白项目输入海洋博物馆需求，项目标题与 1:1 展厅矩阵即刻展开，并联动群研采景。"
                "剧本锁定节拍后进入三维分镜：环绕实寸建筑，实时调节机位高度、看向高度、视场角与角色朝向，主舞台与 16 比 9 画面同步联动。"
            ),
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+9%",
            "pitch": "-2Hz",
            "text": (
                "To shoot a controllable promo film or short: stage one-to-one 3D sets and decompose craft, "
                "leaving gacha behind for exact final video. "
                "From a blank project, the maritime museum brief materializes the title, exhibition halls, and swarm scouting. "
                "After Script locks beats, 3D Storyboard orbits real architecture while tuning camera height, "
                "look-at height, field of view, and character orientation live—moving both stage and monitor together."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+20%",
            "pitch": "-1Hz",
            "text": (
                "高精度な映像制作のため、一対一三次元セットと素材分解でガチャ依存を排し狙い通りに本編を生成する。"
                "白紙プロジェクトへ海洋博物館の要件を入力すると、題名と展示ホール群が即座に立ち上がり群研ロケ調査も連携。"
                "脚本確定後、三次元絵コンテで実寸空間を周回し、カメラ高さ、注視高さ、画角、人物の向きをリアルタイム調整——主舞台と監視画面が同期して動く。"
            ),
        },
    },
    {
        "id": "vo-05b",
        "act": 5,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-2Hz",
            "text": (
                "直接对照三维预演视频与最终成片——构图、景别与走位 1:1 严丝合缝，所见即所得。"
            ),
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+5%",
            "pitch": "-2Hz",
            "text": (
                "Compare the 3D pre-vis video directly against the final rendered film—"
                "framing, scale, and blocking match one-to-one with zero guesswork."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+13%",
            "pitch": "-1Hz",
            "text": (
                "三次元プリビズ映像と最終本編を直接比較。構図もスケールも動線も一対一で完全に一致する。"
            ),
        },
    },
    {
        "id": "vo-05c",
        "act": 5,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+7%",
            "pitch": "-2Hz",
            "text": (
                "进入素材库，从互联网找到任意参考视频，即可一键拆解为独立的人物、场景、运镜、表演节拍与动作资产，直接带回分镜复用。"
            ),
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-2Hz",
            "text": (
                "Inside the Asset Vault, any reference video found across the internet decomposes in one click "
                "into reusable characters, scenes, camera paths, acting beats, and motion assets—"
                "carried straight back into storyboards."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+13%",
            "pitch": "-1Hz",
            "text": (
                "アセット庫では、インターネット上の任意の参考映像をワンクリックで人物、背景、カメラワーク、演技ビート、動作アセットへ分解し、"
                "そのまま絵コンテへ持ち帰り再利用できる。"
            ),
        },
    },
    {
        "id": "vo-06a",
        "act": 6,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+13%",
            "pitch": "-2Hz",
            "text": (
                "为完成一次高质量的旅行与商业外拍——搜集真实机位、进三维白模预演光影构图，一站打通出发勘景与归来回顾。"
                "从空白规划与空地图输入大连外拍诉求，名称落定，左侧行程与地图坐标点逐一同步弹出。"
                "调用网络公开地理与建筑数据实时构建现场三维白模，还原当地真实光照与楼影，切入机位视角模拟实拍构图。"
            ),
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+12%",
            "pitch": "-2Hz",
            "text": (
                "To execute a high-craft travel or commercial shoot: collect real spots, rehearse lighting in a 3D whitebox, "
                "and unite scouting with review. "
                "From a blank itinerary and empty map, a Dalian shoot brief snaps in the title while stops and map markers pop up together. "
                "Public geographic and architectural data builds a real-time 3D whitebox, simulating local sunlight, shadows, "
                "and camera framing before departure."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+22%",
            "pitch": "-1Hz",
            "text": (
                "高品質な旅撮影と商業ロケのため、実在スポット収集と三次元白模型の検証で勘景から振り返りまで一貫統合。"
                "白紙の行程と空の地図に大連の要件を入力すると、題名が確定し行程と地図ピンが連動して順次出現。"
                "公開地理・建築データから三次元白模型を即時構築し、現地の光と影を再現、カメラ視点で実写構図を検証する。"
            ),
        },
    },
    {
        "id": "vo-06b",
        "act": 6,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-2Hz",
            "text": (
                "现场勘景支持离线带走与实地记录，归来回顾汇集实拍画廊与图文游记。"
                "最后启动海岸线实景预演，沿机位航线逐站掠过整片冬海。"
            ),
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+5%",
            "pitch": "-2Hz",
            "text": (
                "Field Kit supports offline capture and on-site notes, while Post-Shoot Review unifies raw photography and travelogue. "
                "Finally, live aerial rehearsal glides steadily across the coastline from stop to stop."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+12%",
            "pitch": "-1Hz",
            "text": (
                "現場キットがオフライン記録を支え、振り返りで実写ギャラリーと紀行を統合。"
                "最後は海岸線ライブ・リハーサルを起動し、各スポット上空を滑らかに巡航する。"
            ),
        },
    },
    {
        "id": "vo-07a",
        "act": 7,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+13%",
            "pitch": "-2Hz",
            "text": (
                "为实现真实多仓软件的全自动化开发——看透跨仓架构、让主控拍板改码，并用自然语言驱动真机自动化验收。"
                "面对二十六座代码仓，全景架构图点亮跨仓调用链，并配套讲解视频。"
            ),
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+10%",
            "pitch": "-2Hz",
            "text": (
                "To automate multi-repo software development: map cross-repo architecture, "
                "let Lead decide and ship code, and run natural-language verification. "
                "Across twenty-six Smart Tourism repos, Architecture Map lights up call chains beside an Explainer Video."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+18%",
            "pitch": "-1Hz",
            "text": (
                "実運用マルチリポジトリ開発の全自動化のため、横断構造可視化、主控による実装、自然言語自動検証を統合。"
                "二十六リポジトリの構成図が呼び出し連鎖を点灯し解説映像を再生する。"
            ),
        },
    },
    {
        "id": "vo-07b",
        "act": 7,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+13%",
            "pitch": "-2Hz",
            "text": (
                "代码图谱呈现跨仓依赖。"
                "创建需求时将缺陷与变更截图直接写入需求单，智能体自动识别画面、判断根因、制定计划并实施代码改动。"
                "任务落地中，任务沿队列、执行至待验收实时流转，轨迹、差异与日志逐行可查。"
            ),
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+9%",
            "pitch": "-2Hz",
            "text": (
                "CodeGraph maps cross-repo AST dependencies. "
                "On the Decision Board, writing a change screenshot directly into the requirement "
                "lets the agent recognize the defect, diagnose root cause, plan, and implement code changes automatically. "
                "In Task Execution, tasks flow live from queued to verification with traces, Git Diff, and streaming logs."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+20%",
            "pitch": "-1Hz",
            "text": (
                "コードグラフが横断依存を可視化。"
                "仕様決定で変更スクショを要件票へ直接書き込むと、エージェントが画面を認識し原因判断、計画、コード修正を自律実行。"
                "実装ボードで待機から検証待ちへ遷移し、軌跡、差分、ログを追跡する。"
            ),
        },
    },
    {
        "id": "vo-07c",
        "act": 7,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+7%",
            "pitch": "-2Hz",
            "text": (
                "在验收页面已预登录的真实管理后台与编辑矩阵中，自然语言测试卡实机驱动浏览器、捕获真实接口流量，"
                "并落盘绿色通过标记。五座实验室，同一套操作系统。"
            ),
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+6%",
            "pitch": "-2Hz",
            "text": (
                "On the Verification Page, inside the pre-authenticated real admin editing workspace, "
                "a natural-language test card drives the live browser, captures real network traffic, and seals a green pass. "
                "Five laboratories, one operating system."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+15%",
            "pitch": "-1Hz",
            "text": (
                "検証ページでは、認証済みの実稼働管理編集画面上で自然言語テストカードが実ブラウザを自動駆動し、"
                "実通信ログを捕捉して緑の通過を確定する。五つのラボ、単一のオペレーティングシステム。"
            ),
        },
    },
    {
        "id": "vo-08a",
        "act": 8,
        "role": "narrator",
        "zh": {
            "voice": ZH_NARRATOR_VOICE,
            "rate": "+12%",
            "pitch": "-2Hz",
            "text": (
                "五座实验室已上线。另有两座正在汇合：自动化工作台，将高频业务固化为自主工作流；"
                "数据工程台，将业务数据沉淀为可追溯的决策依据。"
            ),
        },
        "en": {
            "voice": EN_NARRATOR_VOICE,
            "rate": "+7%",
            "pitch": "-2Hz",
            "text": (
                "Five labs online. Two converging: Automation, turning repeat operations into autonomous workflows—"
                "and Data, turning operational data into traceable decisions."
            ),
        },
        "ja": {
            "voice": JA_NARRATOR_VOICE,
            "rate": "+20%",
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
        "zh": {
            "voice": ZH_SECURITY_VOICE,
            "rate": "+8%",
            "pitch": "-3Hz",
            "text": (
                "信号暂悬。自动化工作台、数据工程台——连接待命中。下一章，敬请待续。"
            ),
        },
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

        raw_path = tmp_dir / f"{lang}-{cid}.raw.mp3"
        print(f"[VO:{lang}] Synthesizing {cid} ({spec['voice']} {spec['rate']} {spec['pitch']})...")
        run_edge_tts_with_retry(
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
    parser = argparse.ArgumentParser(description="Build ReinLab Walkthrough v6 tri-language audio assets.")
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
        "version": 6,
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
        "version": 6,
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
        "version": 6,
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
