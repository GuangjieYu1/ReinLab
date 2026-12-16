/**
 * Blender 3D 建景自动生成管线：
 * 结合「地点信息 + 房间尺度 + 实景参考图视觉拆解（或直传参考图）」调用选定的建景大模型
 * （支持普通模式 / 强模型模式 / 任意设置页与 Magpie 网关模型），提取 bpy 脚本并驱动本机无头 Blender 落盘。
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type pg from 'pg';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);
import type { Database } from '../../db/database';
import { ApiFailure } from '../../api/errors';
import {
  costOf,
  listProviders,
  modelSettings,
  normalizeProviderBase,
  resolveModelRef,
  type ResolvedModel,
  type SettingsDeps,
} from '../../settings/service';
import { visionChat, type VisionConfig, type VisionPart } from '../breakdown-vlm';
import { readImage } from '../image/store';
import { loadWorld } from '../service';
import { reconstructCloud3DBlueprints } from './cloud-recon';
import { runBlenderBuild, type BlenderLookdevPreset, type BlenderSpaceType, type ResolvedSpaceType, type RunBlenderBuildResult } from './runner';
import { buildPlaceBlenderScene } from './service';

type BuildPlaceSceneResult = Awaited<ReturnType<typeof buildPlaceBlenderScene>>;

export type BlenderModelPreset = 'normal' | 'strong';

export type BlenderGenerateJobState = {
  jobId: string;
  placeId: string;
  placeName: string;
  preset: BlenderModelPreset | 'custom';
  modelRef: string;
  phase: 'queued' | 'analyzing_refs' | 'generating_script' | 'building_blender' | 'polishing' | 'repairing' | 'done' | 'failed';
  message: string;
  version?: number;
  sourcePolyCount?: number;
  previewPolyCount?: number;
  previewBytes?: number;
  checkUrl?: string;
  error?: string;
};

export type BlenderGenerateDeps = {
  db: Database;
  settings?: SettingsDeps | null;
  vision?: VisionConfig | null;
};

type StoredGenJob = BlenderGenerateJobState & {
  account: string;
  dossier: string;
  createdAt: number;
};

const GEN_JOBS = new Map<string, StoredGenJob>();

function cleanupOldGenJobs(): void {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [id, job] of GEN_JOBS) {
    if (job.createdAt < cutoff && (job.phase === 'done' || job.phase === 'failed')) {
      GEN_JOBS.delete(id);
    }
  }
}

export function getBlenderGenerateJob(account: string, dossier: string, jobId: string): BlenderGenerateJobState | null {
  const job = GEN_JOBS.get(jobId);
  if (!job || job.account !== account || job.dossier !== dossier) return null;
  const { account: _a, dossier: _d, createdAt: _c, ...pub } = job;
  return { ...pub };
}

/** 按预设（普通模式 / 强模型模式）或显式 modelRef 解析最终建景模型。 */
export async function resolveBlenderModel(
  client: pg.PoolClient,
  account: string,
  settingsDeps: SettingsDeps,
  opts: { preset?: BlenderModelPreset; model?: string } = {},
): Promise<{ resolved: ResolvedModel; preset: BlenderModelPreset | 'custom' }> {
  const explicit = opts.model?.trim();
  if (explicit) {
    return { resolved: await resolveModelRef(client, account, settingsDeps, explicit), preset: 'custom' };
  }

  const providers = await listProviders(client, account, settingsDeps);
  const allRefs = providers.flatMap((p) =>
    p.models.map((m) => ({
      ref: `${p.id}/${m.id}`,
      providerId: p.id,
      modelId: m.id,
      vision: Boolean(m.vision),
      reasoning: Boolean(m.reasoning),
    })),
  );
  const pickFirst = (patterns: RegExp[]): string | null => {
    for (const pat of patterns) {
      const hit = allRefs.find((item) => pat.test(item.modelId) || pat.test(item.ref));
      if (hit) return hit.ref;
    }
    return null;
  };

  if (opts.preset === 'strong') {
    const strong = pickFirst([
      /gpt-6\.3-astra/i,
      /gpt-6\.2-astra/i,
      /gpt-6\.2-sol/i,
      /gpt-6-astra/i,
      /claude.*opus|claude.*sonnet/i,
      /kimi-k3/i,
      /mimo.*pro(?!.*asr)/i,
      /claude-haiku/i,
    ]);
    if (strong) return { resolved: await resolveModelRef(client, account, settingsDeps, strong), preset: 'strong' };
  }

  if (opts.preset === 'normal') {
    const normal = pickFirst([
      /deepseek-v4\.1-flash/i,
      /deepseek/i,
      /gemini.*flash/i,
      /mimo.*flash/i,
    ]);
    if (normal) return { resolved: await resolveModelRef(client, account, settingsDeps, normal), preset: 'normal' };
  }

  // 未显式指定预设时：先看账号保存的 creative/blender 角色偏好，再落回普通模式
  const settings = await modelSettings(client, account, settingsDeps);
  const saved = settings.roles.find((r) => r.bench === 'creative' && r.role === 'blender')?.model;
  if (saved) {
    try {
      return { resolved: await resolveModelRef(client, account, settingsDeps, saved), preset: 'custom' };
    } catch {
      // saved 模型失效时回落
    }
  }
  const fallback =
    pickFirst([/deepseek-v4\.1-flash/i, /deepseek/i]) ??
    settings.default ??
    allRefs[0]?.ref;
  if (!fallback) throw new ApiFailure('MODEL_UNAVAILABLE', 503, '本机未配置可用的 Blender 建景模型。');
  return { resolved: await resolveModelRef(client, account, settingsDeps, fallback), preset: opts.preset ?? 'normal' };
}

type LlmCallResult = {
  text: string;
  inputTokens: number | null;
  outputTokens: number | null;
};

/** 调用已解析的模型（支持 openai-chat / openai-responses / anthropic-messages 与可选多模态参考图）。 */
async function invokeBlenderLlm(
  model: ResolvedModel,
  input: {
    system: string;
    userText: string;
    images?: { mime: string; base64: string; caption: string }[];
    reasoningEffort?: 'low' | 'medium' | 'high';
    timeoutMs?: number;
    onProgress?: (chars: number) => void;
  },
): Promise<LlmCallResult> {
  const base = normalizeProviderBase(model.baseURL);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (model.api === 'anthropic-messages') {
    if (model.apiKey) headers['x-api-key'] = model.apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else if (model.apiKey) {
    headers.authorization = `Bearer ${model.apiKey}`;
  }
  if (model.session) headers['x-session-id'] = model.session;

  const imgs = model.vision && input.images?.length ? input.images : [];
  const timeoutMs = input.timeoutMs ?? 240_000;

  if (model.api === 'anthropic-messages') {
    const content: unknown[] = [{ type: 'text', text: input.userText }];
    for (const img of imgs) {
      content.push({ type: 'text', text: `实景参考图（${img.caption}）：` });
      content.push({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.base64 } });
    }
    const res = await fetch(`${base}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: model.modelId,
        system: input.system,
        max_tokens: 16_000,
        temperature: 0.2,
        messages: [{ role: 'user', content }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await res.text();
    if (!res.ok) throw new ApiFailure('LLM_ERROR', 502, `建景模型 ${model.ref} 返回 ${res.status}：${raw.slice(0, 220)}`);
    const json = JSON.parse(raw) as {
      content?: { type?: string; text?: string }[];
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    const text = (json.content ?? []).filter((b) => b.type === 'text' && b.text).map((b) => b.text!).join('\n');
    return {
      text,
      inputTokens: typeof json.usage?.input_tokens === 'number' ? json.usage.input_tokens : null,
      outputTokens: typeof json.usage?.output_tokens === 'number' ? json.usage.output_tokens : null,
    };
  }

  if (model.api === 'openai-responses') {
    const content: unknown[] = [{ type: 'input_text', text: input.userText }];
    for (const img of imgs) {
      content.push({ type: 'input_text', text: `实景参考图（${img.caption}）：` });
      content.push({ type: 'input_image', image_url: `data:${img.mime};base64,${img.base64}` });
    }
    const res = await fetch(`${base}/responses`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: model.modelId,
        instructions: input.system,
        input: [{ role: 'user', content }],
        max_output_tokens: 16_000,
        ...(input.reasoningEffort ? { reasoning: { effort: input.reasoningEffort } } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await res.text();
    if (!res.ok) throw new ApiFailure('LLM_ERROR', 502, `建景模型 ${model.ref} 返回 ${res.status}：${raw.slice(0, 220)}`);
    const json = JSON.parse(raw) as {
      output_text?: string;
      output?: { content?: { type?: string; text?: string }[] }[];
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    const text =
      json.output_text ||
      (json.output ?? []).flatMap((o) => o.content ?? []).filter((b) => b.text).map((b) => b.text!).join('\n');
    return {
      text,
      inputTokens: typeof json.usage?.input_tokens === 'number' ? json.usage.input_tokens : null,
      outputTokens: typeof json.usage?.output_tokens === 'number' ? json.usage.output_tokens : null,
    };
  }

  // openai-chat（Magpie / OpenCodeGo / OpenAI 兼容统一走 SSE 流式，避免长推理模型非流式静默超时）
  const userContent: unknown = imgs.length
    ? [
        { type: 'text', text: input.userText },
        ...imgs.flatMap((img) => [
          { type: 'text', text: `实景参考图（${img.caption}）：` },
          { type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.base64}` } },
        ]),
      ]
    : input.userText;
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: model.modelId,
      messages: [
        { role: 'system', content: input.system },
        { role: 'user', content: userContent },
      ],
      max_tokens: 18_000,
      stream: true,
      stream_options: { include_usage: true },
      ...(input.reasoningEffort && /gpt-6|gpt-5|astra|sol|o3|o4/i.test(model.modelId)
        ? { reasoning_effort: input.reasoningEffort }
        : /deepseek/i.test(model.modelId)
          ? { thinking: { type: 'disabled' }, temperature: 0.25 }
          : { temperature: 0.25 }),
    }),
    signal: AbortSignal.timeout(Math.max(timeoutMs, 600_000)),
  });
  if (!res.ok) {
    const raw = await res.text();
    throw new ApiFailure('LLM_ERROR', 502, `建景模型 ${model.ref} 返回 ${res.status}：${raw.slice(0, 220)}`);
  }
  const ctype = res.headers.get('content-type') ?? '';
  if (!ctype.includes('text/event-stream') || !res.body) {
    const raw = await res.text();
    const json = JSON.parse(raw) as {
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    return {
      text: json.choices?.[0]?.message?.content ?? '',
      inputTokens: typeof json.usage?.prompt_tokens === 'number' ? json.usage.prompt_tokens : null,
      outputTokens: typeof json.usage?.completion_tokens === 'number' ? json.usage.completion_tokens : null,
    };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let text = '';
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let streamDone = false;
  let lastProgressChars = 0;
  while (!streamDone) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      if (payload === '[DONE]') {
        streamDone = true;
        break;
      }
      try {
        const chunk = JSON.parse(payload) as {
          choices?: { delta?: { content?: string }; finish_reason?: string | null }[];
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        const piece = chunk.choices?.[0]?.delta?.content;
        if (typeof piece === 'string') {
          text += piece;
          if (input.onProgress && text.length - lastProgressChars >= 2000) {
            lastProgressChars = text.length;
            input.onProgress(text.length);
          }
        }
        if (typeof chunk.usage?.prompt_tokens === 'number') inputTokens = chunk.usage.prompt_tokens;
        if (typeof chunk.usage?.completion_tokens === 'number') outputTokens = chunk.usage.completion_tokens;
      } catch {
        // 忽略非 JSON 心跳帧
      }
    }
  }
  await reader.cancel().catch(() => undefined);
  return { text, inputTokens, outputTokens };
}

