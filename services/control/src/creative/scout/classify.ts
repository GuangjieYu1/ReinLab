/**
 * PRD 52 §3：实景参考图 VLM 自动归类与降级规则（每批最多 4 张，峰值费率共享预算，未知用量不记 0）。
 */

import sharp from 'sharp';
import type { CreativeCny } from '@reinlab/contracts';
import { visionChat, type VisionConfig, type VisionPart } from '../breakdown-vlm';

export type PlaceTarget = {
  id: string;
  name: string;
  aliases: string[];
  summary: string;
};

export type ClassifyInputItem = {
  index: number;
  jpeg: Uint8Array;
  title?: string;
  originMediaName?: string;
  hintPlaceId?: string;
  /** 显式指定的目标地点（本地上传从某地点卡发起）；优先归入该地点，仍可由 VLM 补全画面结构与光线说明。 */
  forcedPlaceId?: string;
};

export type ClassifiedItem = {
  index: number;
  placeId: string | null;
  caption: string;
  angle?: string;
  lighting?: string;
  architectureNotes?: string;
};

/** 峰值费率预估单批（最多 4 张图 + 输出）费用上限（人民币）。 */
export function estimateBatchCostCny(config: VisionConfig, imageCount: number): number | null {
  const inPrice = config.pricing?.inputPerMillion ?? config.pricePerMillionInput;
  const outPrice = config.pricing?.outputPerMillion ?? config.pricePerMillionOutput;
  if (typeof inPrice !== 'number' || typeof outPrice !== 'number' || !Number.isFinite(inPrice) || !Number.isFinite(outPrice)) {
    return null;
  }
  // 保守按每张 1280px 图 1,600 input tokens + 提示词 900 tokens + 输出上限 1,000 tokens 估算
  const estIn = 900 + imageCount * 1600;
  const estOut = 1000;
  return Number(((estIn / 1_000_000) * inPrice + (estOut / 1_000_000) * outPrice).toFixed(5));
}

export function actualBatchCostCny(
  config: VisionConfig,
  usage: { inputTokens: number | null; outputTokens: number | null },
): CreativeCny {
  const inPrice = config.pricing?.inputPerMillion ?? config.pricePerMillionInput;
  const outPrice = config.pricing?.outputPerMillion ?? config.pricePerMillionOutput;
  if (
    usage.inputTokens === null ||
    usage.outputTokens === null ||
    typeof inPrice !== 'number' ||
    typeof outPrice !== 'number'
  ) {
    return { value: null, known: false };
  }
  const value = Number(((usage.inputTokens / 1_000_000) * inPrice + (usage.outputTokens / 1_000_000) * outPrice).toFixed(5));
  return { value, known: true };
}

/** 共享预算器：多 worker 并发调用 VLM 前原子预占，未知用量保留预占不按 0 释放。 */
export class ScoutBudget {
  private reservedCny = 0;
  private spentCny = 0;
  private anyUnknown = false;

  constructor(private readonly maxCny: number) {}

  tryReserve(amount: number): boolean {
    if (this.maxCny <= 0 || amount < 0) return false;
    if (this.reservedCny + amount > this.maxCny + 1e-9) return false;
    this.reservedCny += amount;
    return true;
  }

  settle(reserved: number, actual: CreativeCny): void {
    if (actual.known && actual.value !== null) {
      this.reservedCny = Math.max(0, this.reservedCny - reserved + actual.value);
      this.spentCny += actual.value;
    } else {
      // 用量未知：保留预占、记为未知，不按 0 释放
      this.anyUnknown = true;
    }
  }

  snapshot(): CreativeCny {
    if (this.anyUnknown) return { value: null, known: false };
    return { value: Number(this.spentCny.toFixed(4)), known: true };
  }
}

/** 降级归类：仅在显式指定或标题/文件名唯一命中某地点名/别名时归入，否则进 unmatched。 */
export function fallbackClassify(items: ClassifyInputItem[], places: PlaceTarget[]): ClassifiedItem[] {
  const validIds = new Set(places.map((p) => p.id));
  return items.map((item) => {
    const caption = (item.title || item.originMediaName || '实景参考图').slice(0, 120);
    if (item.forcedPlaceId && validIds.has(item.forcedPlaceId)) {
      return { index: item.index, placeId: item.forcedPlaceId, caption };
    }
    const hay = `${item.title ?? ''} ${item.originMediaName ?? ''}`.toLowerCase();
    const hits = places.filter((p) => {
      const names = [p.name, ...p.aliases].map((s) => s.trim().toLowerCase()).filter((s) => s.length >= 2);
      return names.some((n) => hay.includes(n));
    });
    return {
      index: item.index,
      placeId: hits.length === 1 ? hits[0]!.id : null,
      caption,
    };
  });
}

