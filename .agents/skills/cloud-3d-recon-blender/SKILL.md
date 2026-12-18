---
name: cloud-3d-recon-blender
description: 使用「先 B 后 A」两级几何先验管线为真实室内/室外场景做 1:1 Blender 3D 重建：优先通过云端 GPU 3D 视觉测绘服务（如 Meta VGGT-Omega / VGGT / Naver MASt3R / Depth-Anything-3 / 任意可用云端 3D 点云重建 Space 或 Colab GPU）零本地安装地从多角度实拍图反推出 3D 点云与相机位姿，再由本机无头 Blender 标定米制坐标并投影出带 2m 标尺网格的 XY/YZ/XZ 三视图，锁死真实跨度、非对称二层挑空走廊与斜置展台角度后再交给建景大模型精雕；若全部云端 3D 服务不可用则自动回落方案 A（全景主锚 + 非对称米制平面测绘单）。当用户要求 1:1 还原真实展厅/室内/建筑、抱怨 3D 场景大小比例不对或漏掉二层视角、或要在不装本地 PyTorch 权重的前提下做三维视觉测绘建景时触发。
metadata:
  version: "1.0.0"
---

# 云端 3D 测绘先验 + Blender 1:1 建景（先 B 后 A）

> **核心原则**：纯 LLM 读 2D 照片无法反推真实三维欧氏坐标（极易把非对称挑空展厅拉成对称大矩形盒、丢失二层观景走廊、把斜置展台硬摆正）。本技能通过**云端零安装 3D 视觉重建**先把真实几何钉死，再让 Blender 建景模型在精确坐标系内精雕细节。

## 硬性约束

