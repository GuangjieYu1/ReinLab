# 45 · 03 视频舞台跟手操盘与出片参考图明牌

分支 `codex/creative-7` · 接 43 的 Three.js 舞台与 44 的公共资产引用 · 零数据库迁移。

作者在编辑视角挪机位、转人偶、摆家具时，右下角同步显示这一镜会拍到什么。
按下「出片」前，能逐张核对 Seedance 的参考图、画内人物与画风，也能当场换图或选「不传」。

## Batch 1 · DSH（契约、后端、定向单测）

### 镜头上的参考图选择

在 `packages/contracts/src/creative.ts` 扩展现有 Shot，随世界文档 JSON 读写。存量镜头直接按自动模式读取。

| 可选字段 | UUID | `'none'` | `null` 或缺省 |
| --- | --- | --- | --- |
| `Shot.vaultSceneId?: string \| null` | 指定 04 场景 | 跳过场景图 | 当前地点匹配本档案钉入的 04 场景 |
| `Shot.cast[].vaultCharacterId?: string \| null` | 指定该演员的 04 人物，优先于 01 | 跳过该演员的图 | 优先 01 选中立绘，再匹配本档案钉入的同名 04 人物 |

- 在 `world.ts` 的 `validateShotVaultBindings` 接入两字段，复用现有 UUID 格式判定，仅对这两处放行字面值 `'none'`。
- `shot.add`、`shot.update` 均先校验本次输入，再进入任何 tolerant 几何容错。空串、其他字符串及非字符串非空值均整批返回 400 `INVALID_INPUT`，指出 `vaultSceneId` 或 `cast[i].vaultCharacterId`。
- 更新镜头可只传场景字段。更新人物沿用完整 cast 数组浅替换，调用方保留其余成员、走位、动作绑定和已有参考图选择。

### 一个解析结果供预览与出片使用

从 `takes.ts` 的 `runTake` 提取只读查询 `resolveTakeRefs(client, account, dossier, shot)`。同一有序结果包含图片来源、可读取的文件标识、人物归属、画内判定和世界画风。

1. 按 cast 顺序复用 `castInView(camera, at, to)` 及现有兜底（全员判为画外时按全员画内）。画外人物仍列在 cast，只在提示词里交代画外，不占图片编号。
2. UUID 从本账号活跃公共库按 ID 和对应类型读取，允许直接选尚未钉入的资产。自动模式沿用现有钉入范围、人物名/别名及地点名匹配顺序。显式资产失效、类型不符或无可读图时显示未取到图，保留原选择供作者更换。
3. 01 取可读立绘一张；自动模式缺图继续查 04。04 人物优先三视图，再按 refs 顺序补图，同路径去重，每人最多两张；场景取一张。沿用账号文件读取与安全相对路径校验。
4. 总计最多九张；有可用场景图时为其留最后一席。先按 cast 顺序收人物图，再追加场景图，仅对实际可读且入选的图从 1 连续编号。空槽、画外和「不传」均不占号。
5. 在 `creative-api.ts` 的镜头路由旁新增 `GET /v1/creative/worlds/:dossierId/shots/:shotId/take-refs`。沿用账号与档案鉴权，从该档案加载已保存镜头；镜头不存在返回 404。查询只读，不建候选、不转码、不调用供应商。

GET 的响应约定如下（公共字段类型放入契约）。

| 字段 | 内容 |
| --- | --- |
| `artStyle` | 当前世界的画风文本，空值表示 Seedance 默认实拍电影质感 |
| `refs[]` | 发图顺序；每项含 `index`、`kind: 'character' \| 'scene'`、`entityId`（场景为 null）、`thumbUrl` |
| `cast[]` | 每人含 `entityId, name, inFrame, source, vaultAssetId, thumbs`；thumbs 为该人入选的 `{ index, thumbUrl }` 列表 |
| `scene` | `{ placeName, source, vaultAssetId, thumbUrl }`，无入选场景图时 thumbUrl 为 null |

