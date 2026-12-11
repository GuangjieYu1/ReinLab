# PRD 47 · 公共资产库的本机 Kimodo 动作

## 1. 交付路径

用户在 04 拆视频，逐人得到可编辑、可播放的 3D 动作；也能直接写分段提示词生成动作，再到 03 绑定人物、预演并录制 `@视频1`。
DSH 实现合约、Control、Sidecar 与入库；Claude 实现 CreativeAdapter、04 和 03。验收以本机真实页面为准。
用户已在 M5 / 16 GB / Metal 跑通 5 秒双段、150 帧、常驻热生成 6.4 秒。此值用于展示耗时预期；冷启动、排队、换骨架、VLM 耗时另计。

## 2. 合约与校验

在 `packages/contracts/src/vault.ts` 扩展现有 `Motion` 联合；保留旧资产的三个分支。新分支如下。

```ts
type Skeleton = 'soma' | 'g1'
type Segment = { promptEn: string; labelZh: string; durationSec: number }
type KimodoMotion = {
  engine: 'kimodo'
  skeleton: Skeleton
  fps: 30
  entryPath: string
  segments: Segment[]
  transitionFrames: number
  steps: number
  seed: number
  frames: number
}
```

- `Decompose.motionEngine?: Motion['engine']`、服务端 `DecomposeBody` 和前端入参统一接受 kimodo、mesh2motion、kalidokit、posecode。Posecode 沿用现有 422 提示。
- `assets.ts` 同步扩展 `VaultContentSchema`。Kimodo 的 `entryPath` 必须命中本资产 manifest；GLB、路径、帧数由服务端生成，通用创建入口拒绝无文件的 Kimodo 资产。
- 拆解、直接生成、重算共用校验。每人 1–6 段，英文提示与中文短标去空白后非空，单段 0.5–6 秒，总计 ≤12 秒。
- 段帧数用累计秒数乘 30 四舍五入再作相邻差，保证总帧数等于 round(总秒数 × 30)，最多 360 帧。过渡已含在输出内，不从总帧数扣减。
- 多段过渡上限为 min(60, 首段帧数, 各后续段帧数减一)。省略时取 15 与上限的较小值；显式值须为 1 到上限的整数，否则 422。
- 单段协议固定传 1，资产保存实际值。steps 固定默认 10；seed 取非负 JS 安全整数，新建时未传则由服务端生成并回写，重算缺省沿用。

## 3. DSH · 本机 worker 与 GLB

入口 `services/control/src/creative/vault/kimodo.ts`。API 和拆解共享一个进程级 runner。在 VaultApiOptions / DecomposeDeps 暴露 `kimodoRunner` 供 Vitest 注入。
`REINLAB_KIMODO_DIR` 缺省从仓库根定位 `experiments/kimodo.cpp`，与启动 cwd 无关；`REINLAB_KIMODO_BIN` 缺省为该目录下 `build/release/kmd-generate`。

| 用途 | 相对 REINLAB_KIMODO_DIR 的文件 |
| --- | --- |
| TEXT | Llama-3-Kimodo-Q4_K.gguf，同级 tokenizer.gguf |
| soma | models/kimodo-soma-rp-v1.1-f32.gguf |
| g1 | models/kimodo-g1-rp-v1-f32.gguf |

状态探测检查可执行文件、共享文本文件及各自可读的动作权重；查看状态不加载模型。首次合成启动 `BIN --server MOTION.gguf TEXT.gguf`。
子进程使用 `KIMODO_TEXT_LAYER_CHUNK=32`、`KIMODO_TEXT_RESIDENT_LIMIT_MIB=6000`。共用一个 FIFO 队列，同骨架复用，任何时刻最多一个 worker、一个在途请求。
换骨架须等在途请求结束，关闭旧 stdin 并等待旧进程退出，卡住则终止并确认退出，之后才启动新骨架。Control 退出时回收子进程。
每次请求创建独立临时目录，每段 promptEn 写 UTF-8 文件，路径由服务端生成。stdin 每请求写一行，字段用真实 Tab 分隔，换行结束。

```text
TRANSITION\tSTEPS\tSEED\tOUTPUT_DIR\tFRAMES1\tPROMPT1.txt[\tFRAMES2\tPROMPT2.txt...]
OK\tFRAMES\tJOINTS
ERR\tMESSAGE
```

