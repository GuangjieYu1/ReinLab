// 41 第二批 · 素材库与命令清单（design/prd/41-asset-context-brief.md）。前端只认这里的形状。

export type AssetKind = 'text' | 'image' | 'model' | 'video' | 'geo' | 'audio';
export type AssetSource = 'user' | 'ai' | 'found';
export type AssetActor = 'user' | 'advisor' | 'writer' | 'director' | 'system';

/** 一个文件夹。第一层由工作台声明（BenchManifest.dossier.layout），作者最多建到第三层。 */
export type AssetFolder = {
  id: string;
  path: string;            // '原画/人物/主角组'
  label: string;           // 最后一段
  depth: 1 | 2 | 3;
  fixed: boolean;          // 第一层：不能改名、不能删
  accepts: AssetKind[];
  count: number;           // 本层直接含的素材数（不含已删除）
};

/** 列表里的一行（目录树 + 索引都用它）。 */
export type AssetSummary = {
  id: string;
  folderId: string;
  name: string;
  kind: AssetKind;
  source: AssetSource;
  status: 'active' | 'deleted';
  current: { versionId: string; n: number; view: string | null; mime: string | null; url: string | null; thumbUrl: string | null } | null;
  versions: number;
  /** 一行摘要；还没生成就是 null（前端显示「未生成」）。 */
  summary: string | null;
  usedBy: number;          // asset_ref 条数
  updatedAt: string;
  /** 迁移前的旧 id（'creative_image_file:<sha>' 之类），旧链接靠它跳转。 */
  legacyRef: string | null;
};

export type AssetVersion = {
  id: string;
  n: number;
  parentVersionId: string | null;
  view: string | null;     // 立绘 / 前 / 侧 / 背，人物多视图才有
  mime: string | null;
  bytes: number | null;
  url: string | null;      // 文件类；文本走 body
  thumbUrl: string | null;
  /** 一套形象（人物）的多个视图文件；单图素材只有一项。 */
  files?: { view: string | null; fileId: string; mime: string | null; url: string | null; thumbUrl: string | null }[];
  body: string | null;     // inline 文本（截断到 20k 字，超出给 truncated=true）
  truncated: boolean;
  summary: string | null;
  cost: { value: number | null; known: boolean };
  actor: AssetActor;
  createdAt: string;
};

export type AssetRef = {
  userType: 'entity' | 'place' | 'chapter' | 'scene' | 'shot' | 'world' | 'asset';
  userId: string;
  label: string;           // 「底图《王权核城内》」「人物 林岚 · 立绘」
  role: string;
  /** null = 跟随当前版本；有值 = 钉在这一版。 */
  pinnedVersionId: string | null;
};

export type AssetDetail = AssetSummary & {
  path: string;            // 文件夹路径 + 名称
  mirrorPath: string | null; // ~/ReinLab素材/<档案>/<文件夹>/<名称>.v<n>[.<视图>].<扩展名>
  versionList: AssetVersion[];
  refs: AssetRef[];
};

/**
 * 接口（都要登录；写接口走 CSRF + 幂等）：
 * GET    /v1/creative/worlds/:dossierId/asset-tree?status=active|deleted   → AssetTree
 * GET    /v1/creative/assets/:assetId                                     → AssetDetail
 * PUT    /v1/creative/assets/:assetId/current   { versionId }            → AssetSummary（不产生新版本）
 * PATCH  /v1/creative/assets/:assetId           { name?, folderId? }     → AssetSummary（同名：作者操作自动编号）
 * DELETE /v1/creative/assets/:assetId[?force=1]                            → 204；被引用且没 force → 409 ASSET_IN_USE，details.refs: AssetRef[]
 * POST   /v1/creative/assets/:assetId/restore                              → AssetSummary
 * POST   /v1/creative/worlds/:dossierId/folders { parentId, label }       → AssetFolder（超过第三层 → 400 FOLDER_TOO_DEEP）
 */
export type AssetTree = { dossierId: string; mirrorRoot: string | null; folders: AssetFolder[]; assets: AssetSummary[] };

/** 随消息点名的素材（@）。POST /v1/kernel/runs 和 /runs/:id/messages 的 body 加 attach?: AssetAttach[]（最多 8 个）。 */
export type AssetAttach = { assetId: string; versionId: string };

/** GET /v1/kernel/commands?bench=creative&role=advisor → { commands: KernelCommand[] } */
export type KernelCommand = {
  id: string;              // 'tool:generate_map' / 'workflow:concept-art' / 'skill:xxx'
  kind: 'tool' | 'workflow' | 'skill';
  label: string;           // 中文名，菜单里显示
  hint: string;            // 一句话说明
  /** 菜单可按拼音首字母过滤，后端给好，前端不带拼音库。 */
  keys: string[];
  /** JSON Schema（object）；没有必填参数时前端直接运行。 */
  params: { type: 'object'; properties: Record<string, { type: string; title?: string; enum?: string[]; description?: string }>; required?: string[] };
  /** 会花钱的，给估价（元），前端在按钮上写出来。 */
  costCny: number | null;
};