export function extractPythonScript(raw: string): string {
  const fenced = raw.match(/```(?:python|py)?\s*\n([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  return raw.trim();
}

/** 将 4 视角渲染图合成一张带标签的 1280x720 2x2 自检拼图（支持室外绕飞与室内切顶内部广角）。 */
async function composeQuadCritiqueSheet(quadBytes: Uint8Array[], spaceType: ResolvedSpaceType = 'outdoor'): Promise<Buffer> {
  const W = 620;
  const H = 340;
  const PAD = 12;
  const LH = 24;
  const totalW = PAD + 2 * (W + PAD);
  const totalH = PAD + 2 * (LH + H + PAD);
  const labels =
    spaceType === 'indoor'
      ? [
          '1. 室内切顶俯视总平面（核查展陈分区/主展台/动线）',
          '2. 室内主对角人视广角（核查穹顶肋梁/展墙灯箱/主骨架）',
          '3. 室内反向对角人视广角（严查入口/背面展墙是否空洞）',
          '4. 室内挑空夹层俯拍（核查展台层次/展柜与地坪倒影）',
        ]
      : [
          '1. 斜向航拍 3/4',
          '2. 90° 顶视总平面（核查拓扑/翼数/栈桥）',
          '3. 正面低视角（核查高度与前立面巨口）',
          '4. 背面/对向低视角（严查背面是否封死）',
        ];
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let svg = `<svg width="${totalW}" height="${totalH}" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="#11161d"/>`;
  const comps: sharp.OverlayOptions[] = [];
  for (let i = 0; i < 4; i++) {
    const r = Math.floor(i / 2);
    const c = i % 2;
    const x = PAD + c * (W + PAD);
    const y = PAD + r * (LH + H + PAD);
    svg += `<text x="${x + 4}" y="${y + 17}" fill="#e2e8f0" font-family="PingFang SC, Helvetica, sans-serif" font-size="13" font-weight="600">${esc(labels[i]!)}</text>`;
    const tile = await sharp(Buffer.from(quadBytes[i]!), { failOn: 'none' }).resize(W, H, { fit: 'cover' }).jpeg({ quality: 88 }).toBuffer();
    comps.push({ input: tile, left: x, top: y + LH });
  }
  svg += '</svg>';
  return sharp(Buffer.from(svg)).composite(comps).jpeg({ quality: 88 }).toBuffer();
}

function fmtSec(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

/** 探测视频时长（秒）；失败时回退 30s。 */
async function probeVideoDurationSec(videoPath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', videoPath],
      { timeout: 15_000 },
    );
    const val = Number.parseFloat(stdout.trim());
    return Number.isFinite(val) && val > 0.5 ? val : 30;
  } catch {
    return 30;
  }
}

/**
 * 完整实拍视频预处理：
 * - 视觉大模型直看模式（如 6.3 Astra）：直接抽取高清单帧时序序列（640px 逐帧直传），跳过任何第三方中转转述，让模型亲眼按人体/护栏/漫游时长还原真实空间尺度与大小比例；
 * - 非视觉模型兜底模式（如 DeepSeek）：额外生成紧凑 480p MP4 供原生视频模型提取文字动线蓝图。
 */
async function prepareFullVideoReference(
  videoBytes: Buffer,
  title: string,
  opts: { directFrameCount: number; needCompactMp4: boolean },
): Promise<{
  durationSec: number;
  directFrames: { sec: number; base64: string }[];
  storyboardJpeg: Buffer | null;
  compactMp4Base64: string | null;
}> {
  const dir = await mkdtemp(join(tmpdir(), 'reinlab-blender-vid-'));
  try {
    const inPath = join(dir, 'input.mp4');
    await writeFile(inPath, videoBytes);
    const durationSec = await probeVideoDurationSec(inPath);

    // 抽高清单帧时序序列（覆盖 0%→100% 全程，自动过滤纯黑转场帧）
    const count = Math.max(6, Math.min(24, opts.directFrameCount));
    const framePaths: { idx: number; sec: number; path: string }[] = [];
    for (let k = 0; k < count; k += 1) {
      const sec = Math.max(0.15, Math.min(Math.max(0.25, durationSec - 0.15), ((k + 0.5) / count) * durationSec));
      framePaths.push({ idx: k, sec, path: join(dir, `f_${String(k).padStart(2, '0')}.jpg`) });
    }
    for (let i = 0; i < framePaths.length; i += 4) {
      await Promise.all(
        framePaths.slice(i, i + 4).map((f) =>
          execFileAsync(
            'ffmpeg',
            ['-y', '-ss', f.sec.toFixed(2), '-i', inPath, '-frames:v', '1', '-q:v', '4', '-vf', 'scale=640:-2', f.path],
            { timeout: 15_000 },
          ).catch(() => undefined),
        ),
      );
    }

    const directFrames: { sec: number; base64: string }[] = [];
    const validRaw: { sec: number; buf: Buffer }[] = [];
    for (const f of framePaths) {
      try {
        const buf = await readFile(f.path);
        // 跳过纯黑/严重遮挡极小帧
        if (buf.byteLength > 2800) {
          validRaw.push({ sec: f.sec, buf });
          directFrames.push({ sec: f.sec, base64: buf.toString('base64') });
        }
      } catch {
        // 跳过未解码帧
      }
    }

    // 仅在需要紧凑拼图（非视觉模型兜底）时合成 4×4 故事板
    let storyboardJpeg: Buffer | null = null;
    if (opts.needCompactMp4 && validRaw.length >= 4) {
      const pick = validRaw.slice(0, 16);
      const cols = 4;
      const rows = Math.ceil(pick.length / cols);
      const W = 344;
      const H = 192;
      const PAD = 10;
      const LH = 20;
      const HEADER = 28;
      const totalW = PAD + cols * (W + PAD);
      const totalH = HEADER + PAD + rows * (LH + H + PAD);
      const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      let svg = `<svg width="${totalW}" height="${totalH}" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="#0f141a"/>`;
      svg += `<text x="${PAD + 2}" y="20" fill="#f8fafc" font-family="PingFang SC, Helvetica, sans-serif" font-size="14" font-weight="700">${esc(`完整实拍视频全程动线（${title} · 共 ${Math.round(durationSec)}s）`)}</text>`;
      const comps: sharp.OverlayOptions[] = [];
      for (let i = 0; i < pick.length; i += 1) {
        const item = pick[i]!;
        const r = Math.floor(i / cols);
        const c = i % cols;
        const x = PAD + c * (W + PAD);
        const y = HEADER + PAD + r * (LH + H + PAD);
        svg += `<text x="${x + 2}" y="${y + 14}" fill="#93c5fd" font-family="PingFang SC, Helvetica, sans-serif" font-size="12" font-weight="600">#${String(i + 1).padStart(2, '0')} · ${fmtSec(item.sec)}</text>`;
        const tile = await sharp(item.buf, { failOn: 'none' }).resize(W, H, { fit: 'cover' }).jpeg({ quality: 84 }).toBuffer();
        comps.push({ input: tile, left: x, top: y + LH });
      }
      svg += '</svg>';
      storyboardJpeg = await sharp(Buffer.from(svg)).composite(comps).jpeg({ quality: 85 }).toBuffer();
    }

    let compactMp4Base64: string | null = null;
    if (opts.needCompactMp4) {
      try {
        const compactPath = join(dir, 'compact.mp4');
        const fps = durationSec > 90 ? '0.8' : durationSec > 50 ? '1.1' : '1.4';
        await execFileAsync(
          'ffmpeg',
          [
            '-y', '-i', inPath,
            '-vf', `scale='min(480,iw)':-2,fps=${fps}`,
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '31', '-pix_fmt', 'yuv420p', '-an', '-movflags', '+faststart',
            compactPath,
          ],
          { timeout: 45_000 },
        );
        const compactBuf = await readFile(compactPath);
        if (compactBuf.byteLength > 1000 && compactBuf.byteLength <= 4.8 * 1024 * 1024) {
          compactMp4Base64 = compactBuf.toString('base64');
        }
      } catch {
        compactMp4Base64 = null;
      }
    }

    return { durationSec, directFrames, storyboardJpeg, compactMp4Base64 };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** 轨道 A：把整段实拍 MP4 原生发给支持 video_url 的多模态模型（如 Magpie xiaomi/mimo-v2.6-pro / kimi-k3.1-pro）提取连续 3D 空间动线蓝图。 */
