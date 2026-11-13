/** 看板截图 → 人话描述（能看图的模型）。 */
export async function describeBoard(
  config: { apiKey: string; model?: string },
  bytes: Uint8Array,
  mime: string,
): Promise<string> {
  const base = 'https://ark.cn-beijing.volces.com/api/v3';
  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify({
      model: config.model ?? 'doubao-seed-2-1-pro-260915',
      temperature: 0.2,
      max_tokens: 600,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '这是 ReinLab 创作台的看板截图。用中文分点说清：1) 现在在哪个面（世界观/小说/视频）；2) 地图或白模上有什么、底图是什么；3) 右侧/下方面板在显示什么、有哪些按钮和状态；4) 有没有待确认提议、冲突提示、报错。看不清就写看不清，不要编。' },
            { type: 'image_url', image_url: { url: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}` } },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(180_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`视觉模型拒绝（${response.status}）：${text.slice(0, 160)}`);
  const body = JSON.parse(text) as { choices?: { message?: { content?: string } }[] };
  return (body.choices?.[0]?.message?.content ?? '看不清这张截图。').slice(0, 2000);
}
