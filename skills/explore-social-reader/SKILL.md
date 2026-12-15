---
name: explore-social-reader
description: ReinLab 多平台机位攻略与实拍参考图检索、阅读、落图与高德多点路线验证规范（适用于探索台与群研团队）。
---

# ReinLab 社媒机位阅读与路线核验 Skill

## 工具分工（全部经由控制面安全执行，凭据不出宿主机）
1. **找帖** → `explore_social_search(platform, query, limit)`
   - 底层走本机 `@jackwener/opencli` + 用户 Chrome Browser Bridge 扩展。
   - 国内找真实机位优先 `xiaohongshu` / `bilibili` / `ctrip` / `zhihu`；海外优先 `instagram` / `twitter` / `reddit`。
2. **读原帖 + 落图** → `explore_read_link(url, saveImages=true, maxImages=3, stopId?)`
   - 底层四档自动路由：**OpenCLI → B站公开接口 / `gallery-dl` 图集快路径 → 本机真实 Chrome CDP → 公开静态页 / 素材浏览器**。
   - 返回的 `savedRefs[].id` 可直接填进 `stop.refs`（已标记为 `same-spot`）。
   - **底线**：遇到 `ok: false`（登录墙、小红书 300012 风控、人机验证），立刻停止并如实告知用户，绝不绕过、绝不编造正文。
3. **拆点落位 + 高德真实串联算路** → `explore_places` → `explore_route(points/stopIds, mode="auto")`
   - 每调用一次 `explore_places` / `explore_route`，控制面都会推送 `explore.probe` 实时事件，地图会同步动态画点、沿高德真实道路连线并显示遥测条。
   - 拿到真实公里数与分钟数后，结合当日日出日落与天气体感直接给出可行性判断（能否全拍、光线冲突点、顺路排序与砍点建议）。
