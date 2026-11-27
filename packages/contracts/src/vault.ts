// 42 · 公共资产库与五轨视频拆解：前后端 wire contract。
// 只放类型，不放运行时代码；ID、URL、ISO 时间都是 string。
// 文件 URL 由服务端生成，写请求里的文件引用只认本资产 manifest 的相对路径。

export type VaultType = 'model3d' | 'motion' | 'performance' | 'camera' | 'character' | 'scene';
export type Track = Exclude<VaultType, 'model3d'>;
/** index.ts 里 Track 已被创作台路线占用，公共库的轨道用这个别名导出。 */
export type VaultTrack = Track;
/** 金额：用量未知 → { value:null, known:false }，不记 0（人民币）。 */
export type Cost = { value: number; known: true } | { value: null; known: false };
export type Rig = 'human' | 'dragon';
export type Step = { slug: string; durationSec: number; blendSec: number; speed: number; label: string };
export type Sequence = { engine: 'mesh2motion'; rig: Rig; steps: Step[] };
export type V3 = [number, number, number];
/** rig 骨名，局部 XYZ 弧度。 */
export type Pose = { frame: number; euler: Record<string, V3> };
/** index.ts 里 Pose 已被探索台姿态占用，公共库的骨骼用这个别名导出。 */
export type VaultPose = Pose;
/** Three.js 右手系，Y 向上，相对单位。 */
export type CameraKey = { frame: number; position: V3; target: V3 };
export type Beat = {
  startFrame: number;
  endFrame: number;
  imagePath: string;
  bodyAction: string;
  facialMuscleCue: string;
  gaze: string;
  envInteraction: string;
  motivation: string;
  beatPrompt: string;
};
export type Motion =
  | Sequence
  | { engine: 'kalidokit'; poses: Pose[] }
  | { engine: 'posecode'; dsl: string; poses: Pose[] };
export type VaultRefImage = { path: string; rawPath?: string | null; view: string; yawDeg?: number | null; framing?: string | null };
export type VaultContent =
  | { type: 'character' | 'scene'; refs?: VaultRefImage[]; turnaroundPath?: string | null }
  | { type: 'model3d'; entryPath: string }
  | { type: 'motion'; motion: Motion; subject?: string | null; framingNote?: string | null }
  | { type: 'camera'; keys: CameraKey[] }
  | { type: 'performance'; beats: Beat[]; frameSchedule: string };
export type VaultSummary = {
  id: string;
  type: VaultType;
  name: string;
  tags: string[];
  thumbUrl: string | null;
  source: 'user' | 'decomposition' | 'polyhaven';
  status: 'active' | 'deleted';
  updatedAt: string;
};
export type VaultFile = { path: string; url: string; mime: string; bytes: number };
export type VaultRef = { dossierId: string; label: string; assetId: string; versionId: string };
export type VaultAsset = VaultSummary & {
  prompt: string;
  content: VaultContent;
  files: VaultFile[];
  refs: VaultRef[];
};
export type VaultCreate = { name: string; tags: string[]; prompt: string; content: VaultContent };
export type VaultPatch = Partial<Pick<VaultCreate, 'name' | 'tags' | 'prompt'>>;
export type Search = { query: string; stage: 'local' | 'web'; type?: VaultType; limit?: number };
export type SearchResult = {
  local: { asset: VaultSummary; score: number }[];
  web: { slug: string; name: string; source: 'Poly Haven'; license: 'CC0'; pageUrl: string }[];
  cost: Cost;
};
export type Catalog = {
  rigs: {
    rig: Rig;
    modelUrl: string;
    clips: { slug: string; url: string; durationSec: number; loop: boolean }[];
  }[];
};
export type Compile = { assetId: string; input: Sequence | { engine: 'posecode'; dsl: string } };
export type VaultJobAsset = { id: string; track: Track; name: string; subject?: string | null };
export type DecomposeFrame = {
  frame: number;
  jpegBase64: string;
  face: { name: string; score: number }[] | null;
  energy: number;
};
type DecomposeCommon = {
  title: string;
  tracks: Track[];
  durationSec: number;
  maxCostCny: number;
  motionEngine?: Motion['engine'];
  camera?: CameraKey[];
  poses?: Pose[];
};
/** V2 sourceName 模式可省略 frames；V1 采样模式仍必填，两个分支互斥且向后兼容。 */
export type Decompose =
  | (DecomposeCommon & { sourceName?: undefined; frames: DecomposeFrame[] })
  | (DecomposeCommon & { sourceName: string; frames?: DecomposeFrame[] });
export type VaultError = { code: string; message: string; details?: { refs?: VaultRef[] } };
/** 素材浏览器下载到本机的视频；videoUrl 由服务端给同源 Range 流地址。 */
export type VaultSource = {
  name: string;
  title: string;
  site: string;
  videoId: string | null;
  url: string;
  videoUrl: string; // /v1/creative/vault/sources/<encodedName>/video
  durationSec: number | null;
  from: string | null;
  to: string | null;
  fetchedAt: string | null;
};
export type JobProgress = { ratio: number; stage: string };
export type Job = {
  id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  tracks: Track[];
  assetIds: Partial<Record<Track, string>>;
  assets?: VaultJobAsset[];
  progress?: JobProgress | null;
  cost: Cost;
  error: VaultError | null;
};
