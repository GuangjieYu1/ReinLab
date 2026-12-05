# PRD 46 · 创作台共创顾问

档案 `f100ee7b` 的百年短片讨论用了 12 轮，积了 13 条提议，最后还有 4 张互相冲突的待确认卡。作者只想定下年份和房间，再去写第一场。验收以这条路径为准。

## Batch 1 · DSH 后端

### 1. 一轮定稿，一次保存，一键撤销

- 在 `assistant-session.ts` 给 advisor 注册 `save_world`。作者已定的内容每轮合成一次调用；仅探索时零写入。保留 `propose_setting`、`propose_basemap`、旧提议预览与审批入口，兼容存量会话和测试。
- 输入字段均可选：`worldTitle, artStyle, entities[], removeEntities[], events[], removeEvents[], rules[], removeRules[]`。实体项支持 `id?, kind, name, aliases?, parentName?, level?, look?, summary?, room?, mergeFrom?[]`。未给的字段保留原值，显式 `parentName:null` 才解除归属。
- 服务端先按 id，再用去首尾空白的名字与别名精确匹配现有实体和本批实体。唯一同类命中保留 id 并更新，零命中新建；改名保留旧名为别名。多义或跨类型碰撞返回候选名称和类型供顾问消歧。原始 `entity.add` 的 409 契约保留。
- `worldTitle/artStyle → world.set`；`look → person.look`。嵌套 patch 保留既有立绘、局部地图等字段。先建父级再解析子级，支持本批新建对象的名称引用；拒绝自指、循环和找不到的显式父级。服务端在批内解析新 id，模型无需传 UUID。
- `room:{widthM,depthM,heightM}` 接受有限正数并沿用层高校验（0.5 < h < 30）。用 `place.room.set` 写局部米制四角 `[−w/2,−d/2],[w/2,−d/2],[w/2,d/2],[−w/2,d/2]`、height=h；新房间 origin=null、heading=0，已有房间保留原点和朝向。局部尺寸无需经纬度。
- 事件沿用 event 字段，按 id 或唯一标题 upsert，改标题用 id；删除按 id 或唯一标题。规则传 `{text,replaces?}`，同文去重；replaces 优先按 id，再按唯一文本关键词定位，用 `rule.set` 保留原 id 并同步更新适用条件。删除沿用同样定位规则；显式目标缺失或多义时整批不写。
- 对已确认同一对象的旧重复记录，`mergeFrom` 指定并入项，保留主项 id、别名与有效信息，先重连事件、关系、父子及其他现存引用，再删副项。涉及无法迁移的作品/白模绑定就保留两项并解释差异。规则同义且适用条件一致才合并，作者改口用 replaces。删除沿用 `IN_USE`；已有待确认提议仅在可明确判定被本次定稿取代时同批拒绝，并纳入撤销。
- 在 `service.ts/world.ts` 用同一账户事务锁定世界，按顾问读取的 baseRevision 校验、解析并调用一次 `applyBatch`；沿用全量检查、操作日志、`creative.op/check` SSE。任一步失败全批回滚；409 后重读再判断，禁止拿新 revision 盲重放。无差异不增版、不发撤销。以 run + turn 作为本轮保存幂等键，重试取原回执。
- **零数据库迁移。** 在本批第一条 `creative_op.detail` JSONB 附服务端 undo 记录：随机 token、本轮幂等键、提交 revision、摘要，以及每个变动对象/字段的前后像（含副作用及删除项原顺序）。仅记录本批差异；避免整份文档恢复覆盖路网后台状态。内部恢复操作限服务端使用。
- `POST /v1/creative/worlds/:dossierId/undo` 收 `{undoToken,baseRevision}`。同账户、同档案加锁查 token；仅当前 revision 等于提交 revision 且后像仍匹配才恢复。恢复写入为新 revision，复用批次日志、全量检查及 SSE，返回 `{revision,check}`。并发改动回 409 `REVISION_STALE` 带最新快照；越权/未知 token 回 404。成功消费记入同事务日志，重复点击返回原成功结果。
- 工具成功返回的 `{summary,revision,undoToken}` 附在该轮 `assistant/message` 的可选 `worldSave` 字段（与 message 正文并存）。摘要用名字写实际差异，如「记入《回声》、两个年份和一间放映室」。提交后即使模型中断，仍从本轮保存日志补发同一回执；失败禁止声称已记入。

### 2. 时间和整理边界

- `story-time.ts` 对 trim 后整串匹配 `^(约\s*)?([0-9]{4})年?$`，取公历 0001–9999。在进入年号解析前分流；沿用 StoryTime，t 为年初排序锚点，range 为当年首分钟至末分钟，certainty=range，original 留原文。显示 `2016年` 或 `约2022年`，约字保留。检查涉及先后/赶路时只在整个区间都不可能才判硬冲突。
- 独立的「百年后」「多年后」按整串识别，label/original 留原文，t=null、relative=null、certainty=unknown，可保存可回读；不猜基准事件或偏移量。带明确参照的「出城后三天」仍走现有相对解析。保留完整日期、自定义纪元、范围、时辰、年号与非法闰月候选的既有行为。
- 重写 `ROLE_PROMPT.advisor`：「先默判作者定了什么，只记已定内容。接住作者刚说的画面，用一两句回应；需要推进时只问一个故事问题，可以不问。假设留在对话。层级、局部原点等技术默认值自己处理。」主题清楚且标题仍是占位时自动拟工作名，作者定名或更名即覆盖；已有自定标题须有改名意图。
- 禁止编号质询、编精确日期、凭空补楼或坐标、叫作者删提议 UUID、进详情改上级或拖点。顾问主动调用整理工具；多义处只问影响故事的那一项。同步修改“没交提议再催交”的运行时分支，以实际工具回执判定写入，允许纯对话结束。

