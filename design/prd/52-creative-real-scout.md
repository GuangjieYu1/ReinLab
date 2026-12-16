# PRD 52 · 真实地点群研实景采集、本地素材上传与自动场景归类

拍天津国家海洋博物馆时，作者可以派群研分头找外立面、大厅和展厅，也可以直接拖入自己的照片和视频。
每张照片、每帧入选画面都要有去处。能辨认的归到世界地点，存疑的留给作者确认。
解语花按实景建模，导演在 03 选实景出片。只采集不会触发建景、重录或付费出片。

## 1 · 地点契约

在 `packages/contracts/src/creative.ts` 增加以下类型。

```ts
export type PlaceRefMedia = {
  id: string
  fileId: string
  url?: string
  kind: 'photo' | 'video_frame'
  source: 'scout' | 'upload' | 'video_url'
  sourceUrl?: string
  title?: string
  caption: string
  angle?: string
  lighting?: string
  architectureNotes?: string
  width?: number
  height?: number
  createdAt: string
  originMediaName?: string
}
```

- `Entity.place.refs?: PlaceRefMedia[]` 存已归类图，world 文档根部 `unmatched?: PlaceRefMedia[]` 存待认领图。缺键按空数组读。
- id 是稳定的 refId，移动不换号。createdAt 用服务端 ISO 时间，宽高取最终 JPEG，原媒体名只留文件名。
- 搜索结果留公开来源页和标题，粘贴视频留原链接，本地上传不写路径。caption 缺描述时用标题或文件名。
- `readSnapshot` 给两处按 fileId 派生 `/v1/creative/assets/files/:fileId`，沿用账户和卷宗校验，url 不落库。
- `entity.update`、`place.room.set`、建景发布只合并所改字段，保留 refs、blenderScene 和旧白模。普通编辑不能回写过期引用列表。

## 2 · 两个入口，一条处理链

实现在 `services/control/src/creative/scout/`。下文 W 为 `/v1/creative/worlds/:dossierId`，所有请求先校验卷宗归属。
两个 POST 都返回 `202 { jobId }`，共用进程内任务和轮询。上传先接收并校验文件，再交后台处理。

### 本地上传

- `POST W/scout/upload` 用 multipart，重复字段 `files`，可带 `targetPlaceId`、`maxCostCny`。从地点卡发起时预填目标。
- 接受 jpg/png/webp 每张 ≤20 MB，mp4/mov/webm 每段 ≤200 MB。流式限长，核对实际格式，超限 413，格式错误 415。
- 视频交 FFmpeg 按场景切换抽帧，无明显切换则等距取帧，每段合计最多 8 张。短片至少尝试首个可解码帧。
- 照片和抽帧统一用 sharp 校正方向、等比缩至长边 ≤1280 px、不放大、转 JPEG。仅留参考图，结束清理临时原片。
- 每段视频的帧共享 originMediaName，逐帧独立归类。单片解码失败显示文件名和原因，继续处理其他文件。

### 派群研采景

- `POST W/scout/jobs` 接受 `{ query?, placeIds?, includeVideo?, maxImagesPerPlace?, maxCostCny? }`，另可传 `videoUrls?: string[]`。
- placeIds 缺省取全部地点，空目标或外卷宗 ID 返回 400。每地点一个 worker，最多同时 3 个，默认每个收 6 张候选，最多 20 张，含帧。
- 用 query、地点名和摘要拼检索词。并行查 Wikimedia Commons、Bing 图片，取公开原图，单源失败继续并报告原因。
- includeVideo 默认关闭。打开后查 Bilibili 公开视频，按剩余额度抽帧。显式粘贴的链接全任务只处理一次，source 记 video_url。
- 视频复用 `downloadVideo`（yt-dlp），禁播放列表，沿用上传大小和抽帧上限。搜索所得帧记 scout，搜索目标仅作线索。
- 公网请求只许 HTTP(S)，逐跳校验解析地址并约束实际连接，拒绝内网、回环和链路本地地址，限制超时与响应大小。
- 下载器的跳转和媒体分片同样受限，无法约束则跳过该视频并提示上传。无结果或站点限流如实显示，不用生成图补数。
- `GET W/scout/jobs/:jobId` 返回 `{ status, workers, costCny, warnings }`，状态为 queued/running/done/partial/failed。
- workers 每项含 `{ placeId?, name, phase, collected, matched, unmatched, duplicates, error? }`，上传按文件显示。每 2 秒刷新，终态停轮询。
- 进程重启丢失进度时提示刷新世界再补采，已提交的图仍在。无需另起任务服务。