1. **严禁在用户本机安装重型 PyTorch / CUDA / VGGT / MASt3R / 3DGS 大权重**——所有 3D 视觉推理必须在云端 GPU 上完成。
2. **严禁绕过登录墙、验证码或付费墙**：如果某个云端节点需要 Token/登录/遭遇额度限制，直接按下方「自主寻源自由度」切换到下一个可用云端节点；实在全部受限时，清晰说明并自动无缝回落到**方案 A**。
3. **本机只跑无头 Blender**：用仓库内已固化的 [vggt_blueprints.py](file:///Users/guangjieyu/Documents/DeepSeekPlugin/ReinLab/services/control/src/creative/blender/vggt_blueprints.py) 对拿到的 `.glb` 点云做米制标定和 XY/YZ/XZ 正交三视图投影。

---

## 执行流程（先 B 后 A）

### Step 1：筛选输入图（全景优先，拒绝贴墙糊帧）

- 从目标地点的实景资料里挑选 **4–8 张视角重叠、视野开阔的清晰广角照片**（优先覆盖：主全景、高机位/二层俯拍、反向视角、核心展品/建筑正面）。
- 如果用户同时给了手持漫游视频，**不要**把几十帧贴展柜特写或运动模糊帧扔进 3D 重建（会破坏点云配准）；视频仅用于补充展区动线与细节，定尺度一律以高清广角照为主锚。
- 统一缩放到 `768–1024px` JPEG 再上传云端，避免云端 GPU OOM 或上传超时。

### Step 2：方案 B · 云端 3D 视觉测绘（带自主寻源自由度）

按以下优先级自主获取 3D 点云 / 粗网格 `.glb`，**当首选不可用时你有充分自由度自行搜索并切换其他活着的云端 3D 重建源**：

1. **先走仓库内置云端管线**：调用 [cloud-recon.ts](file:///Users/guangjieyu/Documents/DeepSeekPlugin/ReinLab/services/control/src/creative/blender/cloud-recon.ts) 的 `reconstructCloud3DBlueprints()`（支持 `~/.config/reinlab/local.env` 中可选的 `REINLAB_CLOUD_3D_ENDPOINT` 与 `HF_TOKEN`，默认依次尝试 `facebook/vggt-omega` → `naver/MASt3R`）。
2. **若 `facebook/vggt-omega` 休眠、报错、限流或需要浏览器会话**：
   - 先用 Hugging Face API 动态检索当前 `stage=RUNNING` 且带 GPU 的替代 Space（例如搜索 `vggt`、`vggt-omega`、`mast3r`、`dust3r`、`depth-anything-3`、`fast3r`、`pi3`、`cut3r`、`monst3r` 等）：
     ```bash
     curl -sS "https://huggingface.co/api/spaces?search=vggt&sort=likes&direction=-1&limit=10"
     ```
     再逐个查 `https://huggingface.co/api/spaces/<id>` 确认 `runtime.stage == "RUNNING"`，读其 `/gradio_api/info` 或 `/info` 适配参数即可调用。
   - **ZeroGPU 浏览器会话特例**：公开 ZeroGPU Space（如 `facebook/vggt-omega`）匿名直调 REST API 可能因缺浏览器 `x-ip-token` 返回 `event: error / data: null`；此时可通过浏览器直接打开公开 Space 页面（无需登录、不碰验证码）上传 6 张缩略图、点 `Reconstruct` 并下载输出 `.glb`。
   - **其他云端备选**：如果 Hugging Face 全部限流，可转向 ModelScope 创空间、Replicate/Fal 托管的 VGGT/MASt3R 模型，或为用户生成一份可直接点开的 **Google Colab GPU（A100/L4/T4）一键笔记本** 跑完传回 `.glb`（充分利用用户的 Google AI Ultra / Colab 算力）。
   - 拿到任意云端产出的 `.glb` / `.ply` 后，直接作为 `pointCloudGlb` 传给 `generatePlaceBlenderScene()` 或 `reconstructCloud3DBlueprints()`。

### Step 3：无头 Blender 米制标定 + 2m 标尺三视图投影

运行本机无头 Blender 对云端 `.glb` 做自动对齐与投影：
```bash
/Applications/Blender.app/Contents/MacOS/Blender --background --factory-startup \
  --python /Users/guangjieyu/Documents/DeepSeekPlugin/ReinLab/services/control/src/creative/blender/vggt_blueprints.py -- \
  --glb <cloud_recon.glb> --out-dir <out_dir> --space-type indoor
```
检查产出的 4 个文件并重点核查（含**点云连贯度质量闸门**）：
- `survey.json`：先看 `coherence_ok`！如果 `coherence_ok == false`（常见于被隔墙切开的多子区展厅、跨区照片无视觉重叠，导致 `scale > 45` 或 `xy_occupancy < 0.14` 或室内跨度虚拉到 `>38m`），**必须立刻丢弃碎裂点云并回落方案 A**，严禁把虚大碎点云硬塞给建景模型；
- 若 `coherence_ok == true`：核对 `bounds_m`（真实厅宽 X × 厅长 Y × 挑空高 Z）与 `has_upper_level_cameras`（是否存在二层高机位相机！）；
- `ortho_xy_plan.jpg`：每格 2m×2m，**盯紧中央展台是否相对墙面有偏转斜角**、以及洋红相机点是否落在某侧悬挑二层走廊上；
- `ortho_xz_section.jpg` / `ortho_yz_section.jpg`：核对顶棚起拱高度、二层走廊标高与主展品真实高度占比。

### Step 4：锁死几何的 2 阶段 Blender 建景

将 **3 张标尺三视图（放最前）+ `survey.json` + 高清广角照片** 一起喂给建景大模型（强模型优先 `codex/gpt-6.3-astra`）：
1. **阶段 1 灰模闸门（medium）**：1:1 复原 `survey.json` 跨度、斜置岛台真实角度、二层挑空观景走廊（含地板与玻璃护栏）及四面展墙位置；跑本机无头 Blender 出室内切顶 2×2 诊断拼图；
2. **阶段 2 精雕 Lookdev（high）**：对照 `ortho_xy_plan.jpg` + 实拍全景 + 阶段 1 切顶 2×2 诊断图，先修准任何尺度或二层结构偏差，再精雕骨架/壁画/展柜/博物馆暗场戏剧布光；
3. **验证验收**：至少拍出「同机位对标实拍（含二层挑台俯拍视角）」+「切顶俯视总平面」与云端 `ortho_xy_plan.jpg` 并排核验。

---

### Step 5：方案 A 自动回落（当所有云端 3D 服务均不可用或照片不足 3 张重叠视角）

如果方案 B 无法获得 `.glb`：
1. 严禁硬编码拍脑袋的大仓库尺寸或假设四面封闭矩形盒，也不要被数据库里默认的 `16×12×6.5m` 小房框误导；
2. 先跑 **阶段 0 非对称米制平面与剖面测绘单**：只喂高清广角照片（按照片中 `1.70m` 游客、门洞 `2.4m`、护栏 `1.05m` 与高机位俯拍角度反推真实宽×长×高、明确标注二层挑空走廊在哪一侧、岛台是否斜置与距墙通道宽）；
3. 再把阶段 0 测绘单送入阶段 1 灰模 → 阶段 2 精雕，完整流程已固化在 [generate.ts](file:///Users/guangjieyu/Documents/DeepSeekPlugin/ReinLab/services/control/src/creative/blender/generate.ts)。