### 3. 层级检查

- `check.ts` 将空 parentId 视为独立房间，即使附近有建筑也无硬冲突。作者指定的非空 parentId 指向不存在的地点，或已连上的层级倒置，继续报 hard，分别给解除/修正连接的修法；悬空只报一次。错误 connects 保持原有检查。
- `creative-api.test.ts` 的待确认房间几何、同 run 白模、镜头越界及旧提议断言继续通过。直接要求无归属房间报红的是 `creative-check.test.ts` 的「地点层级与连接」；只替换这部分及其挂楼修法断言，保留无效连接，补悬空父级与层级倒置仍红。

### 4. 带计划的跳转动作

- advisor、writer、director 共用 `suggest_next_step({targetFace:'world'|'novel'|'video',label:string,plan:string,autoRun?:boolean})`。方向已确认且下一步属于另一面时调用。每轮最多一张；校验目标、非空标题和计划。计划写明已定素材、下一步任务、预期产物，如「沿用放映室与两个年份，写第一场无对白重逢，交一段场景草稿」。
- 经服务端校验的对象随同一条 `assistant/message.nextStep`（与 worldSave 同层）持久化，使用消息 id 标识卡片，实时订阅和历史回放同形；工具自身不启动目标 run。方向明确时传 autoRun=true，缺省或 false 留作一键发送。

**后端交付门槛**：在现有 API 测试覆盖同轮父子创建、别名更新保 id、规则替换/删除、完整回滚、重试仅增一版；撤销恢复合并前引用与房间尺寸，双击、跨档案、并发改写、SSE 与刷新回执均有断言。扩展 `creative-story-time.test.ts` 覆盖四个年份写法、两种无锚相对语及原历法回归。三角色均能产出可回放的跳转动作。

## Batch 2 · Claude Opus 5.5 前端

- `LiveWorld.tsx` 初始右栏从 `check` 改为 `assistant`，检查仍可点开。世界标题以服务端快照为准，移除用 dossier.title 覆写 snapshot 的 effect，空快照才回退档案标题；保存、撤销及刷新均显示相同世界名。
- `Panels.tsx` 将「信息不足 N · 未覆盖 M」合成一行可展开摘要，默认收起；双零时隐藏。展开保留原事件定位和规则说明，硬冲突仍可见，SSE 重查不抢 tab。
- 无带地理坐标的地点且未主动启用路网时，左栏折起路网，底图隐藏北京默认范围、导入 OSM 提示与主按钮，优先显示室内局部视图/空场景。手动展开仍可启用；真实地点或已有路网来源、导入中/失败状态可见原入口与进度。房间原点、虚构平面坐标和默认视口均不算地理定位。
- `adapter.ts` 增加 undo 契约，`creative-live.ts` 接 POST。共享 `NovelPanels.tsx/CreativeAssistant` 按结构化字段渲染消息：正文下单行「已记入 · 摘要　撤销」；提交中禁连点，成功标「已撤销」，409 刷新快照并标「已有后续修改」。实时与历史按消息 id 合并。同步更新顾问的工具阶段和快捷问题文案。
- 三面共用消息卡「去 02 写第一场」并显示 plan。点击才把 plan 作为 draft 交给 `LiveWorld.tsx` 的 carry/handoff；`DockHandoff`/`AgentDock` 改为 `{id,pick?,draft,autoRun?}`，有 pick 才处理附件，保留资产库原来的挂载和草稿追加。离开小说面前走现有正文保存，失败停在原处。
- 目标 world 打开 advisor，`LiveNovel.tsx` 打开 writer，`LiveVideo.tsx` 打开 director。按档案和目标面隔离交接，等待目标上下文就绪后复用 start/continue 发送计划；缺作品/场景、已有草稿或助手忙时保留可见计划和发送键。自动发送只带本计划与显式附件。
- 同一消息动作使用稳定 handoff id；发送中锁定，成功才消费，失败保留「重试」，切档清除待交接项。回放只渲染卡片；双击、重挂载或断线重连不得启动第二轮，发起/续聊重试复用同一请求幂等键。

**联调验收（按 f100ee7b 情境复演）**

1. 新开 01 先见顾问。聊「2016、约 2022年，同一间放映室」后得到工作名、两个年份和独立房间；零新增待确认卡、零挂楼红条、零 OSM 催促。再说「也许百年后再回来」只讨论；作者定下后才记「百年后」。
2. 一句话更名、改房间尺寸并替换旧规则，只见一条摘要。点击撤销后重开，核对名称、轮廓、规则与引用均回到本轮之前；另一窗口已修改时撤销提示冲突，保留对方修改。
3. 依次验证 01→02 写第一场、02→03 拆镜头、03→01 补设定。一次点击抵达对应助手并出现计划；autoRun=true 且上下文齐备时只发送一次，false 时一键发送。资产库带附件交接仍可用。
