/**
 * 第 8 节：把档案的操作记录投递给会话。
 *
 * 做法：每个会话记两个事件游标（user_op 与创作台 creative_op）；每次发送前取游标之后、
 * 这份档案的操作，拼成一小段人话随这一轮送进去（「档案变动：…」）。
 * 游标不在这里推进：要等这一轮真的送进内核之后才推进，发送失败时这一批不会丢。
 */
import type pg from "pg";
import { creativeOpNotes, type CreativeOpRow } from "../creative/op-notes";
import type { CreativeDocument } from "../creative/world";

type Client = pg.PoolClient;

const HEAD = "档案变动：";

export type DossierDelivery = {
  prompt: string;
  eventCursor: number;
  creativeCursor: number;
};

export async function withDossierContext(
  client: Client,
  input: { account: string; dossier: string; sessionId: string | null; prompt: string },
): Promise<DossierDelivery> {
  if (!input.sessionId) return { prompt: input.prompt, eventCursor: 0, creativeCursor: 0 };
  const row = (
    await client.query("select user_op_cursor, creative_op_cursor from dsh_session where account_id=$1 and session_id=$2", [
      input.account,
      input.sessionId,
    ])
  ).rows[0];
  const eventCursor = Number(row?.user_op_cursor ?? 0);
  const creativeCursor = Number(row?.creative_op_cursor ?? 0);
  const notes = (
    await client.query(
      `select seq, payload->>'text' text from event
        where account_id=$1 and dossier_id=$2 and kind='user_op' and seq > $3
          and action in ('create','rename','edit_intent','complete','archive',
                         'unarchive','delete','attach','detach','decision')
        order by seq limit 50`,
      [input.account, input.dossier, eventCursor],
    )
  ).rows;
  const creativeRows = (
    await client.query<CreativeOpRow>(
      `select seq, actor, op, summary, detail from creative_op
        where account_id=$1 and dossier_id=$2 and actor='user' and seq > $3
        order by seq limit 200`,
      [input.account, input.dossier, creativeCursor],
    )
  ).rows;
  const world = creativeRows.length
    ? (
        await client.query<{ document: CreativeDocument }>(
          "select document from creative_world where account_id=$1 and dossier_id=$2",
          [input.account, input.dossier],
        )
      ).rows[0]?.document ?? null
    : null;
  const lines = [
    ...notes.map((item: any) => String(item.text ?? "").trim()).filter(Boolean),
    ...creativeOpNotes(creativeRows, world),
  ].slice(-15);
  const nextEventCursor = notes.length ? Number(notes[notes.length - 1].seq) : eventCursor;
  const nextCreativeCursor = creativeRows.length ? Number(creativeRows[creativeRows.length - 1]!.seq) : creativeCursor;
  if (!lines.length)
    return { prompt: input.prompt, eventCursor: nextEventCursor, creativeCursor: nextCreativeCursor };
  const notesLine = `${HEAD}${lines.join('；')}。`;
  // 41：看板现状在前、档案变动居中、正在看在后、最后才是作者这一句。
  let prompt = `${notesLine}\n\n${input.prompt}`;
  if (input.prompt.startsWith('看板现状：')) {
    const cut = input.prompt.indexOf('\n\n');
    if (cut > 0) prompt = `${input.prompt.slice(0, cut)}\n\n${notesLine}${input.prompt.slice(cut)}`;
  }
  return { prompt, eventCursor: nextEventCursor, creativeCursor: nextCreativeCursor };
}

/** 这一轮真的送进内核之后才推进游标（失败时保持原值，重发不会丢、也不会重复）。 */
export async function advanceDossierCursor(
  client: Client,
  input: { account: string; sessionId: string; eventCursor: number; creativeCursor: number },
): Promise<void> {
  if (!input.eventCursor && !input.creativeCursor) return;
  await client.query(
    `update dsh_session
        set user_op_cursor = greatest(user_op_cursor, $3),
            creative_op_cursor = greatest(creative_op_cursor, $4)
      where account_id=$1 and session_id=$2`,
    [input.account, input.sessionId, input.eventCursor, input.creativeCursor],
  );
}

/**
 * 把「档案变动：…」从这一轮的 user/message 里拆出来，单独成一条。
 * 模型看到的仍是同一条 prompt（就是它自己发的这一轮），这里只影响记录与显示。
 */
export function splitInjected(event: { type: string; data?: unknown }): { type: string; data?: unknown }[] {
  if (event.type !== "user/message") return [event];
  const data = (event.data ?? {}) as Record<string, any>;
  const content = Array.isArray(data.content) ? data.content : [];
  const first = content[0];
  const text = typeof first?.text === "string" ? first.text : "";
  if (!text.startsWith(HEAD)) return [event];
  const cut = text.indexOf("\n\n");
  if (cut < 0) return [event];
  const notes = text.slice(0, cut).trim();
  const rest = text.slice(cut + 2);
  const make = (body: string) => ({
    type: "user/message",
    data: { ...data, content: [{ ...first, text: body }] },
  });
  const out: { type: string; data?: unknown }[] = [];
  if (notes) out.push(make(notes));
  if (rest.trim()) out.push(make(rest));
  return out.length ? out : [event];
}