async function analyzeFullVideoWalkthrough(input: {
  compactMp4Base64: string;
  title: string;
  durationSec: number;
  placeName: string;
  worldTitle: string;
  isIndoor: boolean;
  candidates: ResolvedModel[];
}): Promise<{ text: string; modelRef: string } | null> {
  if (!input.candidates.length) return null;
  const prompt = input.isIndoor
    ? `你在为 Blender 1:1 室内 3D 展厅重建分析一段完整实拍漫游视频（地点：《${input.worldTitle}》—「${input.placeName}」，视频《${input.title}》，时长约 ${Math.round(input.durationSec)} 秒）。
请完整观看整段视频（0s 至结束），输出一份可直接指导 3D 建模的【连续空间动线与邻接拓扑蓝图】，重点写清：
1. **拍摄动线与时间轴序列（起点→中段→终点）**：镜头从哪里进入、朝哪个方向推进、在哪里转弯或环扫、每个时间段左侧/正前方/右侧/头顶分别出现什么展区与展品；
2. **精确空间邻接与体量比例**：各展区（如序厅入口装置、中央骨架岛台、壁画灯箱墙、化石浮雕墙、玻璃展柜、生态复原沙盘、悬吊生物等）彼此的相对左右/前后位置、通道宽度、地台高度与挑空高度；
3. **建筑结构、材质与灯光氛围**：天花吊顶形状与弧形主肋拱梁排布、墙面发光图案色彩、地坪反光质感、射灯与底槽灯带颜色。
要求：只写视频里真实看到的连续空间事实，不编造、不写废话，控制在 450–650 字。`
    : `你在为 Blender 1:1 真实室外建筑重建分析一段完整实拍视频（地点：《${input.worldTitle}》—「${input.placeName}」，视频《${input.title}》，时长约 ${Math.round(input.durationSec)} 秒）。
请完整观看整段视频，输出一份可直接指导 3D 建模的【连续空间拓扑与多角度建筑蓝图】：镜头移动轨迹、各翼体/建筑立面衔接关系、入口与广场/水岸/栈桥的真实位置与比例、材质与光影。只写视频真实内容，控制在 400–600 字。`;

  for (const model of input.candidates) {
    try {
      const base = normalizeProviderBase(model.baseURL);
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (model.apiKey) headers.authorization = `Bearer ${model.apiKey}`;
      if (model.session) headers['x-session-id'] = model.session;
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: model.modelId,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                { type: 'video_url', video_url: { url: `data:video/mp4;base64,${input.compactMp4Base64}` } },
              ],
            },
          ],
          max_tokens: 1800,
          temperature: 0.2,
        }),
        signal: AbortSignal.timeout(110_000),
      });
      if (!res.ok) continue;
      const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      const text = json.choices?.[0]?.message?.content?.trim();
      if (text && text.length >= 60) {
        return { text, modelRef: model.ref };
      }
    } catch {
      // 当前原生视频模型不可用时尝试下一候选
    }
  }
  return null;
}

/** 按显式指定或地点语义/尺度自动判别室内或室外空间类型。 */
export function inferSpaceType(
  place: { name: string; summary?: string; place?: { room?: { outline?: [number, number][]; height?: number } } },
  requested?: BlenderSpaceType,
): ResolvedSpaceType {
  if (requested === 'indoor' || requested === 'outdoor') return requested;
  const text = `${place.name} ${place.summary ?? ''}`;
  const outdoorRe = /室外|外观|广场|街道|码头|港湾|海边|公园|栈道|航拍|鸟瞰|外立面|海岸|半岛/;
  const indoorRe = /展厅|大厅|馆内|室内|序厅|走廊|教室|书房|卧室|客厅|餐厅|咖啡|实验室|剧场|影厅|殿堂|龙的时代|远古海洋|今日海洋|海洋文明|天文/;
  if (indoorRe.test(text) && !outdoorRe.test(text)) return 'indoor';
  if (outdoorRe.test(text) && !indoorRe.test(text)) return 'outdoor';
  const outline = place.place?.room?.outline;
  if (outline && outline.length >= 3) {
    const xs = outline.map(([x]) => x);
    const zs = outline.map(([, z]) => z);
    const span = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...zs) - Math.min(...zs));
    if (span > 0 && span <= 70) return 'indoor';
  }
  return 'outdoor';
}

const INDOOR_GRAYBOX_SYSTEM_PROMPT = `你是电影级 Blender 4.x/5.x 室内展厅与建筑空间总图灰模师（阶段 1 · 真实非对称测绘闸门）。只输出一段精炼可执行的纯 Python bpy/bmesh 灰模脚本（用 \`\`\`python ... \`\`\` 包裹，不要解释文字）。
阶段 1 目标——**优先 1:1 锁死真实空间几何体量、非对称建筑剖面、二层挑空走廊与核心展品真实占比**：
1. 只允许导入 bpy、bmesh、math、mathutils、random、itertools、functools、collections、colorsys、dataclasses、typing、enum；严禁 import os/sys/subprocess/pathlib/socket/requests/statistics，严禁 open/exec/eval/getattr/setattr，严禁 bpy.ops.wm.save_* / bpy.ops.export_scene.*。
2. 先清空场景；米制、Blender Z-up（室内地面基准 Z=0，场景居中于原点附近；严禁凭空拉成四面封闭的对称大仓库，也严禁被占位小房框误导——若有云端 3D 测绘蓝图（XY/YZ/XZ 标尺网格）则必须 1:1 严格锁死点云跨度与岛台真实斜角，无点云时严格以实拍广角照里的 1.7m 游客、门洞与二层俯拍视角反推真实尺寸）。
3. **室内切顶命名规范（极其重要！）**：所有屋顶封盖与吊顶板物体名称必须以 \`Ceiling_\` 开头（如 \`Ceiling_Deck\`），方便宿主在切顶俯视自检时自动隐藏屋顶；核心展品/悬吊展品物体名称带 \`Exhibit_\` 或 \`Skeleton_\`（如 \`Exhibit_TRex\`、\`Exhibit_Pterosaur\`），切顶俯视时仍保留可见。
4. **忠实实景非对称结构（绝不漏掉二层视角！）**：
   - 若参考图/点云中存在**二层挑空观景走廊/夹层护栏**（哪怕只有一侧）或**斜向摆放的中央展台**，灰模阶段必须完整建出该二层挑台地板、金属玻璃护栏、单侧挑空斜顶及斜置岛台，绝不擅自改成四面平直封闭矩形盒！
   - **禁止室外太阳光穿墙**！用室内主顶灯/聚光灯照亮核心展台与四面展墙，避免纯黑死暗；
   - 只用 6–8 个简明占位材质区分地坪、展墙、二层挑台、发光蓝壁画/灯箱、吊顶暖木、白色主肋梁、展台底座与核心展品；约 **170–260 行**，不调 bpy.ops.object.mode_set。`;

const INDOOR_BLENDER_SYSTEM_PROMPT = `你是电影级 Blender 4.x/5.x 博物馆展厅与室内空间精雕及 Lookdev 大师（阶段 2 · 室内精雕定稿）。只输出一段可直接执行的纯 Python bpy/bmesh 脚本（用 \`\`\`python ... \`\`\` 包裹，不要写任何解释文字）。
硬性规范：
1. 只允许导入 bpy、bmesh、math、mathutils、random、itertools、functools、collections、colorsys、dataclasses、typing、enum；严禁 import os/sys/subprocess/pathlib/socket/requests/statistics，严禁 open/exec/eval/getattr/setattr，严禁 bpy.ops.wm.save_* / bpy.ops.export_scene.*（保存、GLB 降模、AgX High Contrast 与柔和 Fog Glow 眩光由宿主自动完成）。
2. 先清空场景；米制、Blender Z-up（室内地面 Z=0，场景居中于原点）。屋顶封盖物体以 \`Ceiling_\` 开头，主展品/悬吊展品以 \`Exhibit_\` 开头。
3. **1:1 忠实几何先验 + 360° 实景室内还原（含非对称二层挑台与真实岛台斜角）**：
   - 若提供了云端 3D 测绘三视图（XY/YZ/XZ）或阶段 0 非对称米制测绘单，必须严格锁定厅宽/厅长/净高、二层挑空观景走廊（含玻璃护栏与挑空视野）、中央岛台真实旋转角度与左右通道实际宽度（不擅自拉大或摆正）；
   - 综合全部广角实拍照片与视频帧，忠实还原真实建筑内部结构（如巨型白色弧形钢结构主肋拱梁 + 深暖木色倾斜吊顶板、非对称单侧挑空二层走廊）、环绕式高位发光主题灯带壁画墙、端墙巨幅化石浮雕墙与高悬发光大屏、入口序厅主题装置、中央斜坡/多边形展台（带紫蓝/暖色底槽 LED 灯带与低矮护栏）、嵌入式暖光展柜、生态复原沙盘与高空细钢索悬吊模型。
4. **核心展品雕塑性程序化建模（拒绝简陋火柴人/方块占位）**：
   - 若实景包含巨型骨架/化石/悬吊生物，必须用 bmesh/多段管壳认真建出可辨识的解剖轮廓：弯曲脊柱与肋骨笼阵列、张口巨型头骨与下颌齿列、后肢骨与尾椎、展翅翼龙翼骨与翼膜、岩石基座与钢制支架，并用暖黄博物馆重点射灯精确打亮！
5. **博物馆级室内戏剧布光与 PBR 材质（严禁室外太阳穿墙！）**：
   - **暗场衬托亮展陈**：World 环境保持极暗（深蓝灰强度 0.05–0.12），全靠室内多层次灯光塑形——顶部聚焦 Spot/Area 暖白射灯（3000K–3800K）精准打在核心骨架、化石墙与沙盘上；高位电光蓝剪影壁画、端墙发光大屏、展柜内暖光背板与展台底部紫蓝灯槽全部用真实 Emission 发光（并注意在墙面上用程序化 Shader/几何剪影做出丰富画面层次，不要纯色一块发光板）；
   - **高真实感室内材质**：地面用深灰磨光无缝水磨石/环氧地坪（低 Roughness 0.14–0.28 + Noise 微变化，映出展台灯带与蓝色壁画的柔和倒影）；深红棕木纹吊顶 + 哑光白钢肋梁 + 玻璃护栏/展柜带低粗糙度透明反光 + 适量博物馆观众剪影/长椅/导览牌作为尺度锚点。
6. **稳健几何与面数预算**：按材质分批合并或复用 mesh 数据块（总面数控制在 15 万–100 万面以内，兼顾细节与 10 万面网页降模），不调 bpy.ops.object.mode_set，bm.free() 前拷贝 tuple，相邻墙面/壁画/灯箱/地坪留 >=0.03m 偏移杜绝 Z-fighting，代码精炼在 420–620 行内。`;

