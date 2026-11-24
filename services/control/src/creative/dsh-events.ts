/**
 * 创作台迁到 DSH 后的事件整形：前端要的形状比研究台的精简（见用户 2026-11-14 接口单）。
 * 只对 mode='creative' 的 run 生效，研究台事件保持原样。
 */

export type DshEvent = { type: string; data?: unknown };

type Usage = { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number };

export type CreativeEventState = {
  calls: Map<string, { name: string; start: number }>;
  turns: Map<number, { usage: Required<Usage>; steps: number }>;
};

export const createCreativeEventState = (): CreativeEventState => ({ calls: new Map(), turns: new Map() });

const clip = (value: string, max: number) => (value.length > max ? value.slice(0, max) : value);

const blocksOf = (data: Record<string, unknown>): { type?: string; text?: string }[] => {
  const message = data.message as { content?: unknown } | undefined;
  const content = Array.isArray(message?.content) ? message!.content : [];
  return content.filter((block): block is { type?: string; text?: string } => Boolean(block) && typeof block === 'object');
};

export function normalizeCreativeEvent(
  event: DshEvent,
  state: CreativeEventState,
  labels: Record<string, string> = {},
): DshEvent[] {
  const data = (event.data ?? {}) as Record<string, unknown>;
  if (event.type === 'user/message') {
    const content = (data.content as { type?: string; text?: string }[] | undefined) ?? [];
    const text = content.map((block) => block.text ?? '').join('');
    const prefixes = ['看板现状：', '素材索引：', '作者点名素材：', '档案变动：', '作者正在看：'];
    let rest = text;
    const out: { type: string; data?: unknown }[] = [];
    for (;;) {
      const prefix = prefixes.find((item) => rest.startsWith(item));
      if (!prefix) break;
      const cut = rest.indexOf('\n\n');
      if (cut < 0) break;
      out.push({ type: 'system/message', data: { text: rest.slice(0, cut), message: { role: 'system', content: [{ type: 'text', text: rest.slice(0, cut) }] } } });
      rest = rest.slice(cut + 2);
    }
    if (!out.length) return [event];
    if (rest.trim()) out.push({ type: 'user/message', data: { ...data, content: [{ type: 'text', text: rest }] } });
    return out;
  }
  if (event.type === 'tool/call') {
    const callId = typeof data.callId === 'string' ? data.callId : '';
    const name = typeof data.name === 'string' ? data.name : '';
    state.calls.set(callId, { name, start: Date.now() });
    return [
      {
        type: 'tool/call',
        data: {
          callId,
          name,
          label: labels[name] ?? name,
          input: clip(typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {}), 2048),
        },
      },
    ];
  }
  if (event.type === 'tool/result') {
    const source = (data.message as { source?: { callId?: string }; content?: { text?: string }[] } | undefined)?.source;
    const callId = source?.callId ?? '';
    const call = state.calls.get(callId);
    const content = (data.message as { content?: { text?: string }[] } | undefined)?.content ?? [];
    const text = content.map((block) => block.text ?? '').join('\n');
    const ms = call ? Date.now() - call.start : 0;
    return [
      {
        type: 'tool/result',
        data: {
          callId,
          name: call?.name ?? '',
          ok: !/^error|^工具调用失败|^失败/i.test(text.trim()),
          text: clip(text, 4096),
          ms,
        },
      },
    ];
  }
  if (event.type === 'assistant/message') {
    const blocks = blocksOf(data);
    const text = blocks.filter((block) => block.type !== 'reasoning').map((block) => block.text ?? '').join('');
    const reasoning = blocks.filter((block) => block.type === 'reasoning').map((block) => block.text ?? '').join('');
    const usage = (data.usage ?? {}) as Usage;
    const turn = typeof data.turn === 'number' ? data.turn : 0;
    const bucket = state.turns.get(turn) ?? { usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }, steps: 0 };
    bucket.usage.inputTokens += Number(usage.inputTokens ?? 0);
    bucket.usage.outputTokens += Number(usage.outputTokens ?? 0);
    bucket.usage.cacheReadTokens += Number(usage.cacheReadTokens ?? 0);
    bucket.steps += 1;
    state.turns.set(turn, bucket);
    return [
      ...(reasoning.trim() ? [{ type: 'assistant/reasoning', data: { text: clip(reasoning, 32_000) } }] : []),
      ...(text.trim()
        ? [{
            type: 'assistant/message',
            data: {
              text,
              // 页面按 DSH 原生形状读 payload.message.content；只给 text 会渲染不出来。
              message: { role: 'assistant', content: [{ type: 'text', text }] },
            },
          }]
        : []),
    ];
  }
  if (event.type === 'turn/end') {
    const turn = typeof data.turn === 'number' ? data.turn : 0;
    const bucket = state.turns.get(turn);
    state.turns.delete(turn);
    if (!bucket) return [];
    return [
      {
        type: 'usage',
        data: {
          inputTokens: bucket.usage.inputTokens,
          outputTokens: bucket.usage.outputTokens,
          cacheReadTokens: bucket.usage.cacheReadTokens,
          costCny: null,
          steps: bucket.steps,
        },
      },
    ];
  }
  return [event];
}
