/** 截图 → 人话描述（能看图的模型）。 */
export async function describeBoard(
  config: { apiKey: string; model?: string },
  bytes: Uint8Array,
  mime: string,
  question?: string,
): Promise<string> {
  const response = await fetch('https://ark.cn-beijing.volces.com/api/v3/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify({
      model: config.model ?? 'doubao-seed-2-1-pro-260915',
      temperature: 0.2,
      max_tokens: question ? 1200 : 700,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '这是 ReinLab 创作台当前页面的截图。用中文分点说清：1) 在哪个面（世界观/小说/视频）；2) 左栏标题、地图/白模/正文上有什么；3) 右栏助手在说什么、有没有提议条；4) 有没有报错、白屏、加载中。看不清就写看不清，不要编。' + (question ? `\n另外重点回答：${question.slice(0, 300)}（地图上的地名逐个列出，写清方位）` : '') },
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
