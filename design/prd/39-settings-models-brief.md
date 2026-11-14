# 39 · 设置页 · 模型 · 给 DSH 的开场

日期：2026-11-15。契约：[packages/contracts/src/settings.ts](../../packages/contracts/src/settings.ts)（类型都在那里，以它为准）。

## 为什么做

现在换模型只能改 `REINLAB_KERNEL_MODELS` 再重启，供应商和 key 只能写 `~/.config/reinlab/local.env`。用量里花费一直是「花费未知」。用户要一个设置页，至少有 DSH 里的模型设置：供应商、key、型号清单、默认模型，外加每个助手各选各的型号。

用户已定：
- **页面能填 key**（改了之前「key 只在 local.env」的规则，所以下面的存储要求是硬性的）。
- **所有工作台助手**都能单独选型号，不只创作台三个。
- 只做模型相关；DSH 的外观、网络暴露、社区市场不做。

## 要交的

1. **供应商存储**：新表（名字你定），每账号多条。key 用 AES-256-GCM 加密后存，主密钥 `REINLAB_SECRETS_KEY` 只从 `local.env` 读进进程内存。没配主密钥时，增改供应商接口返回 503 `SECRETS_KEY_MISSING`，读接口照常。
2. **key 只进不出**：任何响应、日志、事件流、幂等表 `http_request.response`、错误详情里都不能出现明文 key。响应只给 `keyState` 和 `keyHint`（末四位）。DSH 内核照旧拿 run token 调控制面代理，代理按这次 run 的型号挑供应商、带上解密后的 key。key 不进 harness 的 env、argv 或配置文件。
3. **local.env 里的供应商**照常生效，在列表里显示成 `source:"local_env"`、只读，不能在页面上改或删。现在的 `deepseek-official`（或 opencodego）就是这一条。
4. **接口**（都要登录、CSRF；写接口走 `mutate` 幂等）：
   - `GET  /v1/settings/models` → `ModelSettings`
   - `POST /v1/settings/providers` body `ProviderCreate` → `Provider`
   - `PATCH /v1/settings/providers/:id` body `ProviderPatch` → `Provider`（不带 `apiKey` 就不动 key）
   - `DELETE /v1/settings/providers/:id` → 204。有助手或默认模型正在用它时返回 409 `PROVIDER_IN_USE`，`details` 列出是哪些
   - `POST /v1/settings/providers/:id/test` body `{model}` → `ProviderTestResult`。发一句极短的请求，最多 16 个输出 token
   - `PUT  /v1/settings/default-model` body `{model: ModelRef}`
   - `PUT  /v1/settings/role-model` body `{bench, role, model: ModelRef|null}`，null 表示跟随默认
5. **型号引用**统一写成 `供应商id/模型id`。现有的 `/v1/kernel/models`、`/v1/kernel/model-prefs` 和 `POST /v1/kernel/runs.model` 保持能用：旧的裸型号名按「local.env 那个供应商」解析。`account_model_pref` 里的旧数据迁过去。
6. **助手清单 `roles`** 由后端给。至少要有：研究台的精读、研究助手、群研、澄清；探索台的旅拍规划；创作台的顾问、写作、导演；看板截图用的看图模型（`needsVision:true`）。`label` 写中文。每次起 run 按这个顺序取型号：请求里带的 > 这个助手选的 > 默认模型。
7. **价格**：`ModelEntry.price` 用来算 `usage.costCny`。有价格就照实算，没有价格就保持 null。local.env 那个供应商的价格也可以在页面上填，所以价格要单独存，不跟 key 绑在一起。

## 前端（Claude 做）

做 `?preview=settings` 设置页，工作台顶栏加入口。内容包括：供应商列表（增、改、删、测试连接）、型号清单、默认模型、每个助手的型号下拉。创作台底栏的模型下拉改成读新接口。

## 不做

- 订阅登录（OAuth）类的供应商；
- 团队或共享 key；
- 自动从供应商拉型号清单（先手填，以后再说）。

## 验收要你返回的

1. 提交号和改了哪些文件。
2. 一张表：接口 → 实测的请求和响应（key 打码），包括 409 `PROVIDER_IN_USE` 和 503 `SECRETS_KEY_MISSING` 这两条。
3. 证明明文 key 不落地：用一个假 key（比如 `sk-test-reinlab-0000`）走一遍增、测、跑 run，然后对数据库全库 dump、控制面日志、事件表、harness 工作目录分别 grep 这个字符串，结果全部为 0。
4. 一次真实的创作台顾问 run：用页面新加的供应商和型号跑，事件里 `usage.costCny` 不是 null。
5. 花费：动手前先报预算。上面 2–4 加起来我估不到 ¥0.5。

## 费用

测试连接每次几厘钱。验收 run 用 flash 型号，一次 ¥0.01–0.05。
