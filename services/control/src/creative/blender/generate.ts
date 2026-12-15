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
import { buildPlaceBlenderScene } from './service';

type BuildPlaceSceneResult = Awaited<ReturnType<typeof buildPlaceBlenderScene>>;

export type BlenderModelPreset = 'normal' | 'strong';

export type BlenderGenerateJobState = {
  jobId: string;
  placeId: string;
  placeName: string;
  preset: BlenderModelPreset | 'custom';
  modelRef: string;
  phase: 'queued' | 'analyzing_refs' | 'generating_script' | 'building_blender' | 'repairing' | 'done' | 'failed';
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
      max_tokens: 32_000,
      stream: true,
      stream_options: { include_usage: true },
      ...(input.reasoningEffort && /gpt-6|gpt-5|astra|sol|o3|o4|deepseek/i.test(model.modelId)
        ? { reasoning_effort: input.reasoningEffort }
        : /deepseek/i.test(model.modelId)
          ? { reasoning_effort: 'low', temperature: 0.25 }
          : { temperature: 0.25 }),
    }),
    signal: AbortSignal.timeout(Math.max(timeoutMs, 360_000)),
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
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const chunk = JSON.parse(payload) as {
          choices?: { delta?: { content?: string } }[];
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        const piece = chunk.choices?.[0]?.delta?.content;
        if (typeof piece === 'string') text += piece;
        if (typeof chunk.usage?.prompt_tokens === 'number') inputTokens = chunk.usage.prompt_tokens;
        if (typeof chunk.usage?.completion_tokens === 'number') outputTokens = chunk.usage.completion_tokens;
      } catch {
        // 忽略非 JSON 心跳帧
      }
    }
  }
  return { text, inputTokens, outputTokens };
}