const GRAYBOX_SYSTEM_PROMPT = `你是电影级 Blender 4.x/5.x 建筑总图灰模师（阶段 1 · 结构闸门）。只输出一段精炼可执行的纯 Python bpy/bmesh 灰模脚本（用 \`\`\`python ... \`\`\` 包裹，不要解释文字）。
阶段 1 目标——**只把 360° 几何骨架与总图拓扑做对，绝不浪费篇幅在复杂材质与树人细部上**：
1. 只允许导入 bpy、bmesh、math、mathutils、random、itertools、functools、collections、colorsys、dataclasses、typing、enum；严禁 import os/sys/subprocess/pathlib/socket/requests/statistics，严禁 open/exec/eval/getattr/setattr，严禁 bpy.ops.wm.save_* / bpy.ops.export_scene.*。
2. 先清空场景；米制、Blender Z-up（水面/地坪基准 Z=0）。
3. **总图拓扑与真实体量绝对优先**：
   - 仔细核对全部多角度参考图（尤其是 90° 顶视总图、海面正面与陆侧背面），精确还原翼体总数、对称/错位排布（如 2+2 对称四翼 + 中央序厅或对应真实布局）、翼体走向与紧凑间距、主檐口真实高度（大型场馆约 28–38m，严禁压扁）；
   - **两端贯通开口**：凡是实景海侧与陆侧皆有大开口巨口的建筑，灰模阶段就必须把前后两端斜切洞口、中央序厅、陆侧大引桥、海岸线、精确数量与夹角的栈桥、广场水池/花坛分区全部落位，严禁背面封死成实心白盒；
   - 只用 5–6 个简明纯色/半透占位材质区分「主壳体、开口玻璃、古铜内框、深灰屋顶/序厅、广场/花坛、水面/栈桥」；严禁在这个阶段画精细树叶、小人、路灯或 50 个复杂节点材质。
4. 保持灰模脚本极其精炼（约 **140–220 行**），不调 bpy.ops.object.mode_set，无共面 Z-fighting。`;

const BLENDER_SYSTEM_PROMPT = `你是电影级 Blender 4.x/5.x 建筑与场景程序化建模与 Lookdev 大师（阶段 2 · 精雕定稿）。只输出一段可直接执行的纯 Python bpy/bmesh 脚本（用 \`\`\`python ... \`\`\` 包裹，不要写任何解释文字）。
硬性规范：
1. 只允许导入 bpy、bmesh、math、mathutils、random、itertools、functools、collections、colorsys、dataclasses、typing、enum；严禁 import os/sys/subprocess/pathlib/socket/requests/statistics，严禁 open/exec/eval/getattr/setattr，严禁 bpy.ops.wm.save_* / bpy.ops.export_scene.*（保存与 GLB 导出由宿主自动完成，宿主还会自动挂载 AgX High Contrast 色彩管理与柔和 Fog Glow 眩光）。
2. 先清空场景里的所有现有物体与孤立网格，再从零构建完整高精度 3D 场景；米制、Blender Z-up（地面/水面在 Z=0，与 Three.js 换算 C(x,y,z)=(x,-z,y)）。
3. **忠实多角度实景 + 360° 无穿帮建筑拓扑**：
   - 综合 90° 顶视总图、斜向航拍、正面低视与背面主入口全部信息，严格保证翼体数量、对称/错位总图拓扑、中央序厅天窗、前后双端贯通巨口、陆侧引桥、栈桥数量与夹角、迷彩水池/花坛与真实高度（28–38m）完全一致；严禁背面封死、严禁单翼脱节拉散。
4. **电影级 Lookdev 三铁律（彻底脱离建筑方案图塑料感）**：
   - **表皮微细节与 PBR 变化**：外墙铝板/菱形幕墙用真实几何分缝或 4–5 色明暗微差板块 + ShaderNodeTexNoise 驱动 Roughness 变化（0.25–0.55）与墙角微脏迹；翼端深邃暖木色/古铜斜切厚内框与横向遮阳百叶肋板；
   - **玻璃幕墙微扰动 + 室内暖光内透（核心！）**：每面幕墙玻璃必须带微法线扰动（Noise → Bump, strength 0.012–0.02）+ **在幕墙内侧建真实楼层板/梁柱与 3000K–3500K 暖色自发光/Area 内透光**，让玻璃通透有景深，绝不画成一面死蓝平板锡纸；
   - **光影与尺度锚点**：用低太阳高度角（仰角 22°–32° 温暖侧逆光 Sun 能量 3.5–4.8）+ 自然层次天光 World，水面做深蓝绿 ColorRamp + 细腻微浪 Bump，广场花岗岩砖缝铺装 + 低面数尺度锚点（适量访客、成簇绿化树、栈桥栏杆与灯柱）。
5. **稳健几何与面数预算**：优先用 bmesh / mesh.from_pydata 按材质分批合并网格或复用数据块（不要对树叶/幕墙滥用高阶 Subsurf），总面数控制在 15 万–120 万面之间兼顾精雕与网页降模速度；不要调 bpy.ops.object.mode_set；bm.free() 前把坐标拷贝成 tuple；相邻地坪/水池/步道留 >=0.04m 高度差杜绝 Z-fighting。
6. **代码精炼高效**：用紧凑模块化辅助函数控制在约 380–560 行内完成全部建筑、内透结构、表皮分格、配景与光照。`;