- `source` 取 `portrait / vault / none / unavailable`，分别表示 01、04、明确不传、无可用来源。下拉当前选择读 Shot；画内状态和图位上限以 `inFrame` 与实际入选列表表达。
- `vaultAssetId` 指解析到的本账号 04 原件，其余为 null。URL 全部指向同源 `/v1/creative/...` 文件接口；GET 只序列化展示字段。
- `runTake` 直接消费该查询，一次解析后按 refs 取字节构造 `refImages`，用同一 cast 的编号、画内标记、场景编号和 artStyle 调 `promptOfTake`。保留人偶衣色映射。若已编号文件在提交前失效，候选报错，避免错号发片。
- `basis.refImages` 的旧结构只容纳立绘版本，按实际入选的 01 图填入；04 图的编号反映在实际提交的 prompt 中。

## Batch 2 · Claude Opus 5.5（前端）

范围为 `Viewport3.tsx`、`LiveVideo.tsx`、同目录 `adapter.ts`、`video-live.css` 及 `src/data/creative-live.ts`。

### 编辑视角右下角的 16:9 机位监视器

1. 仅在 `mode === 'editor' && cam` 时显示 PiP。沿用主视口的 canvas、WebGLRenderer、stage 和 rAF；每个刷新帧只做一次 `sample(p.t, p.scene)`，再画编辑视角与机位，连续操作目标 60 fps。
2. 主视口照常剖墙、绘制手柄。第二遍用独立的 16:9 相机参数，按 `camAt(p.cam, p.t, p.scene.vaultCamKeys)` 设置 eye、target、fov。机位视角也按录制的 16:9 取景，宽高比不符时留边。
3. 用画布逻辑尺寸计算右下矩形（WebGL 原点在左下），调用 `setViewport`、`setScissor`、`setScissorTest(true)`；在矩形内清颜色和深度，再渲染，缩放窗口与高 DPR 下覆盖区仍对齐。
4. 机位遍隐藏 helpers，以及挂在 scene 或模型节点下的网格、房间轮廓、描边、提议虚影；2D 标签层裁出 PiP 区。关闭剖墙，恢复墙和顶棚的实体材质、深度写入与投影，遵循 `recordShot` 的可见内容。
5. 画完恢复全画布 viewport、scissor 状态、编辑辅助物及剖墙；主相机投影和拾取仍对应编辑视口。折叠时跳过第二遍绘制，只留下展开按钮。
6. PiP 内提供折叠/展开和「机位视角」。仅监视器及按钮拦截指针、触摸和滚轮；其余区域照常选取、拖动、环绕。切机位后 PiP 隐去。

### 连续微调与一次提交

输入事件同步写最新本地值并请求下一绘制帧（0 ms 防抖）；主视口与 PiP 读取同一份 live 数据。一次拖动从按下到松手只提交一项 op。

| 对象 | 控件与范围 | 实时效果与落盘 |
| --- | --- | --- |
| 机位 | 高度 eye.y 为 0.2 m～层高减 0.1 m；看向高度 target.y 为 0～层高；fov 为 20°～75° | 写 camera draft；显示米数、角度及随视角变化的「偏长焦 / 标准 / 偏广角」提示；松手一次 `shot.update` |
| 人物 | 当前镜头每人一行。点人偶高亮对应行；facing 为 0°～359°，保留 ↺/↻；姿态「站 / 坐 / 走」 | 写 cast draft，沿用走位时序；朝向松手一次 `shot.update`，姿态按钮每次点击提交一次。采样即时反映姿态，原地走与已有终点走位均可预览 |
| 家具 | 点中非壳件 `selPrim` 才显示；rotY 为 0°～359°；等比缩放 0.4×～2.2×；底面离地 c.y 为 0～层高减当前家具高 | 扩展 `primMove / primDraft` 携带 c、rotY、s 的变更；实时驱动 `sample(t, live)`；松手一次 `whitebox.prim.update`，只提交所改字段 |