function parseJsonArray(raw: string): Record<string, unknown>[] | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try {
    const v = JSON.parse(cleaned);
    if (Array.isArray(v)) return v as Record<string, unknown>[];
    if (v && typeof v === 'object' && Array.isArray((v as { items?: unknown }).items)) {
      return (v as { items: Record<string, unknown>[] }).items;
    }
  } catch {
    const s = cleaned.indexOf('[');
    const e = cleaned.lastIndexOf(']');
    if (s >= 0 && e > s) {
      try {
        const v = JSON.parse(cleaned.slice(s, e + 1));
        if (Array.isArray(v)) return v as Record<string, unknown>[];
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * 批量归类（每批 ≤4 张）。无视觉 key、预算为 0 或超限时明确降级并返回原因。
 */
export async function classifyBatch(
  items: ClassifyInputItem[],
  places: PlaceTarget[],
  options: { vision?: VisionConfig | null; budget: ScoutBudget },
): Promise<{ results: ClassifiedItem[]; degradedReason?: string }> {
  if (!items.length) return { results: [] };
  if (!options.vision || !options.vision.apiKey) {
    return {
      results: fallbackClassify(items, places),
      degradedReason: '已降级，按指定地点或文件名归类（未配置视觉模型 key）。',
    };
  }
  const est = estimateBatchCostCny(options.vision, items.length);
  if (est === null) {
    return {
      results: fallbackClassify(items, places),
      degradedReason: '已降级，按指定地点或文件名归类（视觉模型缺少峰值费率，无法预估费用上限）。',
    };
  }
  if (!options.budget.tryReserve(est)) {
    return {
      results: fallbackClassify(items, places),
      degradedReason: '已降级，按指定地点或文件名归类（超出本次视觉归类预算上限）。',
    };
  }

  const placeListText = places
    .map((p) => `- id: "${p.id}" | 名称: ${p.name}${p.summary ? ` | 说明: ${p.summary}` : ''}`)
    .join('\n');

  const content: VisionPart[] = [
    {
      type: 'text',
      text: [
        '你是建筑与影视勘景美术指导。请看以下编号图片，将每张归类到最匹配的地点 id（拿不准或无关图填 "unmatched"，切勿乱猜），并只写画面真实可见的结构、材质与光线（不要编造不可见的尺寸）。',
        '当前世界的地点清单：',
        placeListText || '（暂无地点）',
        '',
        '严格输出 JSON 数组，每项格式：',
        '{"index": 0, "placeId": "<地点id或unmatched>", "caption": "20字内中文图说", "angle": "机位角度如仰拍/广角外立面/室内中景", "lighting": "可见光线色温与方向", "architectureNotes": "可见建筑轮廓、门窗、材质、主展品与空间布局"}',
      ].join('\n'),
    },
  ];
  for (const item of items) {
    const clue = [item.title, item.originMediaName].filter(Boolean).join(' / ');
    // 仅给 VLM 送 512px 缩略图（入库仍保留 1280px 原图），大幅提速并省 token
    const thumbBuf = await sharp(Buffer.from(item.jpeg))
      .resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 78 })
      .toBuffer()
      .catch(() => Buffer.from(item.jpeg));
    content.push({ type: 'text', text: `图片 #${item.index}${clue ? `（线索：${clue.slice(0, 80)}）` : ''}：` });
    content.push({
      type: 'image_url',
      image_url: { url: `data:image/jpeg;base64,${thumbBuf.toString('base64')}` },
    });
  }

  let replyText = '';
  try {
    const res = await visionChat(options.vision, { content, maxTokens: 900, temperature: 0.2, timeoutMs: 60_000, noThink: true });
    replyText = res.text;
    options.budget.settle(est, actualBatchCostCny(options.vision, res));
  } catch (err) {
    options.budget.settle(est, { value: null, known: false });
    return {
      results: fallbackClassify(items, places),
      degradedReason: `已降级，按指定地点或文件名归类（视觉归类调用失败：${String((err as Error)?.message ?? err).slice(0, 80)}）。`,
    };
  }

  const parsed = parseJsonArray(replyText);
  if (!parsed) {
    return {
      results: fallbackClassify(items, places),
      degradedReason: '已降级，按指定地点或文件名归类（视觉返回非合法 JSON）。',
    };
  }

  const validIds = new Set(places.map((p) => p.id));
  const byIdx = new Map<number, Record<string, unknown>>();
  for (const row of parsed) {
    const idx = Number(row.index);
    if (Number.isInteger(idx) && !byIdx.has(idx)) byIdx.set(idx, row);
  }

  const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);

  const results: ClassifiedItem[] = items.map((item) => {
    const row = byIdx.get(item.index);
    const rawPlace = typeof row?.placeId === 'string' ? row.placeId.trim() : '';
    const vlmPlace = rawPlace && rawPlace !== 'unmatched' && validIds.has(rawPlace) ? rawPlace : null;
    const placeId = item.forcedPlaceId && validIds.has(item.forcedPlaceId) ? item.forcedPlaceId : vlmPlace;
    const caption = str(row?.caption, 140) || (item.title || item.originMediaName || '实景参考图').slice(0, 120);
    const angle = str(row?.angle, 80);
    const lighting = str(row?.lighting, 120);
    const architectureNotes = str(row?.architectureNotes, 300);
    return {
      index: item.index,
      placeId,
      caption,
      ...(angle ? { angle } : {}),
      ...(lighting ? { lighting } : {}),
      ...(architectureNotes ? { architectureNotes } : {}),
    };
  });

  return { results };
}
