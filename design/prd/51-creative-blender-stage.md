# PRD 51 · 03 分镜的 Blender 舞台

作者在网页拖动人物、摆机位和看运镜，解语花用 bpy 建景或改景。每个地点交付可在 Blender 继续编辑的全精度原件和浏览器用的静态代理。每镜预演从原件渲染，仍从现有「录预演 → 出片」入口使用。验收看同机位的投影、动作、可编辑原件与实际帧率；材质和灯光以原件为准。

## 1 · 地点资产与提交边界

在 `creative_world.document` 的地点实体 `Entity.place.blenderScene?` 增加下列可选记录。旧文档缺键或为 null 时，继续使用原 `room`、`Whitebox.version/prims: WhiteboxPrim[]`、模型绑定、编辑与录屏。建景由作者或解语花显式发起。保留旧积木数据，不将其自动拼进新代理。`save_stage` 继续摆白模或写 shot，局部更新地点时须保留 blenderScene；两个舞台的版本独立。

| 字段 | 含义 |
|---|---|
| blendFileId, previewGlbFileId, scriptFileId, checkFileId | 必填，依次指向全精度 scene.blend、自包含 preview.glb、本次实际执行的 UTF-8 .py、全精度场景的 check.jpg |
| version, baseVersion, updatedAt | 地点内成功发布从 1 递增；记录输入版本（从零为 0）和控制面 ISO 时间 |
| sourcePolyCount, previewPolyCount | 同一口径的三角形数：求值后的可见实例按实例累计；代理按最终 GLB primitive/实例重新计数 |
| bounds | 全精度静态场景世界 AABB，{min: V3, max: V3}，舞台 Y-up、米；排除拍摄辅助物 |
| previewMaxBytes, previewBytes | 发布上限和实际字节数，默认 16 MiB；代理目标 ≤ 100,000 三角形，纹理长边 ≤ 1024 px |
| previewGlbUrl, checkUrl, blendDownloadUrl | 读取 DTO 按已提交 ID 派生。前端用现有 fileUrl 解析，服务端只接受文件 ID 或地点引用 |

沿用 `saveImage/readImage`、内容散列、账户/卷宗和 `creative_image_file`。原件用 application/octet-stream，保留现有 .bin 磁盘映射，下载文件名 scene.blend；为 model/gltf-binary、text/x-python 增加对称 .glb/.py 映射。图片和 MP4 走既有 MIME。禁止把同一 octet-stream 全局改映射成 .blend，以免旧二进制失读。脚本只作为附件提供。

产物齐备并校验后，在短事务重读 world，校验地点存在及 expectedVersion，局部换指针并走现有修订/刷新机制；冲突回 409，失败沿用上一版。构建与渲染期间不持 world 锁。预演记录可加可选来源版本用于提示「场景已更新，可重录」；普通批录仍只补缺，有旧片时可显式重录。并行编辑 shot 时逐镜比对输入快照（含地点版本、人物/动作和运镜资产版本、机位、时长、原 previewId），过期结果不覆盖新编辑。

## 2 · 同一个镜头的空间与时间