## 3 · 归类、费用与写入

1. 以规范化 JPEG 的内容散列去重，复用 `saveImage` 得到 fileId。卷宗内已归类和待认领都参与，重复采集不移动已有图。
2. 每批最多 4 张，带候选编号和当前卷宗全部地点的 `{ id, name, summary }` 调 `breakdown-vlm.ts` 的 `visionChat`。
3. 每图返回 `{ index, placeId, caption, angle, lighting, architectureNotes }`，无法定位给 unmatched。只写可见结构、材质和光线，不猜尺寸。
4. 逐项校验编号和地点。缺项、冲突、虚构 ID 或地点已删除都进 unmatched。明确指定的 targetPlaceId 优先，仍可提取画面描述。
5. 无视觉 key 时显示「已降级，按指定地点或文件名归类」。仅唯一命中地点名或别名才自动归入，其他待认领，未观察字段留空。
6. 搜索、下载和本机抽帧 ¥0。key 仅在进程内读 `~/.config/reinlab/local.env`，不进环境变量、命令参数、日志或聊天。
7. VLM 沿用付费确认，按峰值费率预估图文输入和输出上限。所有 worker 共用任务预算，调用前原子预占，受已授权上限和 maxCostCny 双重约束。
8. 无授权、超限或无法估上界就拒绝该次付费调用并明示降级。用量未知记 unknown，保留预占，不能按零元释放。
9. 网络、转码和识别在事务外完成。每批短事务锁定并重读 world，再按 fileId 查重、追加并更新修订，提交后发 `creative.world`。

## 4 · 人工纠正和下游

- `PATCH W/scout/refs/:refId` 传 `{ placeId }`，同一短事务从原位置移到目标地点，目标无效不改原图。移到原地幂等。
- `DELETE W/scout/refs/:refId` 仅解除引用，不删共享文件。两操作找不到引用返回 404，成功后刷新世界。
- 01 显示各地点图集和「待认领」缩略图，点开看原图、来源与说明，可改地点或移除。入口布局见 PRD 53。
- `world_snapshot`、`read_world`、`blender_build_scene` 按地点提供 refs，含 caption、architectureNotes、lighting、angle、url。
- 解语花或 Codex 写 bpy 前先读图，按门窗、轮廓、材质与光向建景，遮挡处注明未知。沿用 PRD 51 隔离，脚本不联网。
- `takes.ts` 在 `resolveTakeRefs` 为 `getShotTakeRefs` 增加 sceneCandidates，保留 04 库候选和原单选 scene。
- 只取 shot.placeId 下最多两张实景，建筑说明完整者优先，再按像素面积降序，同分保留原顺序。显示缩略图和 caption。
- 选中实景传 refId，提交时按当前地点重解为 creative_file，经 readTakeRefImages 参与原 sceneRefIndex 编号。失效要求重选，未选沿用原逻辑。
- 在 assistant-session.ts 注册 `scout_real_location`，参数同 jobs，复用同一服务返回 jobId。免费检索可直接执行，视觉调用仍过预算门。

## 5 · 分批实施与本机验收

两终端运行 `pnpm dev:control`、`pnpm dev`。用已登录的真实卷宗，W 取本机完整世界 URL，PHOTO、CLIP 指向自摄文件。

1. **上传与归档**。执行 `curl -fsS -F "files=@$PHOTO" -F "files=@$CLIP" "$W/scout/upload"`，按 jobId 查进度。
   重拖验证去重，改派待认领图、编辑房间、刷新再移除。针对性跑 `pnpm exec vitest run services/control/test/creative-api.test.ts`。
2. **群研与归类**。用解语花搜天津国家海洋博物馆外立面和大厅，核对并发进度、来源、逐帧归属。零预算验证降级，再用获批额度验证 VLM。
   在真实浏览器截图保留两个 worker 同时运行和归类后图集，核对失败项、待认领数和实付状态。
3. **建景与拍摄**。用同一地点建景，对照实拍与 check 图核查门窗。03 选实景并核对 Seedance 提交前图号、04 候选和跨地点隔离。
   截图记录真实候选与已选图，付费出片仍由作者另行确认。每批只跑对应测试，验收后再继续。
