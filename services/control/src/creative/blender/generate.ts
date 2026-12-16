/**
 * Blender 3D 建景自动生成管线：
 * 结合「地点信息 + 房间尺度 + 实景参考图视觉拆解（或直传参考图）」调用选定的建景大模型
 * （支持普通模式 / 强模型模式 / 任意设置页与 Magpie 网关模型），提取 bpy 脚本并驱动本机无头 Blender 落盘。
 */

import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import sharp from 'sharp';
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
import { runBlenderBuild, type RunBlenderBuildResult } from './runner';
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
    signal: AbortSignal.timeout(Math.max(timeoutMs, 480_000)),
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

/** 将 4 视角渲染图（斜向航拍/90°顶视/正面低视/背面低视）合成一张带标签的 1280x720 2x2 自检拼图。 */
async function composeQuadCritiqueSheet(quadBytes: Uint8Array[]): Promise<Buffer> {
  const W = 620;
  const H = 340;
  const PAD = 12;
  const LH = 24;
  const totalW = PAD + 2 * (W + PAD);
  const totalH = PAD + 2 * (LH + H + PAD);
  const labels = ['1. 斜向航拍 3/4', '2. 90° 顶视总平面（核查拓扑/翼数/栈桥）', '3. 正面低视角（核查高度与前立面巨口）', '4. 背面/对向低视角（严查背面是否封死）'];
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

const BLENDER_SYSTEM_PROMPT = `你是电影级 Blender 4.x/5.x 建筑与场景程序化建模师。只输出一段可直接执行的纯 Python bpy/bmesh 脚本（用 \`\`\`python ... \`\`\` 包裹，不要写任何解释文字）。
硬性规范：
1. 只允许导入 bpy、bmesh、math、mathutils、random、itertools、functools、collections、colorsys、dataclasses、typing、enum；严禁 import os/sys/subprocess/pathlib/socket/requests/statistics，严禁 open/exec/eval/getattr/setattr，严禁 bpy.ops.wm.save_* / bpy.ops.export_scene.*（保存与 GLB 导出由宿主自动完成）。
2. 先清空场景里的所有现有物体与孤立网格，再从零构建完整高精度 3D 场景；米制、Blender Z-up（地面/水面在 Z=0，与 Three.js 换算 C(x,y,z)=(x,-z,y)）。
3. **忠实实景参考图 + 360° 全方位建筑一致性第一**：
   - 若提供了多张不同角度的实景参考图（如 90° 顶视总图、斜向航拍、海面/正面平视、陆侧背面主入口），必须综合全部视角严格还原真实的平面拓扑（翼体数量、对称/错位排布、中央序厅、栈桥/道路/水岸/花坛数量与夹角）与真实建筑高度（大型公共场馆主檐口通常 28–38m，严禁压扁成低矮平房）；
   - **严禁「只建正面、背面封死成实心白盒」**：每条翼体的前后两端开口、立面幕墙、架空底盘与周边衔接都必须 360° 完整贯通建模，确保从任何角度绕飞都不穿帮；建筑群各翼保持真实紧凑度，不要把单翼甩太远留出空洞水泥坪。
4. **电影级程序化材质与光照（拒绝纯色白模感）**：
   - 外墙金属板/铝板/石材用 4–5 种明暗微差材质分块或 ShaderNodeTexNoise + ColorRamp 做出真实板块拼缝与斑驳反光；
   - 端面与侧立面玻璃幕墙用深浅错色玻璃格 + 金属窗梃 + 厚实内凹收边框（如古铜/深灰斜切内框）；
   - 广场与步道用 ShaderNodeTexBrick / Noise 铺装，水面用深蓝绿渐变 ColorRamp + Noise Bump 低粗糙度反射，草地/花坛用有机色带与微地形；
   - 设置有方向感的主太阳光（Sun，能量 3.5–4.5，温暖侧逆光）+ 清透自然天光 World，确保体块阴影立体。
5. **稳健几何与防穿插**：优先用 bmesh / mesh.from_pydata 按材质分批建网格，不要调 bpy.ops.object.mode_set；bm.free() 前把坐标拷贝成 tuple；相邻地坪、步道、花坛、水岸之间留 >=0.04m 高度差杜绝共面 Z-fighting 黑斑。
6. **代码精炼高效**：用紧凑的模块化辅助函数把完整场景控制在约 320–480 行内完成（避免冗长注释与重复样板），保证高几何精度同时快速生成。`;

export async function generatePlaceBlenderScene(
  deps: BlenderGenerateDeps,
  input: {
    account: string;
    dossier: string;
    placeId: string;
    preset?: BlenderModelPreset;
    model?: string;
    instructions?: string;
    /** 可选：强模型视觉自检精修轮数（默认强模型多模态开启 1 轮，传 0 可关闭）。 */
    refineRounds?: number;
    onPhase?: (phase: BlenderGenerateJobState['phase'], message: string) => void;
  },
): Promise<BuildPlaceSceneResult & { modelRef: string; preset: BlenderModelPreset | 'custom'; placeName: string; script: string; refined: boolean }> {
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
    const refs = place.place.refs ?? [];
    const loadedImgs: { mime: string; base64: string; caption: string }[] = [];
    for (let i = 0; i < Math.min(refs.length, 4); i++) {
      const ref = refs[i]!;
      try {
        const raw = await readImage(client, { account: input.account, fileId: ref.fileId });
        const thumb = await sharp(raw.bytes, { failOn: 'none' })
          .resize({ width: 896, height: 896, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 85 })
          .toBuffer();
        loadedImgs.push({ mime: 'image/jpeg', base64: thumb.toString('base64'), caption: ref.caption || ref.title || `参考图 ${i + 1}` });
      } catch {
        // 忽略缺盘图片
      }
    }
    return { world: world.document, place, resolved, preset, loadedImgs };
  });

  const { world, place, resolved, preset, loadedImgs } = prep;
  const refs = place.place!.refs ?? [];
  let visualNotes = '';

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
  const roomLine = room?.outline?.length
    ? (() => {
        const xs = room.outline.map(([x]) => x);
        const zs = room.outline.map(([, z]) => z);
        const w = (Math.max(...xs) - Math.min(...xs)).toFixed(1);
        const d = (Math.max(...zs) - Math.min(...zs)).toFixed(1);
        return `空间参考尺度：宽 ${w}m × 深 ${d}m × 高 ${room.height.toFixed(1)}m（若室外真实建筑尺度更大，请按真实建筑比例建模并保持居中）`;
      })()
    : '空间参考尺度：按真实建筑/展厅合理比例居中建模';

  // 有实景图直传多模态模型时，精简文字描述、优先信任原图事实，防止文案里的比喻带偏建筑拓扑
  const directImageFirst = resolved.vision && loadedImgs.length > 0;
  const refMetaText = refs.length
    ? refs
        .map((r, i) => `${i + 1}. ${r.caption || r.title || '实景图'}${r.angle ? `（视角:${r.angle}）` : ''}${r.lighting ? `（光线:${r.lighting}）` : ''}${!directImageFirst && r.architectureNotes ? `｜建筑笔记：${r.architectureNotes}` : ''}`)
        .join('\n')
    : '暂无已入库实景参考图。';

  const userPrompt = directImageFirst
    ? [
        `目标真实地点：《${world.title}》—「${place.name}」`,
        roomLine,
        `已附 ${loadedImgs.length} 张真实实景参考图（请以照片中的真实建筑形态、翼体/体块排布、材质颜色、栈桥/花坛/水岸数量与比例为唯一视觉准绳，不要臆造对称或额外翼体）。`,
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
        `已入库实景参考说明（共 ${refs.length} 张）：\n${refMetaText}`,
        visualNotes ? `实景参考图视觉拆解：\n${visualNotes}` : '',
        input.instructions?.trim() ? `导演补充要求：${input.instructions.trim()}` : '',
        '请直接输出完整可运行的 Blender Python 建景脚本（```python ... ```）。',
      ]
        .filter(Boolean)
        .join('\n\n');

  const isStrongModel = preset === 'strong' || /gpt-6|gpt-5|astra|sol|claude.*opus|claude.*sonnet/i.test(resolved.modelId);
  const reasoningEffort = isStrongModel ? 'medium' : undefined;
  const maxRefine =
    typeof input.refineRounds === 'number'
      ? Math.max(0, Math.min(2, input.refineRounds))
      : resolved.vision && isStrongModel
        ? 1
        : 0;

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

  // 第 1 轮：生成初版建景脚本
  input.onPhase?.('generating_script', `正在调用 ${resolved.modelId} 编写 Blender 建模脚本…`);
  const llmRes = await invokeBlenderLlm(resolved, {
    system: BLENDER_SYSTEM_PROMPT,
    userText: userPrompt,
    ...(directImageFirst ? { images: loadedImgs } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    onProgress: (chars) => {
      input.onPhase?.('generating_script', `正在调用 ${resolved.modelId} 编写第 1 轮脚本（已接收 ${(chars / 1024).toFixed(1)} KB）…`);
    },
  });
  await recordLlmUsage(llmRes, `Blender 建景脚本：${place.name}`);

  let script = extractPythonScript(llmRes.text);
  if (!script || script.length < 40) {
    throw new ApiFailure('BLENDER_SCRIPT_EMPTY', 502, `建景模型 ${resolved.ref} 没有返回有效的 Python 建模脚本。`);
  }

  const curVer = place.place?.blenderScene?.version ?? 0;
  const mode: 'create' | 'edit' = curVer > 0 ? 'edit' : 'create';

  // 若开启强模型视觉自检闭环：先无副作用试跑第 1 轮拿到 check.jpg，再喂回多模态模型对照原图精修 1 轮，最后原子落盘
  let refined = false;
  if (maxRefine > 0) {
    input.onPhase?.('building_blender', `正在本机 Blender 执行第 1 轮构建并拍摄 4 视角自检图…`);
    let draftBuilt: RunBlenderBuildResult;
    try {
      draftBuilt = await runBlenderBuild({ mode: 'create', script, renderQuad: true });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      input.onPhase?.('repairing', `第 1 轮脚本报错，正在让 ${resolved.modelId} 自动修复…`);
      const repairRes = await invokeBlenderLlm(resolved, {
        system: BLENDER_SYSTEM_PROMPT,
        userText: `下面这段为「${place.name}」生成的 Blender Python 脚本在本机执行失败：\n错误信息：${errMsg}\n\n原脚本：\n\`\`\`python\n${script}\n\`\`\`\n\n请修复错误并重新输出完整可执行的 \`\`\`python ... \`\`\` 脚本。`,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      });
      await recordLlmUsage(repairRes, `Blender 建景修复：${place.name}`);
      const fixedScript = extractPythonScript(repairRes.text);
      if (!fixedScript || fixedScript.length < 40) throw err;
      script = fixedScript;
      draftBuilt = await runBlenderBuild({ mode: 'create', script, renderQuad: true });
    }

    const draftScript = script;
    try {
      input.onPhase?.('polishing', `正在让 ${resolved.modelId} 对照实景图与 2×2 四视图渲染做全角度视觉自检精修…`);
      const checkSheetBuf =
        draftBuilt.quadJpgBytes?.length === 4
          ? await composeQuadCritiqueSheet(draftBuilt.quadJpgBytes)
          : await sharp(Buffer.from(draftBuilt.checkJpgBytes), { failOn: 'none' })
              .resize({ width: 896, height: 896, fit: 'inside', withoutEnlargement: true })
              .jpeg({ quality: 86 })
              .toBuffer();
      const critiqueImages = [
        ...loadedImgs.map((img, i) => ({ ...img, caption: `【实景参考原图 ${i + 1}】${img.caption}` })),
        {
          mime: 'image/jpeg',
          base64: checkSheetBuf.toString('base64'),
          caption: draftBuilt.quadJpgBytes?.length === 4 ? '【第 1 轮 Blender 2×2 四视图自检拼图（1斜向航拍/2顶视平面/3正面低视/4背面低视）】' : '【第 1 轮 Blender 渲染校验图】',
        },
      ];
      const critiquePrompt = [
        `你刚为「${place.name}」写出了第 1 轮 Blender 脚本并渲染出 2×2 四视图自检拼图（总三角面 ${draftBuilt.sourcePolyCount.toLocaleString()}）。`,
        '请逐象限严格对照【实景参考原图】与【第 1 轮 2×2 四视图自检拼图】，把发现的每一个全方位还原短板彻底修掉：',
        '1. **对照「2. 90° 顶视总平面」**：核查翼体总数、对称/错位拓扑、中央序厅玻璃天窗、各翼之间的紧凑度（严禁把单翼甩太远留出空坪）、栈桥数量与夹角、浅水池/花坛排布是否与顶视实拍完全吻合！',
        '2. **对照「3. 正面低视」与「4. 背面/对向低视」**：检查建筑垂直高度是否饱满（不要压扁成矮盒）；**重点核查背面是否封成了实心白盒**——如果实景陆侧/背面同样有大开口巨口、百叶遮阳与入口台阶，必须在背面完整贯通建出，做到 360° 无穿帮！',
        '3. **对照「1. 斜向航拍」与材质质感**：外墙铝板做出肉眼可见的 4–5 色明暗微差金属分块（不要光滑纯白塑料感）；端面深古铜/木纹斜切厚内框 + 蓝绿错色玻璃幕墙 + 屋顶黑灰设备带 + 深蓝绿渐变海面与真实光影。',
        '4. **消除几何瑕疵**：消除共面黑斑（Z-fighting）、悬空细柱阵或穿模，保持脚本精炼在 350–520 行内。',
        `第 1 轮原脚本：\n\`\`\`python\n${draftScript}\n\`\`\``,
        '请直接输出精修后的完整可执行 Blender Python 脚本（```python ... ```）。',
      ].join('\n\n');

      const polishRes = await invokeBlenderLlm(resolved, {
        system: BLENDER_SYSTEM_PROMPT,
        userText: critiquePrompt,
        images: critiqueImages,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        onProgress: (chars) => {
          input.onPhase?.('polishing', `正在视觉自检精修脚本（已接收 ${(chars / 1024).toFixed(1)} KB）…`);
        },
      });
      await recordLlmUsage(polishRes, `Blender 视觉自检精修：${place.name}`);
      const polishedScript = extractPythonScript(polishRes.text);
      if (polishedScript && polishedScript.length >= 40) {
        input.onPhase?.('building_blender', `正在本机 Blender 执行精修版脚本并落盘「${place.name}」…`);
        try {
          const built = await buildPlaceBlenderScene(
            { db: deps.db },
            { account: input.account, dossier: input.dossier, placeId: place.id, mode, expectedVersion: curVer, script: polishedScript },
          );
          return { ...built, modelRef: resolved.ref, preset, placeName: place.name, script: polishedScript, refined: true };
        } catch (polishErr) {
          // 精修脚本若有小语法错，再修 1 次；仍失败则安全回落第 1 轮已验证通过的脚本
          const errMsg = polishErr instanceof Error ? polishErr.message : String(polishErr);
          input.onPhase?.('repairing', `精修脚本执行报错，正在自动修复…`);
          const fixRes = await invokeBlenderLlm(resolved, {
            system: BLENDER_SYSTEM_PROMPT,
            userText: `精修脚本执行报错：\n${errMsg}\n\n脚本：\n\`\`\`python\n${polishedScript}\n\`\`\`\n请修复并输出完整 \`\`\`python ... \`\`\` 脚本。`,
            ...(reasoningEffort ? { reasoningEffort } : {}),
          });
          await recordLlmUsage(fixRes, `Blender 精修报错修复：${place.name}`);
          const fixedPolished = extractPythonScript(fixRes.text);
          if (fixedPolished && fixedPolished.length >= 40) {
            try {
              const built = await buildPlaceBlenderScene(
                { db: deps.db },
                { account: input.account, dossier: input.dossier, placeId: place.id, mode, expectedVersion: curVer, script: fixedPolished },
              );
              return { ...built, modelRef: resolved.ref, preset, placeName: place.name, script: fixedPolished, refined: true };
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
      { account: input.account, dossier: input.dossier, placeId: place.id, mode, expectedVersion: curVer, script: draftScript },
    );
    return { ...fallbackBuilt, modelRef: resolved.ref, preset, placeName: place.name, script: draftScript, refined };
  }

  // 普通单轮路径（带 1 次报错自动修复）
  input.onPhase?.('building_blender', `正在本机 Blender 执行脚本构建「${place.name}」…`);
  let built: BuildPlaceSceneResult;
  try {
    built = await buildPlaceBlenderScene(
      { db: deps.db },
      { account: input.account, dossier: input.dossier, placeId: place.id, mode, expectedVersion: curVer, script },
    );
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    input.onPhase?.('repairing', `Blender 执行报错，正在让 ${resolved.modelId} 自动修复脚本…`);
    const repairRes = await invokeBlenderLlm(resolved, {
      system: BLENDER_SYSTEM_PROMPT,
      userText: `下面这段为「${place.name}」生成的 Blender Python 脚本在本机执行失败：\n错误信息：${errMsg}\n\n原脚本：\n\`\`\`python\n${script}\n\`\`\`\n\n请修复错误并重新输出完整可执行的 \`\`\`python ... \`\`\` 脚本。`,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    });
    await recordLlmUsage(repairRes, `Blender 建景修复：${place.name}`);
    const fixedScript = extractPythonScript(repairRes.text);
    if (!fixedScript || fixedScript.length < 40) throw err;
    script = fixedScript;
    input.onPhase?.('building_blender', `正在用修复后的脚本重新构建「${place.name}」…`);
    built = await buildPlaceBlenderScene(
      { db: deps.db },
      { account: input.account, dossier: input.dossier, placeId: place.id, mode, expectedVersion: curVer, script },
    );
  }

  return { ...built, modelRef: resolved.ref, preset, placeName: place.name, script, refined: false };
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