1. 两端右手系，1 单位 = 1 m，原点相同。Three → Blender 为绕 +X 旋转 90°，即 **C(x,y,z)=(x,−z,y)**；逆变换 **C⁻¹(X,Y,Z)=(X,Z,−Y)**。位置与方向同式；已有完整旋转矩阵换基为 C R C⁻¹。房间 outline 的 (x,z) 对应 Blender 地面 (x,−z,0)。保留地点局部坐标，勿再应用地理 heading、居中或单位缩放。
2. facing 是度，0 朝 Three −Z，90 朝 +X。设 θ=facing·π/180，则 Three 前向 (sinθ,0,−cosθ)，Blender 前向 (sinθ,cosθ,0)。将模型先校准到 Blender +Y，再给外层根绕 +Z 旋转 **−θ**。普通积木 rotY 是 Three 正向旋转，映射为 Blender 同号 rotZ。现有真骨骼人偶取 at.x/z 贴地，Blender 沿用同一落脚规则；如支持 at.y 抬高，须两端同时采用 C(at)。
3. 使用输出画框 16:9、方像素、无镜头偏移，裁剪 .05–400 m。E=C(eye)，T=C(target)，摄像机局部 −Z 指向 normalize(T−E)，局部 +Y 为世界 +Z 在成像平面的投影。正俯视等奇异角度直接换算 Three lookAt 得到的正交相机基（三列世界向量分别乘 C），避免两端自行选上向；eye=target 报镜号。fov 是**垂直角度**。令 v=fov·π/180、a=W/H，水平角 h=2 atan(a tan(v/2))。固定 Blender HORIZONTAL sensor fit、sensor_width=36 mm，lens=36/(2 tan(h/2)) mm；逆推 v=2 atan(36/(2 lens a))。例：垂直 60°、16:9 对应约 17.54 mm。
4. 每镜 N=max(1,round(durationSec×24)) 帧，索引 i=0…N−1，t=i/max(1,N−1)。把现有 camAt、cleanCamKeys、between 和 dollPose 的纯计算提为两端共用的 TS 求值器，控制面逐帧交给 Blender。无 keys 时用 smoothstep s=t²(3−2t) 插值 eye/target 到 end，无 end 固定。vaultCameraId 解出 vaultCamKeys 后按 frame 升序、同帧取末；一个有效键保持 shot 起点；多键按 f=f0+t(fLast−f0) 分段线性采样 P、Q。令 α 为 shot 与首键视线的 atan2(dx,dz) 之差（水平方向任一长度 < 1e−4 则为 0）。输出 eye+Ry(α)(P−P0)、target+Ry(α)(Q−Q0)，再各乘 C；fov 恒用 shot 值，end 留作无键备用。
5. 代理仅导出地点静态可见物，启用 export_yup，GLTFLoader 在原点、单位缩放、恒等旋转直接挂载。两端均不额外翻轴，也不调用按积木尺寸缩放的 fitModel。对齐验收用左右不对称的门角、窗角和脚点，在同尺寸画框首、中、末帧比较同一世界锚点投影，容差 1 px。独立检查表面简化后轮廓与脚底有无明显穿插。[Blender glTF 导出参数](https://docs.blender.org/api/main/bpy.ops.export_scene.html)

## 3 · 本机执行器与发布管线

**发现与隔离。** 在 services/control/src/creative/blender/ 集中实现探测、执行、后处理及镜头装配。依次查 REINLAB_BLENDER_BIN、/Applications/Blender.app/Contents/MacOS/Blender、PATH；解析绝对路径并以 --version 探测。首版以 4.5 LTS 为验收基线，其他版本按实际探测的 glTF、EEVEE、无头 GPU 能力启用。探测缓存实际版本、引擎、GPU 后端及可用原因；Apple Silicon 优先 Metal，Cycles 单列可用设备。缺 Blender、隔离或 GPU 初始化失败只禁用对应能力，控制面、旧白模及已有代理照常打开。

父进程按本次授权从存储复制输入。每任务独立临时目录，HOME/TMPDIR/Blender 用户目录重定向，固定最小 PATH 与 locale，子进程环境从空表构造，凭据、DB URL、宿主环境一律不传。以 argv 启动，无 shell，--background --factory-startup --disable-autoexec，固定受信入口，失败返回非零。实施时在 macOS 用操作系统进程沙箱（如受限 sandbox-exec profile）限制只读 Blender/系统运行库和指定输入，只写任务目录，禁止网络、额外 exec 和访问宿主用户文件；实际验证可运行 Metal。无可用隔离则禁止执行生成脚本。Python 代码有宿主进程权限，关闭自动运行仅处理文件内嵌脚本。[Blender 脚本安全说明](https://docs.blender.org/manual/en/3.6/advanced/scripting/security.html)

对生成脚本先做 AST 白名单，只开放 bpy/bmesh/math/mathutils/random 的建模调用及必要语言结构，逐项开放建模、材质、灯光操作。拒绝 subprocess、os.system、urllib、socket、动态导入、反射、eval/exec、open、任意 bpy 文件/脚本操作与间接路径属性。可信驱动独占导入、保存与导出；文件名固定，验证真实路径与普通文件类型，拒绝符号链接及越界依赖。建景整任务 120 s，单镜整任务 180 s；超时终止整个进程组并清理临时目录。默认 .blend ≤ 256 MiB、脚本 ≤ 256 KiB、每张 JPEG ≤ 4 MiB、MP4 ≤ 64 MiB、工作目录 ≤ 1 GiB；执行中监测占用，发布前再验格式与大小。本机重任务串行；工具执行费 ¥0，不创建花钱确认卡。

**blender_build_scene。** create 从空场景开始；edit 按 expectedVersion 取当前 .blend 只读副本，保留未触及的物体、材质和灯光。生成脚本只做本次建模。可信 post_export.py 依次：

1. 固化米制与场景原点，打包纹理等依赖，检查丢失/外链，保存全精度 scene.blend，计算 bounds 与原三角形数。
2. 在独立副本求值实例/修改器，保留物体世界变换、门窗轮廓与 UV/材质槽；按面数分配 Decimate 预算，纹理等比降至 1024 px，自包含 GLB 使用 glTF PBR 近似原材质。受预算限制仍过大则继续降低代理质量，触底仍超限回报面数、字节与失败原因。仅本地导出编码器和前端本地解码器均可用时启用 Draco，默认关闭。
3. 从全精度原件按指定观察机位或包围盒取景拍 check.jpg。重新打开原件验证依赖、解析 GLB 验证三角形/大小，发布三件资产和源脚本，返回版本、统计、校验图和原件下载链接。作者看图后可直接追加一句修改要求。

**blender_render_preview。** 取目标 shot.placeId 对应版本的原件副本；输入解析冻结于开工时。真实字段是 cast[].motionVaultId，缺键/null 都可读；不得引入第二个 vaultMotionId。人物身高/体型、立绘中段衣色、公共库人物回退色与 LiveVideo/takes 共用解析规则，显式绑定失效须报人物和原因。

| 动作 | Blender 装配与采样 |
|---|---|
| Kimodo | kimodo.ts 的 SOMA/G1 GLB 是节点父子树、根 translation 与各节点局部 xyzw rotation，30 fps 的 LINEAR 轨，**没有 mesh/skin**。按节点和静止 offsets 建可见关节/连杆及躯干，绑定到动画层级；依 buildKimodoDoll 在原始数据空间判静止上轴、按中立身高校尺、左右关节校正首帧朝向、扣首帧水平根位移并一次落地，再统一换基。按 t×clipDuration 采样（四元数球插值），保留后续真实根位移、转身和跳跃；外层只放 at 和 facing，忽略 to。 |
| Mesh2Motion | 按 sequence.rig 加载目录 modelUrl 的蒙皮模型与匹配 slug 的动作，保留骨架、权重和材质，复现 buildRigDoll 的 +Z 模型朝向校正 180°、身高与落脚。按 t×序列总时长、step.durationSec/speed/blendSec 采样交叉淡化；剥离根骨水平位移并保留竖直起伏。外层用 dollPose 前 70% 平滑走到 to，随后 15% 转到 facing。poses 分支按现有骨名、静止姿态和四元数插值；未绑定按 stand/sit/walk 回退。 |
| 输出 | 帧 1…N 设置同一批已采样的机位、朝向与姿态，在原件副本用 EEVEE Next 渲染，默认 1280×720、24 fps，编码 H.264/yuv420p 的 previz.mp4，首帧为 poster.jpg。可选 Cycles 单帧看图或整镜纯 3D 视频，沿用同一超时；单张仅返回图，不写视频预演。 |

校验能解码、帧数/时长和封面后沿用现有文件 URL，原子写 shot.preview = {previewId,url,posterUrl,at,mime:'video/mp4'}。takes.ts 从 url 最末段取 fileId，经 readImage → transcodeToMp4 → TOS → Seedance reference_video；以真实 MP4 验证现有转码入口，并保留旧 WebM 支持。渲染完成即止，后续 generate_take 仍单独受付费确认和预算约束。

## 4 · 控制面、解语花与 03 接线

下表路径中 W 为 /v1/creative/worlds/:dossierId。沿用账户鉴权、卷宗归属与现有文件读取入口。

| 方法与路径 | 输入与结果 |
|---|---|
| GET /v1/creative/blender/status | 返回 available、version、backend、engines、build/render 能力和 reason，未安装也返回 200 |
| POST W/places/:placeId/blender/build | {mode:'create'或'edit',expectedVersion,script}；create 要求新地点版本 0。同步返回 blenderScene DTO、checkUrl 与 costCny:0 |
| GET W/places/:placeId/blender/download | 从该地点已发布的 blendFileId 提供 attachment; filename="scene.blend"，未建返回 404 |
| POST W/shots/:shotId/blender/render | {engine?:'eevee'或'cycles',output?:'video'或'still',force?:boolean}；默认 eevee/video，成功返回 shotId、preview 或单帧 fileUrl |
| POST W/scenes/:sceneId/blender/render | {workId,shotIds?,force?}；仅同作品同场，按 n 逐镜，缺省补缺，force 重录。逐镜返回 rendered/skipped/needsWebGL/failed 与原因、preview；中途失败保留已成功镜头 |

耗时的 scene 接口返回 202 + jobId/statusUrl；GET statusUrl（W/blender/jobs/:jobId）读进度及上述逐镜结果，控制面重启后未完成镜头可用补缺重新提交。以账户/卷宗/镜头和输入版本合并重复在途请求。单镜与建景的客户端等待应覆盖执行上限与排队，批任务由轮询/现有事件刷新，避免旧的 110 s 浏览器等待和 150 s 工具总超时截断 Blender；解语花超出单轮等待可返回进行中与 jobId，终态再报告成功。

- assistant-session.ts 注册两个工具的 schema、名称、dispatch 和超时；companion-vault-tools.ts 接零费分支，复用相同服务。blender_build_scene 接 placeId 和 build 请求，返回可查看的 check 图引用；blender_render_preview 接 shotId 或 workId+sceneId，互斥。save_stage 返回的 shotId 可直接使用。
- record_scene_previews 沿用现有镜号解析、同场校验、force 与补缺语义。按每镜所属地点分流；有 blenderScene 的镜头控制面直接渲染，无需 03 前台；仅无原件记录的镜头发送现有 creative.director_cmd(record_previews)，只对该子集等待浏览器回传。混合场汇总实际完成镜号与失败原因。原件丢失、Blender 不可用或超时提示修复并重试，保留上次 preview。
- LiveVideo.tsx 在当前地点显示「低模预览 · 原文件全精度」及「下载 .blend」。单录、重录和 recordBatch 共用按 shot.placeId 分流的方法；手动批量在浏览器直接处理 WebGL 子集，不再向自己发导演指令。保留既有进度、刷新、录未录预演和播放操作。
- Viewport3.tsx 从 Scene3 接 previewGlbUrl/version，以 stage-assets.ts 的 acquireGltf/releaseGltf 成对装卸；保留原点与世界变换。代理代替房间壳、地面白模及积木模型；保留编辑网格、镜头画框、人物与机位手柄。代理加载失败显示重试；切地点/版本时丢弃迟到加载结果。代理作为整体只读，几何修改回到建景工具。

## 5 · 三批交付与本机验收

以下是各批实施后的命令。使用真实创作卷宗和已登录的本机控制面；若控制面要求会话，在同源已登录页面发同一请求。BASE 为本机控制面，D、P、S、SC、WORK 为实际卷宗、地点、镜头、场与作品 ID，SCRIPT 为作者的真实建模 .py。每批由 DSH 实施并跑相关测试，Agy 在实际入口验收后再开下一批。

**Batch 1 · 执行器、地点契约、双轨发布。** 提前接通 status/build/download 三个薄路由，供真实验收。针对坐标、版本冲突、限额及失败保留原版本写普通单测。

```sh
pnpm exec vitest run services/control/src/creative/blender
# 本机控制面启动后
BASE=http://127.0.0.1:3001
W="$BASE/v1/creative/worlds/$D"
curl -fsS "$BASE/v1/creative/blender/status"
jq -n --rawfile script "$SCRIPT" '{mode:"create",expectedVersion:0,$script}' |
  curl -fsS --json @- "$W/places/$P/blender/build"
curl -fsS "$W/places/$P/blender/download" -o /tmp/reinlab-scene.blend
```

打开下载的原件并核对 check.jpg 中的门窗、灯光和材质；用 edit、版本 1 及真实修改脚本再建一次，确认未编辑物体仍在、代理符合预算，旧白模地点能打开。用超预算场景确认失败不换版本。

**Batch 2 · 动作、全精度预演、API 与工具。** 选一场真实镜头，分别绑定带位移 Kimodo、Mesh2Motion 序列和带 vaultCamKeys 的运镜；让解语花用 save_stage 的镜号录预演。

```sh
curl -fsS --json '{"force":true}' "$W/shots/$S/blender/render" |
  jq -er '.preview.url' | xargs -I '{}' curl -fsS "$BASE{}" -o /tmp/reinlab-previz.mp4
ffprobe -v error -select_streams v:0 -show_entries stream=codec_name,width,height,r_frame_rate,nb_frames -of json /tmp/reinlab-previz.mp4
jq -n --arg workId "$WORK" '{workId:$workId}' |
  curl -fsS --json @- "$W/scenes/$SC/blender/render"
```

按返回的 statusUrl 查逐镜结果。检查衣色、走位总距离、停步转身与相机首中末帧，Kimodo 有可见身体且不会走双程。确认 MP4 与 poster 可回放、Seedance 原有取片及本地转码可用（复用 takes 相关测试）；真实付费提交仍由作者发起。检查无 Blender 时 status 给出原因、旧片仍可播放。

**Batch 3 · 网页代理与混合场联调。** 两个终端分别运行 `pnpm dev:control`、`pnpm dev`，打开实际创作台 03。选同场两个不同地点，一处有 Blender 原件，一处只有白模。

验收「意思到了」：拖机位时只加载代理；在目标 Apple Silicon 本机、60 Hz 屏幕、实际视口，预热后连续拖动 10 秒，以浏览器 Performance 检查平均帧率约 60 fps（≥58）并观察有无持续卡顿。比较同画框锚点符合 §2，再点「录未录预演」并用解语花重录一次：两条路径各镜只生成一份结果，旧场走浏览器，新场即使关闭视口也能由控制面完成。下载 .blend 可继续编辑；全程本地预演 ¥0。
