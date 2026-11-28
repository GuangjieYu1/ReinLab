# 43 · 03 视频的 Three.js 舞台与公共库预演

Step 2 · `codex/creative-5` · 作者在「镜头」页选动作、运镜和模型，拖到任意进度核对构图，点「录预演」得到可作 Seedance `@视频1` 的成片参考。

## 1. 数据与存量兼容

绑定跟随现有镜头或地点白模 JSON 一起存取。沿用现有 ops、白模版本和公共库读接口，数据库迁移数为零。

| 契约增量（creative.ts） | 公共库详情（vault.ts） | 解除后的表现 |
| --- | --- | --- |
| `WhiteboxPrim.vaultModelId?: string \| null` | `model3d` 的 `entryPath` 与文件清单 | 原家具或基础几何 |
| `Shot['cast'][number].motionVaultId?: string \| null` | `motion` 的 Mesh2Motion `Sequence` 或 kalidokit `poses: VaultPose[]` | 按走位与姿态自动选动作 |
| `Shot['camera'].vaultCameraId?: string \| null` | `camera` 的 `keys: CameraKey[]` | 原起止机位 |

- 旧 JSON 缺键即可读取，显式 `null` 表示解绑。禁止读时补写默认值或改写历史快照。
- `world.ts` 在 `shot.add/update` 检查每个 cast 成员与 camera，在 `whitebox.prim.add/update` 检查 prim。缺键跳过，值只接受 null 或 UUID 字符串。
- 空串、非 UUID、非字符串均以 `400 INVALID_INPUT` 返回字段路径，整次写入不生效。格式校验置于容错几何处理之前。
- 合法 UUID 可保存；资产可用性与类型在读取详情时判断，回收站操作无需级联更新世界文档。
- `shot.update` 顶层浅合并。人物绑定提交完整 cast，只替换选中成员的一个字段；机位绑定展开原 camera，保留 fov 与 end。
- 家具绑定提交 `whitebox.prim.update(placeId, id, patch)`，patch 仅带模型字段。沿用白模升版与 stale 规则，界面标明“该地点共用”。

### 出片依据

- `takes.ts` 现有 `basis.shotHash = String(shot.id)`。所有镜头延续此值，保留历史候选与既有断言。
- 镜头 ID 不能识别重录。候选沿用 `basis.previewId` 指向所用预演，`whiteboxVersion` 沿用地点版本；新预演上传成功才替换镜头的 preview。
- 修改绑定后提示“请重录预演以更新 @视频1”；已上传视频仍可回放，历史候选继续引用原依据。
- `promptOfTake` 保留现有文本、标点、颜色称谓及 `@图片N` 映射。绑定效果由预演像素传递，UUID、文件名与动作 slug 均无需拼入提示词。
- 复用既有 WebM 转 MP4、上传签名和 Seedance 参考视频流程；不增加模型输入槽或服务端渲染任务。

## 2. 共享舞台与资产加载

`Viewport3` 当前用 Canvas 2D 绘面，`recordShot` 按墙钟推进。两者改用同一套场景装配与 `sample(t)`，编辑辅助物由显示模式控制。

- 从 `VaultPreview.tsx` 提取现有 GLTFLoader、MeshoptDecoder、同源 URL 规则及 Promise 缓存，04 预览台、03 视口和录制共用。
- 一个 URL 的并发请求合并，失败移出缓存。按引用计数持有模板，最后一个使用者释放后可逐出并 dispose 几何、材质和纹理。
- 每个人偶通过 `SkeletonUtils.clone` 创建独立骨架与 mixer；着色前克隆材质。实例可共享只读几何、纹理及原始 clip。
- 场景按稳定的 prim / 人物 ID 更新。切镜或切绑定时校验异步结果归属，丢弃迟到的实例并释放引用。
- `WebGLRenderer` 开抗锯齿、ACESFilmicToneMapping、sRGB 输出、PCFSoftShadowMap。半球光抬亮暗部，主方向光投柔影，补光保留衣色。
- 以米为单位、Y 向上。地面接影，编辑网格每格 1 m；场景调整大小时同步更新投影和标签坐标。
- 编辑相机到观察中心之间的墙、顶棚自动半透明，转离后复原。用实例材质隔离剖开效果，机位和录制始终显示实体。
- 提议中的人偶和部件显示橙色半透明线框，保留选中与导演关注标记。录制只装配已接受的数据。

### 视口与录制的共同输入

- 将现有 dolls 与 cleanSceneFor 的重复映射收为一处，输入为目标 shot、地点白模、人物资料和已解析的绑定。
- 编辑附加的高亮、提议和选中态单独传给视口，录制复用同一份实体变换。
- 两个相机共享采样结果。暂停拖动时间条只刷新指定 t，调整编辑观察角度只重新投影当前帧。

### 骨骼人偶与动作