export async function generatePlaceBlenderScene(
  deps: BlenderGenerateDeps,
  input: {
    account: string;
    dossier: string;
    placeId: string;
    preset?: BlenderModelPreset;
    model?: string;
    instructions?: string;
    /** 可选：显式推理档位（强模型默认 medium，可传 high 做极限精雕）。 */
    reasoningEffort?: 'low' | 'medium' | 'high';
    /** 可选：固化 Lookdev 氛围预设（默认 auto：保留场景主光并挂载 AgX + Fog Glow）。 */
    lookdev?: BlenderLookdevPreset;
    /** 可选：空间类型（auto 自动判别室内/室外；indoor 启用切顶 2×2 内部自检与展厅布光）。 */
    spaceType?: BlenderSpaceType;
    /** 可选：灰模闸门 + 视觉自检精修轮数（默认强模型或有 VLM 时开启 1 轮，传 0 可退回单轮直出）。 */
    refineRounds?: number;
    /** 可选：外部已通过云端 3D 重建（如 DSH Skill 调 VGGT/MASt3R）获得的点云 .glb；传入时直接走方案 B 1:1 对齐。 */
    pointCloudGlb?: Buffer | null;
    /** 可选：是否优先尝试方案 B 云端 3D 测绘先验（默认 true，失败自动回落方案 A 非对称全景测绘）。 */
    preferCloud3D?: boolean;
    onPhase?: (phase: BlenderGenerateJobState['phase'], message: string) => void;
  },
): Promise<BuildPlaceSceneResult & { modelRef: string; preset: BlenderModelPreset | 'custom'; placeName: string; spaceType: ResolvedSpaceType; script: string; refined: boolean }> {
  if (!deps.settings) throw new ApiFailure('SETTINGS_UNAVAILABLE', 503, '本机模型设置未就绪，无法自动生成 Blender 场景。');

  const prep = await deps.db.withAccount(input.account, async (client) => {
    const world = await loadWorld(client, input.account, input.dossier);
    const place = world.document.entities.find(
      (e) => e.kind === 'place' && (e.id === input.placeId || e.name === input.placeId || e.aliases.includes(input.placeId)),
    );
    if (!place || !place.place) throw new ApiFailure('PLACE_NOT_FOUND', 404, `找不到地点「${input.placeId}」。`);
    const { resolved, preset } = await resolveBlenderModel(client, input.account, deps.settings!, {
      ...(input.preset ? { preset: input.preset } : {}),
      ...(input.model ? { model: input.model } : {}),
    });
    const resolvedSpaceType = inferSpaceType(place, input.spaceType);
    const refs = place.place.refs ?? [];
    const videoRefs = refs.filter((r) => r.kind === 'video').slice(0, 2);
    const imageRefs = refs.filter((r) => r.kind !== 'video');
    // 室内多分区展厅可直传最多 8 张视觉附件（若有完整视频，为每段视频预留 1 张 16 帧全时序故事板槽位，其余槽位均匀覆盖照片）
    const maxRefs = resolvedSpaceType === 'indoor' ? 8 : 4;
    const imgBudget = Math.max(2, maxRefs - videoRefs.length);
    // 优先高分实拍照片，再补视频抽帧，均匀抽样覆盖全部区域
    const sortedImageRefs = [
      ...imageRefs.filter((r) => r.kind === 'photo'),
      ...imageRefs.filter((r) => r.kind !== 'photo'),
    ];
    const pickedRefs =
      sortedImageRefs.length <= imgBudget
        ? sortedImageRefs
        : Array.from({ length: imgBudget }, (_, k) => sortedImageRefs[Math.floor((k * (sortedImageRefs.length - 1)) / (imgBudget - 1))]!);
    const loadedImgs: { mime: string; base64: string; caption: string }[] = [];
    const rawPhotoBuffers: Buffer[] = [];
    const imgLimit = maxRefs > 4 ? 896 : 896;
    for (let i = 0; i < pickedRefs.length; i++) {
      const ref = pickedRefs[i]!;
      try {
        const raw = await readImage(client, { account: input.account, fileId: ref.fileId });
        if (ref.kind === 'photo') rawPhotoBuffers.push(raw.bytes);
        const thumb = await sharp(raw.bytes, { failOn: 'none' })
          .rotate()
          .resize({ width: imgLimit, height: imgLimit, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 85 })
          .toBuffer();
        loadedImgs.push({ mime: 'image/jpeg', base64: thumb.toString('base64'), caption: ref.caption || ref.title || `参考图 ${i + 1}` });
      } catch {
        // 忽略缺盘图片
      }
    }
    const rawVideos: { title: string; bytes: Buffer }[] = [];
    for (let i = 0; i < videoRefs.length; i++) {
      const vref = videoRefs[i]!;
      try {
        const raw = await readImage(client, { account: input.account, fileId: vref.fileId });
        rawVideos.push({ title: vref.title || vref.caption || `实拍视频 ${i + 1}`, bytes: raw.bytes });
      } catch {
        // 忽略缺盘视频
      }
    }
    // 解析支持原生 video_url 的多模态模型候选（优先 Magpie 上的 MiMo-Pro / Kimi-K3-Pro）
    const videoAnalyzerCandidates: ResolvedModel[] = [];
    if (rawVideos.length > 0) {
      try {
        const providers = await listProviders(client, input.account, deps.settings!);
        const allRefs = providers.flatMap((p) => p.models.map((m) => ({ ref: `${p.id}/${m.id}`, modelId: m.id, providerId: p.id })));
        for (const pat of [/mimo-v2\.6-pro/i, /kimi-k3\.1-pro/i, /kimi-k3/i, /mimo.*pro(?!.*asr)/i]) {
          const hit = allRefs.find((item) => pat.test(item.modelId) || pat.test(item.ref));
          if (hit && !videoAnalyzerCandidates.some((c) => c.ref === hit.ref)) {
            const m = await resolveModelRef(client, input.account, deps.settings!, hit.ref).catch(() => null);
            if (m && m.api === 'openai-chat') videoAnalyzerCandidates.push(m);
          }
        }
      } catch {
        // 无可用原生视频模型时仅保留 16 帧全时序故事板直传
      }
    }
    return { world: world.document, place, resolved, preset, loadedImgs, rawPhotoBuffers, rawVideos, videoAnalyzerCandidates, resolvedSpaceType };
  });

  const { world, place, resolved, preset, loadedImgs, rawPhotoBuffers, rawVideos, videoAnalyzerCandidates, resolvedSpaceType } = prep;
  const isIndoor = resolvedSpaceType === 'indoor';
  const refs = place.place!.refs ?? [];
  let visualNotes = '';
  const videoWalkthroughBlocks: string[] = [];
  const directVideoFrameImgs: { mime: string; base64: string; caption: string }[] = [];
  const videoMetaLines: string[] = [];

  // 方案 B（先 B 后 A）：有 >=3 张清晰实拍照片或外部传入点云 .glb 时，先尝试云端 3D 测绘重建（零本机权重安装），
  // 拿到 2m×2m 标尺网格 XY/YZ/XZ 三视图与米制 survey.json；不可用时无缝回落方案 A（阶段 0 全景非对称米制平面测绘）。
  let cloud3D = null;
  if (input.pointCloudGlb || (input.preferCloud3D !== false && rawPhotoBuffers.length >= 3)) {
    input.onPhase?.('analyzing_refs', `方案 B：正在尝试云端 3D 视觉测绘（VGGT-Omega / MASt3R）提取真实空间点云与标尺三视图…`);
    cloud3D = await reconstructCloud3DBlueprints({
      photoBuffers: rawPhotoBuffers,
      spaceType: resolvedSpaceType,
      prebuiltPointCloudGlb: input.pointCloudGlb ?? null,
    });
  }

  // 若地点附带完整实拍视频（kind='video'）：
  // - 视觉模型：全景照片排最前面定锚，视频只补抽精简的 12 帧时序帧放照片后面，避免近景贴墙特写/糊帧稀释全景尺度；
  // - 非视觉模型（如 DeepSeek）：由原生视频模型看完整 MP4 提取连续动线蓝图兜底。
  if (rawVideos.length > 0) {
    input.onPhase?.(
      'analyzing_refs',
      resolved.vision
        ? `正在将 ${rawVideos.length} 段实拍视频抽取补充时序帧辅助全景锚点…`
        : `正在解析 ${rawVideos.length} 段完整实拍视频（原生视频空间拓扑）…`,
    );
    const totalFrameBudget = rawVideos.length === 1 ? 10 : 12;
    const perVideoFrames = Math.max(6, Math.floor(totalFrameBudget / rawVideos.length));
    for (let i = 0; i < rawVideos.length; i += 1) {
      const vid = rawVideos[i]!;
      const prepVid = await prepareFullVideoReference(vid.bytes, vid.title, {
        directFrameCount: perVideoFrames,
        needCompactMp4: !resolved.vision,
      });
      videoMetaLines.push(
        `- 实拍视频 ${i + 1}《${vid.title}》：时长 ${Math.round(prepVid.durationSec)} 秒，附 ${prepVid.directFrames.length} 帧补充动线参考（以高清广角照片与 3D 测绘蓝图为尺度主锚）`,
      );
      if (resolved.vision) {
        prepVid.directFrames.forEach((f, idx) => {
          directVideoFrameImgs.push({
            mime: 'image/jpeg',
            base64: f.base64,
            caption: `【实拍视频 ${i + 1}《${vid.title}》补充帧 ${idx + 1}/${prepVid.directFrames.length} · t=${fmtSec(f.sec)}】`,
          });
        });
      } else {
        if (prepVid.storyboardJpeg) {
          loadedImgs.push({
            mime: 'image/jpeg',
            base64: prepVid.storyboardJpeg.toString('base64'),
            caption: `【完整实拍视频 ${i + 1} 全程动线故事板】${vid.title}（${Math.round(prepVid.durationSec)}s）`,
          });
        }
        if (prepVid.compactMp4Base64 && videoAnalyzerCandidates.length > 0) {
          const walked = await analyzeFullVideoWalkthrough({
            compactMp4Base64: prepVid.compactMp4Base64,
            title: vid.title,
            durationSec: prepVid.durationSec,
            placeName: place.name,
            worldTitle: world.title,
            isIndoor,
            candidates: videoAnalyzerCandidates,
          });
          if (walked) {
            videoWalkthroughBlocks.push(
              `### 完整实拍视频 ${i + 1}《${vid.title}》（${Math.round(prepVid.durationSec)}s，原生视频空间解析 · ${walked.modelRef}）\n${walked.text}`,
            );
          }
        }
      }
    }
  }
  const videoWalkthroughNotes = videoWalkthroughBlocks.join('\n\n');
  // 视觉输入严格按「方案 B 云端 3D 测绘三视图 → 高清广角实拍照片（主锚）→ 精简视频动线补充帧」排序
  const cloudImgs = cloud3D ? cloud3D.blueprints : [];
  const stage1VisionImgs = [...cloudImgs, ...loadedImgs, ...directVideoFrameImgs];
  const stage2VideoSample =
    directVideoFrameImgs.length <= 6
      ? directVideoFrameImgs
      : Array.from({ length: 6 }, (_, k) => directVideoFrameImgs[Math.floor((k * (directVideoFrameImgs.length - 1)) / 5)]!);
  const stage2VisionImgs = [...cloudImgs, ...loadedImgs, ...stage2VideoSample];

  // 非视觉模型（如 DeepSeek）用本机 VLM 快速拆解实景参考图；多模态强模型直接看原图，避免文字转译失真
  if (loadedImgs.length > 0 && deps.vision && !resolved.vision) {
    input.onPhase?.('analyzing_refs', `正在用视觉模型拆解 ${loadedImgs.length} 张实景参考图…`);
    const parts: VisionPart[] = [
      {
        type: 'text',
        text: `你在为 Blender 3D 重建地点「${place.name}」（世界观：${world.title}）读取 ${loadedImgs.length} 张实景参考图。请简明准确拆解：1) 主建筑/空间的整体体量、轮廓、屋顶与翼体结构；2) 立面材质、开窗/幕墙肌理与主色调；3) 场地地面/水面/栈道/绿化/展陈与周边布局比例；4) 标志性视觉锚点与光影。只写图里真实看到的，不要编造。`,
      },
    ];
    for (let i = 0; i < loadedImgs.length; i++) {
      parts.push({ type: 'text', text: `参考图 ${i + 1}（${loadedImgs[i]!.caption}）：` });
      parts.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${loadedImgs[i]!.base64}` } });
    }
    try {
      const vis = await visionChat(deps.vision, { content: parts, maxTokens: 900, temperature: 0.2, timeoutMs: 45_000, noThink: true });
      visualNotes = vis.text.trim();
    } catch {
      visualNotes = '';
    }
  }

  const room = place.place?.room;
  const roomLine = (() => {
    if (cloud3D) {
      return `【方案 B · 云端 3D 视觉测绘绝对米制标定（最高优先级，必须 1:1 严格遵守！）】：\n\`\`\`json\n${cloud3D.surveyJson}\n\`\`\`\n请严格对照上方 3 张带标尺网格的 XY/YZ/XZ 点云正交三视图锁死空间长宽高、中央展台真实斜角与右侧/高机位二层挑空观景走廊！`;
    }
    if (room?.outline?.length) {
      const xs = room.outline.map(([x]) => x);
      const zs = room.outline.map(([, z]) => z);
      const wNum = Math.max(...xs) - Math.min(...xs);
      const dNum = Math.max(...zs) - Math.min(...zs);
      if (isIndoor && loadedImgs.length > 0 && (Math.max(wNum, dNum) <= 22 || room.height <= 7.5)) {
        return '空间真实尺度：忽略默认占位房框，严格依据实拍广角全景图里的真实游客身高（1.70m）、护栏高度（1.05m）、门洞高度（2.4m）与二层俯拍机位反推真实空间跨度与非对称剖面（不盲目拉成大仓库，也不压缩成小盒子）。';
      }
      return `空间参考尺度：宽 ${wNum.toFixed(1)}m × 深 ${dNum.toFixed(1)}m × 高 ${room.height.toFixed(1)}m（严格以实拍画面中的人体与建筑比例为准）`;
    }
    return '空间参考尺度：严格依据实拍广角照中的人体与建筑比例居中建模';
  })();

  const isStrongModel = preset === 'strong' || /gpt-6|gpt-5|astra|sol|claude.*opus|claude.*sonnet/i.test(resolved.modelId);
  const finalReasoningEffort = input.reasoningEffort ?? (isStrongModel ? 'medium' : undefined);
  const grayboxReasoningEffort: 'low' | 'medium' | 'high' | undefined =
    finalReasoningEffort === 'high' ? 'medium' : finalReasoningEffort;
  const lookdevPreset: BlenderLookdevPreset = input.lookdev ?? (isIndoor ? 'interior' : 'auto');
  const maxRefine =
    typeof input.refineRounds === 'number'
      ? Math.max(0, Math.min(2, input.refineRounds))
      : (resolved.vision && isStrongModel) || Boolean(deps.vision && loadedImgs.length > 0)
        ? 1
        : 0;
  const grayboxSys = isIndoor ? INDOOR_GRAYBOX_SYSTEM_PROMPT : GRAYBOX_SYSTEM_PROMPT;
  const detailSys = isIndoor ? INDOOR_BLENDER_SYSTEM_PROMPT : BLENDER_SYSTEM_PROMPT;

  const recordLlmUsage = async (res: LlmCallResult, note: string) => {
    const known = res.inputTokens !== null && res.outputTokens !== null;
    const cny = known ? costOf(resolved.price, { inputTokens: res.inputTokens!, outputTokens: res.outputTokens! }) : null;
    await deps.db
      .withAccount(input.account, (client) =>
        client.query(
          `insert into usage_record(id,account_id,dossier_id,run_id,provider,model,known,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_cny,purpose,note)
           values(gen_random_uuid(),$1,$2,null,$3,$4,$5,$6,$7,null,null,$8,'creative_blender',$9)`,
          [input.account, input.dossier, resolved.providerId, resolved.modelId, known, res.inputTokens, res.outputTokens, cny, note],
        ),
      )
      .catch(() => undefined);
  };

  // 方案 A 自动回落：当方案 B 云端 3D 测绘不可用时，室内精雕先跑轻量阶段 0【全景非对称米制平面测绘单】，
  // 专门核对真实游客尺度、二层挑空走廊/俯拍机位、中央岛台真实朝向与窄通道距离，防止盲写对称大盒子。
  let metricFloorplanSurvey = '';
  if (!cloud3D && isIndoor && maxRefine > 0 && resolved.vision && loadedImgs.length >= 2) {
    input.onPhase?.('analyzing_refs', `方案 A 回落：正在依据 ${loadedImgs.length} 张广角全景图反推非对称米制平面与剖面测绘单…`);
    try {
      const surveyRes = await invokeBlenderLlm(resolved, {
        system: '你是建筑测绘与室内空间总图师。请严格根据实拍全景照片中的真实游客身高（1.70m）、门洞高度（2.4m）、护栏高度（1.05m）与高机位俯拍视角，输出简明精确的米制空间平面与剖面测绘单（JSON + 坐标表，不要写 Python 代码），严禁套用四面封闭对称大盒子假设。',
        userText: `请仔细观察「${place.name}」的这 ${loadedImgs.length} 张实拍广角照，输出精确的【非对称米制平面与剖面测绘单】，必须明确：\n1. 主空间真实宽(X)×长(Y)×挑空高(Z)（以照片里 1.7m 游客和门洞反推）；\n2. 是否存在一侧的**二层挑空观景走廊/夹层俯拍台**（若存在高机位俯拍照，务必标出其所在侧、标高 Z 与护栏位置）；\n3. 中央核心展台/主展品的真实长宽高、是否相对墙面有偏转角度、距左右前后四面墙的实际通道宽度（精确到米）；\n4. 四面墙各自对应的真实内容（入口门洞、化石墙、发光壁画、LED 巨屏、沙盘、展柜，绝不错位）。`,
        images: loadedImgs,
        ...(grayboxReasoningEffort ? { reasoningEffort: grayboxReasoningEffort } : {}),
      });
      await recordLlmUsage(surveyRes, `Blender 方案 A 米制测绘单：${place.name}`);
      metricFloorplanSurvey = surveyRes.text.trim().slice(0, 6000);
    } catch {
      metricFloorplanSurvey = '';
    }
  }

  // 有实景图/3D测绘蓝图直传多模态模型时，优先信任几何先验与高清全景事实
  const directImageFirst = resolved.vision && stage1VisionImgs.length > 0;
  const refMetaText = refs.length
    ? refs
        .map((r, i) => `${i + 1}. ${r.caption || r.title || '实景图'}${r.angle ? `（视角:${r.angle}）` : ''}${r.lighting ? `（光线:${r.lighting}）` : ''}${!directImageFirst && r.architectureNotes ? `｜建筑笔记：${r.architectureNotes}` : ''}`)
        .join('\n')
    : '暂无已入库实景参考图。';

  const userPrompt = directImageFirst
    ? [
        `目标真实地点：《${world.title}》—「${place.name}」`,
        roomLine,
        cloud3D
          ? `【方案 B · 云端 3D 点云对齐模式】已附 3 张云端 ${cloud3D.source} 实测标尺三视图（XY/YZ/XZ）+ ${loadedImgs.length} 张高清广角照片${directVideoFrameImgs.length ? ` + ${directVideoFrameImgs.length} 帧补充视频帧` : ''}。请 1:1 按点云三视图锁死厅体跨度、岛台真实角度、二层挑空观景走廊与各展区相对位置！`
          : loadedImgs.length > 0
            ? `已附 ${loadedImgs.length} 张高清实景全景参考图${directVideoFrameImgs.length ? ` + ${directVideoFrameImgs.length} 帧视频动线补充帧` : ''}（请以广角照片中的真实建筑形态、非对称二层挑空结构、人体/护栏尺度比例与各展墙对应关系为唯一视觉准绳，严禁臆造对称矩形大盒子）。`
            : '',
        metricFloorplanSurvey ? `【方案 A · 阶段 0 非对称米制平面与剖面测绘单（必须严格遵守其尺寸、二层挑台与通道宽度！）】：\n${metricFloorplanSurvey}` : '',
        videoMetaLines.length ? `视频补充信息：\n${videoMetaLines.join('\n')}` : '',
        videoWalkthroughNotes ? `【完整实拍视频原生空间动线与邻接拓扑蓝图】：\n${videoWalkthroughNotes}` : '',
        input.instructions?.trim() ? `导演补充要求：${input.instructions.trim()}` : '',
        '请直接输出完整可运行的 Blender Python 建景脚本（```python ... ```）。',
      ]
        .filter(Boolean)
        .join('\n\n')
    : [
        `项目世界观：《${world.title}》`,
        `目标地点：「${place.name}」`,
        place.summary ? `地点设定摘要：${place.summary}` : '',
        roomLine,
        `已入库实景参考说明（共 ${refs.length} 项）：\n${refMetaText}`,
        videoWalkthroughNotes ? `【完整实拍视频原生空间动线与邻接拓扑蓝图】：\n${videoWalkthroughNotes}` : '',
        visualNotes ? `实景参考图视觉拆解：\n${visualNotes}` : '',
        input.instructions?.trim() ? `导演补充要求：${input.instructions.trim()}` : '',
        '请直接输出完整可运行的 Blender Python 建景脚本（```python ... ```）。',
      ]
        .filter(Boolean)
        .join('\n\n');

  // 第 1 轮：若开启自检闭环则先跑轻量「灰模闸门」（专攻 360° 拓扑与体量），否则单轮直出完整场景
  const useGrayboxGate = maxRefine > 0;
  const round1System = useGrayboxGate ? grayboxSys : detailSys;
  const round1UserPrompt = useGrayboxGate
    ? isIndoor
      ? `${userPrompt}\n\n【本轮为阶段 1 · 室内空间灰模闸门】请只输出 160–240 行的室内灰模脚本：先把四面围合展墙、地面、挑空屋顶弧形主肋拱梁与倾斜吊顶（屋顶封盖命名以 Ceiling_ 开头）、入口序厅、中央核心展台、大型骨架/悬吊展品（命名以 Exhibit_ 开头）、四周展柜/发光壁画墙/复原沙盘分区与观众通道精准落位，用室内顶灯/射灯照亮（严禁室外太阳光），只用 6–8 个简明占位材质。`
      : `${userPrompt}\n\n【本轮为阶段 1 · 灰模闸门】请只输出 140–220 行的结构灰模脚本：先把 90° 顶视总图拓扑、翼体数量与对称/错位排布、中央序厅、前后双端开口、真实建筑高度（28–38m）、引桥、栈桥数量与夹角、广场与花坛分区精准落位，只用 5–6 个简明占位材质，不要在灰模阶段写复杂树木/访客/精细贴图。`
    : userPrompt;
  input.onPhase?.(
    'generating_script',
    useGrayboxGate
      ? `阶段 1/2：正在调用 ${resolved.modelId} 搭建${isIndoor ? '室内展厅' : '建筑总图'}灰模骨架…`
      : `正在调用 ${resolved.modelId} 编写 Blender 建模脚本…`,
  );
  const llmRes = await invokeBlenderLlm(resolved, {
    system: round1System,
    userText: round1UserPrompt,
    ...(directImageFirst ? { images: stage1VisionImgs } : {}),
    ...(useGrayboxGate
      ? grayboxReasoningEffort ? { reasoningEffort: grayboxReasoningEffort } : {}
      : finalReasoningEffort ? { reasoningEffort: finalReasoningEffort } : {}),
    onProgress: (chars) => {
      input.onPhase?.(
        'generating_script',
        useGrayboxGate
          ? `阶段 1/2：正在编写${isIndoor ? '室内' : '结构'}灰模脚本（已接收 ${(chars / 1024).toFixed(1)} KB）…`
          : `正在调用 ${resolved.modelId} 编写第 1 轮脚本（已接收 ${(chars / 1024).toFixed(1)} KB）…`,
      );
    },
  });
  await recordLlmUsage(llmRes, `Blender ${useGrayboxGate ? '灰模骨架' : '建景脚本'}：${place.name}`);

  let script = extractPythonScript(llmRes.text);
  if (!script || script.length < 40) {
    throw new ApiFailure('BLENDER_SCRIPT_EMPTY', 502, `建景模型 ${resolved.ref} 没有返回有效的 Python 建模脚本。`);
  }

  const curVer = place.place?.blenderScene?.version ?? 0;
  const mode: 'create' | 'edit' = curVer > 0 ? 'edit' : 'create';

  // 阶段 1 灰模闸门 → 2×2 四视图自检 → 阶段 2 拓扑纠偏 + 精雕 Lookdev 定稿
  let refined = false;
  if (maxRefine > 0) {
    input.onPhase?.('building_blender', `阶段 1/2：正在本机 Blender 构建灰模并拍摄${isIndoor ? '室内切顶 ' : ''}2×2 四视图诊断图…`);
    let draftBuilt: RunBlenderBuildResult;
    try {
      draftBuilt = await runBlenderBuild({ mode: 'create', script, renderQuad: true, lookdev: 'none', spaceType: resolvedSpaceType });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      input.onPhase?.('repairing', `灰模脚本报错，正在让 ${resolved.modelId} 自动修复…`);
      const repairRes = await invokeBlenderLlm(resolved, {
        system: grayboxSys,
        userText: `下面这段为「${place.name}」生成的 Blender 灰模脚本执行失败：\n错误信息：${errMsg}\n\n原脚本：\n\`\`\`python\n${script}\n\`\`\`\n\n请修复错误并重新输出完整可执行的 \`\`\`python ... \`\`\` 脚本。`,
        ...(grayboxReasoningEffort ? { reasoningEffort: grayboxReasoningEffort } : {}),
      });
      await recordLlmUsage(repairRes, `Blender 灰模修复：${place.name}`);
      const fixedScript = extractPythonScript(repairRes.text);
      if (!fixedScript || fixedScript.length < 40) throw err;
      script = fixedScript;
      draftBuilt = await runBlenderBuild({ mode: 'create', script, renderQuad: true, lookdev: 'none', spaceType: resolvedSpaceType });
    }

    const draftScript = script;
    try {
      input.onPhase?.('polishing', `阶段 2/2：正在对照实景图与${isIndoor ? '室内切顶 ' : ''}2×2 灰模四视图做纠偏与 Lookdev 精雕…`);
      const checkSheetBuf =
        draftBuilt.quadJpgBytes?.length === 4
          ? await composeQuadCritiqueSheet(draftBuilt.quadJpgBytes, resolvedSpaceType)
          : await sharp(Buffer.from(draftBuilt.checkJpgBytes), { failOn: 'none' })
              .resize({ width: 896, height: 896, fit: 'inside', withoutEnlargement: true })
              .jpeg({ quality: 86 })
              .toBuffer();

      // 非视觉模型（如 DeepSeek）由本机 VLM 对比实景原图与 2×2 灰模拼图，输出精准结构纠偏清单
      let vlmGrayboxCritique = '';
      if (!resolved.vision && deps.vision) {
        try {
          const vlmParts: VisionPart[] = [
            {
              type: 'text',
              text: isIndoor
                ? `你是严格博物馆空间审核员。前 ${loadedImgs.length} 张是「${place.name}」的真实室内参考图，最后 1 张是 Blender 第 1 轮灰模的室内 2×2 四视图诊断拼图（1切顶俯视/2主对角广角/3反向对角广角/4夹层俯拍）。请简明列出 Top 5 必须修正的空间布局、挑空吊顶结构、核心展品体量、展墙灯箱与布光差距，供下一轮精雕脚本直接修正。`
                : `你是严格建筑审核员。前 ${loadedImgs.length} 张是「${place.name}」的真实实景参考图，最后 1 张是 Blender 第 1 轮灰模的 2×2 四视图诊断拼图（1斜向航拍/2顶视总图/3正面低视/4背面低视）。请简明列出 Top 5 必须修正的几何与拓扑差距（翼体总数与对称排布、中央序厅/引桥、背面是否封死、建筑高度是否压扁、栈桥与花坛位置），供下一轮精雕脚本直接修正。`,
            },
            ...loadedImgs.flatMap((img, i) => [
              { type: 'text' as const, text: `实景图 ${i + 1}（${img.caption}）：` },
              { type: 'image_url' as const, image_url: { url: `data:image/jpeg;base64,${img.base64}` } },
            ]),
            { type: 'text', text: '第 1 轮灰模 2×2 四视图拼图：' },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${checkSheetBuf.toString('base64')}` } },
          ];
          const vRes = await visionChat(deps.vision, { content: vlmParts, maxTokens: 700, temperature: 0.2, timeoutMs: 45_000, noThink: true });
          vlmGrayboxCritique = vRes.text.trim();
        } catch {
          vlmGrayboxCritique = '';
        }
      }

      const critiqueImages = resolved.vision
        ? [
            ...stage2VisionImgs.map((img, i) => ({ ...img, caption: img.caption.startsWith('【') ? img.caption : `【实景参考原图 ${i + 1}】${img.caption}` })),
            {
              mime: 'image/jpeg',
              base64: checkSheetBuf.toString('base64'),
              caption:
                draftBuilt.quadJpgBytes?.length === 4
                  ? isIndoor
                    ? '【阶段 1 室内灰模 2×2 四视图诊断拼图（1切顶俯视/2主对角广角/3反向对角广角/4挑空夹层俯拍）】'
                    : '【阶段 1 灰模 2×2 四视图诊断拼图（1斜向航拍/2顶视总平面/3正面低视/4背面低视）】'
                  : '【阶段 1 灰模渲染校验图】',
            },
          ]
        : undefined;

      const critiquePrompt = isIndoor
        ? [
            `你已完成「${place.name}」的阶段 1 室内灰模骨架（${draftBuilt.sourcePolyCount.toLocaleString()} 面）。现在进入【阶段 2 · 几何对齐纠偏 + 博物馆电影级 Lookdev 精雕定稿】。`,
            cloud3D ? `【方案 B · 云端 3D 测绘实测标定（必须 1:1 咬合，绝不擅自放大厅体或摆正斜置岛台！）】：\n\`\`\`json\n${cloud3D.surveyJson}\n\`\`\`` : '',
            metricFloorplanSurvey ? `【方案 A · 阶段 0 非对称米制平面测绘单】：\n${metricFloorplanSurvey}` : '',
            videoWalkthroughNotes ? `【完整实拍视频空间动线与邻接拓扑蓝图】：\n${videoWalkthroughNotes}` : '',
            vlmGrayboxCritique ? `视觉审核员对照实景原图与 2×2 室内灰模拼图发现的核心差距：\n${vlmGrayboxCritique}` : '',
            '请逐象限严格对照上方云端 3D 测绘三视图（若有）、实拍全景图与【阶段 1 室内灰模 2×2 四视图拼图】，先修准几何体量、二层挑空走廊与岛台真实旋转角度，再全面升级建筑细部、骨架展品与戏剧灯光：',
            '1. **对照「1. 切顶俯视总平面」严查空间几何**：确认厅体长宽高与点云/测绘单误差 <10%，**右侧/高机位二层挑空观景走廊（含玻璃护栏）完整落地**，中央岛台真实朝向/斜角与左右通道宽度完全吻合实拍。',
            '2. **对照「2/3/4 室内广角与夹层俯拍」**：核查**巨型白色弧形钢结构主肋拱梁 + 深红棕暖木斜顶**气势是否到位；**环绕高位电光蓝恐龙剪影灯箱墙**、端墙巨幅史前海洋绘景/发光大屏、序厅霸王龙头与发光圆形主题标牌是否完整覆盖四面展墙（严禁出现空白灰墙或相机穿墙遮挡）。',
            '3. **核心展品雕塑性与博物馆级 Lookdev**：',
            '   - 仔细雕琢中央霸王龙完整骨架与卧姿海生爬行动物骨架（清晰头骨、脊柱、肋骨笼阵列、四肢骨、尾椎与支架）、高空钢索悬吊的 3 只展翅翼龙、端墙浮雕鱼龙化石与沙盘棕榈苏铁恐龙蛋；',
            '   - 严格使用**暗场博物馆戏剧照明**（极暗 World 环境 + 顶部暖黄 3200K 聚焦射灯精确照亮骨架与展台 + 紫蓝展台底槽 LED 灯带 + 暖橙/暖白展柜内照明 + 发光蓝剪影灯箱），**深灰磨光地坪**做出柔和镜面反光（Roughness 0.14–0.26 + Noise）；宿主会自动叠加 AgX High Contrast 与柔和 Glare。',
            '4. **稳健收敛**：屋顶封盖保持 `Ceiling_` 前缀、主展品保持 `Exhibit_` 前缀，不调 bpy.ops.object.mode_set，控制总面数在 15 万–100 万面内，代码精炼在 420–620 行。',
            `阶段 1 灰模脚本参考：\n\`\`\`python\n${draftScript}\n\`\`\``,
            '请直接输出阶段 2 精雕定稿的完整可执行 Blender Python 脚本（```python ... ```）。',
          ]
            .filter(Boolean)
            .join('\n\n')
        : [
            `你已完成「${place.name}」的阶段 1 灰模骨架（${draftBuilt.sourcePolyCount.toLocaleString()} 面）。现在进入【阶段 2 · 拓扑纠偏 + 电影级 Lookdev 精雕定稿】。`,
            vlmGrayboxCritique ? `视觉审核员对照实景原图与 2×2 灰模拼图发现的核心差距：\n${vlmGrayboxCritique}` : '',
            '请先对照【实景参考原图】与【阶段 1 灰模 2×2 四视图拼图】把所有结构与拓扑偏差一次修准，再全面升级表皮、内透与配景：',
            '1. **90° 顶视总平面硬对齐**：核查翼体总数、对称/错位总图拓扑（如 2+2 对称四翼 + 中央弧顶百叶序厅 + 陆侧大引桥 + 短岔翼）、各翼紧凑间距、栈桥精确数量与夹角、前景迷彩浅水池/花坛与翼间黑灰屋顶设备井。',
            '2. **360° 贯通与饱满高度**：核查正面与背面低视角——确保主檐口高度达到真实尺度（约 30–38m 不压扁），**背面陆侧主入口绝不封死成白墙**，完整做出大开口巨口、遮阳百叶、中央序厅入口与大台阶引桥。',
            '3. **电影级 Lookdev 三铁律**：',
            '   - **实体/高精度表皮分格**：外墙铝板做出清晰菱形斜格或板块分缝 + 4–5 色明暗微差 + Noise Roughness 变化；',
            '   - **玻璃幕墙微扰动 + 室内暖光内透**：玻璃加微法线扰动（Noise → Bump 0.015），并在幕墙内侧建真实楼层板/梁柱与 **3000K–3500K 暖色内透面光/发光层**，彻底告别死蓝锡纸；',
            '   - **厚实古铜/暖木斜切深内框 + 真实配景与低角度侧逆光**：补齐花岗岩广场砖缝、海面微浪渐变反射、适量访客/绿化树阵/栈桥栏杆，低太阳高度角（22°–32° 温暖侧逆光），宿主会自动叠加 AgX High Contrast 与柔和 Glare。',
            '4. **稳健收敛**：不调 bpy.ops.object.mode_set，控制总面数在 20 万–120 万面内，代码紧凑在 380–560 行。',
            `阶段 1 灰模脚本参考：\n\`\`\`python\n${draftScript}\n\`\`\``,
            '请直接输出阶段 2 精雕定稿的完整可执行 Blender Python 脚本（```python ... ```）。',
          ]
            .filter(Boolean)
            .join('\n\n');

      const polishRes = await invokeBlenderLlm(resolved, {
        system: detailSys,
        userText: critiquePrompt,
        ...(critiqueImages ? { images: critiqueImages } : {}),
        ...(finalReasoningEffort ? { reasoningEffort: finalReasoningEffort } : {}),
        onProgress: (chars) => {
          input.onPhase?.('polishing', `阶段 2/2：正在编写${isIndoor ? '室内' : ''}精雕 Lookdev 脚本（已接收 ${(chars / 1024).toFixed(1)} KB）…`);
        },
      });
      await recordLlmUsage(polishRes, `Blender 精雕 Lookdev：${place.name}`);
      const polishedScript = extractPythonScript(polishRes.text);
      if (polishedScript && polishedScript.length >= 40) {
        input.onPhase?.('building_blender', `阶段 2/2：正在本机 Blender 执行精雕脚本并落盘「${place.name}」…`);
        try {
          const built = await buildPlaceBlenderScene(
            { db: deps.db },
            { account: input.account, dossier: input.dossier, placeId: place.id, mode, expectedVersion: curVer, script: polishedScript, lookdev: lookdevPreset, spaceType: resolvedSpaceType },
          );
          return { ...built, modelRef: resolved.ref, preset, placeName: place.name, spaceType: resolvedSpaceType, script: polishedScript, refined: true };
        } catch (polishErr) {
          // 精修脚本若有小语法错，再修 1 次；仍失败则安全回落第 1 轮已验证通过的脚本
          const errMsg = polishErr instanceof Error ? polishErr.message : String(polishErr);
          input.onPhase?.('repairing', `精雕脚本执行报错，正在自动修复…`);
          const fixRes = await invokeBlenderLlm(resolved, {
            system: detailSys,
            userText: `精雕脚本执行报错：\n${errMsg}\n\n脚本：\n\`\`\`python\n${polishedScript}\n\`\`\`\n请修复并输出完整 \`\`\`python ... \`\`\` 脚本。`,
            ...(grayboxReasoningEffort ? { reasoningEffort: grayboxReasoningEffort } : {}),
          });
          await recordLlmUsage(fixRes, `Blender 精雕报错修复：${place.name}`);
          const fixedPolished = extractPythonScript(fixRes.text);
          if (fixedPolished && fixedPolished.length >= 40) {
            try {
              const built = await buildPlaceBlenderScene(
                { db: deps.db },
                { account: input.account, dossier: input.dossier, placeId: place.id, mode, expectedVersion: curVer, script: fixedPolished, lookdev: lookdevPreset, spaceType: resolvedSpaceType },
              );
              return { ...built, modelRef: resolved.ref, preset, placeName: place.name, spaceType: resolvedSpaceType, script: fixedPolished, refined: true };
            } catch {
              // 回落第 1 轮已通过的脚本
            }
          }
        }
      }
    } catch {
      // 自检精修异常时安全回落第 1 轮已通过的脚本
    }

    input.onPhase?.('building_blender', `正在将第 1 轮已验证脚本落盘「${place.name}」…`);
    const fallbackBuilt = await buildPlaceBlenderScene(
      { db: deps.db },
      { account: input.account, dossier: input.dossier, placeId: place.id, mode, expectedVersion: curVer, script: draftScript, lookdev: lookdevPreset, spaceType: resolvedSpaceType },
    );
    return { ...fallbackBuilt, modelRef: resolved.ref, preset, placeName: place.name, spaceType: resolvedSpaceType, script: draftScript, refined };
  }

  // 普通单轮路径（带 1 次报错自动修复）
  input.onPhase?.('building_blender', `正在本机 Blender 执行脚本构建「${place.name}」…`);
  let built: BuildPlaceSceneResult;
  try {
    built = await buildPlaceBlenderScene(
      { db: deps.db },
      { account: input.account, dossier: input.dossier, placeId: place.id, mode, expectedVersion: curVer, script, lookdev: lookdevPreset, spaceType: resolvedSpaceType },
    );
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    input.onPhase?.('repairing', `Blender 执行报错，正在让 ${resolved.modelId} 自动修复脚本…`);
    const repairRes = await invokeBlenderLlm(resolved, {
      system: detailSys,
      userText: `下面这段为「${place.name}」生成的 Blender Python 脚本在本机执行失败：\n错误信息：${errMsg}\n\n原脚本：\n\`\`\`python\n${script}\n\`\`\`\n\n请修复错误并重新输出完整可执行的 \`\`\`python ... \`\`\` 脚本。`,
      ...(finalReasoningEffort ? { reasoningEffort: finalReasoningEffort } : {}),
    });
    await recordLlmUsage(repairRes, `Blender 建景修复：${place.name}`);
    const fixedScript = extractPythonScript(repairRes.text);
    if (!fixedScript || fixedScript.length < 40) throw err;
    script = fixedScript;
    input.onPhase?.('building_blender', `正在用修复后的脚本重新构建「${place.name}」…`);
    built = await buildPlaceBlenderScene(
      { db: deps.db },
      { account: input.account, dossier: input.dossier, placeId: place.id, mode, expectedVersion: curVer, script, lookdev: lookdevPreset, spaceType: resolvedSpaceType },
    );
  }

  return { ...built, modelRef: resolved.ref, preset, placeName: place.name, spaceType: resolvedSpaceType, script, refined: false };
}

/** 异步启动地点 Blender 自动建景任务，前端轮询实时阶段，避免长耗时 HTTP 超时。 */
export async function startBlenderGenerateJob(
  deps: BlenderGenerateDeps,
  input: {
    account: string;
    dossier: string;
    placeId: string;
    preset?: BlenderModelPreset;
    model?: string;
    instructions?: string;
    reasoningEffort?: 'low' | 'medium' | 'high';
    lookdev?: BlenderLookdevPreset;
    spaceType?: BlenderSpaceType;
  },
): Promise<{ jobId: string; job: BlenderGenerateJobState }> {
  cleanupOldGenJobs();
  if (!deps.settings) throw new ApiFailure('SETTINGS_UNAVAILABLE', 503, '本机模型设置未就绪，无法自动生成 Blender 场景。');
  const meta = await deps.db.withAccount(input.account, async (client) => {
    const world = await loadWorld(client, input.account, input.dossier);
    const place = world.document.entities.find(
      (e) => e.kind === 'place' && (e.id === input.placeId || e.name === input.placeId || e.aliases.includes(input.placeId)),
    );
    if (!place || !place.place) throw new ApiFailure('PLACE_NOT_FOUND', 404, `找不到地点「${input.placeId}」。`);
    const { resolved, preset } = await resolveBlenderModel(client, input.account, deps.settings!, {
      ...(input.preset ? { preset: input.preset } : {}),
      ...(input.model ? { model: input.model } : {}),
    });
    return { place, resolved, preset };
  });

  const jobId = randomUUID();
  const stored: StoredGenJob = {
    jobId,
    account: input.account,
    dossier: input.dossier,
    createdAt: Date.now(),
    placeId: meta.place.id,
    placeName: meta.place.name,
    preset: meta.preset,
    modelRef: meta.resolved.ref,
    phase: 'queued',
    message: `已排入 ${meta.resolved.modelId} 为「${meta.place.name}」建景…`,
  };
  GEN_JOBS.set(jobId, stored);

  void generatePlaceBlenderScene(deps, {
    ...input,
    placeId: meta.place.id,
    model: meta.resolved.ref,
    onPhase: (phase, message) => {
      stored.phase = phase;
      stored.message = message;
    },
  })
    .then((res) => {
      const s = res.blenderScene;
      stored.phase = 'done';
      stored.version = s.version;
      stored.sourcePolyCount = s.sourcePolyCount;
      stored.previewPolyCount = s.previewPolyCount;
      stored.previewBytes = s.previewBytes;
      stored.checkUrl = res.checkUrl;
      stored.message = `已完成「${res.placeName}」v${s.version}（${s.sourcePolyCount.toLocaleString()} 面，模型 ${res.modelRef}）`;
    })
    .catch((err) => {
      stored.phase = 'failed';
      stored.error = err instanceof Error ? err.message : String(err);
      stored.message = `建景失败：${stored.error.slice(0, 160)}`;
    });

  return { jobId, job: getBlenderGenerateJob(input.account, input.dossier, jobId)! };
}