按行消费 stdout；协议没有 ready 行。ERR、超时、意外退出均结束本次请求，超时或协议失步先回收 worker，再服务后续请求。
只在 OK 后读取 `root_positions.f32` 与 `local_rotations_xyzw.f32`。核对帧数、骨架关节数 J、长度 F×3×4 与 F×J×4 字节及数值有限性，最终清理临时文件。
纯 TS `writeSkeletonGlb(skeleton, roots, rotations, fps): Uint8Array` 移植 demo/main.go 的 writeSkeletonGLB；运行时只需 Control 和 kmd-generate。
从 demo/skeletons_extra.go 原序复制 soma30 / g1skel34 的 names、parents、parent-local offsets。单根节点 0；其余节点以静止偏移建立父子层级。
导出 glTF 2.0 GLB，JSON/BIN 块四字节对齐，小端 FLOAT；时间 accessor 为 i/30（含 min/max）。一个 KimodoMotion clip，LINEAR 插值。
根 translation 为 VEC3；每个关节各一条 VEC4 rotation，把逐帧交错的局部 XYZW 转为逐关节轨。输出 30/34 节点、31/35 条通道。

## 4. DSH · 视频拆解与入库

1. 受理任务时解析并持久化有效引擎，同一决定供预估、预留、执行及恢复共用。未指定且可用骨架非空时选 Kimodo，否则选 Mesh2Motion 并在 04 显示原因。
2. 显式选择优先。缺少所选骨架或启动失败返回「本机 Kimodo（骨架名）不可用：原因。请检查模型配置，或改用 Mesh2Motion。」已选 Kimodo 的任务失败时不发布替代动作。
3. V2 仅选动作轨也要触发人物识别 CALL_A 和编排 CALL_B；同步修改 estimateDecompositionV2 和实际 needCallA/B。保留 performance 节拍的原结构。
4. 给 buildCallBContent / normalizeCallB 传有效引擎；Kimodo 分支输入现有 SoM、mark → characterId 映射和遮挡提示，去掉 Mesh2Motion 分类清单及 slug 指令。
5. 每位出镜人物返回一条 motions 项，以 characterId 或唯一 mark 归属。禁止靠数组顺序错配；缺人、重复归属、无效分段均指出主体并报错。
6. 人类默认 soma，具身机器人、机甲人形用 g1。promptEn 描述可见肢体、方向和动作时序；labelZh 供编辑，遮挡与推断写入 framingNote。

```json
{"motions":[{"characterId":"char_01","title":"两步回头","framingNote":"下肢短暂遮挡","skeleton":"soma","segments":[{"durationSec":2,"labelZh":"前行两步","promptEn":"Take two steps forward."},{"durationSec":3,"labelZh":"停步回头","promptEn":"Stop and look back over the left shoulder."}]}]}
```

7. 明确非人形时该项改报 `{characterId,kind:"nonhumanoid",rigHint,actionHint}`。仅为该主体加载 Mesh2Motion 目录，按 rigHint 和 actionHint 匹配支持的 rig/clip 并走现有 compile；无适配项报出主体与原因。结果注明降级原因和实际引擎。
8. V1 在 buildContent / validateTrackResults 加相同分支。V1 只有采样帧，以画面可分辨主体分项并附 subject；V2 使用 SoM 标记。两条路径均可一次入库多人物动作。
9. 动作计划从仅 sequence 改为判别联合。校验全部计划后，逐人串行合成 GLB；Kimodo 项携带 StagedFile，复用 writeAssetFiles → createVaultAsset → 本地镜像。
10. 拆解资产 source=decomposition，保留 subject、framingNote；content.motion.entryPath 与 files[].path 相同，MIME 为 model/gltf-binary，bytes 为实际大小。
11. 两版均用 job.assets[] 返回全部人物，assetIds.motion 指向首条兼容旧调用方。全部就绪再发布，失败沿用事务回滚和文件清理。
12. job.progress.stage 依次显示识别、编排、本机合成（人物 i/n，含排队或换骨架）、写入；ratio 单调。热生成 6.4 秒按单人参考，记录本次实耗。
13. 本机合成 API 费为零。拆解仍按 VLM 峰值费率预留，超过 maxCostCny 在调用前拒绝；已调用 VLM 即使合成失败也结算，未知用量返回现有未知 Cost。

## 5. DSH · HTTP 接口

前缀 `/v1/creative/vault`。写接口接现有账号、同源和幂等收据；返回体沿用 VaultAsset，文件下载走现有 manifest 路由。

| 方法与路径 | 请求体 | 成功响应 |
| --- | --- | --- |
| GET /kimodo/status | 无 | 200，见下方类型 |
| POST /motion/synthesize | { name: string, segments: Segment[], skeleton?: Skeleton, seed?: number, transitionFrames?: number } | 201 VaultAsset |
| POST /assets/:id/resynthesize | { segments?: Segment[], skeleton?: Skeleton, seed?: number, transitionFrames?: number } | 200 VaultAsset |

```ts
type KimodoStatus = {
  availableSkeletons: Skeleton[]
  worker: 'stopped' | 'idle' | 'busy' | 'switching'
  activeSkeleton: Skeleton | null
  reasons: Partial<Record<Skeleton, string>>
}
```

