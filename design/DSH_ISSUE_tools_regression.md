# 回退：a605bfa 之后创作台助手拿不到任何工具（阻塞）

日期：11-21。验第 12 步时发现。

## 现象

在档案 `172d5908` 上跑：

| run | 角色 | `request/header` 里的 tools | 结果 |
|---|---|---|---|
| `f1e821ed-0d77-4d32-bce0-412e9f96af6a` | 导演（带 placeId，要求 6×4 米房间搭白模） | **0** | 1 步就结束，回复是一段文本形式的 `<｜｜DSML｜｜ invoke name="bash">ls -R .`，没有任何提议 |
| `9463bfd5-c834-4fdc-b70d-1d2d2c7491d9` | 导演（「套用客栈门厅模板」） | **0** | 同上，`find . -type f` |
| 顾问「现在有几个地点？」 | 顾问 | **0** | 1 步，¥0.002 |

对比：b262515 时的顾问 run `0b91e667` 里 tools 是正常的（`check_run`、`delete_asset`、`read_asset`…）。

所以不只导演，顾问、写作助手也都没有工具了。

## 怀疑

a605bfa 把 `creativeToolManifest` 改成原样透传嵌套 schema（`parameters[name] = { ...field, required }`）。DSH 插件那头加载清单时很可能整份校验失败，然后静默丢掉了全部工具。可疑的地方：
- `wall: { type: ['string','number'] }` 这种数组型 type（d91ade7 改成了 string，但别的工具里可能还有）；
- `enum`、`minItems`/`maxItems`、`additionalProperties` 这些字段插件不认；
- `required` 在字段里是 boolean，到了嵌套层又是数组，两种写法混在一起。

## 要做

1. 插件加载清单失败时要报错，不要静默变成 0 个工具。
2. 修好以后，三个角色各跑一轮，确认 `request/header` 里的 tools 数量和改之前一致。
3. 然后再按原来的第 12 步验：对象 room 能交成提议；套「客栈门厅」不再是 0 部件。

## 第 9 步

后端 `/versions/draft` 是对的。问题在前端：第一次点「保存为版本…」时草稿为空，面板就一直停在「没有可存的改动」，没有关闭按钮，改了设定也不会重读。Claude 已在前端修好（修订号一变就收起，加了「收起」按钮）。