- 每次按下缩放时冻结原始尺寸 s₀，从 1× 起按 `s = s₀ × 倍率` 计算。圆柱/棱柱保留第三维 0。用整体节点的统一倍率带动白模和异步替换的 GLB，枢轴仍在底面中心。
- 装配键使用已提交的尺寸；拖动中的尺寸走 live 变换，避免每个输入事件重装几何或重载 GLB。提交回读后重设基准，避免把倍率再乘一次。
- 走现有房间轮廓与层高校验。后端拒绝时清掉临时变换，回读白模，两视图一起回弹并展示原错误原因。
- 提交取 ref 中最后一个输入值；键盘调节在操作结束时提交，避免 blur 重复写。取消拖动或切镜时丢弃未提交值，沿用提议镜头、录制中和提交中的编辑锁。
- 改动会影响预演画面时沿用重录提示，让作者更新送进 Seedance 的 `@视频1`。

### 「本次出片参考图」条

1. 适配器增加 `takeRefs(shotId)`；真实适配器读取 GET，逐个对 refs、thumbs 和场景缩略图应用 `viaBackend`。使用现有 `vaultAssets` 获取本账号活跃 character / scene 下拉候选。
2. 在「出片 · Seedance」按钮正上方按 refs 顺序显示缩略图及 `@图片1 / @图片2 / …`。每个角色显示名字、「画内 / 画外」、图来源和图片编号；场景显示地点、质感缩略图或缺图状态。
3. 人物、场景各有「自动 / 指定 04 资产 / 不传」选择，以 null、UUID、'none' 提交一次 `shot.update`。画外人物可预选以后入画的参考，不产生当前镜头的图号。
4. 同条显示当前世界画风，原地编辑并确认后调用 `world.set({ patch: { artStyle } })`；清空写 null，显示「默认 · 实拍电影质感」。
5. 进入已保存镜头及相关提交成功后刷新 GET；拖动中只做本地绘制。按档案、镜头与请求次序忽略过期响应。解析中或失败时显示状态及重试入口，明牌就绪后沿用原有出片条件。

## 验收清单

### Batch 1 · 定向回归

- [ ] 在现有 creative API 测试中覆盖 add/update、宽容模式、旧镜头缺键、null、'none'、合法 UUID；非法值返回 400、字段路径正确、同批无部分写入。旧动作/运镜/模型绑定仍拒绝 'none'。
- [ ] 对同一镜头比较 GET、提交边界的 refImages 文件顺序与 prompt 图号；覆盖显式未钉入资产覆盖 01、自动立绘及钉入回退、场景替换、不传、失效文件与账号隔离。
- [ ] 覆盖画内/画外混合、全员画外兜底、九图上限及场景末位；断言 GET 无供应商调用，接口只返回同源缩略图。
- [ ] 定向运行 `pnpm exec vitest run services/control/test/creative-api.test.ts`，类型检查 `pnpm exec tsc -b`。

### Batch 2 · 本机真实 Chromium

1. 打开有家具、人物和已绑运镜的镜头；拖时间轴并播放。同一进度核对 PiP、机位视角和录制帧的构图、实体墙顶、姿态及模型；辅助物只在编辑区。展开/折叠不增加 WebGL 上下文。
2. 拖动 PiP 内外、调整窗口、折叠再展开、一键切机位再返回。核对主视口拾取正确，监视器内操作不挪动舞台。
3. 拖三项机位滑杆、人物朝向及三项家具滑杆；两视图逐帧跟随，本机 60 Hz 下检查连续操作帧率。网络面板确认拖动期间零写请求，每次有效松手一次 ops，刷新后数值一致。
4. 点不同人偶，对应行高亮，试站/坐/走和 ↺/↻。分别缩放白模与已绑 GLB 的家具，核对底面、比例与落盘尺寸；触发一次层高拒绝，核对两处回弹和原因。
5. 依次选择自动、另一 04 人物/场景、「不传」，修改并清空画风。核对每次明牌与 GET 的编号、来源、画内标签及画风一致；快速切镜无串图。有预演且预算允许时出一条草稿，核对实际出片 prompt 的图号。