export function extractPythonScript(raw: string): string {
  const fenced = raw.match(/```(?:python|py)?\s*\n([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  return raw.trim();
}

const BLENDER_SYSTEM_PROMPT = `你是电影级 Blender 4.x 场景程序化建模师。只输出一段可直接执行的纯 Python bpy/bmesh 脚本（用 \`\`\`python ... \`\`\` 包裹，不要写任何解释文字）。
硬性规范：
1. 只允许导入 bpy、bmesh、math、mathutils、random、itertools、functools、collections、statistics、colorsys、dataclasses；严禁 import os/sys/subprocess/pathlib/socket/requests，严禁 open/exec/eval，严禁 bpy.ops.wm.save_* / bpy.ops.export_scene.*（保存与 GLB 导出由宿主自动完成）。
2. 先清理场景里的所有现有物体与孤立网格，再从零构建完整高精度 3D 场景。
3. 坐标系：米制、Blender Z-up（与 Three.js 的换算为 C(x,y,z)=(x,-z,y)，即地面在 Z=0，房间 outline [x,z] 对应 Blender X=x, Y=-z）。
4. 材质与光照：为每个主要材质创建节点 Principled BSDF（Metallic / Roughness / Emission 等），设置合理的 World 环境光与 3-6 盏主光/补光/轮廓光，严禁白模塑料感或死黑。
5. 几何质量：建筑体量、屋顶/曲面轮廓、幕墙分格、栏杆/展柜/绿化/水面/栈道等核心元素必须有真实的层次与细节，避免用几个光秃秃的大立方体敷衍；同时控制总三角面在 8,000–55,000 之间以保证导出流畅。
6. 严防常见 bmesh 报错：在调用 bm.free() 之前就把后续需要的顶点坐标拷贝成普通 tuple/Vector 列表；创建物体后用 bpy.context.collection.objects.link(obj)；不要调用 bpy.ops.object.mode_set 等依赖 UI 上下文的算子，尽量用 bmesh 纯数据建模。`;

export async function generatePlaceBlenderScene(
  deps: BlenderGenerateDeps,
  input: {
    account: string;
    dossier: string;
    placeId: string;
    preset?: BlenderModelPreset;
    model?: string;
    instructions?: string;
    onPhase?: (phase: BlenderGenerateJobState['phase'], message: string) => void;
  },
): Promise<BuildPlaceSceneResult & { modelRef: string; preset: BlenderModelPreset | 'custom'; placeName: string; script: string }> {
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
    for (let i = 0; i < Math.min(refs.length, 3); i++) {
      const ref = refs[i]!;
      try {
        const raw = await readImage(client, { account: input.account, fileId: ref.fileId });
        const thumb = await sharp(raw.bytes, { failOn: 'none' })
          .resize({ width: 768, height: 768, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 82 })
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

  // 非视觉模型（如 DeepSeek）或需要结构文字摘要时，用本机 VLM 快速拆解实景参考图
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
        return `空间参考尺度：宽 ${w}m × 深 ${d}m × 高 ${room.height.toFixed(1)}m（outline=${JSON.stringify(room.outline)}）`;
      })()
    : '空间参考尺度：按真实建筑/展厅合理比例（如室外约 40×30×14m，室内约 24×18×9m）';

  const refMetaText = refs.length
    ? refs
        .map((r, i) => `${i + 1}. ${r.caption || r.title || '实景图'}${r.angle ? `（视角:${r.angle}）` : ''}${r.lighting ? `（光线:${r.lighting}）` : ''}${r.architectureNotes ? `｜建筑笔记：${r.architectureNotes}` : ''}`)
        .join('\n')
    : '暂无已入库实景参考图。';

  const userPrompt = [
    `项目世界观：《${world.title}》`,
    `目标地点：「${place.name}」`,
    place.summary ? `地点设定摘要：${place.summary}` : '',
    roomLine,
    `已入库实景参考说明（共 ${refs.length} 张）：\n${refMetaText}`,
    visualNotes ? `实景参考图视觉拆解：\n${visualNotes}` : '',
    input.instructions?.trim() ? `导演补充要求：${input.instructions.trim()}` : '',
    '请直接输出完整可运行的 Blender 4.x Python 建景脚本（```python ... ```）。',
  ]
    .filter(Boolean)
    .join('\n\n');

  const reasoningEffort = preset === 'strong' ? 'medium' : undefined;
  input.onPhase?.('generating_script', `正在调用 ${resolved.modelId} 编写 Blender 建模脚本…`);
  const llmRes = await invokeBlenderLlm(resolved, {
    system: BLENDER_SYSTEM_PROMPT,
    userText: userPrompt,
    ...(resolved.vision && loadedImgs.length ? { images: loadedImgs } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  });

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
  await recordLlmUsage(llmRes, `Blender 建景脚本：${place.name}`);

  let script = extractPythonScript(llmRes.text);
  if (!script || script.length < 40) {
    throw new ApiFailure('BLENDER_SCRIPT_EMPTY', 502, `建景模型 ${resolved.ref} 没有返回有效的 Python 建模脚本。`);
  }

  const curVer = place.place?.blenderScene?.version ?? 0;
  const mode: 'create' | 'edit' = curVer > 0 ? 'edit' : 'create';
  input.onPhase?.('building_blender', `正在本机 Blender 执行脚本构建「${place.name}」…`);

  let built: BuildPlaceSceneResult;
  try {
    built = await buildPlaceBlenderScene(
      { db: deps.db },
      { account: input.account, dossier: input.dossier, placeId: place.id, mode, expectedVersion: curVer, script },
    );
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    // 1 次自动纠错重试（如 BMesh 顶点已释放或 API 兼容性报错）
    input.onPhase?.('repairing', `Blender 执行报错，正在让 ${resolved.modelId} 自动修复脚本…`);
    const repairRes = await invokeBlenderLlm(resolved, {
      system: BLENDER_SYSTEM_PROMPT,
      userText: `下面这段为「${place.name}」生成的 Blender 4.x Python 脚本在本机执行失败：\n错误信息：${errMsg}\n\n原脚本：\n\`\`\`python\n${script}\n\`\`\`\n\n请修复错误并重新输出完整可执行的 \`\`\`python ... \`\`\` 脚本。`,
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

  return { ...built, modelRef: resolved.ref, preset, placeName: place.name, script };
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
