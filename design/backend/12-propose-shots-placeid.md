# 12 · 导演镜头表补齐地点

## 1. 要解决什么

[创作台二次走查第 12 步](../handoff/agy-takeover.md)中，档案 `2801d935` 的白模 `94f5b887` 已接受，导演 run `0dfbe853` 仍缺 `input.placeId`，导致镜头表被误报为缺房间几何。

## 2. 定下来的决定

- 建导演 run 时，优先使用请求 `placeId`，缺省时取地点类型的 `viewing.ref.id`。续聊保留有效的已绑定地点，缺失或失效时用有效的地点引用补齐。只校验当前档案草稿中的地点实体，绑定时允许地点尚无房间。
- `propose_shots` 优先用有效的 `context.placeId`，其次用可选的工具 `placeId`，再从当前 run 的待确认白模中取唯一的 `place.room.set` 地点。候选有多个时请作者选地点。已有房间和白模版本按解析出的地点查草稿。
- 同 run、同地点的待确认白模可满足几何检查。还没有已落地的白模版本时沿用 `whiteboxVersion: 0`。地点缺失、无效和确实缺几何分别报错。
- 否决按档案里第一个房间猜地点，多地点时会把镜头挂错。

## 3. 改哪里

- `services/control/src/api/kernel-runs.ts`（建 run 329–367，续聊 745–802）把解析后的地点用于内核和 legacy 建 run。续聊按账户及 run 在同一事务中检查绑定并只更新 `run.input.placeId` 字段，提交后启动当轮。识别内核的 `input.role` 和 legacy 的 `input.creativeMode`。
- `services/control/src/creative/assistant-session.ts`（517–568、913–919、1008–1059）为镜头工具加参数，房间、待确认白模、最新白模和新增 `shot.add` 都用同一个解析结果。白模沿用会话地点优先、工具参数兜底，并在当前草稿验证目标、读取现有几何，避免作品旧版本误判。
- `services/control/src/creative/tool-bridge.ts`（23–54）每次调用重读 `run.input.placeId`，无需加桥接状态。待确认白模从持久化的档案草稿读取，内核调用的 `proposals` 每次都是空数组。

## 4. 接口

- `POST /v1/kernel/runs` 复用 `placeId?`、`viewing.ref.{kind,id,label}`，续聊 `/v1/kernel/runs/:id/messages` 复用 `viewing`。实际选用的请求地点无效时返回 400，提示地点无效或不存在。成功仍分别返回 201、202。
- `propose_shots` 新增 `placeId?: string`。实际选用的工具地点无效时返回 `ok: false` 和原因。继续用 `creative.proposal` 发布提议，镜头地点和版本见 `ops[].shot.{placeId,whiteboxVersion}`。

## 5. 验收项

1. 在旧 run `0dfbe853` 查看潮汐魔导港并续聊要镜头表 → 原 run 补齐地点，当轮出现该港的镜头表提议，引用已接受的白模版本。
2. 用只有地点 `viewing.ref` 的请求新建导演 run，再交镜头表 → 首轮绑定该地点，镜头使用该地点的白模；显式传有效 `placeId` 时以它为准。
3. 新档案选好正文，从无房间开始，同轮先交带几何的白模再交镜头表 → 白模未接受时也出现同地点镜头表，镜头初始版本为 0。
4. 已绑定有效地点的会话查看另一地点后续聊，或工具传不同地点 → 新提议仍使用绑定地点。无绑定时，工具传有效地点可交提议，传不存在的 ID 则提示地点无效；选中有效地点但无几何时提示先补房间。

## 6. 不做的事

实现范围仅 `services/control/`。排除前端改动、历史 run 批量迁移、白模接受与镜头版本升级规则调整、审计类测试。
