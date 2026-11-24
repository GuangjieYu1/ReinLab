# Gemini 重走第 9、11、12 步的问题（给 DSH）

日期：11-21。档案 `2801d935-2d37-4e7e-8c87-f62c95cbe3b6`（「诺斯兰德PV-5s试拍」，账户 B）。

## 第 8 步复验：通过（b262515）

在档案 `172d5908` 上 `@林岚` 问「她穿的什么？」，run `0b91e667`：28 秒答完，¥0.012。`read_asset` 用路径 `原画/人物/林岚` 读到了立绘摘要，快照里有「外貌：…」，没有交提议。

## 第 12 步（阻塞）：工具的对象参数被压成了字符串

- run `23c95206-2e1c-4819-aaf4-0e9ac520440d`（分镜导演）。
- 第一次 `propose_whitebox` 按 schema 传了 `room: {outline, height}`，在框架层就被拒：`Error: invalid arguments: "room" must be a string`。
- 之后模型改成字符串（JSON 字符串、polygon、纯文字都试了），又被服务端 `roomInput?.outline` 判成「这个地点还没有房间几何」。两边要求相反，怎么写都过不去。`propose_shots` 也就跟着被拒（「这一场所在的房间还没有几何」）。
- 根因在 `assistant-session.ts` 约 1913 行的 `creativeToolManifest`：凡是 `type` 不是 integer/number/boolean/array 的参数一律写成 `string`，`object` 也被当成 string；`array` 只留 `type: array`，丢了 `items`。这次发给模型的就是：
  - `room`: `{"type":"string"}`
  - `openings`: `{"type":"array"}`
- 所有带对象参数或带格式数组的工具都会受影响：`propose_whitebox` 的 room/openings/items、`propose_shots` 的 shots，还有第 8 步模型反复猜格式的 `propose_setting`。
- 要做：清单原样传嵌套 schema（object 的 properties/required、array 的 items），框架校验和服务端读法要一致。
- 另外：页面上「套用场景模板…」选了「客栈门厅」后，画布还是空网格（`白模 v0 · 0 部件`、`0 镜`），也是这个原因：地点没有房间，模板套不上，可是页面没有任何提示。地点没有房间时，最好让作者能直接给尺寸，或者让模板自带一个默认房间。

## 第 9 步：改了人物简介后，「存版本」说没有改动

- Gemini 存出了 v1，再改人物简介，左侧「版本」仍然提示「草稿和最新版本一样，没有可存的改动」，「影响」页因此选不出两个不同的版本来比。
- 要查：改简介是不是没进草稿，或者草稿和版本比较时漏了这个字段。

## 第 11 步：改了人物设定，小说里没有提示哪一场受影响

- 回世界观改「导游」的设定，再切回小说，没有出现受影响场次的提示。
- 可能和第 9 步是同一个原因（改动没进版本）。另外导游可能没在第 1 章第 1 场出场，要确认一下。

## 顺带看到

- 导演 run `e9de3e4a` 里，`look` 两次用了 73 秒和 78 秒（b262515 之前，现在上限是 30 秒）；`work_scene` 用 `{}`、`1-1`、`第1章第1场` 都读不到这一场，`propose_text_edit` 连着三次报「这一场已经不在了」。导演这一轮好像拿不到当前场次的 id。
