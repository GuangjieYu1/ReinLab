/**
 * 拆解的描述层（契约 §14.2 第 6 条）：用能看图的模型逐镜读关键帧，写景别/运镜/人物/场景/光线。
 * 纯文字模型（导演）再读这份表就能搭白模、摆走位。
 *
 * 42 起把「图文交错请求」单独抽出来：公共库的五轨拆解直接把浏览器采样得到的
 * 内存 JPEG 按帧号发出去，不再落临时文件。
 */

import { readFile } from 'node:fs/promises';

export type VisionPricing = { inputPerMillion: number; outputPerMillion: number };

export type VisionConfig = {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  pricePerMillionInput?: number;
  pricePerMillionOutput?: number;
  pricing?: VisionPricing;
  transport?: typeof fetch;
};

export type VisionUsage = { inputTokens: number | null; outputTokens: number | null };

export type VisionPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export type ShotDescription = { n: number; text: string };

const BASE = (config: VisionConfig) => (config.baseUrl ?? 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/+$/, '');
const MODEL = (config: VisionConfig) => config.model ?? 'doubao-seed-2-1-pro-260915';

const PROMPT = `你在看一部短剧的分镜关键帧。按镜写拆解，每镜一行，格式：
镜N：景别（远/全/中/近/特）；运镜（固定/推/拉/摇/移/跟）；人物（几个人、各自身份外观、在画面哪个位置、朝向、正在做什么、表情）；场景（地点、家具摆件）；光线（时辰、天气、主光源）。看不清就写「看不清」，不要编。`;

/**
 * 一次图文交错请求。content 由调用方排好（文字、图片交替），这里只负责发送、
 * 校验 HTTP 状态并抽 usage；token 缺字段就保持 null，不记 0。
 */
export async function visionChat(
  config: VisionConfig,
  input: { content: VisionPart[]; maxTokens?: number; temperature?: number; timeoutMs?: number; noThink?: boolean },
): Promise<{ text: string } & VisionUsage> {
  const transport = config.transport ?? fetch;
  const response = await transport(`${BASE(config)}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify({
      model: MODEL(config),
      messages: [{ role: 'user', content: input.content }],
      temperature: input.temperature ?? 0.3,
      max_tokens: input.maxTokens ?? 700,
      ...(input.noThink || process.env.REINLAB_VISION_NO_THINK === '1' ? { thinking: { type: 'disabled' } } : {}),
    }),
    signal: AbortSignal.timeout(input.timeoutMs ?? 300_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`视觉模型拒绝（${response.status}）：${text.slice(0, 200)}`);
  let body: {
    choices?: { message?: { content?: string } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error('视觉模型返回的不是 JSON。');
  }
  const reply = body.choices?.[0]?.message?.content ?? '';
  return {
    text: reply,
    inputTokens: typeof body.usage?.prompt_tokens === 'number' ? body.usage.prompt_tokens : null,
    outputTokens: typeof body.usage?.completion_tokens === 'number' ? body.usage.completion_tokens : null,
  };
}

/** 逐镜（可几镜一组）读关键帧，返回描述。token 用量一起返回。 */
export async function describeShots(
  config: VisionConfig,
  input: { shots: { n: number; startSec: number; endSec: number; keyframes: string[] }[]; title: string },
  options: { group?: number; onProgress?: (info: { done: number; total: number; text: string }) => void } = {},
): Promise<{ shots: ShotDescription[] } & VisionUsage> {
  const group = options.group ?? 1;
  const out: ShotDescription[] = [];
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  for (let index = 0; index < input.shots.length; index += group) {
    const batch = input.shots.slice(index, index + group);
    const content: VisionPart[] = [{ type: 'text', text: `${PROMPT}\n\n视频标题：${input.title}\n本组镜头：` }];
    for (const shot of batch) {
      content.push({ type: 'text', text: `镜${shot.n}（${shot.startSec}–${shot.endSec} 秒）关键帧：` });
      for (const frame of shot.keyframes.slice(0, 2)) {
        const bytes = await readFile(frame);
        content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${bytes.toString('base64')}` } });
      }
    }
    const result = await visionChat(config, { content });
    if (result.inputTokens !== null) inputTokens = (inputTokens ?? 0) + result.inputTokens;
    if (result.outputTokens !== null) outputTokens = (outputTokens ?? 0) + result.outputTokens;
    const reply = result.text;
    for (const shot of batch) {
      const match = new RegExp(`镜${shot.n}[：:]\\s*([\\s\\S]*?)(?=\\n镜\\d|$)`).exec(reply);
      const text = (match?.[1] ?? reply).trim().slice(0, 600);
      out.push({ n: shot.n, text });
      options.onProgress?.({ done: out.length, total: input.shots.length, text });
    }
  }
  return { shots: out, inputTokens, outputTokens };
}

/** 公共库五轨拆解：按调用方排好的「帧号/遥测文字 + 图」交错内容发一次。 */
export async function describeFrames(
  config: VisionConfig,
  input: { content: VisionPart[]; maxTokens?: number; timeoutMs?: number },
): Promise<{ text: string } & VisionUsage> {
  return visionChat(config, { content: input.content, maxTokens: input.maxTokens ?? 8192, timeoutMs: input.timeoutMs ?? 300_000 });
}