- 新建 source=user、type=motion，骨架默认 soma，沿用名称校验，prompt 可由有序提示词拼成；不要求视频、图像、VLM 配置或预算。
- 重算限本账号 active Kimodo 动作；缺省字段沿用原值，合并后按新段长校验过渡。保持资产 ID、人物归属及已有绑定，替换 content.motion、文件和镜像。
- 每次成功合成写独立相对路径（如 `<revision>/animation.glb`）；事务提交时一起切换 manifest 和 entryPath。这样现有 immutable 下载与 GLTF 缓存自然取得新版。
- 并发重算按资产串行或校验原版本，过期写入返回 409。失败清理未发布文件，旧动作仍可下载、播放；相同幂等键重试返回同一结果。
- 沿用 VaultError。找不到资产 404，已回收 409，类型或参数不符 422；本地能力不可用 503；ERR、输出损坏返回 502「Kimodo 合成失败：原因」。页面保留输入，允许重试。

## 6. Claude · 04 预览、编辑与 03 舞台

- VaultDecompose 请求 status。可用时默认「Kimodo 3D 动作（本机 M5）」；显式保留 Mesh2Motion / Kalidokit，只有 Kalidokit 需要前端骨骼采样。不可用项显示原因。
- LiveVault 在 Kimodo 详情按原顺序编辑 labelZh、promptEn、durationSec，支持增删、调整顺序；骨架选「SOMA 人形」或「Unitree G1 机器人」，可改 seed、过渡帧。
- 「重新合成」显示本机运行中、禁用重复提交；成功采用返回资产，刷新列表和 VaultPreview。04 的「直接文生动作」复用编辑器，另填名称，成功后打开新资产。
- stage-assets.ts 新增 Kimodo 的 ResolvedMotion。按 entryPath 从 files 查 url，独立于 Mesh2Motion catalog 加载 GLB；每个演员克隆节点并拥有独立 mixer。
- GLB 只有节点。按父子边挂胶囊或连杆、关节球；按骨架表定位头和躯干，加简易辨识体，零长度边略去。各人物使用自己的 color。
- 用中立身形统一缩放到 heightM，在初始支撑脚设一次地面基准；保留跳跃和下蹲的垂直变化。几何附着于关节，拖时间轴时随姿势一起更新。
- 按归一化 t 采样 `AnimationMixer.setTime(clamp01(t) * clip.duration)`；末帧停住，反向拖动可复现，时长取 GLB 末键 (frames−1)/30。
- 04 预览保留完整根轨迹，镜头覆盖动作范围。03 外层原点为 cast.at，按既有 facing（0° 朝 −Z）校准骨架朝向；内部保留相对首帧的真实根位移与转身。
- Kimodo 绕过 stripRootMotion 和 Viewport3 前 70% 的 at→to 平移。at/to 仍可选取、拖动和保存；绑定时 to 是走位参考点，解除后恢复既有走位。
- LiveVideo 的绑定解析、Viewport3.motionKey 与缓存键包含新版文件 URL。舞台、监视器、recordShot 的冻结场景共用同一资产、同一采样路径。
- 录制前等待所绑定 Kimodo GLB 就绪；失败或超时显示具体人物与原因并允许重试，避免把加载占位人偶录入成片。

## 7. 本机验收

1. 实现后用 `pnpm local:up` 启动。04 打开即见可用骨架，未合成时 worker 为 stopped；直接生成上述双段 SOMA 动作，得到 150 帧、30 关节、可下载 GLB。
2. 热机再生成同规模动作，记实际秒数与 6.4 秒参考比较。改提示词、seed 后重算，原 ID 和绑定仍有效，预览立即读到新文件，费用为零。
3. 切 G1 生成单段 0.5 秒动作，确认旧 PID 已退出再出现新 PID，得到 15 帧、34 关节、transitionFrames=1。切回 SOMA 同样成立。
4. 04 用真实视频分别走 V2 下载源、V1 采样帧；多人各有动作可播且归属正确，非人形显示实际降级结果或具体不适配原因。核对进度、预算与用量。
5. 03 绑定含迈步转身的动作，改 at/to 与 facing。起点和朝向正确，身体只走一遍；拖到同一时刻姿势一致，监视器和录出的 `@视频1` 与舞台一致。
6. 显式选缺权重的骨架时看到原因；非法过渡帧返回 422；重算失败后旧版可播放。旧 Mesh2Motion 和 Kalidokit 资产仍按原路径打开。
7. 实现批运行 `pnpm exec vitest run services/control/test/vault.test.ts` 和 `pnpm build`；用注入 runner 覆盖关键协议或失败分支，真实合成及录制按以上页面路径验收。
