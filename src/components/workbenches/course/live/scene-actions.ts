/**
 * OpenMAIC Scene Actions Timeline Parser.
 * Parses speech, spotlight, laser, discussion, and widget_* actions cleanly
 * so the stage can highlight elements, pause on classroom discussions,
 * and dispatch commands to interactive widgets in sync with narration.
 */

export type WidgetActionType =
  | 'widget_highlight'
  | 'widget_setState'
  | 'widget_annotation'
  | 'widget_reveal';

export interface WidgetCommand {
  actionType: WidgetActionType;
  messageType: 'HIGHLIGHT_ELEMENT' | 'SET_WIDGET_STATE' | 'ANNOTATE_ELEMENT' | 'REVEAL_ELEMENT';
  payload: Record<string, unknown>;
  hint?: string;
}

export interface DiscussionPrompt {
  topic: string;
  prompt?: string;
  agentId?: string;
}

export interface ParsedSceneBeat {
  text: string;
  elId: string | null;
  fx: 'spotlight' | 'laser' | null;
  speaker?: string;
  widgetCommands: WidgetCommand[];
  discussion?: DiscussionPrompt;
}

const WIDGET_MSG_MAP: Record<WidgetActionType, WidgetCommand['messageType']> = {
  widget_highlight: 'HIGHLIGHT_ELEMENT',
  widget_setState: 'SET_WIDGET_STATE',
  widget_annotation: 'ANNOTATE_ELEMENT',
  widget_reveal: 'REVEAL_ELEMENT',
};

export function toWidgetCommand(action: any): WidgetCommand | null {
  const type = String(action?.type || '') as WidgetActionType;
  const messageType = WIDGET_MSG_MAP[type];
  if (!messageType) return null;
  const payload: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(action || {})) {
    if (k === 'type') continue;
    payload[k] = v;
  }
  const hint =
    typeof action?.annotation === 'string'
      ? action.annotation
      : typeof action?.text === 'string'
        ? action.text
        : typeof action?.elementId === 'string'
          ? `观察控件 ${action.elementId}`
          : undefined;
  return { actionType: type, messageType, payload, ...(hint ? { hint } : {}) };
}

export function parseSceneActionEntries(
  scene: any,
  stripHtmlFn: (html: string) => string,
): ParsedSceneBeat[] {
  const out: ParsedSceneBeat[] = [];
  let pendingEl: string | null = null;
  let pendingFx: 'spotlight' | 'laser' | null = null;
  let pendingWidgetCmds: WidgetCommand[] = [];

  for (const a of Array.isArray(scene?.actions) ? scene.actions : []) {
    if (!a || typeof a !== 'object') continue;
    const t = String(a.type || '');
    if ((t === 'spotlight' || t === 'laser') && a.elementId) {
      pendingEl = String(a.elementId);
      pendingFx = t;
    } else if (t in WIDGET_MSG_MAP) {
      const cmd = toWidgetCommand(a);
      if (cmd) pendingWidgetCmds.push(cmd);
    } else if (t === 'discussion') {
      const topic = String(a.topic || a.prompt || '课堂思考讨论').trim();
      const prompt = typeof a.prompt === 'string' ? a.prompt.trim() : '';
      const agentId = typeof a.agentId === 'string' ? a.agentId.trim() : '';
      out.push({
        text: prompt ? `【课堂讨论】${topic}：${prompt}` : `【课堂讨论】${topic}`,
        elId: pendingEl,
        fx: pendingFx,
        speaker: agentId || '课堂讨论',
        widgetCommands: pendingWidgetCmds,
        discussion: {
          topic,
          ...(prompt ? { prompt } : {}),
          ...(agentId ? { agentId } : {}),
        },
      });
      pendingWidgetCmds = [];
    } else if (t === 'speech' && a.text) {
      const txt = String(a.text).trim();
      if (txt) {
        const speaker = typeof a.agentName === 'string'
          ? a.agentName
          : typeof a.speaker === 'string'
            ? a.speaker
            : typeof a.agentId === 'string'
              ? a.agentId
              : undefined;
        out.push({
          text: txt,
          elId: pendingEl,
          fx: pendingFx,
          ...(speaker ? { speaker } : {}),
          widgetCommands: pendingWidgetCmds,
        });
        pendingWidgetCmds = [];
      }
    }
  }

  if (out.length) {
    if (pendingWidgetCmds.length) {
      out[out.length - 1].widgetCommands.push(...pendingWidgetCmds);
    }
    return out;
  }

  // Fallback narration when actions has no speech/discussion entries
  const fallback: ParsedSceneBeat[] = [];
  if (scene?.title) {
    fallback.push({ text: String(scene.title), elId: null, fx: null, widgetCommands: pendingWidgetCmds });
    pendingWidgetCmds = [];
  }
  for (const e of scene?.content?.canvas?.elements || []) {
    const rawHtml =
      e?.type === 'text'
        ? e.content
        : e?.type === 'shape'
          ? typeof e.text === 'string'
            ? e.text
            : e.text?.content
          : '';
    if (!rawHtml) continue;
    const text = stripHtmlFn(String(rawHtml));
    if (text && text !== scene?.title) {
      fallback.push({
        text: text.slice(0, 500),
        elId: e.id ? String(e.id) : null,
        fx: 'spotlight',
        widgetCommands: [],
      });
    }
  }
  for (const q of scene?.content?.questions || []) {
    if (q?.question) {
      fallback.push({ text: String(q.question).slice(0, 500), elId: null, fx: null, widgetCommands: [] });
    }
  }
  return fallback;
}