- 默认加载 `/v1/creative/mesh2motion/files/human/model.glb`（由适配器走同源代理）。按静止包围盒高度缩放到 `heightM`，脚底中心与 at 对齐。
- `LiveVideo` 将 cast.pose、motionVaultId 和既有 doll.color 传入同一场景装配器。衣物取立绘主色，沿用缺图配色，保证红衣、蓝衣在成片中可分辨。
- `dollPose` 继续控制根节点，前 70% 从 at 移至 to，随后转向 facing；忽略动作 clip 的水平根位移，避免走两遍。
- 无绑定时走位段播 walk，到站或原地播 idle，坐姿播 sit。由目录解析实际 slug；缺少对应 clip 时以分节人偶呈现相应姿势。
- Mesh2Motion 从 `mesh2motionCatalog()` 按 `Sequence.rig` 取模型与 clips，human、dragon 分别匹配自身骨架。同一 slug 的不同 step 持有独立 action。
- 将 `t ∈ [0,1]` 映射到各 step.durationSec 的总时长；按累计段界取样，局部播放速度由 speed 控制，末帧停在序列末端。
- 到段界时启动下一 action，调用前一 action 的 `crossFadeTo`，过渡时间取进入段的 blendSec 并限于段长；零混合直接切换。
- 顺播时将 mixer 更新拆到每个途经的段界。倒拖、跳播及重录时重置 action 和 mixer 时间，从起点按相同段界推进到目标时刻。
- kalidokit 将 t 映射到首末 frame，按真实帧间隔采样。骨名映射到 human 对应关节，局部 XYZ 弧度转换至绑定姿态后做四元数插值。
- 缺失关节取静止姿态，未知骨名跳过。空 poses、无可用骨名及本批未支持的 posecode 按动作不可用处理。
- 首屏立即画同色、同高的 Three.js 分节人偶。模型、动作均就绪后在当前 t 整体换入；目录失败时保留占位体、走位和朝向。

### 模型与运镜

- 模型详情的 `content.entryPath` 必须命中 `files[].path`，取对应 url 加载 glTF/GLB；外置 buffer 与纹理按入口相对路径解析到同一清单。
- 测模板局部包围盒，box 目标外框取 s 的宽、高、深，cylinder/prism 取直径、高、直径。等比缩放至可容纳的最大尺寸。
- 将缩放后的底面中心移到 prim.c，绕该枢轴按 rotY（度）旋转，保留架上道具的 c.y。零尺寸或无可见 mesh 走白模回退。
- 无可用模型时以 `furniture.ts` 部件装配 PBR 家具，未命中家具模板时画 box、cylinder 或 prism，沿用材质及着色优先级。
- `camAt(cam, t, vaultKeys?)` 将有效 keys 按 frame 排序，同帧取末项。映射首末帧区间并线性插值 position 与 target，沿用 cam.fov。
- 令偏移量为 `cam.eye − keys[0].position`，给采样的 position、target 同加此偏移。首帧眼点落在当前机位，轨迹位移和观察方向保持原样。
- 单键为固定构图，空键或无效轨迹走原 `camAt` 的平滑 eye/target → end 插值，无 end 则固定。平移只消除源坐标偏移，长轨迹可用机位视图检查。
- 编辑层画锚定后的橙色轨迹和随 t 更新的 `CameraHelper`；移动 eye 即平移整条轨迹。绑定期间明确标记原 target、end 为备用机位，可编辑并在解绑后生效。

## 3. 编辑操作与「镜头」右栏

- 保留空白处左拖旋转、Shift 或右键拖动平移、滚轮缩放；`fit()` 根据房间、人偶及道具范围取景，空场恢复默认视角。
- Raycaster 命中次序沿用机位手柄、人物、家具。拖动物体时暂停轨道控制；pointerup 提交一次原 ops，取消拖动恢复原位置。
- 人物普通拖动改 at，Shift 拖动设 to。机位 eye、target、end 在原高度平面移动；数值精度与现有拖动一致。
- 家具子网格命中映射到所属 prim.id，沿原 c.y 调用 `onMovePrim`。壳体、虚影、贴地薄片沿用现有拖动限制。
- 2D 标签随 3D 投影对齐，保留选中反馈。机位视角在 16:9 有效画幅内构图，遮幅外的编辑空间不计入成片。
- 右栏「镜头」tab 中每位出镜人物有“公共库动作”，机位有“公共库运镜”；点选可拖家具后显示其名称及“公共库模型”。
- 按 `vaultAssets({type, status: 'active'})` 分别取 motion、camera、model3d，选项显示名称。每个控件提供“解除绑定”，提交 null。
- 按 ID 用 `vaultAsset(id)` 读取详情，核对 status、content.type 及内容。保存后回读镜头或白模；失败恢复已保存选项。
- 提议镜头只读，录制或提交中锁住相关绑定。切换地点或镜头时清除失效的家具选中态。
- 对已删除、404、类型不符或文件缺失的绑定，在对应控件旁提示“资产不可用，已使用默认动作／白模／起止机位”。
- 保留已存 UUID，允许换选或一键解除。重开镜头或从 04 返回时刷新状态，恢复的资产可再次生效；同一错误每次加载仅提示一次。

## 4. 离屏录预演

1. 点「录预演」时冻结目标 shot、其地点当前已接受的白模版本、衣色和绑定详情。逐镜录制按各自 placeId 取景，不借用当前选中镜头的房间。
2. 等待必要资源就绪，加载失败或超时则沿用上述回退并提示。锁定本次实例直到最后一帧，录制途中禁止异步替换造成人偶跳变。
3. 离屏 canvas 创建独立的 1280×720 WebGLRenderer，像素比为 1，使用机位相机和同一套灯光、阴影、几何及 `sample(t)`。
4. 成片只含地面、实体、人偶和道具。关闭标签、手柄、网格、轨迹、视锥、遮幅叠层、虚影与剖开透明材质。
5. 设 `N = max(1, round(durationSec × 24))`，按 i 从 0 到 N−1 渲染，`t = i / max(1, N−1)`。第一帧渲染后立即从同一画布取 PNG poster。
6. 本机 Chromium 优先用 WebCodecs 编码 VP9 或 VP8 并封装 WebM，每帧时间戳为 `round(i × 10⁶ / 24)` 微秒；等待编码队列腾空后继续采样。
7. 缺少逐帧编码器时可用 WebM MediaRecorder、定帧采样和手动送帧按 24fps 节拍录制。校验帧数与时长；不达标则提示重录，保留上次成功预演。
8. flush 后调用原 `uploadPreview(shot.id, video, poster)`，成功回读镜头条缩略图与回放地址；编码、取图或上传失败时可直接重试。
9. 成功、出错、切页中止均进 finally：停止录制和媒体轨，关闭 VideoFrame 与编码器，停止 mixer、uncacheRoot，释放实例、缓存引用及渲染目标。
10. 销毁离屏 renderer，调用 forceContextLoss 释放其专属上下文，移除 canvas 与监听；只清理本次所有的资源，在线视口和 04 转台继续可用。

## 5. 分批交付

| 批次 | 负责人 | 交付边界 |
| --- | --- | --- |
| Batch 1 | DSH | creative.ts 三个可选字段、world.ts 写入校验、takes.ts 兼容及针对性单测。提交后旧前端可独立运行。 |
| Batch 2 | Claude Opus 5.5 | 共享 Three.js/GLTF 加载模块与 04 接入，Viewport3.tsx 舞台和离屏录制，LiveVideo.tsx 绑定/回读，video-live.css 标签与控件。 |

Batch 1 交接时给出通过的 ops 与候选测试名。Batch 2 用同一组绑定数据对照机位预览、PNG 和 WebM，核实三者取景一致。

## 6. 验收清单

- [ ] 契约与回归：旧镜头、旧白模、旧候选直接读写；三字段逐一验证缺省、null、UUID 及非法值 400，失败后版本和镜头内容不变。
- [ ] ops：绑定、拖动、解除、刷新各执行一次；其他人物、to、fov、end 与家具变换仍在，白模升版一次。
- [ ] takes：同一旧镜头逐字比对 prompt 与原 shotHash；绑定后红蓝颜色、图片序号、@视频1 对应正确，重录得到新的 previewId。
- [ ] 工程：仓库根运行 `pnpm exec tsc -b`、`pnpm test`、`pnpm build`；04 模型转台、序列混合、姿态与运镜预览仍可打开。
- [ ] 本机真实 Chromium：同镜两位不同衣色人物，独立播放；human 跨两个 step 混合、dragon、kalidokit 各验一次，往返拖到同一 t 姿态一致。
- [ ] 绑定一件 Poly Haven 模型，检查尺寸、底面、旋转和拖动保存；绑定拆解运镜，确认第一帧 eye、末帧位移和视锥与机位预览相符。
- [ ] 逐项操作旋转、平移、缩放、fit、人物起终点、三个机位手柄、家具点选拖动；检查剖墙、虚影、2D 标签与 16:9 构图。
- [ ] 把三类已绑定资产移入回收站并刷新，各自显示提示且舞台可操作；恢复后重载，再解除绑定。目录断开时仍见同色分节人偶。
- [ ] 录 3 秒样片：解码为 1280×720、72 帧、24fps 的 WebM；PNG 与首帧构图一致，逐帧核对跨段混合、贴地道具、移动机位和干净画面。
- [ ] 刷新后镜头条可回放；走现有出片链路，核对转码 MP4 可读、候选 basis 指向本次 previewId，Seedance 请求以该视频作为 @视频1。
- [ ] 连录十次并中途取消一次，确认无黑帧或上下文耗尽；释放后存活的离屏上下文归零，视口与 04 预览仍能操作。
