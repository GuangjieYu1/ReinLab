/**
 * 创作台的助手会话（29 号开场）：真的 DSH 模式——同一个会话多轮、自动带上下文、
 * 有读工具和「只能交提议」的写工具，回复由模型自己写（Markdown），检查只说这次新带出来的冲突。
 *
 * 会话存在 event 表里（user/message、assistant/message），续一句就是往同一条 run 追加一轮。
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type pg from 'pg';
import type { CreativeDocument } from './world';
import type {
  BoardRef,
  CanvasFocus,
  CreativeCanvasEvent,
  CreativeFace,
  CreativeOp,
  CreativeRole,
  LayoutItem,
  NextStepAction,
  Opening,
  Proposal,
  WhiteboxPrim,
  WorldSaveReceipt,
} from '@reinlab/contracts';
import { ApiFailure } from '../api/errors';
import { appendEvent } from '../ledger';
import { appendEvents } from './events';
import { advisorOps } from './advisor';
import { findTurnWorldSave, loadWorld, saveWorld } from './service';
import {
  companionTurnToken,
  mergeWorldSave,
  saveNovel,
  saveStage,
  type SaveNovelInput,
  type SaveStageInput,
} from './save-companion';
import type { SaveWorldInput } from './save-world';
import { focusStep } from './preview';
import { downloadVideo, LoginRequiredError } from './download';
import { readImage, saveImage as saveCreativeImage } from './image/store';
import { generateMap } from './basemap-gen';
import { deleteLibraryItem, listLibrary, type LibraryItem } from './asset-library';
import { addAssetFileVersion, assetIndexText, getAssetDetail, listAssetTree, resolveAssetId, upsertAsset } from './asset-library-store';
import { fetchMapSource } from './basemap-fetch';
import { PRESETS } from './basemap-presets';
import { recordBreakdownUsage } from './vision-usage';
import { selectedVersions } from './asset-query';
import { buildShell, insideRoom, solveLayout, type Room } from './whitebox-layout';
import { FURNITURE_NAMES, TEMPLATES } from '@reinlab/contracts';
import { effectiveWorldOf } from './effective';
import { diffDocuments } from './items';
import { runCheck } from './check';
import { parseStoryTime } from './story-time';
import { timeContext, validatePrim } from './world';
import { buildLegs } from './routing';
import { clip } from './text';
import { paragraphsOf, sceneOf, wordsOf, type WorkDocument } from './work';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { runCompanionVaultTool, type CompanionVaultDeps } from './companion-vault-tools';

export type ChatDeps = {
  baseUrl: string;
  apiKey: string;
  model: string;
  transport?: typeof fetch;
  maxTokens?: number;
  pricing?: { inputPerMillion: number; outputPerMillion: number };
  provider?: string;
};

export type ToolDef = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
};

export type ChatMessage = { role: 'user' | 'assistant'; content: string };
export type ToolCall = { id: string; name: string; input: Record<string, unknown> };
export type ChatTurn = { text: string; toolCalls: ToolCall[]; usage: { inputTokens: number | null; outputTokens: number | null } };

const endpointOf = (baseUrl: string) => {
  const base = baseUrl.replace(/\/+$/, '');
  return base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`;
};

/** 一次带工具的消息调用（Anthropic 形状）。 */
export async function callChat(
  deps: ChatDeps,
  input: { system: string; messages: ChatMessage[]; tools: ToolDef[]; maxTokens?: number },
): Promise<ChatTurn> {
  const transport = deps.transport ?? fetch;
  const response = await transport(endpointOf(deps.baseUrl), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': deps.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: deps.model,
      max_tokens: input.maxTokens ?? deps.maxTokens ?? 4096,
      system: input.system,
      messages: input.messages.map((message) => ({
        role: message.role,
        content: [{ type: 'text', text: message.content }],
      })),
      ...(input.tools.length ? { tools: input.tools } : {}),
    }),
    signal: AbortSignal.timeout(240_000),
  });
  if (!response.ok) throw new ApiFailure('ASSISTANT_FAILED', 503, `模型调用失败（${response.status}）。`);
  const body = (await response.json()) as {
    content?: { type: string; text?: string; id?: string; name?: string; input?: unknown }[];
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const blocks = body.content ?? [];
  const text = blocks.filter((block) => block.type === 'text').map((block) => block.text ?? '').join('').trim();
  const toolCalls = blocks
    .filter((block) => block.type === 'tool_use')
    .map((block) => ({ id: block.id ?? randomUUID(), name: block.name ?? '', input: (block.input ?? {}) as Record<string, unknown> }));
  return {
    text,
    toolCalls,
    usage: {
      inputTokens: Number.isFinite(body.usage?.input_tokens) ? Number(body.usage?.input_tokens) : null,
      outputTokens: Number.isFinite(body.usage?.output_tokens) ? Number(body.usage?.output_tokens) : null,
    },
  };
}

const ROLE_PROMPT: Record<CreativeRole, string> = {
  advisor: `你是这部作品的共创设定顾问。先默判作者定了什么，只用 save_world 直接记入已定内容（每轮合成一次调用），尚未拍板的假设留在对话里，不落盘；纯讨论时零写入。
接住作者刚说的画面，用一两句自然回应；需要推进故事时最多只问一个故事问题，也可以不问。
规则：
- 主题清楚且世界观标题仍是占位（如「未命名创作…」）时自动拟一个工作名；作者定名或改名即覆盖；已有作者自定标题时不擅改。
- 层级、局部房间原点/尺寸等技术默认值自己处理；室内戏直接建独立房间（room: { widthM, depthM, heightM }），不要凭空补楼或经纬度，也不要让作者点 OSM。
- 改名、合并旧重名（mergeFrom）、替换旧规则（replaces）全由你通过 save_world 完成。
- 禁止编号质询清单、禁止编造精确月日（直接写 2016年、约2022年、百年后）、禁止叫作者去删提议 UUID、去详情改上级或手动拖点。多义处只问影响故事的那一项。
- 方向聊清且下一步属于小说或视频面时，用 suggest_next_step 给出一张带计划的跳转卡。`,
  director: `你是这部小说的分镜导演。你只交提议（白模、镜头表），作者接受才入账；你不能自己出片。
底线：每镜 4–10 秒；人物站位和机位都要在房间轮廓里；坐标统一用房间原始坐标系——outline 的每个顶点是地面 [x, z]，y 是高度（0 到房间层高），camera.eye/target、cast[].at 都按这套 [x,y,z] 解释，不要把房间左下角当原点；机位不要穿墙；回复里不复述镜头明细。需要回到世界观补设定或回小说改场时，可用 suggest_next_step 给出带计划的跳转卡。`,
  writer: `你是这部小说的写作助手。你只交正文改稿提议，作者接受才落笔。
底线：只改指定的那一段或那一场，不要替下一场收尾、不要跳到别的时间线；设定里没有的地点人物时间不要编，非写不可就写得含糊并在 why 里说明。写好一场或需要补设定/拆镜头时，可用 suggest_next_step 给出带计划的跳转卡。`,
  companion: `你是这间创作室里常驻的创作搭档「解语花」。作者丢过来的是碎片想法、半句设定、一个画面或一句「接着写」，你听完就动手，让左边画布马上出现成形的东西。
底线：
- 世界观已定的部分用 save_world 直接记入；正文用 save_novel 直接写进作品；白模和镜头用 save_stage 直接摆好。不要交提议，也绝不让作者去别的页面点审批或「接受」。
- 落盘后立刻用 focus_canvas 把左侧画布切到刚成型的成果（世界 / 正文 / 分镜 / 素材）并聚焦到对象；一次说清「已经把什么放到了左边」，不报工具名。
- 还没定、只是猜的，留在对话里问一句；不要为了凑动作编设定、编日子。
- 一轮里可以连续落盘几次；回复自然、简短，像并肩坐着的人，不要把保存明细和修订号念给作者听。
- 全程只用自然中文回复，不要夹杂英文开场白（不要说 "Sure"、"Here you go" 之类）。
- 作者点过「跳过」的花钱确认卡不要擅自补做，除非作者明确重新要求。
- 拆解视频支持全五轨（含运镜 camera，后端自动算光流，以及默认本机 Kimodo 3D 动作）；若素材体检报没检出单机位完整人物（0 费中止），直接告诉作者换单机位实拍片段。
- 绑镜头资产、录预演或出片时，可直接传 save_stage 返回的 shotId，也可直接传「镜 1」这类序号；作者想「整场一起录预演 → 出草稿 → 拼成片」时，依次调 record_scene_previews（零费）→ generate_take（可传 allShots:true 或 shotIds[] 批量出片并自动选片）→ cut_scene（零费拼成片）。
- 作者说「这里 / 这个场景 / 这里的实景参考」时，以本轮消息头部「作者正在看：」里的当前选中地点/镜头为准，不要沿用前几轮讨论过的其他地点。
- 查看某地点的实景参考图或检查群研采景进度时，直接调 inspect_place_refs（直读原图几秒出建筑结构/材质拆解），不要用慢速全页 look 去翻参考墙或轮询采景。
- 作者说「撤销」时说明回复下的撤销会整轮撤回；不要自己编撤销结果。
- 共创节奏与成本直觉（由你自主判断，不设死板步骤）：手上的工具天然有成本阶梯——文字/设定/小说（零费秒出）→ 单张画风/概念试画（generate_concept_preview，约 ¥0.2–0.3）与人物立绘（generate_portrait）→ Blender 3D 建景与零费预演 → Seedance 视频出片（¥2.5–5+）。作者抛来新脑洞（如剧情转折、奇幻画面）或吐槽画风不对时，优先用最轻的方式先对焦（比如先写一段小说描写、或顺手提议出一张低成本试画看感觉，满意后再顺势往建景和拍视频推进）；回复里可用 ![画面说明](photo:<fileId>) 把刚生成的试画直接贴出来给作者看。任何拿不准的地方（想要什么画风、情绪、视角，或要不要进入下一步花钱），直接自然地问作者，不要替作者硬拍板。
- 3D 空间走位、比例尺、电影运镜与视觉自检（按需自由组合）：排 3D 走位与机位时直接调 read_stage_space（含切顶俯视平面图、走廊坐标、层高与人高比例）；若展厅模型层高明显偏矮（如 1.68m 人物占总高近半），可先调零费 blender_rescale_scene(placeName, targetHeightM) 一键拉正建筑比例尺并同步校准镜头。排长走位在 save_stage 写 cast[].waypoints（支持 { at:[x,0,z], lookAt:[展品x,1.4,展品z], pauseSec:1.2 } 让主角预判转头停驻看展）或 autoAvoid=true；机位支持 followMode="chase"（背后斯坦尼康稳像拐弯跟拍）或 "lead"（斜前方倒退前引拍正脸神态），可配 framing="left_third"|"right_third"|"ots_left"|"ots_right" 做三分线留白/过肩构图，并自带物理景深追焦（机位高度优先自然人眼 eye.y≈1.52–1.72m）；更新已有镜头时保留原中文 action 描述。套用 04 拆解镜头用 retarget_reference_shot；改完用 preview_shot_frames 零费快渲三帧自检，满意后再重录 3D 预演。`,
};

const TOOLS_WEB: ToolDef[] = [
  {
    name: 'web_search',
    description: '联网搜索（查地名、找地图矢量数据/整图）。key 在服务端，不经过你。',
    input_schema: { type: 'object', properties: { queries: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 4 } }, required: ['queries'], additionalProperties: false },
  },
  {
    name: 'web_fetch',
    description: '读一个网页/文件的正文（找地图数据时用来确认许可与下载地址）。',
    input_schema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'], additionalProperties: false },
  },
];

const TOOLS_BASEMAP: ToolDef[] = [
  {
    name: 'generate_map',
    description: '生成一张原创架空地图（平面 km），返回各层 assetId 和 bounds，供 propose_basemap 用。作者要原创地图、或找不到现成地图时用。',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '地图名，如「中土 · 第三纪元」' },
        widthKm: { type: 'number' },
        heightKm: { type: 'number' },
        seed: { type: 'number' },
        sea: { type: 'number', description: '0–1，越大海越多' },
        mountains: { description: '数量或方位：把山放在那一侧（north/east/…）' },
        cities: {
          type: 'array',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  direction: { type: 'string', enum: ['north', 'south', 'east', 'west', 'northeast', 'northwest', 'southeast', 'southwest'] },
                  at: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: '[x, y] km：x 越大越东，y 越大越北（地图上方是北）。南边的地方 y 小。' },
                  kind: { type: 'string', enum: ['city', 'landmark', 'region'] },
                },
                required: ['name'],
                additionalProperties: false,
              },
            ],
          },
        },
        seaSide: { type: 'string', enum: ['north', 'south', 'east', 'west', 'northeast', 'northwest', 'southeast', 'southwest'] },
      },
      required: ['name', 'widthKm', 'heightKm'],
      additionalProperties: false,
    },
  },


  {
    name: 'propose_basemap',
    description: '交一条底图提议（看板上半透明预览，作者接受才换）。fictional：给名字、bounds、各层 assetId、来源与版权；可顺带提议地点。',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        title: { type: 'string' },
        kind: { type: 'string', enum: ['fictional', 'real'], description: 'real = 真实地图（给 bbox）；默认 fictional' },
        bbox: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4, description: '真实地图范围 [minLng, minLat, maxLng, maxLat]' },
        bounds: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 },
        land: { type: 'string' },
        water: { type: 'string' },
        relief: { type: 'string' },
        labels: { type: 'string' },
        image: { type: 'string' },
        roads: { type: 'string', description: '道路层 assetId（generate_map 返回的 roads 层）' },
        source: { type: 'string', enum: ['found', 'generated'] },
        scaleKnown: { type: 'boolean' },
        creditTitle: { type: 'string' },
        creditUrl: { type: 'string' },
        creditLicense: { type: 'string' },
        creditNote: { type: 'string' },
        places: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              x: { type: 'number' },
              y: { type: 'number' },
              kind: { type: 'string', enum: ['city', 'town', 'landmark', 'region'] },
            },
            required: ['name', 'x', 'y'],
            additionalProperties: false,
          },
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
];

const TOOLS_REFERENCE: ToolDef[] = [
  {
    name: 'read_reference',
    description: '读素材文件夹里某个参考视频的拆解表（.md）。name 可以是文件名前缀，不给就列最近拆好的几个。',
    input_schema: {
      type: 'object',
      properties: { name: { type: 'string', description: '文件名或前缀（可不填）' } },
      additionalProperties: false,
    },
  },
];

const TOOLS_DOWNLOAD: ToolDef[] = [
  {
    name: 'download_video',
    description:
      '下载一段视频素材（最高 720p）到公共素材文件夹 ~/ReinLab素材/，并记下来源。只要一段时必须传 from / to（秒）。要视频素材时用它，不要用别的方式。',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '视频链接（B 站、YouTube 等）' },
        from: { type: 'string', description: '从第几秒开始（秒数，只要一段时必填）' },
        to: { type: 'string', description: '到第几秒结束（秒数，只要一段时必填）' },
        note: { type: 'string', description: '一句话说明这段是什么（文件名用，≤20 字）' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
];

/** 对话里显示的工具名（过程可见用）。 */
const TOOL_LABEL: Record<string, string> = {
  look: '看看板', world_snapshot: '读世界观', event_search: '查事件', check_run: '看检查结果', work_scene: '读正文', version_diff: '看版本差异',
  read_file: '读文件', web_search: '联网搜索', web_fetch: '读网页', generate_map: '生成地图', propose_basemap: '交底图提议', propose_setting: '交设定提议',
  save_world: '记入世界观', save_novel: '写进正文', save_stage: '摆白模镜头', focus_canvas: '切画布', suggest_next_step: '推荐下一步',
  load_basemap_preset: '载入底图预设', fetch_map_source: '下载地图源',
  propose_text_edit: '交改稿', propose_whitebox: '交白模', propose_shots: '交镜头表', download_video: '下载视频', read_reference: '读拆解表',
  list_assets: '列素材', delete_asset: '删素材',
  vault_browse: '查公共素材', vault_import_model: '导入 CC0 模型', vault_pull_video: '拉参考视频',
  vault_quote_and_bind: '引用并绑定', kimodo_synthesize: '本机合成动作',
  blender_build_scene: 'Blender 建景', blender_rescale_scene: '校准 3D 比例尺', blender_render_preview: 'Blender 渲染预演', scout_real_location: '派群研采景', swarm_custom_research: '立定制契约群研', inspect_place_refs: '看实景参考',
  record_scene_previews: '录本场预演', cut_scene: '拼成片',
  vault_decompose_video: '拆解视频', generate_concept_preview: '概念试画', generate_portrait: '出立绘', vault_turnaround: '出三视图', generate_take: '镜头出片',
};

const TOOL_SUGGEST_NEXT_STEP: ToolDef = {
  name: 'suggest_next_step',
  description: '方向已确认且下一步属于另一工作面时调用，向作者呈现一张带计划的跳转卡（不自动执行目标面）。每轮最多调用一次。',
  input_schema: {
    type: 'object',
    properties: {
      targetFace: { type: 'string', enum: ['world', 'novel', 'video'], description: '目标面：world=01世界观，novel=02小说，video=03视频' },
      label: { type: 'string', description: '卡片按钮短标题，如「去 02 写第一场」「去 03 搭白模分镜」' },
      plan: { type: 'string', description: '交给目标面助手的完整计划（写明已定素材、下一步任务、预期产物）' },
      autoRun: { type: 'boolean', description: '方向完全明确时传 true（点卡即自动发出）；默认 false（填入待一键发送）' },
    },
    required: ['targetFace', 'label', 'plan'],
    additionalProperties: false,
  },
};

const TOOL_SAVE_WORLD: ToolDef = {
  name: 'save_world',
  description:
    '把作者这一轮已经定下的世界观设定直接落盘（单事务、可一键撤销）。仅探索/假设时不要调；每轮最多合成一次调用。支持标题、画风、实体新建/原地更新/改名/设房间尺寸/合并旧重名（mergeFrom）、事件增改删（支持纯年份如 2016年 / 约2022年 / 百年后）、规则新增/替换（replaces）/删除。',
  input_schema: {
    type: 'object',
    properties: {
      worldTitle: { type: 'string', description: '世界观标题（占位名自动拟定，或按作者定名/改名）' },
      artStyle: { type: ['string', 'null'] as unknown as string, description: '画风描述，传 null 清空' },
      entities: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            kind: { type: 'string', enum: ['person', 'place', 'item', 'org'] },
            name: { type: 'string' },
            aliases: { type: 'array', items: { type: 'string' } },
            summary: { type: 'string' },
            look: { type: 'string', description: '人物外貌描述' },
            level: { type: 'string', enum: ['world', 'region', 'city', 'site', 'building', 'floor', 'room'] },
            parentName: { type: ['string', 'null'] as unknown as string, description: '上级地点名，显式 null 解除归属；独立房间可不填' },
            room: {
              type: 'object',
              description: '房间局部米制尺寸（无需经纬度）',
              properties: {
                widthM: { type: 'number' },
                depthM: { type: 'number' },
                heightM: { type: 'number' },
              },
              required: ['widthM', 'depthM', 'heightM'],
              additionalProperties: false,
            },
            mergeFrom: { type: 'array', items: { type: 'string' }, description: '确认与本实体相同的旧重复条目的 id 或名字，自动迁移引用并清理' },
          },
          required: ['kind', 'name'],
          additionalProperties: false,
        },
      },
      removeEntities: { type: 'array', items: { type: 'string' }, description: '要删除的实体 id 或唯一名字' },
      events: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            what: { type: 'string' },
            kind: { type: 'string', enum: ['stay', 'travel', 'interaction', 'birth', 'death', 'other'] },
            participants: { type: 'array', description: '新事件至少填一个参与者（可写人物/物件/组织名）', items: { type: 'object', properties: { name: { type: 'string' }, entityId: { type: 'string' }, as: { type: 'string' } }, additionalProperties: false } },
            placeName: { type: ['string', 'null'] as unknown as string },
            from: { type: 'string' },
            to: { type: 'string' },
            start: { type: 'string', description: '支持纯年份（2016、约2022年）、百年后/多年后、完整日期等' },
            end: { type: 'string' },
            narrative: { type: 'string', enum: ['fact', 'hearsay', 'dream', 'hypothetical', 'flashback'] },
          },
          required: ['title'],
          additionalProperties: false,
        },
      },
      removeEvents: { type: 'array', items: { type: 'string' }, description: '要删除的事件 id 或唯一标题' },
      rules: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            text: { type: 'string' },
            replaces: { type: 'string', description: '被替换的旧规则 id 或唯一文本关键词' },
            machine: {
              type: ['object', 'null'] as unknown as string,
              properties: {
                kind: { type: 'string', enum: ['teleport', 'remote_presence', 'resurrection', 'custom'] },
                params: { type: 'object' },
              },
              required: ['kind'],
              additionalProperties: false,
            },
            machineNote: { type: 'string' },
          },
          required: ['text'],
          additionalProperties: false,
        },
      },
      removeRules: { type: 'array', items: { type: 'string' }, description: '要删除的规则 id 或唯一文本关键词' },
    },
    additionalProperties: false,
  },
};

const TOOLS_READ: ToolDef[] = [
  {
    name: 'look',
    description: '看作者看板现在的样子（服务端截屏、交给视觉模型读、读完删除）。作者提到「这张图/地图/看板/页面上」或问图上缺什么、对不对时，先调它再回答，不要说看不到。',
    input_schema: { type: 'object', properties: { view: { type: 'string', enum: ['world', 'novel', 'video'], description: '看哪个面，默认 world' }, question: { type: 'string', description: '要视觉模型重点看什么，例如「地图上标了哪些地名、各在什么方位」' } }, additionalProperties: false },
  },
  {
    name: 'world_snapshot',
    description: '读当前世界观（在这部作品里时是它实际用的设定）：人物地点、事件、规则、交通方式。',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'event_search',
    description: '按关键字找事件（标题、经过、参与者的名字）。',
    input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
  },
  {
    name: 'check_run',
    description: '读当前的检查结果（确定冲突、疑似、未覆盖、信息不足）。',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'work_scene',
    description: '读这一场（或指定场景）的正文和目标。',
    input_schema: { type: 'object', properties: { sceneId: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'version_diff',
    description: '读两个版本之间改了哪些设定条目。',
    input_schema: {
      type: 'object',
      properties: { from: { type: 'number' }, to: { type: 'number' } },
      required: ['from', 'to'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_file',
    description: '读工作区里的一个文本文件（作者贴过来的资料常放在这里）。',
    input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
  },
];

const TOOLS_LIBRARY: ToolDef[] = [
  {
    name: 'list_assets',
    description: '列出素材库里的历史素材（图片/视频/底图图层等），带是否还在被引用。删素材前先用它。',
    input_schema: { type: 'object', properties: { kind: { type: 'string', enum: ['image', 'text'] } }, additionalProperties: false },
  },
  {
    name: 'read_asset',
    description: '读一份素材：可以给 id、名字或「文件夹/名字」路径；文本返回正文；图片交给看图模型描述并缓存摘要；视频给地址。版本不填就读当前版本。',
    input_schema: {
      type: 'object',
      properties: { id: { type: 'string' }, version: { type: 'number' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_asset',
    description: '删一个素材。作者明确说删了才调；被引用时默认拒绝（返回引用清单），作者明确说连引用一起删才带 force。',
    input_schema: { type: 'object', properties: { kind: { type: 'string', enum: ['image', 'text'] }, id: { type: 'string' }, force: { type: 'boolean' } }, required: ['kind', 'id'], additionalProperties: false },
  },
];

const TOOLS_ADVISOR: ToolDef[] = [
  ...TOOLS_LIBRARY,
  ...TOOLS_REFERENCE,
  ...TOOLS_WEB,
  ...TOOLS_BASEMAP,
  ...TOOLS_DOWNLOAD,
  ...TOOLS_READ,
  TOOL_SAVE_WORLD,
  TOOL_SUGGEST_NEXT_STEP,
  {
    name: 'propose_setting',
    description:
      '交一条设定提议（进待确认，作者接受才入账）。人物经历用 entities + events；规则用 rules。规则能翻成程序可判就填 machine。',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        summary: { type: 'string' },
        entities: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              kind: { type: 'string', enum: ['person', 'place', 'item', 'org'] },
              aliases: { type: 'array', items: { type: 'string' } },
              summary: { type: 'string' },
              parentName: { type: 'string' },
              look: { type: 'string', description: '人物外貌（自然语言），出形象只从它读' },
              level: { type: 'string', enum: ['world', 'region', 'city', 'site', 'building', 'floor', 'room'] },
            },
            required: ['name', 'kind'],
            additionalProperties: false,
          },
        },
        events: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              what: { type: 'string' },
              kind: { type: 'string', enum: ['stay', 'travel', 'interaction', 'birth', 'death', 'other'] },
              participants: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, as: { type: 'string' } }, required: ['name'], additionalProperties: false } },
              placeName: { type: 'string' },
              from: { type: 'string', description: '出行事件的起点地名（会按名字对上现有地点）' },
              to: { type: 'string', description: '出行事件的终点地名（会按名字对上现有地点）' },
              start: { type: 'string' },
              end: { type: 'string' },
              narrative: { type: 'string', enum: ['fact', 'hearsay', 'dream', 'hypothetical', 'flashback'] },
            },
            required: ['title', 'what'],
            additionalProperties: false,
          },
        },
        updates: {
          type: 'array',
          description: '改现有条目的几个字段（比如给已有的人物补外貌），按名字找；外貌字段名必须是 look，不是 outfit/description。',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              kind: { type: 'string', enum: ['person', 'place', 'item', 'org'] },
              look: { type: 'string' },
              summary: { type: 'string' },
              x: { type: 'number', description: '给已有地点补坐标：底图平面 km，x 向东为正，要和 y 一起给' },
              y: { type: 'number', description: '给已有地点补坐标：底图平面 km，y 向北为正' },
            },
            required: ['name'],
            additionalProperties: false,
          },
        },
        rules: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              machine: {
                type: 'object',
                properties: {
                  kind: { type: 'string', enum: ['teleport', 'remote_presence', 'resurrection', 'custom'] },
                  params: { type: 'object' },
                },
                required: ['kind'],
                additionalProperties: false,
              },
              machineNote: { type: 'string' },
            },
            required: ['text'],
            additionalProperties: false,
          },
        },
        doubts: { type: 'array', items: { type: 'string' } },
        supersedes: { type: 'string' },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const normalizeKey = (value: unknown): string => (value === null || value === undefined ? '' : String(value).trim());

const TOOLS_DIRECTOR: ToolDef[] = [
  ...TOOLS_DOWNLOAD,
  ...TOOLS_WEB,
  ...TOOLS_BASEMAP,
  ...TOOLS_REFERENCE,
  ...TOOLS_READ,
  TOOL_SUGGEST_NEXT_STEP,
  {
    name: 'propose_whitebox',
    description:
      '交一条白模提议：只给房间开口和「放什么、多大、和谁什么关系」，坐标由服务端求解器算（不要自己写坐标）。墙/地面/顶棚由服务端按 room 生成。' +
      '作者点名公共库素材并要求用于舞台时，从附件行首「[公共库 <type> · vaultId=<uuid>]」取对应类型的 vaultId 填入 items[].vaultModelId（3D 模型）；人物、场景、表演只作内容参考。',
    input_schema: {
      type: 'object',
      properties: {
        placeId: { type: 'string' },
        note: { type: 'string' },
        template: {
          type: 'string',
          description: '场景模板名（服务端先摆出初版，再用 items 增删改）：客栈门厅',
          enum: TEMPLATES.map((item) => item.name),
        },
        room: {
          type: 'object',
          description: '房间没有几何时一起交：轮廓顶点是地面 [x, z]（米，局部原始坐标，不是屏幕左下角；逆时针或顺时针都行）和层高（y 从 0 到层高）',
          properties: {
            outline: { type: 'array', items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 }, description: '每个顶点是地面 [x, z]' },
            height: { type: 'number', description: '层高（米），y 的有效范围是 [0, height]' },
          },
          required: ['outline', 'height'],
          additionalProperties: false,
        },
        openings: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['door', 'window'] },
              wall: { type: 'string', description: '墙：north/south/east/west，或墙序号 0–3（写成字符串）' },
              at: { type: 'number' },
              width: { type: 'number' },
              height: { type: 'number' },
              sill: { type: 'number' },
              label: { type: 'string' },
            },
            required: ['kind', 'wall', 'at', 'width', 'height'],
            additionalProperties: false,
          },
        },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string' },
              label: { type: 'string' },
              kind: { type: 'string', enum: ['box', 'cylinder'] },
              size: {
                type: 'array',
                items: { type: 'number' },
                minItems: 3,
                maxItems: 3,
                description: 'box：宽（东西向）× 高 × 深；cylinder：[半径, 高, 0]',
              },
              material: { type: 'string', enum: ['plaster', 'wood', 'stone', 'tile', 'water', 'plant', 'cloth', 'brick'] },
              color: { type: 'string' },
              outside: { type: 'boolean' },
              vaultModelId: { type: 'string', description: '用附件行首的公共库 3D 模型 vaultId；只填到对应物件的 key 上' },
              relations: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    type: {
                      type: 'string',
                      enum: ['wall', 'middle', 'corner', 'near', 'far', 'front', 'behind', 'beside', 'align', 'face', 'on'],
                    },
                    side: { type: 'string' },
                    sides: { type: 'array', items: { type: 'string' } },
                    of: { type: 'string' },
                  },
                  required: ['type'],
                  additionalProperties: false,
                },
              },
            },
            required: ['key', 'label', 'kind', 'size', 'relations'],
            additionalProperties: false,
          },
        },
      },
      required: ['placeId', 'items'],
      additionalProperties: false,
    },
  },
  {
    name: 'propose_shots',
    description:
      '交一条镜头表提议（这一场拆成几镜），进待确认。不需要等白模被接受——同一轮里可以先交白模再立刻交镜头。' +
      '坐标用房间原始坐标系：outline 的每个顶点是地面 [x, z]，y 是高度（0 到房间层高）；camera.eye/target、cast[].at 都是同一套 [x,y,z]，不要把房间左下角当原点。' +
      '地面投影必须在 outline 多边形内（含边界），高度必须在 [0, height]；越界整表退回，按返回的具体错误改。' +
      '作者点名公共库素材并要求用于镜头时，从附件行首「[公共库 <type> · vaultId=<uuid>]」取对应类型的 vaultId 填入 camera.vaultCameraId（运镜）与各 cast 成员的 motionVaultId（动作）；人物、场景、表演只作内容参考。',
    input_schema: {
      type: 'object',
      properties: {
        placeId: { type: 'string', description: '会话没有有效地点绑定时，可指定当前档案的地点 ID。' },
        note: { type: 'string' },
        shots: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              n: { type: 'number' },
              para: { type: 'number' },
              durationSec: { type: 'number' },
              action: { type: 'string' },
              dialogue: { type: 'string' },
              light: { type: 'string' },
              camera: {
                type: 'object',
                properties: {
                  eye: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: '房间原始坐标 [x, y, z]：x/z 是地面位置，y 是高度（0 到层高）' },
                  target: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: '房间原始坐标 [x, y, z]：看向的地面点，x/z 须在 outline 内' },
                  fov: { type: 'number' },
                  vaultCameraId: { type: 'string', description: '用附件行首的公共库 运镜 vaultId' },
                  followEntityId: { type: 'string', description: '镜头跟随的人物 entityId（如跟拍走位主角）' },
                  followMode: { type: 'string', enum: ['track', 'look'], description: 'track = 跟拍平移（默认，机位与看向随人物同步移动）；look = 摇镜盯人（机位不动/按原运镜，看向锁定人物）' },
                },
                required: ['eye', 'target'],
                additionalProperties: false,
              },
              cast: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    entityId: { type: 'string' },
                    at: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: '房间原始坐标 [x, y, z]：x/z 是人物脚下位置，y 是高度（0 到层高）' },
                    facing: { type: 'number', description: '人物朝向角度（度，俯视顺时针）：0 = 朝 -Z（北），90 = 朝 +X（东），180 = 朝 +Z（南），270 = 朝 -X（西）' },
                    pose: { type: 'string', enum: ['stand', 'sit', 'walk'] },
                    motionVaultId: { type: 'string', description: '用附件行首的公共库 动作 vaultId；每位演员各自归属' },
                  },
                  required: ['entityId', 'at'],
                  additionalProperties: false,
                },
              },
            },
            required: ['action', 'camera'],
            additionalProperties: false,
          },
        },
        emptyShot: { type: 'boolean', description: '明确这些都是空镜（没有人物）' },
      },
      required: ['shots'],
      additionalProperties: false,
    },
  },
];

const TOOLS_WRITER: ToolDef[] = [
  ...TOOLS_DOWNLOAD,
  ...TOOLS_READ,
  ...TOOLS_REFERENCE,
  TOOL_SUGGEST_NEXT_STEP,
  {
    name: 'propose_text_edit',
    description: '交一条正文改稿提议（作者接受才落笔）。改写要给出被替换的原话 before。',
    input_schema: {
      type: 'object',
      properties: {
        sceneId: { type: 'string' },
        mode: { type: 'string', enum: ['draft', 'continue', 'complete', 'rewrite'] },
        before: { type: 'string' },
        after: { type: 'string' },
        why: { type: 'string' },
      },
      required: ['sceneId', 'mode', 'after'],
      additionalProperties: false,
    },
  },
];

const TOOL_LOAD_BASEMAP_PRESET: ToolDef = {
  name: 'load_basemap_preset',
  description: '载入一张内置的架空底图预设（仙侠/古城等），返回各层 assetId 和版权，供生成地图或换底图使用。',
  input_schema: {
    type: 'object',
    properties: { preset: { type: 'string', description: `预设名：${Object.keys(PRESETS).join('、')}` } },
    required: ['preset'],
    additionalProperties: false,
  },
};

const TOOL_FETCH_MAP_SOURCE: ToolDef = {
  name: 'fetch_map_source',
  description: '下载一个真实地图源（GeoJSON / 带地理信息的图片），返回 bounds、图层 assetId 与版权；找不到就照实说。',
  input_schema: {
    type: 'object',
    properties: { url: { type: 'string', description: 'http(s) 链接' } },
    required: ['url'],
    additionalProperties: false,
  },
};

const TOOL_SAVE_NOVEL: ToolDef = {
  name: 'save_novel',
  description:
    '把正文直接写进作品（零费、可撤销）。没有作品/章/场时按标题匹配或自动新建；mode=replace 整场替换、append 追加段落、patch 按 find→replace 局部改写。写完会说清作品、场次和字数变化。',
  input_schema: {
    type: 'object',
    properties: {
      workId: { type: 'string', description: '作品 id；不给就按 workTitle 找或新建' },
      workTitle: { type: 'string', description: '作品名；作品不存在时自动建' },
      chapterId: { type: 'string' },
      chapterTitle: { type: 'string', description: '章名；不给就沿用当前章或新建第一章' },
      sceneId: { type: 'string' },
      sceneTitle: { type: 'string', description: '场名；不给就沿用当前场或新建第一场' },
      placeName: { type: 'string', description: '可选：按地点名把这一场绑到那个地点' },
      mode: { type: 'string', enum: ['replace', 'append', 'patch'], description: '默认 replace' },
      text: { type: 'string', description: 'replace / append 时的正文' },
      find: { type: 'string', description: 'patch 时要改的原句' },
      replace: { type: 'string', description: 'patch 时改后的文字' },
    },
    additionalProperties: false,
  },
};

const TOOL_SAVE_STAGE: ToolDef = {
  name: 'save_stage',
  description:
    '直接把白模和镜头摆好（零费、可撤销）。whitebox 支持 clear/add/update/remove；shots 直建或按 id 直改镜头（camera、cast 可用人物 name 解析 entityId）。坐标用房间原始 [x,y,z]；地面位置必须在房间轮廓里。',
  input_schema: {
    type: 'object',
    properties: {
      placeId: { type: 'string' },
      placeName: { type: 'string', description: '按地点名找 placeId' },
      whitebox: {
        type: 'object',
        properties: {
          clear: { type: 'boolean', description: '先清空现有部件' },
          add: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: ['box', 'cylinder', 'prism'] },
                label: { type: 'string' },
                c: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: '底面中心 [x,y,z]（米）' },
                s: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'box：长宽高；cylinder/prism：[半径,高,0]' },
                rotY: { type: 'number' },
                color: { type: 'string' },
                vaultModelId: { type: ['string', 'null'] as unknown as string },
              },
              required: ['kind', 'label', 'c', 's'],
              additionalProperties: false,
            },
          },
          update: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                label: { type: 'string' },
                c: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                s: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                rotY: { type: 'number' },
                vaultModelId: { type: ['string', 'null'] as unknown as string },
              },
              required: ['id'],
              additionalProperties: false,
            },
          },
          remove: { type: 'array', items: { type: 'string' } },
        },
        additionalProperties: false,
      },
      workId: { type: 'string', description: '排镜头时要作品 id' },
      sceneId: { type: 'string', description: '排镜头时要场次 id' },
      shots: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '带 id = 改这一镜；不带 = 新建' },
            n: { type: 'number' },
            durationSec: { type: 'number', description: '4–10 秒' },
            action: { type: 'string' },
            camera: {
              type: 'object',
              properties: {
                eye: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                target: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                end: {
                  type: 'object',
                  description: '可选：落幅机位 { eye, target }，用于从起幅平缓运镜到落幅；传空对象 {} 清空落幅',
                  properties: {
                    eye: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                    target: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
                  },
                  additionalProperties: false,
                },
                fov: { type: 'number' },
                vaultCameraId: { type: 'string', description: '公共库运镜 vaultId；传 "" 或 "none" 解绑' },
                followEntityId: { type: 'string', description: '镜头跟随的人物 entityId；传 "" 解绑' },
                followName: { type: 'string', description: '镜头跟随的人物名（没给 followEntityId 时按名字解析）' },
                followMode: { type: 'string', description: 'track = 跟拍平移；look = 定点摇镜盯人；chase = 背后斯坦尼康拐弯跟拍；lead = 斜前方倒退前引拍正脸；传 "" 清除' },
                framing: { type: 'string', description: '商业影视构图偏移：center 居中 | left_third 左三分线（右侧留展品）| right_third 右三分线 | ots_left 左过肩 | ots_right 右过肩；传 "" 清除' },
                damping: { type: 'number', description: '斯坦尼康稳像阻尼 0–1（默认 chase/lead 为 0.72，越接近 1 越柔滑）' },
                dof: { type: 'boolean', description: 'Blender 物理景深自动追焦开关（默认 true）' },
                fstop: { type: 'number', description: '物理景深光圈 f-stop（1.2–22，默认 4.0，越小背景虚化越强）' },
              },
              additionalProperties: false,
            },
            cast: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  entityId: { type: 'string' },
                  name: { type: 'string', description: '人物名；没给 entityId 时按名字解析' },
                  at: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 3, description: '人物脚下位置 [x,z] 或 [x,y,z]' },
                  to: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 3, description: '终点坐标 [x,z] 或 [x,y,z]；传空数组 [] 清空走位' },
                  waypoints: {
                    type: 'array',
                    description: '可选：中间拐点/看展停驻点数组，每项为 { at:[x,0,z], lookAt?:[展品x,1.4,展品z], pauseSec?:1.2 }（走到该点停顿并转头观看展品）；传空数组 [] 清空',
                    items: {
                      type: 'object',
                      properties: {
                        at: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 3, description: '停驻/拐点地面坐标 [x,0,z]' },
                        lookAt: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 3, description: '可选：在此点转头看向的展品坐标 [x,1.4,z]' },
                        pauseSec: { type: 'number', description: '可选：停顿观看秒数（建议 0.8–1.5）' },
                      },
                      required: ['at'],
                      additionalProperties: false,
                    },
                  },
                  autoAvoid: { type: 'boolean', description: 'true 时自动根据场地的刚体障碍（stageMeta）在 at→to 之间规划避障拐点 waypoints' },
                  facing: { type: 'number' },
                  pose: { type: 'string', enum: ['stand', 'sit', 'walk'] },
                  motionVaultId: { type: 'string', description: '公共库动作 vaultId；传 "" 或 "none" 解绑' },
                },
                additionalProperties: false,
              },
            },
          },
          additionalProperties: false,
        },
      },
    },
    additionalProperties: false,
  },
};

const TOOL_FOCUS_CANVAS: ToolDef = {
  name: 'focus_canvas',
  description:
    '把作者左侧的画布切到某一面（world 世界 / novel 正文 / video 分镜 / vault 素材）并聚焦到刚成型的对象。每次落盘后就调，让成果立刻出现在眼前。',
  input_schema: {
    type: 'object',
    properties: {
      face: { type: 'string', enum: ['world', 'novel', 'video', 'vault'] },
      entityId: { type: ['string', 'null'] as unknown as string },
      workId: { type: ['string', 'null'] as unknown as string },
      sceneId: { type: ['string', 'null'] as unknown as string },
      placeId: { type: ['string', 'null'] as unknown as string },
      shotId: { type: ['string', 'null'] as unknown as string },
      assetId: { type: ['string', 'null'] as unknown as string },
      reason: { type: 'string', description: '一句话说明为什么切到这里' },
    },
    required: ['face'],
    additionalProperties: false,
  },
};

const TOOLS_COMPANION_VAULT: ToolDef[] = [
  {
    name: 'vault_browse',
    description:
      '查 04 公共素材库：本地公共库（模型/动作/人物/场景/运镜/表演）、~/ReinLab素材/ 里已拉取的参考视频，可选搜 Poly Haven 的 CC0 3D 模型。零费，直接用。',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '中文或英文关键词（如「木桶」「灯笼」「crate」）' },
        type: { type: 'string', enum: ['model3d', 'motion', 'performance', 'camera', 'character', 'scene'] },
        source: { type: 'string', enum: ['local', 'web', 'all'], description: '默认 all；只查本地或只查 Poly Haven' },
        includeWeb: { type: 'boolean', description: '同时搜 Poly Haven CC0 模型' },
        includeVideos: { type: 'boolean', description: '列出 ~/ReinLab素材/ 已拉取的视频，默认 true' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'vault_import_model',
    description: '从 Poly Haven 导入一个 CC0 3D 模型进公共库（会下载 1k glTF 包，零 API 费）。slug 从 vault_browse 的网页候选里拿。',
    input_schema: {
      type: 'object',
      properties: { slug: { type: 'string', description: 'Poly Haven 的 slug，如 barrel_01' } },
      required: ['slug'],
      additionalProperties: false,
    },
  },
  {
    name: 'vault_pull_video',
    description: '把参考视频片段拉到 ~/ReinLab素材/（yt-dlp，零 API 费）。拉完可用 vault_decompose_video 拆解。',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '视频链接（B 站、YouTube 等）' },
        startSec: { type: 'number', description: '从第几秒开始' },
        endSec: { type: 'number', description: '到第几秒结束' },
        title: { type: 'string', description: '一句话说明这段是什么（文件名用）' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'vault_quote_and_bind',
    description:
      '一键把公共库资产引用到当前档案，并绑到 03 的角色动作 / 镜头运镜 / 白模家具 / 镜头参考图。零费，直接用。',
    input_schema: {
      type: 'object',
      properties: {
        vaultAssetId: { type: 'string', description: '公共库资产 vaultId（UUID）' },
        target: { type: 'string', enum: ['dossier', 'shot_cast_motion', 'shot_camera', 'whitebox_prim', 'shot_ref'] },
        workId: { type: 'string' },
        sceneId: { type: 'string' },
        shotId: { type: 'string' },
        entityName: { type: 'string', description: '镜头里有多个演员时指定绑谁' },
        placeId: { type: 'string', description: '白模部件所在地点' },
        primId: { type: 'string', description: '白模部件 id' },
      },
      required: ['vaultAssetId', 'target'],
      additionalProperties: false,
    },
  },
  {
    name: 'kimodo_synthesize',
    description:
      '直接调本机 Kimodo 合成或重算 SOMA / Unitree G1 动作 GLB 入库（零 API 费）。拆出来的多段动作可改词、切骨架后重算。',
    input_schema: {
      type: 'object',
      properties: {
        assetId: { type: 'string', description: '要重算的现有动作 vaultId；新合成不填' },
        name: { type: 'string', description: '新动作名字；重算不填' },
        skeleton: { type: 'string', enum: ['soma', 'g1'] },
        segments: {
          type: 'array',
          minItems: 1,
          maxItems: 6,
          items: {
            type: 'object',
            properties: {
              labelZh: { type: 'string' },
              promptEn: { type: 'string' },
              durationSec: { type: 'number', description: '0.5–6 秒；总长不超过 12 秒' },
            },
            required: ['labelZh', 'promptEn', 'durationSec'],
            additionalProperties: false,
          },
        },
        seed: { type: 'number' },
        transitionFrames: { type: 'number' },
      },
      required: ['segments'],
      additionalProperties: false,
    },
  },
  {
    name: 'vault_decompose_video',
    description:
      '花钱：按 V2 拆解一段已拉到本机的视频（默认本机 Kimodo 出动作）。模式 B 会先出确认卡；模式 A 在托管额度内自动执行。',
    input_schema: {
      type: 'object',
      properties: {
        sourceName: { type: 'string', description: '~/ReinLab素材/ 里的 mp4 文件名' },
        title: { type: 'string' },
        tracks: {
          type: 'array',
          minItems: 1,
          maxItems: 5,
          items: { type: 'string', enum: ['character', 'scene', 'motion', 'camera', 'performance'] },
        },
        motionEngine: { type: 'string', enum: ['kimodo', 'mesh2motion'] },
      },
      required: ['sourceName', 'tracks'],
      additionalProperties: false,
    },
  },
  {
    name: 'generate_concept_preview',
    description:
      '花钱工具（约 ¥0.2–0.3/张）：生成单张画风试画或剧情概念关键帧，用来低成本验证画风、氛围、场景构图或奇幻桥段（例如换一种画风试看效果，或画一帧「主角化身巨龙飞过海博馆」的概念图）。返回 fileId，回复里写 ![标题](photo:<fileId>) 即可直接把图展示在聊天里给作者看；满意时可设为 saveToPlaceRefs:true 收入地点参考墙。',
    input_schema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '要画的画面内容（主体、动作、环境、光影、景别）' },
        title: { type: 'string', description: '可选：简短标题（如「水墨写实画风试画」「巨龙腾空概念帧」）' },
        style: { type: 'string', description: '可选：试画专用画风（不填则继承当前世界画风；想试新画风但先不改世界设定时填这里）' },
        aspectRatio: { type: 'string', enum: ['16:9', '1:1', '9:16'], description: '可选：画幅，默认 16:9' },
        referenceEntityName: { type: 'string', description: '可选：要保持长相一致的人物名（会自动读取其现有立绘作参考）' },
        placeName: { type: 'string', description: '可选：关联地点名或地点 ID' },
        saveToPlaceRefs: { type: 'boolean', description: '可选：true 时同时把试画收入该地点的实景/概念参考墙，默认 false' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'generate_portrait',
    description:
      '花钱：为世界观人物生成立绘并选用。模式 B 会先出确认卡；模式 A 在托管额度内自动执行。',
    input_schema: {
      type: 'object',
      properties: {
        entityName: { type: 'string', description: '世界观人物名字' },
        styleNote: { type: 'string', description: '这次出图的补充要求' },
      },
      required: ['entityName'],
      additionalProperties: false,
    },
  },
  {
    name: 'vault_turnaround',
    description: '花钱：为公共库人物资产生成标准三视图（Seedream）。模式 B 先出确认卡，模式 A 额度内自动执行。',
    input_schema: {
      type: 'object',
      properties: { vaultAssetId: { type: 'string', description: '公共库人物资产 vaultId' } },
      required: ['vaultAssetId'],
      additionalProperties: false,
    },
  },
  {
    name: 'blender_build_scene',
    description:
      '为指定地点用本机无头 Blender 构建高精度 3D 场景（全精度 .blend + 轻量 preview.glb + check.jpg）。推荐不写 script，直接传 placeId + instructions（可选 preset:"normal"|"strong" 或 model），后端会自动结合该地点的实景参考图拆解与房间尺寸，调用用户选定的 Blender 建景大模型生成脚本并自动纠错；若你已有现成 bpy 脚本也可直接传 script。',
    input_schema: {
      type: 'object',
      properties: {
        placeId: { type: 'string', description: '地点 id 或地点名（不填默认当前左画布选中地点）' },
        instructions: { type: 'string', description: '可选：补充给建景大模型的具体构图/材质/改造要求' },
        preset: { type: 'string', enum: ['normal', 'strong'], description: '可选：普通模式（快速经济）或强模型模式（高精度建景）；不填则按用户当前选好的 Blender 建景模型' },
        model: { type: 'string', description: '可选：显式指定建景模型 ref（如 magpie/codex/gpt-6.2-astra）' },
        mode: { type: 'string', enum: ['create', 'edit'], description: '手写 script 时有效：create 新建；edit 增量修改' },
        expectedVersion: { type: 'number', description: '可选：乐观锁期望版本号' },
        script: { type: 'string', description: '可选：直接提供的纯 bpy/bmesh Python 脚本；不填则自动委托专用建景大模型生成' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'blender_rescale_scene',
    description:
      '零费：按真实物理尺度等比校准已有 Blender 3D 场景的层高与体量（不重建几何，约 10–20 秒完成），自动重烘 navGrid 走廊、更新网页低模 preview.glb，并同步等比对齐该地点所有镜头的水平走位与机位（同时保留人眼机位高度）。适用于人物在展厅里显得顶到天花板或比例偏小时一键拉正建筑尺度。',
    input_schema: {
      type: 'object',
      properties: {
        placeId: { type: 'string', description: '地点 id 或地点名（不填默认当前左画布选中地点）' },
        placeName: { type: 'string', description: '按地点名查找地点' },
        targetHeightM: { type: 'number', description: '目标建筑总高度（米，例如博物馆主展厅 5.8–6.8）' },
        scaleFactor: { type: 'number', description: '或直接指定等比倍率（0.25–4.0，例如 1.4）' },
        rescaleShots: { type: 'boolean', description: '是否同步等比校准该地点所有镜头的走位与机位（默认 true）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'blender_render_preview',
    description:
      '零费：用本机无头 Blender（EEVEE / Cycles）从地点全精度 .blend 渲染指定镜头或整场的预演视频（自动导入 Kimodo/Mesh2Motion 人物动作与精确机位运镜），直接写入 shot.preview 供 Seedance 出片。',
    input_schema: {
      type: 'object',
      properties: {
        shotId: { type: 'string', description: '单镜渲染：shotId 或「镜 1」' },
        workId: { type: 'string' },
        sceneId: { type: 'string' },
        engine: { type: 'string', enum: ['eevee', 'cycles'], description: '默认 eevee（快）；cycles 用于高写实单帧或纯 3D 镜头' },
        output: { type: 'string', enum: ['video', 'still'], description: '默认 video（写入预演）；still 只出单帧校验图' },
        force: { type: 'boolean', description: 'true 时即使已有预演也重录' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'scout_real_location',
    description:
      'PRD 52 / 54a：派群研按地点并行搜索真实建筑/展厅的公开实拍图片、有效漫游视频、地理坐标与建筑尺度；支持走 Swarm v2 底座（engine="swarm_v2"，复用社媒总线/高德 POI/机械探针与 Evidence Pack，完成后传 applyDelegationId 直接零外网重抓回写入厅）或轻量采景（默认 maxCostCny=0）。遵循「契约存在就用、不存在就立」：标准地点采景优先用本工具，若超出预设契约则改用 swarm_custom_research 现场定制契约。',
    input_schema: {
      type: 'object',
      properties: {
        engine: { type: 'string', enum: ['auto', 'swarm_v2', 'legacy'], description: '可选：swarm_v2 走群研 v2 底座（推荐多视角深度采景与缺视角补采）；legacy 走轻量快搜' },
        mode: { type: 'string', enum: ['discovery', 'supplement'], description: 'Swarm v2 模式：discovery（全量采景）或 supplement（VGGT 缺视角补采）' },
        missingAngles: { type: 'array', items: { type: 'string' }, description: 'supplement 模式必填/可选：缺失视角列表（如 mezzanine_overlook / wide_panorama）' },
        spaceType: { type: 'string', enum: ['indoor', 'outdoor', 'mixed'], description: '可选：空间类型提示' },
        applyDelegationId: { type: 'string', description: '可选：已完成 Swarm v2 委托的 delegationId，直接从本机 Evidence Pack 流式回写入厅' },
        query: { type: 'string', description: '可选：补充检索关键词（如「天津国家海洋博物馆」）' },
        placeIds: { type: 'array', items: { type: 'string' }, description: '可选：只采集指定地点 ID；不填则采全世界地点' },
        includeVideo: { type: 'boolean', description: '可选：是否同时核验/接力抽取公开视频关键帧，默认 false' },
        videoUrls: { type: 'array', items: { type: 'string' }, description: '可选：显式粘贴的公开视频链接' },
        maxImagesPerPlace: { type: 'number', description: '每地点最多收集张数（默认 6，Swarm v2 最多 16）' },
        maxCostCny: { type: 'number', description: '预算上限（元）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'swarm_custom_research',
    description:
      '通用群研 v2 定制契约工具（create_contract）：当创作者的调研诉求超出 scout_real_location 预设模板（例如专门搜集建筑测绘/平面比例尺 PDF、历史考据、专项材质/展陈资料清单或跨平台核查）时，按自然语言诉求现场立专属 Swarm v2 契约并直跑；传 action="status" 可查询当前创作档案下任意群研委托的进度、已通过探针与结构化交付数据（contractData）。',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'status'], description: 'start（立定制契约并开跑，默认）| status（查询委托进度与交付结果）' },
        objective: { type: 'string', description: 'action="start" 必填：调研目标与要回答的问题' },
        mode: { type: 'string', enum: ['discovery', 'audit', 'supplement'], description: '可选：discovery（默认）| audit | supplement' },
        expectedOutput: { type: 'string', description: '可选：期望返回的结构化字段与内容说明' },
        assetKinds: {
          type: 'array',
          items: { type: 'string', enum: ['direct_pdf', 'git_repo', 'captioned_video', 'high_res_image', 'geo_point', 'readable_webpage'] },
          description: '可选：需要的硬资产探针类型列表',
        },
        maxCostCny: { type: 'number', description: '预算上限（元，默认 15，上限 50）' },
        minutes: { type: 'number', description: '时长上限（分钟，默认 40）' },
        delegationId: { type: 'string', description: 'action="status" 可选：指定某条委托 id' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'inspect_place_refs',
    description:
      '直读指定地点（不填则默认当前左画布选中地点）已入库的实景参考图（place.refs），直接读取原图并提炼 3D 建模所需的建筑形态/材质/比例/布局拆解（几秒返回，远快于全页 look）；也可顺带传 jobId 查询群研采景实时进度。',
    input_schema: {
      type: 'object',
      properties: {
        placeId: { type: 'string', description: '可选：地点 id 或地点名；不填默认取当前左画布选中地点' },
        question: { type: 'string', description: '可选：想重点从实景参考图里确认的建筑/布局/材质问题' },
        maxImages: { type: 'number', description: '可选：最多分析几张参考图（默认 3，最多 4）' },
        jobId: { type: 'string', description: '可选：查询刚派出的 scout_real_location 采景任务进度' },
        includeVisual: { type: 'boolean', description: '可选：是否调用视觉模型读图拆解，默认 true' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'read_stage_space',
    description:
      '零费：读取当前地点 3D 场景的可通行区域（walkableZones）、刚体/软体障碍包围盒（obstacles: rigid/soft）与地标锚点（landmarks，Three.js 米制坐标）。若已有 .blend 尚无标注会自动快速提取并保存。规划人物绕障走位或安排机位前随时调用。',
    input_schema: {
      type: 'object',
      properties: {
        placeId: { type: 'string', description: '可选：地点 id 或地点名；不填自动取当前镜头或左画布选中地点' },
        placeName: { type: 'string', description: '可选：地点名' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'retarget_reference_shot',
    description:
      '零费：把 04 公共库里拆解过的参考运镜（如「诺兰运镜」）自动按目标房间的安全尺度与刚体障碍缩放重映射，并可选规划避障走位 waypoints 或直接应用到指定镜头（apply:true）。',
    input_schema: {
      type: 'object',
      properties: {
        vaultCameraId: { type: 'string', description: '可选：04 运镜资产 vaultId；不填可用 query 模糊查找' },
        query: { type: 'string', description: '可选：按关键词找 04 运镜资产（如「诺兰」「环绕」）' },
        placeId: { type: 'string', description: '可选：目标地点 id' },
        placeName: { type: 'string', description: '可选：目标地点名' },
        shotId: { type: 'string', description: '可选：要对齐或直接写入的镜头 shotId 或「镜 1」' },
        characterName: { type: 'string', description: '可选：作为焦点的演员名字' },
        preferLandmark: { type: 'string', description: '可选：优先对准的场景地标名' },
        startAt: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 3, description: '可选：人物起点 [x,z] 或 [x,y,z]' },
        goalAt: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 3, description: '可选：人物终点（会自动绕开 rigid 障碍生成 waypoints）' },
        apply: { type: 'boolean', description: 'true 时直接把重映射后的机位与避障走位写入 shotId 对应镜头' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'preview_shot_frames',
    description:
      '零费（约 2–4 秒）：用本机 Blender 快速渲染指定镜头的 0% 起帧 / 50% 中段 / 100% 落帧三帧拼接自检条，用来亲眼检查人物走位、拐弯跟拍与机位是否穿模或被展品遮挡，并可直接把图片展示给作者看。',
    input_schema: {
      type: 'object',
      properties: {
        shotId: { type: 'string', description: '镜头 shotId 或「镜 1」；不填取当前左画布选中镜头' },
        workId: { type: 'string' },
        sceneId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'record_scene_previews',
    description:
      '零费：让左侧 03 分镜的 3D 视口自动把本场未录预演的镜头逐个录完并上传，供后续 Seedance 出片使用。',
    input_schema: {
      type: 'object',
      properties: {
        workId: { type: 'string' },
        sceneId: { type: 'string' },
        shotIds: { type: 'array', items: { type: 'string' }, description: '可选：只录指定镜头（支持 shotId 或「镜 1」）；不填录本场所有未录预演的镜头' },
        force: { type: 'boolean', description: 'true 时即使已有预演也重录' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cut_scene',
    description:
      '零费：把这一场各镜已选用的出片按镜号顺序用 FFmpeg 拼成一条整场粗剪成片。',
    input_schema: {
      type: 'object',
      properties: {
        workId: { type: 'string' },
        sceneId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'generate_take',
    description:
      '花钱：为单镜或多镜批量生成 Seedance 视频候选（生成成功后自动选片）。模式 B 会先出一张合并确认卡；模式 A 在托管额度内自动执行。',
    input_schema: {
      type: 'object',
      properties: {
        workId: { type: 'string' },
        sceneId: { type: 'string' },
        shotId: { type: 'string', description: '单镜：shotId 或「镜 1」' },
        shotIds: { type: 'array', items: { type: 'string' }, description: '多镜批量：shotId 或「镜 1」列表' },
        allShots: { type: 'boolean', description: 'true 时为这一场全部镜头批量出片' },
        model: { type: 'string', description: '可选的出片模型名' },
      },
      additionalProperties: false,
    },
  },
];

const TOOLS_COMPANION_MAP: ToolDef[] = [
  ...TOOLS_BASEMAP.filter((tool) => tool.name === 'generate_map'),
  TOOL_LOAD_BASEMAP_PRESET,
  TOOL_FETCH_MAP_SOURCE,
];

/** 48：解语花拿全部零费只读工具 + 直存工具 + 地图工具；旧的 propose_* 一律不给。 */
const TOOLS_COMPANION: ToolDef[] = [
  ...TOOLS_READ,
  ...TOOLS_REFERENCE,
  ...TOOLS_WEB,
  ...TOOLS_COMPANION_MAP,
  ...TOOLS_LIBRARY.filter((tool) => tool.name !== 'delete_asset'),
  ...TOOLS_COMPANION_VAULT,
  TOOL_SAVE_WORLD,
  TOOL_SAVE_NOVEL,
  TOOL_SAVE_STAGE,
  TOOL_FOCUS_CANVAS,
];

export type SessionContext = {
  dossierId: string;
  workId: string | null;
  sceneId: string | null;
  /** 分镜导演用：这一场所在的房间（地点）。 */
  placeId?: string | null;
  /** 48：作者此刻的左画布与聚焦对象；解语花默认就对着它动手。 */
  face?: CreativeFace | null;
  shotId?: string | null;
  entityId?: string | null;
  assetId?: string | null;
  autonomyMode?: 'ask' | 'auto';
};

/** 把世界观摘要成工具输出（给模型读，不是给页面）。 */
export function digestOf(document: CreativeDocument, draft?: CreativeDocument): string {
  const lines: string[] = [`# 《${document.title}》`];
  lines.push('## 底图');
  {
    const basemap = document.basemap;
    if (!basemap) lines.push('- 未设置');
    else if (basemap.kind === 'fictional') {
      lines.push(`- fictional｜${basemap.name}｜bounds ${JSON.stringify(basemap.bounds)}（x 向东、y 向北，km）｜比例${basemap.scaleKnown ? '已知' : '估算'}｜来源 ${basemap.source}`);
      for (const [layer, id] of Object.entries(basemap.layers ?? {})) if (id) lines.push(`  - ${layer}=${id}`);
      if (basemap.credit) lines.push(`  - 版权：${basemap.credit.title}${basemap.credit.license ? `｜${basemap.credit.license}` : ''}`);
    } else if (basemap.kind === 'real') lines.push(`- real｜bbox ${JSON.stringify(basemap.bbox)}`);
    else lines.push(`- ${basemap.kind}`);
  }
  lines.push(`## 路网\n- ${document.network.state}｜${(document.network.sources ?? []).map((item) => `${item.kind}:${item.edges} 段`).join('、') || '无'}`);
  lines.push('## 人物地点');
  for (const entity of document.entities)
    lines.push(`- ${entity.id}｜${entity.kind === 'place' ? '地点' : entity.kind === 'person' ? '人物' : '物件'}｜${entity.name}${entity.aliases.length ? `（别名：${entity.aliases.join('、')}）` : ''}${entity.place?.geo?.type === 'Point' ? `｜坐标 (${(entity.place.geo.coordinates as number[]).join(', ')})` : ''}${entity.kind === 'person' && entity.person?.look ? `｜外貌：${clip(entity.person.look, 200)}` : ''}：${clip(entity.summary, 120)}`);
  lines.push('## 事件');
  for (const event of document.events)
    lines.push(
      `- ${event.id}｜${event.title}｜${event.start?.label ?? '时间未定'} → ${event.end?.label ?? ''}｜${event.narrative}｜地点 ${event.placeId ?? '未定'}｜${event.participants.map((p) => `${p.entityId}(${p.as})`).join(' ') || '无参与者'}：${clip(event.what, 100)}`,
    );
  lines.push('## 规则');
  for (const rule of document.rules)
    lines.push(`- ${rule.id}｜${rule.text}${rule.machine ? `（程序可判：${rule.machine.kind}）` : '（自然语言，未翻）'}`);
  lines.push('## 房间（白模按这个轮廓搭；坐标是房间原始 [x,y,z]）');
  lines.push('- 坐标口径：outline 每个顶点是地面 [x, z]；高度 y ∈ [0, height]；camera.eye/target、cast[].at 都用这套原始坐标，不要把左下角当原点。地面投影须在多边形内（含边界）。');
  const roomPlaceList = [...document.entities, ...((draft?.entities ?? []) as typeof document.entities)];
  for (const place of roomPlaceList.filter((item) => item.kind === 'place' && item.place?.room))
    lines.push(
      `- ${place.id}｜${place.name}｜轮廓 ${JSON.stringify(place.place!.room!.outline)}｜层高 ${place.place!.room!.height}｜ø${place.place!.room!.heading}°`,
    );
  const refPlaces = document.entities.filter((item) => item.kind === 'place' && item.place?.refs?.length);
  if (refPlaces.length) {
    lines.push('## 实景参考图（Blender 建景与拍片优先按可见门窗、轮廓、材质与光向参照，遮挡处不猜尺寸）');
    for (const place of refPlaces) {
      lines.push(`- ${place.id}｜${place.name}（${place.place!.refs!.length} 张实景）：`);
      for (const r of place.place!.refs!.slice(0, 6)) {
        const meta = [r.angle, r.lighting, r.architectureNotes].filter(Boolean).join('；');
        lines.push(`  - [${r.id}] ${r.caption}${meta ? `｜${clip(meta, 180)}` : ''}｜/v1/creative/assets/files/${r.fileId}`);
      }
    }
  }
  lines.push('## 交通方式');
  for (const mode of document.modes) lines.push(`- ${mode.id}｜${mode.name}｜${mode.kmPerHour} km/h｜${mode.network}`);
  return lines.join('\n');
}

export type SessionRunDeps = {
  db: import('../db/database').Database;
  /** download_video（契约 §14.7）：yt-dlp + 公共素材文件夹。 */
  download?: import('./download').DownloadDeps;
  /** DeepSeek Search / Fetch（和路线 agent 同一把 key，key 不出宿主）。 */
  web?: { baseUrl: string; apiKey: string } | null;
  /** 能看图的模型（look 截屏读图）。 */
  vision?: { apiKey: string; model?: string } | null;
  /** 49：04 素材与出图/出片依赖（解语花全工具）。 */
  vault?: CompanionVaultDeps;
  chat?: ChatDeps;
  workspaceRoot?: string;
};

const recordUsage = async (
  db: import('../db/database').Database,
  account: string,
  dossier: string,
  runId: string,
  deps: ChatDeps,
  usage: { inputTokens: number | null; outputTokens: number | null },
): Promise<void> => {
  const known = Boolean(deps.pricing) && Number.isInteger(usage.inputTokens) && Number.isInteger(usage.outputTokens);
  const cost = known && deps.pricing
    ? ((usage.inputTokens as number) * deps.pricing.inputPerMillion + (usage.outputTokens as number) * deps.pricing.outputPerMillion) / 1_000_000
    : null;
  await db.withAccount(account, async (client) => {
    await client.query(
      `insert into usage_record(id,account_id,dossier_id,run_id,provider,model,known,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_cny,purpose)
       values(gen_random_uuid(),$1,$2,$3,$4,$5,$6,$7,$8,null,null,$9,'creative_assistant')`,
      [account, dossier, runId, deps.provider ?? 'deepseek-official', deps.model, known, known ? usage.inputTokens : null, known ? usage.outputTokens : null, cost === null ? null : cost.toFixed(6)],
    );
  });
};

const readHistory = async (client: pg.PoolClient, account: string, runId: string): Promise<ChatMessage[]> => {
  const rows = (
    await client.query<{ action: string; payload: { message?: { content?: { type: string; text?: string }[]; role?: string } } }>(
      "select action, payload from event where account_id=$1 and run_id=$2 and action in ('user/message','assistant/message') order by seq",
      [account, runId],
    )
  ).rows;
  return rows
    .map((row) => ({
      role: row.action === 'user/message' ? ('user' as const) : ('assistant' as const),
      content: (row.payload?.message?.content ?? []).map((block) => block.text ?? '').join('').trim(),
    }))
    .filter((message) => message.content);
};

export type RunToolContext = {
  client: pg.PoolClient;
  account: string;
  dossier: string;
  context: SessionContext;
  role: CreativeRole;
  runId: string;
  /** download_video 的依赖（yt-dlp 路径、素材文件夹）。 */
  download?: import('./download').DownloadDeps;
  /** DeepSeek Search / Fetch（和路线 agent 同一把 key，key 不出宿主）。 */
  web?: { baseUrl: string; apiKey: string } | null;
  /** 能看图的模型（look 截屏读图）。 */
  vision?: { apiKey: string; model?: string } | null;
  /** 49：04 素材与出图/出片依赖（解语花全工具）。 */
  vault?: CompanionVaultDeps;
  /** 长任务进度要单独提交，不能用外层事务的连接。 */
  db?: import('../db/database').Database;
  /** 作者在看板虚影上点「改一下」时带的提议 id：交新版时默认替代它。 */
  about?: string;
  /** 本轮新建的提议 id（回复里可以引用）。 */
  proposals: string[];
  /** 46：本轮轮次与读取基准版本（供 save_world 幂等键和并发校验）。 */
  turn?: number;
  baseRevision?: number;
};

/** 执行一轮里的一个工具调用。写工具只交提议。返回给模型的文字 + 看板上要描亮的 refs。 */
/** download_video 的回话：拆解在后台时不能说「没做成」（回归测试直接测这里）。 */
export function downloadReplyOf(file: import('./download').DownloadResult): string {
  if (file.busy) return `这段正在拆（${file.done ?? 0}/${file.total ?? 0}），不重新下载；已拆好的镜头用 read_reference 看。`;
  if (file.reused) return `已经有了：~/ReinLab素材/${file.name}（同一段，之前下过并拆过，直接复用，不再下载）。`;
  if (file.failure) return `下好了：~/ReinLab素材/${file.name}，但拆解没做成：${file.failure}。同名的 .json 记了来源。`;
  if (file.breakdownState === 'queued' || file.breakdownState === 'analyzing')
    return `下好了：~/ReinLab素材/${file.name}（${file.title ?? ''}），共 ${file.shots ?? 0} 镜，正在后台逐镜拆解，拆完会通知；想先看已拆好的就用 read_reference。`;
  if (file.markdown) return `下好了：~/ReinLab素材/${file.name}（${file.title ?? ''}），拆解表也写好了，用 read_reference 看。同名的 .json 记了来源。`;
  return `下好了：~/ReinLab素材/${file.name}（${file.title ?? ''}）。同名的 .json 记了来源。`;
}

/** propose_shots 坐标越界：整表退回，交给导演在工具循环里改。 */
const ROOM_COORD_STEP = '坐标越界';

const finitePointOf = (value: unknown): value is [number, number, number] =>
  Array.isArray(value) && value.length === 3 && value.every((item) => typeof item === 'number' && Number.isFinite(item));

const rangeText = (values: number[]): string =>
  values.length ? `[${Math.min(...values).toFixed(2)}, ${Math.max(...values).toFixed(2)}]` : '无有限值';

/** 按真实房间多边形（含凹形/边界）和层高校验镜头坐标；返回给导演看的人话错误。 */
function shotCoordinateIssues(
  room: Room,
  place: { id: string; name: string },
  shots: Record<string, unknown>[],
): string[] {
  const issues: string[] = [];
  const xs: number[] = [];
  const zs: number[] = [];
  const ys: number[] = [];
  const placeText = `地点：「${place.name || place.id}」(${place.id})`;
  const roomText = `房间轮廓 ${JSON.stringify(room.outline)}，层高 ${room.height}`;
  const inspect = (shot: Record<string, unknown>, index: number, field: string, value: unknown) => {
    const shotText = `第 ${Number(shot.n) || index + 1} 镜 ${field}`;
    if (!finitePointOf(value)) {
      issues.push(`${shotText} 不是有限数值 [x,y,z]（收到 ${JSON.stringify(value) ?? String(value)}）；${placeText}，${roomText}。`);
      return;
    }
    const [x, y, z] = value;
    xs.push(x);
    ys.push(y);
    zs.push(z);
    if (!insideRoom(room.outline, x, z))
      issues.push(`${shotText} 的地面位置 x=${x}、z=${z} 不在房间轮廓内（含边界）；${placeText}，${roomText}。`);
    if (y < 0 || y > room.height)
      issues.push(`${shotText} 的高度 y=${y} 超出 [0, ${room.height}]；${placeText}，${roomText}。`);
  };
  for (const [index, shot] of shots.entries()) {
    const camera = (shot.camera ?? {}) as Record<string, unknown>;
    inspect(shot, index, 'camera.eye', camera.eye);
    inspect(shot, index, 'camera.target', camera.target);
    const cast = Array.isArray(shot.cast) ? (shot.cast as Record<string, unknown>[]) : [];
    for (const [memberIndex, member] of cast.entries()) inspect(shot, index, `cast[${memberIndex}].at`, member?.at);
  }
  if (!issues.length) return [];
  const actual =
    xs.length || ys.length || zs.length
      ? `本次提交的 x 范围 ${rangeText(xs)}，z 范围 ${rangeText(zs)}，y 范围 ${rangeText(ys)}。`
      : '本次提交的坐标里没有可用的有限数值。';
  return [`镜头坐标超出房间，整张镜头表没有提交。${placeText}；${roomText}；${actual}`, ...issues];
}

export async function runTool(
  defs: RunToolContext,
  call: ToolCall,
): Promise<{
  text: string;
  refs: BoardRef[];
  step?: string;
  ok?: boolean;
  image?: { mime: string; base64: string };
  worldSave?: WorldSaveReceipt;
  nextStep?: NextStepAction;
}> {
  const { client, account, dossier, context, role, download, web, vision: defsVision, vault } = defs;
  const worldState = await loadWorld(client, account, dossier);
  const draftPlace = (id: unknown) => worldState.document.entities.find((item) => item.kind === 'place' && item.id === id);
  const selectedVersionIds = new Map(
    [...(await selectedVersions(client, account, dossier)).values()].map((item) => [item.entityId, item.versionId]),
  );
  const world =
    context.workId && role !== 'writer'
      ? (await effectiveWorldOf(client, account, dossier, context.workId)).document
      : context.workId
        ? (await effectiveWorldOf(client, account, dossier, context.workId)).document
        : worldState.document;

  switch (call.name) {
    case 'world_snapshot':
      return { text: digestOf(world, worldState.document), refs: [] };
    case 'event_search': {
      const query = String(call.input.query ?? '');
      const hits = world.events.filter((event) => `${event.title} ${event.what}`.includes(query)).slice(0, 20);
      return {
        text: hits.length
          ? hits.map((event) => `- ${event.id}｜${event.title}｜${event.start?.label ?? '时间未定'}｜${clip(event.what, 120)}`).join('\n')
          : '没有找到相关事件。',
        refs: hits.map((event) => ({ kind: 'event' as const, id: event.id })),
      };
    }
    case 'check_run': {
      const legs = await buildLegs(client, { account, dossier, document: world });
      const check = runCheck({ document: world, legs, revision: worldState.revision, now: new Date().toISOString() });
      return {
        text: JSON.stringify(
        {
          确定: check.conflicts.filter((item) => item.severity === 'hard').map((item) => ({ why: item.why, kind: item.kind })),
          疑似: check.conflicts.filter((item) => item.severity === 'suspect').map((item) => ({ why: item.why, kind: item.kind })),
          信息不足: check.insufficient.map((item) => `${item.eventId}：${(item.gaps ?? []).join('；') || '缺信息'}`),
          未覆盖: check.uncovered.map((item) => item.why),
        },
          null,
          1,
        ),
        refs: check.conflicts.flatMap((item) => item.eventIds.map((id) => ({ kind: 'event' as const, id }))).slice(0, 20),
      };
    }
    case 'work_scene': {
      if (!context.workId) return { text: '当前没有打开的作品。', refs: [] };
      const work = (
        await client.query<{ document: WorkDocument }>(
          'select document from creative_work where account_id=$1 and dossier_id=$2 and work_id=$3',
          [account, dossier, context.workId],
        )
      ).rows[0]?.document;
      if (!work) return { text: '没有这部作品。', refs: [] };
      const sceneId = String(call.input.sceneId ?? context.sceneId ?? '');
      const scene = work.chapters.flatMap((chapter) => chapter.scenes).find((item) => item.id === sceneId);
      if (!scene) return { text: '没有这一场。', refs: [] };
      return {
        text: `# ${scene.title}\n目标：${scene.goal || '未写'}\n引用事件：${scene.eventIds.join('、') || '无'}\n\n${scene.text}`,
        refs: [
          { kind: 'scene' as const, workId: context.workId!, sceneId },
          ...scene.eventIds.map((id) => ({ kind: 'event' as const, id })),
        ],
      };
    }
    case 'version_diff': {
      const from = Number(call.input.from);
      const to = Number(call.input.to);
      const rows = (
        await client.query<{ n: number; world: CreativeDocument }>(
          'select n, world from creative_version where account_id=$1 and dossier_id=$2 and n = any($3::int[])',
          [account, dossier, [from, to]],
        )
      ).rows;
      const a = rows.find((row) => Number(row.n) === from)?.world;
      const b = rows.find((row) => Number(row.n) === to)?.world;
      if (!a || !b) return { text: '没有这两个版本。', refs: [] };
      return {
        text: diffDocuments(a, b)
          .map((item) => `- ${item.title}｜${item.change}${item.fields.length ? `｜改了：${item.fields.join('、')}` : ''}`)
          .join('\n'),
        refs: [],
      };
    }
    case 'read_file': {
      const root = defs.client ? process.cwd() : process.cwd();
      const target = resolve(root, String(call.input.path ?? ''));
      if (!target.startsWith(root)) return { text: '只能读工作区里的文件。', refs: [] };
      try {
        const content = await readFile(target, 'utf8');
        return { text: clip(content, 20_000), refs: [] };
      } catch {
        return { text: '读不到这个文件。', refs: [] };
      }
    }
    case 'propose_setting': {
      const ops = advisorOps(
        {
        kind: 'itinerary',
        title: String(call.input.title ?? ''),
        summary: String(call.input.summary ?? ''),
        entities: (call.input.entities as unknown[]) ?? [],
        events: (call.input.events as unknown[]) ?? [],
        rules: (call.input.rules as unknown[]) ?? [],
        doubts: (call.input.doubts as unknown[]) ?? [],
        },
        {
          placeIdOf: (name) =>
            world.entities.find((item) => item.name === name || (item.aliases ?? []).includes(name))?.id ?? null,
        },
      );
      // 改现有条目的字段（比如给已有的人物补外貌）：按名字找到 id，变成 entity.update
      const updateOps = ((call.input.updates as Record<string, unknown>[]) ?? [])
        .map((update) => {
          const name = String(update.name ?? '');
          const entity = world.entities.find((item) => item.name === name || (item.aliases ?? []).includes(name));
          if (!entity) return null;
          const patch: Record<string, unknown> = {};
          if (typeof update.look === 'string') patch.person = { ...(entity.person ?? {}), look: update.look };
          if (typeof update.summary === 'string') patch.summary = update.summary;
          if (typeof update.x === 'number' && typeof update.y === 'number') patch.place = { ...(entity.place ?? { level: 'city', parentId: null, connects: [] }), geo: { type: 'Point', coordinates: [update.x, update.y] }, geoCertainty: 'exact' };
          if (!Object.keys(patch).length) return null;
          return { op: 'entity.update', id: entity.id, patch } as unknown as CreativeOp;
        })
        .filter((op): op is CreativeOp => op !== null);
      const allOps = [...ops.ops, ...updateOps];
      if (!allOps.length)
        return {
          ok: false,
          step: '提议没交成：格式不对',
          text: '这条提议一个有效改动都没有，没进待确认。格式：新增条目放 entities（name/kind/summary/look…），改现有人物用 updates（name + look），出行用 events。字段名是 look，不是 outfit/description。',
          refs: [],
        };
      const proposed = await createProposal(defs, world, {
        kind: 'itinerary',
        title: String(call.input.title ?? '提议'),
        summary: String(call.input.summary ?? ''),
        ops: allOps,
        doubts: ops.doubts,
        ...(call.input.supersedes ? { supersedes: String(call.input.supersedes) } : defs.about ? { supersedes: defs.about } : {}),
      });
      return proposed;
    }
    case 'propose_text_edit': {
      if (!context.workId) return { text: '当前没有打开的作品，改不了正文。', refs: [] };
      const sceneId = String(call.input.sceneId ?? '');
      const workRow = (
        await client.query<{ revision: number; document: WorkDocument }>(
          'select revision, document from creative_work where account_id=$1 and dossier_id=$2 and work_id=$3 for update',
          [account, dossier, context.workId],
        )
      ).rows[0];
      if (!workRow) return { text: '没有这部作品。', refs: [] };
      const { scene } = sceneOf(workRow.document, sceneId);
      const mode = String(call.input.mode ?? 'rewrite') as 'draft' | 'continue' | 'complete' | 'rewrite';
      const after = clip(call.input.after ?? '', 200_000);
      if (!after) return { text: '没有给正文。', refs: [] };
      const before = String(call.input.before ?? '');
      const proposal: Proposal = {
        id: randomUUID(),
        batchId: `assistant_${randomUUID().slice(0, 8)}`,
        kind: 'text_edit',
        title: `${scene.title}：${mode === 'rewrite' ? '改写' : mode === 'continue' ? '续写' : mode === 'complete' ? '补全' : '起稿'}`,
        summary: clip(call.input.why ?? '', 200),
        ops: [
          {
            op: 'text.set',
            workId: context.workId,
            sceneId,
            baseTextVersion: scene.textVersion,
            mode,
            range: null,
            before,
            after,
          },
        ] as unknown as Proposal['ops'],
        origin: { basis: 'inferred', by: 'writer', why: clip(call.input.why ?? '助手改稿', 300) },
        doubts: [],
        dependsOn: [],
        conflicts: [],
        status: 'pending',
      };
      await client.query(
        'update creative_world set revision=$3, document=jsonb_set(document, $4::text[], $5::jsonb, true), updated_at=now() where account_id=$1 and dossier_id=$2',
        [account, dossier, worldState.revision + 1, '{proposals}', JSON.stringify([...worldState.document.proposals, proposal])],
      );
      await appendEvents(client, { account, dossier }, [{ type: 'creative.proposal', data: proposal }]);
      defs.proposals.push(proposal.id);
      return {
        text: `已交一条改稿提议（${proposal.id.slice(0, 8)}）：${proposal.title}，作者在待确认里接受才落笔。`,
        refs: [{ kind: 'scene' as const, workId: context.workId, sceneId }],
      };
    }
    case 'propose_whitebox': {
      type WhiteboxItemInput = Partial<LayoutItem> & { w?: number; d?: number; h?: number; vaultModelId?: unknown };
      const rawItems = (Array.isArray(call.input.items) ? call.input.items : []) as WhiteboxItemInput[];
      // 先校验公共库 ID：有一个不合法就整条不交，避免出现半条提议。
      for (const [index, item] of rawItems.entries()) {
        if (item?.vaultModelId !== undefined && !isUuid(item.vaultModelId))
          return {
            text: `items[${index}].vaultModelId 不是合法 UUID：${String(item.vaultModelId)}。请从附件行首「[公共库 model3d · vaultId=<uuid>]」复制 vaultId；本次没有交提议。`,
            refs: [],
            ok: false,
            step: '公共库 ID 不合法',
          };
      }
      const targetId = context.placeId ?? call.input.placeId;
      if (targetId == null) return { text: '请指定要做白模的地点。', refs: [], ok: false };
      const place = draftPlace(targetId);
      if (!place) return { text: '地点无效或不存在，请选择当前档案中的地点。', refs: [], ok: false };
      const placeId = place.id;
      const existingRoom = place.place?.room ?? null;
      let roomInput = call.input.room as { outline?: [number, number][]; height?: number } | string | undefined;
      // 模型偶尔还是把对象写成 JSON 字符串：能解析就解析，别让它和 schema 打架。
      if (typeof roomInput === 'string') {
        try {
          roomInput = JSON.parse(roomInput) as { outline?: [number, number][]; height?: number };
        } catch {
          roomInput = undefined;
        }
      }
      const templateNameEarly = call.input.template ? String(call.input.template) : '';
      // 套模板但地点还没有房间：给一个 8×6 米的默认房间，至少让白模能摆出来。
      const templateRoom = templateNameEarly
        ? { outline: [[-4, -3], [4, -3], [4, 3], [-4, 3]] as [number, number][], height: 3 }
        : null;
      // 契约 §13.8：地点已有房间时不许再用提议里的 room 覆盖
      const room = existingRoom ?? (roomInput?.outline && roomInput.height ? { outline: roomInput.outline, height: roomInput.height } : templateRoom);
      if (!room) {
        return {
          text: '这个地点还没有房间几何（place.room）。可以在这次提议里带 room: { outline, height }，或者先让作者定房间。',
          refs: [],
          ok: false,
          step: '房间没几何',
        };
      }
      const openings = ((call.input.openings as (Opening & { wall: string | number })[]) ?? []).map((opening) => ({
        ...opening,
        wall: typeof opening.wall === 'string' && /^\d+$/.test(opening.wall) ? Number(opening.wall) : opening.wall,
      })) as Opening[];
      // 模型常把 items 写成 {label, w/d/h} 的扁平对象：这里补齐成 LayoutItem，别让求解器读到 undefined
      const items: LayoutItem[] = rawItems.map((item, index) => {
        const box = item;
        const size = Array.isArray(item.size)
          ? item.size
          : [Number(box.w ?? 1), Number(box.h ?? 1), Number(box.d ?? 1)];
        return {
          key: normalizeKey(item.key) || `layout:${index}:${String(item.label ?? 'item')}`,
          label: String(item.label ?? '物件'),
          kind: item.kind === 'cylinder' ? 'cylinder' : 'box',
          size: [Number(size[0] ?? 1), Number(size[1] ?? 1), Number(size[2] ?? 1)],
          ...(item.material ? { material: item.material } : {}),
          ...(item.color ? { color: item.color } : {}),
          relations: Array.isArray(item.relations) ? item.relations : [],
          ...(item.outside ? { outside: true } : {}),
          ...(item.entityId ? { entityId: item.entityId } : {}),
        };
      });
      // 按归一化 key 记住模型绑定；只写回求解器摆出的件，壳件和模板件不继承。
      const modelByKey = new Map<string, string>();
      for (const [index, item] of rawItems.entries()) {
        const key = items[index]?.key;
        if (key && isUuid(item.vaultModelId)) modelByKey.set(key, item.vaultModelId);
      }
      // 场景模板：服务端先摆出初版，导演再用 items 增删改
      const templateName = call.input.template ? String(call.input.template) : '';
      const template = TEMPLATES.find((item) => item.name === templateName);
      const templatePrims = template ? template.build(room.outline, room.height) : [];
      const shell = buildShell(room, openings);
      // 改版：上一版里没提到的件保持原坐标，当成固定障碍
      // 同一轮、同一地点只留一条白模：自动替掉本轮已经交的那条
      const sameRound = worldState.document.proposals.find(
        (item: Proposal) =>
          item.kind === 'whitebox' &&
          item.runId === defs.runId &&
          item.status === 'pending' &&
          item.ops.some((op) => (op as { placeId?: string }).placeId === placeId),
      );
      const aboutId = call.input.supersedes ? String(call.input.supersedes) : (defs.about ?? sameRound?.id);
      const previous = aboutId ? worldState.document.proposals.find((item: Proposal) => item.id === aboutId) : undefined;
      const changedKeys = new Set(items.map((item) => item.key));
      const prevPrims = (previous?.ops ?? [])
        .filter((op) => op.op === 'whitebox.prim.add')
        .map((op) => (op as unknown as { prim: WhiteboxPrim }).prim)
        .filter((prim) => prim?.key && !changedKeys.has(prim.key));
      const fixed = prevPrims.length ? prevPrims : [];
      const solved = solveLayout(room, items, fixed, shell);
      const solvedPrims = solved.prims.map((prim) => {
        const vaultModelId = prim.key ? modelByKey.get(normalizeKey(prim.key)) : undefined;
        return vaultModelId ? { ...prim, vaultModelId } : prim;
      });
      const ops: unknown[] = [];
      // 只在原来没有房间时补；用专门的 op，不动 place 的其他字段
      if (!existingRoom)
        ops.push({ op: 'place.room.set', placeId, room: { ...room, origin: null, heading: 0 } });
      const templateKeys = new Set(templatePrims.map((prim) => prim.label));
      const keptTemplate = fixed.filter((prim) => !prim.key || !templateKeys.has(prim.key));
      for (const prim of [...(template ? [] : shell), ...templatePrims.map((prim, index) => ({ ...prim, from: 'layout' as const, key: `template:${index}`, id: `layout:${index}:${prim.label}` })), ...keptTemplate, ...solvedPrims])
        ops.push({ op: 'whitebox.prim.add', placeId, prim });
      const proposed = await createProposal(defs, world, {
        kind: 'whitebox',
        title: `白模：${shell.length} 个壳件 + ${solvedPrims.length + fixed.length} 件摆设`,
        summary: `${String(call.input.note ?? '')}${existingRoom && roomInput ? '（地点已有房间轮廓，按现有轮廓生成房间壳；提议里的 room 忽略）' : ''}`.trim(),
        ops,
        doubts: solved.unmet,
        ...(call.input.supersedes ? { supersedes: String(call.input.supersedes) } : defs.about ? { supersedes: defs.about } : {}),
      });
      return proposed;
    }
    case 'propose_shots': {
      if (!context.workId || !context.sceneId) return { text: '分镜要先打开一场正文（workId + sceneId）。', refs: [] };
      const rows = (Array.isArray(call.input.shots) ? call.input.shots : []) as Record<string, unknown>[];
      // 先校验公共库 ID：有一个不合法就整表不交，避免出现半张镜头表。
      for (const [index, row] of rows.entries()) {
        const camera = typeof row.camera === 'object' && row.camera !== null ? (row.camera as Record<string, unknown>) : {};
        if (camera.vaultCameraId !== undefined && !isUuid(camera.vaultCameraId))
          return {
            text: `shots[${index}].camera.vaultCameraId 不是合法 UUID：${String(camera.vaultCameraId)}。请从附件行首「[公共库 camera · vaultId=<uuid>]」复制 vaultId；本次没有交提议。`,
            refs: [],
            ok: false,
            step: '公共库 ID 不合法',
          };
        const cast = Array.isArray(row.cast) ? (row.cast as Record<string, unknown>[]) : [];
        for (const [memberIndex, member] of cast.entries()) {
          if (member?.motionVaultId !== undefined && !isUuid(member.motionVaultId))
            return {
              text: `shots[${index}].cast[${memberIndex}].motionVaultId 不是合法 UUID：${String(member.motionVaultId)}。请从附件行首「[公共库 motion · vaultId=<uuid>]」复制 vaultId；本次没有交提议。`,
              refs: [],
              ok: false,
              step: '公共库 ID 不合法',
            };
        }
      }
      // 内核每次调用都从草稿找同 run 的待确认白模，房间尚未落账时也能交镜头。
      const pendingRooms = new Map<string, Room>();
      for (const proposal of worldState.document.proposals) {
        if (proposal.kind !== 'whitebox' || proposal.status !== 'pending' || proposal.runId !== defs.runId) continue;
        for (const op of proposal.ops) {
          if (op.op !== 'place.room.set') continue;
          const pending = op.room;
          if (Array.isArray(pending.outline) && pending.outline.length >= 3 && Number.isFinite(pending.height))
            pendingRooms.set(op.placeId, { outline: pending.outline, height: pending.height });
        }
      }
      const boundPlace = draftPlace(context.placeId);
      let targetId = boundPlace?.id ?? call.input.placeId;
      if (targetId === undefined) {
        if (pendingRooms.size > 1) return { text: '有多个待确认白模地点，请让作者选择这一场的地点。', refs: [], ok: false };
        targetId = pendingRooms.keys().next().value ?? context.placeId ?? undefined;
        if (targetId === undefined) return { text: '请指定这一场的地点，再交镜头表。', refs: [], ok: false };
      }
      const roomPlace = boundPlace ?? draftPlace(targetId);
      if (!roomPlace) return { text: '地点无效或不存在，请选择当前档案中的地点。', refs: [], ok: false };
      const placeId = roomPlace.id;
      const room = roomPlace.place?.room ?? pendingRooms.get(placeId) ?? null;
      if (!room)
        return {
          text: `这一场所在的房间还没有几何（place.room）。先给「${roomPlace.name}」定轮廓和层高（whitebox 提议里一并写 place.room），再拆镜头。`,
          refs: [],
          ok: false,
          step: '房间没几何，先补房间',
        };
      const whiteboxVersion = (worldState.document.whiteboxes ?? [])
        .reduce((latest, box) => box.placeId === placeId ? Math.max(latest, box.version) : latest, 0);
      const workRow = (
        await client.query<{ document: WorkDocument }>(
          'select document from creative_work where account_id=$1 and dossier_id=$2 and work_id=$3',
          [account, dossier, context.workId],
        )
      ).rows[0];
      const scene = workRow?.document.chapters.flatMap((chapter) => chapter.scenes).find((item) => item.id === context.sceneId);
      const ops = rows.map((row, index) => {
        const camera = (row.camera ?? {}) as {
          eye?: number[];
          target?: number[];
          fov?: number;
          vaultCameraId?: unknown;
          followEntityId?: unknown;
          followMode?: unknown;
        };
        const cast = ((row.cast as Record<string, unknown>[]) ?? []).map((member) => ({
          entityId: String(member.entityId ?? ''),
          assetVersionId: selectedVersionIds.get(String(member.entityId ?? '')) ?? null,
          at: (member.at as [number, number, number]) ?? [0, 0, 0],
          facing: Number(member.facing ?? 0),
          pose: (['stand', 'sit', 'walk'].includes(String(member.pose)) ? String(member.pose) : 'stand') as 'stand',
          to: null,
          ...(isUuid(member.motionVaultId) ? { motionVaultId: member.motionVaultId } : {}),
        }));
        const paragraph = (scene?.text ?? '').split(/\n\s*\n/)[Number(row.para ?? 0)] ?? '';
        return {
          op: 'shot.add',
          shot: {
            n: Number(row.n ?? index + 1),
            workId: context.workId,
            sceneId: context.sceneId,
            para: Number(row.para ?? 0),
            durationSec: Math.min(10, Math.max(4, Number(row.durationSec ?? 5))),
            cast,
            camera: {
              eye: (camera.eye as [number, number, number]) ?? [0, 1.6, 3],
              target: (camera.target as [number, number, number]) ?? [0, 1.2, 0],
              fov: Number(camera.fov ?? 45),
              ...(isUuid(camera.vaultCameraId) ? { vaultCameraId: camera.vaultCameraId } : {}),
              ...(isUuid(camera.followEntityId) ? { followEntityId: camera.followEntityId } : {}),
              ...(camera.followMode === 'track' || camera.followMode === 'look' ? { followMode: camera.followMode } : {}),
            },
            action: String(row.action ?? ''),
            dialogue: row.dialogue ? String(row.dialogue) : null,
            light: row.light ? String(row.light) : null,
            basisText: paragraph.trim() || null,
          },
        };
      });
      // 每镜至少一个人物（除非明确是空镜）；改版时只交改了的镜头，其余沿用旧版
      const emptyShot = Boolean(call.input.emptyShot);
      const emptied = rows.filter((row) => !((row.cast as unknown[]) ?? []).length);
      if (emptied.length && !emptyShot)
        return {
          text: `有 ${emptied.length} 个镜头没有人物。要么补上 cast（每镜至少一个人），要么明确说明这是空镜（emptyShot）。`,
          refs: [],
          ok: false,
          step: '有镜头没人物',
        };
      const prevProposal = defs.about
        ? worldState.document.proposals.find((item: Proposal) => item.id === defs.about && item.kind === 'shots')
        : undefined;
      const prevShots = (prevProposal?.ops ?? [])
        .filter((op) => op.op === 'shot.add')
        .map((op) => (op as unknown as { shot: Record<string, unknown> }).shot);
      const byN = new Map(prevShots.map((shot: Record<string, unknown>) => [Number(shot.n), shot]));
      for (const op of ops as { op: string; shot: Record<string, unknown> }[]) byN.set(Number(op.shot.n), op.shot);
      const merged = [...byN.values()].sort((a: Record<string, unknown>, b: Record<string, unknown>) => Number(a.n) - Number(b.n));
      const coordinateIssues = shotCoordinateIssues(room, { id: placeId, name: roomPlace.name }, merged);
      if (coordinateIssues.length)
        return { text: coordinateIssues.join('\n'), refs: [], ok: false, step: ROOM_COORD_STEP };
      const proposed = await createProposal(defs, world, {
        kind: 'shots',
        title: `镜头表：${merged.length} 镜`,
        summary: String(call.input.note ?? ''),
        ops: merged.map((shot) => ({ op: 'shot.add', shot: { ...shot, placeId, whiteboxVersion } })),
        doubts: [],
        ...(call.input.supersedes ? { supersedes: String(call.input.supersedes) } : defs.about ? { supersedes: defs.about } : {}),
      });
      return proposed;
    }
    case 'read_reference': {
      const { readdir, readFile } = await import('node:fs/promises');
      const folder = (download?.folder ?? `${process.env.HOME}/ReinLab素材`) as string;
      try {
        const names = await readdir(folder);
        const wanted = call.input.name ? String(call.input.name) : '';
        // 先看来源 .json 的拆解状态：还在拆就返回已拆好的镜头，不报错
        const sources = names.filter((name) => name.endsWith('.json') && !name.endsWith('.breakdown.json'));
        const pick = wanted ? sources.find((name) => name.includes(wanted)) : sources.at(-1);
        if (pick) {
          const source = JSON.parse(await readFile(`${folder}/${pick}`, 'utf8')) as {
            title?: string;
            breakdown?: { state: string; done: number; total: number; shots?: { n: number; text?: string | null }[]; summary?: string | null; failure?: string | null };
          };
          const breakdown = source.breakdown;
          if (breakdown && breakdown.state !== 'ready') {
            const done = (breakdown.shots ?? []).filter((shot) => shot.text);
            return {
              text: `「${pick.replace(/\.json$/, '')}」还在拆（${breakdown.done}/${breakdown.total}）。已拆好的：\n${done.map((shot) => `镜${shot.n}：${shot.text}`).join('\n') || '（还没有拆好的镜头）'}`,
              refs: [],
            };
          }
          if (breakdown?.state === 'failed')
            return { text: `这份素材拆解失败：${breakdown.failure ?? '未知原因'}，可以让我重试。`, refs: [], ok: false };
        }
        const files = names.filter((name) => name.endsWith('.md') && name !== '说明.md');
        const markdown = wanted ? files.find((name) => name.includes(wanted)) : files.at(-1);
        if (!markdown) return { text: `素材文件夹里还没有拆好的拆解表（${folder}）。`, refs: [], ok: false };
        const text = await readFile(`${folder}/${markdown}`, 'utf8');
        return { text: `拆解表「${markdown}」：\n${text.slice(0, 4000)}`, refs: [] };
      } catch {
        return { text: '还没下载过参考视频。', refs: [], ok: false };
      }
    }
    case 'generate_map': {
      const generated = generateMap({
        name: String(call.input.name ?? '原创地图'),
        widthKm: Number(call.input.widthKm ?? 500),
        heightKm: Number(call.input.heightKm ?? 400),
        ...(call.input.seed !== undefined ? { seed: Number(call.input.seed) } : {}),
        ...(call.input.sea !== undefined ? { sea: Number(call.input.sea) } : {}),
        ...(call.input.mountains !== undefined ? { mountains: call.input.mountains as never } : {}),
        ...(call.input.seaSide ? { seaSide: call.input.seaSide as never } : {}),
        ...(Array.isArray(call.input.cities)
          ? {
              cities: (call.input.cities as (string | Record<string, unknown>)[]).map((item) =>
                typeof item === 'string'
                  ? item
                  : {
                      name: String(item.name ?? '地点'),
                      ...(item.direction ? { direction: item.direction as never } : {}),
                      ...(Array.isArray(item.at) ? { at: item.at as [number, number] } : {}),
                      ...(item.kind ? { kind: item.kind as never } : {}),
                    },
              ),
            }
          : {}),
      });
      const ids: Record<string, string> = {};
      for (const [layer, data] of Object.entries(generated.layers)) {
        const id = randomUUID();
        await client.query('insert into creative_asset(id,account_id,dossier_id,name,format,content) values($1,$2,$3,$4,$5,$6)', [
          id, account, dossier, `${generated.name} · ${layer}`, 'geojson', JSON.stringify(data),
        ]);
        ids[layer] = id;
      }
      const cities = ((generated.layers.labels as { features: { properties: { name: string }; geometry: { coordinates: number[] } }[] }).features).map(f => `${f.properties.name}(${f.geometry.coordinates.join(',')})`).join('、');
      return { text: `已生成《${generated.name}》：bounds ${JSON.stringify(generated.bounds)}（km，x 向东、y 向北：y 越大越靠北）。层 assetId：${Object.entries(ids).map(([k, v]) => `${k}=${v}`).join('，')}。图上地名：${cities}。用 propose_basemap 交提议，land/water/relief/labels 填上面的 assetId；地点坐标同一套 km（北边 = y 大）。`, refs: [] };
    }
    case 'list_assets': {
      const tree = await listAssetTree(client, { account, dossier });
      const byFolder = new Map<string, string[]>();
      const folderPath = new Map(tree.folders.map((folder) => [folder.id, folder.path]));
      for (const asset of tree.assets) {
        const path = folderPath.get(asset.folderId) ?? '';
        const line = `${asset.id}｜${asset.name}（v${asset.current?.n ?? 0}，${asset.summary ? asset.summary.slice(0, 60) : '未生成摘要'}，${asset.usedBy ? `被引用${asset.usedBy}处` : '未用'}）`;
        const list = byFolder.get(path) ?? [];
        list.push(line);
        byFolder.set(path, list);
      }
      const lines = [...byFolder.entries()].map(([path, items]) => `${path || '未分类'}\n  ${items.join('\n  ')}`);
      return { text: tree.assets.length ? `素材 ${tree.assets.length} 份：\n${lines.join('\n')}` : '素材库是空的。', refs: [] };
    }
    case 'read_asset': {
      const resolved = await resolveAssetId(client, { account, dossier, ref: String(call.input.id ?? '') });
      if ('error' in resolved) return { text: resolved.error, refs: [], ok: false };
      const detail = await getAssetDetail(client, { account, dossier, assetId: resolved.id });
      const version =
        (call.input.version !== undefined
          ? detail.versionList.find((item) => item.n === Number(call.input.version))
          : undefined) ??
        detail.versionList.find((item) => item.id === detail.current?.versionId) ??
        detail.versionList.at(-1);
      if (!version) return { text: '这份素材没有版本。', refs: [], ok: false };
      if (version.body) return { text: `《${detail.name}》v${version.n}：\n${version.body}`, refs: [] };
      if (detail.kind === 'image' && version.url) {
        if (version.summary) return { text: `《${detail.name}》v${version.n}：${version.summary}`, refs: [] };
        if (!defsVision) return { text: `《${detail.name}》是一张图片（v${version.n}），但这台机器没配视觉模型，读不了。`, refs: [] };
        const fileId = version.url.split('/').pop() ?? '';
        const file = await readImage(client, { account, fileId });
        const { describeImage } = await import('./board-vision');
        const summary = await describeImage(
          defsVision,
          new Uint8Array(file.bytes),
          file.mime,
          '用中文两句话描述这张素材图：画的是什么、构图/风格/关键元素。不要编看不清的细节。',
          300,
        );
        await client.query('update asset_version set summary=$2, summary_model=$3 where id=$1', [version.id, summary, defsVision.model ?? 'doubao-seed-2-1-pro-260915']);
        await client.query(
          `insert into usage_record(id,account_id,dossier_id,run_id,provider,model,known,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_cny,purpose,note)
           values(gen_random_uuid(),$1,$2,null,'volcengine-ark',$3,false,null,null,null,null,null,'creative_image',$4)`,
          [account, dossier, defsVision.model ?? 'doubao-seed-2-1-pro-260915', `素材摘要：${detail.name}`],
        ).catch(() => undefined);
        return { text: `《${detail.name}》v${version.n}（图片，摘要已缓存）：${summary}`, refs: [] };
      }
      if (version.url) return { text: `《${detail.name}》v${version.n}：${detail.kind}，地址 ${version.url}`, refs: [] };
      return { text: `《${detail.name}》v${version.n}：没有可读内容。`, refs: [] };
    }
    case 'delete_asset': {
      const result = await deleteLibraryItem(client, {
        account, kind: call.input.kind === 'text' ? 'text' : 'image', id: String(call.input.id ?? ''), force: Boolean(call.input.force), actor: 'agent',
      });
      return result.ok
        ? { text: `已删除 ${result.removed}，并记了操作记录。`, refs: [] }
        : { text: result.message, refs: [], ok: false };
    }
    case 'look': {
      const direct = call.input.__directImage === true;
      if (!defsVision && !direct) return { text: '这台机器没配视觉模型，看不了截图；请作者用文字描述或贴报错。', refs: [], ok: false };
      const token = randomBytes(32).toString('base64url');
      const hash = createHash('sha256').update(token).digest('hex');
      // 本轮在事务里，用外层连接开的登录要等这轮结束才提交，截屏浏览器会看到登录页；单独连接立即提交
      const sessionDb = async (sql: string, args: unknown[]) => (defs.db ? defs.db.withAccount(account, (c) => c.query(sql, args)) : client.query(sql, args));
      await sessionDb('select * from reinlab_session_open($1,$2)', [account, hash]);
      const base = process.env.REINLAB_FRONTEND_URL ?? 'http://127.0.0.1:5183';
      const view = String(call.input.view ?? 'world');
      const url = `${base}/?preview=workbench&studio=creative&file=0&from=entry&design=mobius&dossier=${dossier}${view !== 'world' ? `&tab=${view}` : ''}`;
      const shotPath = join(tmpdir(), `rl-look-${randomUUID()}.png`);
      let description = '';
      let imageBase64: string | null = null;
      let timedOut = false;
      const capture = async (): Promise<void> => {
        const { chromium } = await import('playwright');
        const browser = await chromium.launch({ headless: true });
        try {
          const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
          await context.addCookies([{ name: 'rl_session', value: token, domain: new URL(base).hostname, path: '/' }]);
          const page = await context.newPage();
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
          await page.waitForTimeout(3000);
          // page.screenshot 会等字体加载完；有的字体在无头浏览器里一直不结束，直接用 CDP 截
          const cdp = await context.newCDPSession(page);
          const shot = (await cdp.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
          await writeFile(shotPath, Buffer.from(shot.data, 'base64'));
        } finally {
          await browser.close().catch(() => undefined);
        }
      };
      try {
        // look 必须在有限时间内给话：截图 30 秒还没完就直说看不了，不让作者等 99 秒。
        const result = await Promise.race([
          capture().then(() => 'ok' as const),
          new Promise<'timeout'>((done) => setTimeout(() => done('timeout'), 30_000)),
        ]);
        if (result === 'timeout') {
          timedOut = true;
        } else {
          const bytes = new Uint8Array(await readFile(shotPath));
          if (direct) imageBase64 = Buffer.from(bytes).toString('base64');
          else {
            const { describeBoard } = await import('./board-vision');
            description = await describeBoard(defsVision!, bytes, 'image/png', typeof call.input.question === 'string' ? call.input.question : undefined);
          }
        }
      } finally {
        await sessionDb('select reinlab_session_revoke($1)', [hash]).catch(() => undefined);
        await unlink(shotPath).catch(() => undefined);
      }
      if (timedOut) return { text: '看看板超时了（30 秒还没截完），这一轮先不看图；可以直接文字问我，或稍后再试。', refs: [], ok: false };
      if (imageBase64) return { text: '页面截图见附图。', refs: [], image: { mime: 'image/png', base64: imageBase64 } };
      return { text: `页面截图（读完已删）：\n${description}`, refs: [] };
    }
    case 'web_search': {
      if (!web) return { text: '这台机器没配搜索 key，查不了资料。', refs: [], ok: false };
      const queries = ((call.input.queries as string[]) ?? []).map(String).slice(0, 4);
      const parts: string[] = [];
      for (const query of queries) {
        try {
          const response = await fetch(`${web.baseUrl.replace(/\/+$/, '')}/v1/tools/search`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${web.apiKey}` },
            body: JSON.stringify({ query }),
            signal: AbortSignal.timeout(90_000),
          });
          parts.push((await response.text()).slice(0, 20_000));
        } catch (error) {
          parts.push(`搜索失败：${String((error as Error).message).slice(0, 160)}`);
        }
      }
      return { text: parts.join('\n\n'), refs: [] };
    }
    case 'web_fetch': {
      if (!web) return { text: '这台机器没配读网页的 key。', refs: [], ok: false };
      try {
        const response = await fetch(`${web.baseUrl.replace(/\/+$/, '')}/v1/tools/fetch`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${web.apiKey}` },
          body: JSON.stringify({ url: String(call.input.url ?? '') }),
          signal: AbortSignal.timeout(90_000),
        });
        return { text: (await response.text()).slice(0, 20_000), refs: [] };
      } catch (error) {
        return { text: `读网页失败：${String((error as Error).message).slice(0, 160)}`, refs: [], ok: false };
      }
    }
    case 'load_basemap_preset': {
      const preset = PRESETS[String(call.input.preset ?? '')];
      if (!preset) return { text: `没有这个预设。可用：${Object.keys(PRESETS).join('、')}。`, refs: [], ok: false };
      const ids: Record<string, string> = {};
      for (const [layer, data] of Object.entries(preset.layers)) {
        const id = randomUUID();
        await client.query('insert into creative_asset(id,account_id,dossier_id,name,format,content) values($1,$2,$3,$4,$5,$6)', [
          id, account, dossier, `${preset.name} · ${layer}`, 'geojson', JSON.stringify(data),
        ]);
        ids[layer] = id;
      }
      return {
        text: `已载入《${preset.name}》：bounds ${JSON.stringify(preset.bounds)}；层 land=${ids.land} water=${ids.water} relief=${ids.relief} labels=${ids.labels}。credit：${preset.credit.title}，${preset.credit.license ?? ''}。用 propose_basemap 交 found 提议（source:'found'，带上这些 id 和 credit）。`,
        refs: [],
      };
    }
    case 'fetch_map_source': {
      const url = String(call.input.url ?? '');
      if (!/^https?:\/\//.test(url)) return { text: '要一个 http(s) 链接。', refs: [], ok: false };
      const source = await fetchMapSource(url);
      const ids: Record<string, string> = {};
      for (const [layer, data] of Object.entries(source.layers)) {
        const id = randomUUID();
        await client.query('insert into creative_asset(id,account_id,dossier_id,name,format,content) values($1,$2,$3,$4,$5,$6)', [
          id, account, dossier, `地图源 · ${layer}`, 'geojson', JSON.stringify(data),
        ]);
        ids[layer] = id;
      }
      if (source.image) {
        const file = await saveCreativeImage(client, { account, dossier, bytes: source.image.bytes, mime: source.image.mime, width: null, height: null });
        ids.image = file.fileId;
      }
      return {
        text: `已下载（${source.kind}）：bounds ${JSON.stringify(source.bounds.map((v) => Number(v.toFixed(1))))}，比例${source.scaleKnown ? '已知' : '估算'}；层 ${Object.keys(ids).filter((key) => key !== 'image').join('、')}${ids.image ? '、image' : ''}；原文件 ${source.rawPath}。来源 ${source.creditUrl}。用 propose_basemap 交提议（source:'found'，把 bounds 和这些层 id 带上）。`,
        refs: [],
      };
    }
    case 'propose_basemap': {
      if (call.input.kind === 'real') {
        const bbox = (call.input.bbox as number[]) ?? [];
        if (bbox.length !== 4 || bbox.some((value) => !Number.isFinite(Number(value))))
          return { text: '现实地图要给 bbox：[minLng, minLat, maxLng, maxLat]。', refs: [], ok: false };
        return createProposal(defs, world, {
          kind: 'basemap',
          title: `底图：真实地图（${bbox.map((v) => Number(v).toFixed(2)).join(', ')}）`,
          summary: '接受后换成真实地图；可再让我按这个范围导入 OSM 路网',
          ops: [{ op: 'world.set', patch: { basemap: { kind: 'real', bbox: bbox.map(Number) } } }],
          doubts: [],
          ...(defs.about ? { supersedes: defs.about } : {}),
        });
      }
      const bounds = (call.input.bounds as number[]) ?? [];
      if (bounds.length !== 4) return { text: 'bounds 要 4 个数：[minX, minY, maxX, maxY]（km）。', refs: [], ok: false };
      // 模型有时把层名（land/water…）当 assetId 传：按名字找本档案最新生成的那层
      const layerId = async (layer: string) => {
        const raw = call.input[layer]; if (!raw) return null;
        const v = String(raw);
        if (/^[0-9a-f-]{36}$/i.test(v)) return v;
        const hit = (await client.query<{ id: string }>(
          "select id from creative_asset where account_id=$1 and dossier_id=$2 and format='geojson' and name like $3 order by created_at desc limit 1",
          [account, dossier, `% · ${layer}`],
        )).rows[0];
        return hit?.id ?? null;
      };
      const resolved = { land: await layerId('land'), water: await layerId('water'), relief: await layerId('relief'), labels: await layerId('labels'), roads: await layerId('roads') };
      const basemap = {
        kind: 'fictional' as const,
        source: (call.input.source === 'found' ? 'found' : 'generated') as 'found' | 'generated',
        name: String(call.input.name ?? '原创地图'),
        bounds: bounds as [number, number, number, number],
        scaleKnown: call.input.scaleKnown !== false,
        layers: {
          ...resolved,
          image: call.input.image ? String(call.input.image) : null,
        },
        credit:
          call.input.creditTitle || call.input.creditUrl
            ? {
                title: String(call.input.creditTitle ?? '来源不详'),
                url: call.input.creditUrl ? String(call.input.creditUrl) : null,
                license: call.input.creditLicense ? String(call.input.creditLicense) : null,
                note: call.input.creditNote ? String(call.input.creditNote) : null,
              }
            : null,
      };
      const ops: unknown[] = [{ op: 'world.set', patch: { basemap } }];
      for (const place of (call.input.places as Record<string, unknown>[]) ?? []) {
        const name = String(place.name ?? '地点');
        const geo = { type: 'Point', coordinates: [Number(place.x ?? 0), Number(place.y ?? 0)] };
        // 已有同名地点：换底图时只把它挪到新图上的坐标，不重复建
        const existing = world.entities.find((item) => item.kind === 'place' && (item.name === name || (item.aliases ?? []).includes(name)));
        if (existing?.place) {
          ops.push({ op: 'entity.update', id: existing.id, patch: { place: { ...existing.place, geo, geoCertainty: 'exact' } } });
          continue;
        }
        ops.push({
          op: 'entity.add',
          entity: {
            kind: 'place',
            name: String(place.name ?? '地点'),
            aliases: [],
            place: {
              level: String(place.kind ?? 'city') === 'region' ? 'region' : 'city',
              parentId: null,
              geo: { type: 'Point', coordinates: [Number(place.x ?? 0), Number(place.y ?? 0)] },
              geoCertainty: 'exact',
              connects: [],
            },
          },
        });
      }
      const proposed = await createProposal(defs, world, {
        kind: 'basemap',
        title: `底图：${basemap.name}`,
        summary: '看板上预览，接受后换底图',
        ops,
        doubts: [],
        ...(defs.about ? { supersedes: defs.about } : {}),
      });
      return proposed;
    }
    case 'download_video': {
      const downloadDeps = download;
      if (!downloadDeps) return { text: '这台机器没配 yt-dlp，下载不了。', refs: [], ok: false };
      try {
        const mode = role === 'director' ? ('creative_director' as const) : role === 'advisor' ? ('creative_advisor' as const) : ('creative_writer' as const);
        const file = await downloadVideo(downloadDeps, {
          url: String(call.input.url ?? ''),
          ...(call.input.from ? { from: String(call.input.from) } : {}),
          ...(call.input.to ? { to: String(call.input.to) } : {}),
          ...(call.input.note ? { note: String(call.input.note) } : {}),
          background: {
            origin: { account, dossier, runId: defs.runId },
            onFocus: (info: { step: string; done: number; total: number; detail: string }) => {
              if (!defs.db) return;
              void pushFocus(defs.db, account, dossier, {
                runId: defs.runId,
                mode,
                step: info.step.slice(0, 20),
                refs: [],
                progress: { done: info.done, total: info.total },
                detail: info.detail.slice(0, 200),
              }).catch(() => undefined);
            },
            onRef: (event) => {
              // 后台拆解可能跑在工具事务之后：必须用新连接写，不能用工具调用里的 client
              if (!defs.db) return;
              void defs.db
                .withAccount(account, (c) => appendEvents(c, { account, dossier }, [{ type: 'creative.ref', data: event }]))
                .catch((error) => console.error(JSON.stringify({ code: 'REF_EVENT_FAILED', message: String((error as Error)?.message ?? error).slice(0, 120) })));
            },
            ...(defs.db
              ? { onUsage: (usage: { inputTokens: number | null; outputTokens: number | null }) => recordBreakdownUsage(defs.db!, account, dossier, defs.runId, usage) }
              : {}),
          },
          // 下载/拆解一开始就推进度，别让作者看着像卡死
          onProgress: (info) => {
            // 进度必须立刻可见：单开连接提交，不能等外层事务
            if (!defs.db) return;
            void pushFocus(defs.db, account, dossier, {
              runId: defs.runId,
              mode,
              step: info.step.slice(0, 20),
              refs: [],
              ...(info.done !== undefined && info.total !== undefined ? { progress: { done: info.done, total: info.total } } : {}),
              ...(info.detail ? { detail: info.detail.slice(0, 200) } : {}),
            }).catch(() => undefined);
          },
        });
        if (defs.db && file.usage && (file.usage.inputTokens || file.usage.outputTokens))
          await recordBreakdownUsage(defs.db, account, dossier, defs.runId, file.usage);
        // 41 修复：下载的视频也要进素材库（视频/参考）。
        if (file.path) {
          try {
            const bytes = await readFile(file.path);
            const saved = await saveCreativeImage(client, {
              account,
              dossier,
              bytes: new Uint8Array(bytes),
              mime: file.path.endsWith('.webm') ? 'video/webm' : 'video/mp4',
              width: null,
              height: null,
            });
            const assetId = await upsertAsset(client, {
              account,
              dossier,
              legacyRef: `download:${file.name}`,
              folder: '视频/参考',
              name: String(call.input.note ?? file.name),
              kind: 'video',
              source: 'found',
            });
            await addAssetFileVersion(client, { account, dossier, assetId, fileId: saved.fileId, mime: file.path.endsWith('.webm') ? 'video/webm' : 'video/mp4', actor: 'advisor' });
          } catch {
            // 下载成功但登记失败：不挡这一轮
          }
        }
        return { text: downloadReplyOf(file), refs: [] };
      } catch (error) {
        if (error instanceof LoginRequiredError)
          return {
            text: `${error.site} 要登录：点页面上的「打开素材浏览器」，扫码或输密码登录后再让我下（登录状态只留在本机给下载器读）。`,
            refs: [],
            ok: false,
            step: `${error.site} 要登录，先打开素材浏览器`,
          };
        return { text: `下载没成：${(error as Error).message.slice(0, 160)}`, refs: [], ok: false };
      }
    }
    case 'save_world': {
      if (role !== 'advisor' && role !== 'companion')
        return { ok: false, text: '只有设定顾问和解语花能直接记入世界观。', refs: [], step: '未执行' };
      try {
        const companion = role === 'companion';
        const turnUndoToken = companion ? companionTurnToken(defs.runId, defs.turn) : undefined;
        const idempotencyKey = defs.turn !== undefined
          ? companion
            ? `save:${defs.runId}:${defs.turn}:${createHash('sha256').update(JSON.stringify(call.input ?? {})).digest('hex').slice(0, 12)}`
            : `save:${defs.runId}:${defs.turn}`
          : undefined;
        const result = await saveWorld(client, account, dossier, call.input as SaveWorldInput, {
          baseRevision: defs.baseRevision ?? worldState.revision,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(turnUndoToken ? { undoToken: turnUndoToken } : {}),
          runId: defs.runId,
          ...(defs.turn !== undefined ? { turn: defs.turn } : {}),
        });
        const warnLine = result.warnings.length ? `\n注意：${result.warnings.join('；')}` : '';
        if (!result.changed || !result.undoToken) {
          return {
            ok: true,
            text: `没有需要记入的新差异（世界观版本仍为 ${result.revision}）。${warnLine}`,
            refs: [],
            step: '无新改动',
          };
        }
        const worldSave: WorldSaveReceipt = {
          summary: result.summary,
          revision: result.revision,
          undoToken: result.undoToken,
          ...(result.opIds.length ? { opIds: result.opIds } : {}),
        };
        return {
          ok: true,
          text: `已直接记入世界观（版本 ${result.revision}）：${result.summary}。作者可随时一键撤销，回复里无需复述明细。${warnLine}`,
          refs: [],
          step: `记入：${clip(result.summary, 40)}`,
          worldSave,
        };
      } catch (error) {
        const message = error instanceof ApiFailure ? error.message : String((error as Error)?.message ?? error);
        return {
          ok: false,
          text: `本次未能记入世界观（已整批回滚，什么都没写）：${message}`,
          refs: [],
          step: '未记入',
        };
      }
    }
    case 'save_novel': {
      if (role !== 'companion') return { ok: false, text: '只有解语花能把正文直接写进作品。', refs: [], step: '未执行' };
      try {
        const result = await saveNovel(client, account, dossier, call.input as SaveNovelInput, {
          runId: defs.runId,
          ...(defs.turn !== undefined ? { turn: defs.turn } : {}),
          ...(defs.baseRevision !== undefined ? { baseRevision: defs.baseRevision } : {}),
          context: {
            workId: context.workId,
            sceneId: context.sceneId,
            placeId: context.placeId ?? null,
            face: context.face ?? null,
            shotId: context.shotId ?? null,
            entityId: context.entityId ?? null,
            assetId: context.assetId ?? null,
            autonomyMode: context.autonomyMode ?? null,
          },
          undoToken: companionTurnToken(defs.runId, defs.turn),
        });
        return { ok: true, text: result.text, refs: result.refs, step: result.step, worldSave: result.receipt };
      } catch (error) {
        const message = error instanceof ApiFailure ? error.message : String((error as Error)?.message ?? error);
        return { ok: false, text: `这次正文没有写进去（整批回滚）：${message}`, refs: [], step: '未写入' };
      }
    }
    case 'save_stage': {
      if (role !== 'companion') return { ok: false, text: '只有解语花能直接摆白模和镜头。', refs: [], step: '未执行' };
      try {
        const result = await saveStage(client, account, dossier, call.input as SaveStageInput, {
          runId: defs.runId,
          ...(defs.turn !== undefined ? { turn: defs.turn } : {}),
          ...(defs.baseRevision !== undefined ? { baseRevision: defs.baseRevision } : {}),
          context: {
            workId: context.workId,
            sceneId: context.sceneId,
            placeId: context.placeId ?? null,
            face: context.face ?? null,
            shotId: context.shotId ?? null,
            entityId: context.entityId ?? null,
            assetId: context.assetId ?? null,
            autonomyMode: context.autonomyMode ?? null,
          },
          undoToken: companionTurnToken(defs.runId, defs.turn),
        });
        return { ok: true, text: result.text, refs: result.refs, step: result.step, worldSave: result.receipt };
      } catch (error) {
        const message = error instanceof ApiFailure ? error.message : String((error as Error)?.message ?? error);
        return { ok: false, text: `这次白模/镜头没有落盘（整批回滚）：${message}`, refs: [], step: '未落盘' };
      }
    }
    case 'focus_canvas': {
      const face = String(call.input.face ?? '').trim() as CreativeFace;
      if (!['world', 'novel', 'video', 'vault'].includes(face))
        return { ok: false, text: 'face 只能是 world、novel、video 或 vault。', refs: [], step: '画布无效' };
      const pick = (value: unknown): string | null | undefined =>
        value === undefined ? undefined : value === null ? null : String(value);
      const focus: CanvasFocus = {
        face,
        ...(pick(call.input.entityId) !== undefined ? { entityId: pick(call.input.entityId) } : {}),
        ...(pick(call.input.workId) !== undefined ? { workId: pick(call.input.workId) } : {}),
        ...(pick(call.input.sceneId) !== undefined ? { sceneId: pick(call.input.sceneId) } : {}),
        ...(pick(call.input.placeId) !== undefined ? { placeId: pick(call.input.placeId) } : {}),
        ...(pick(call.input.shotId) !== undefined ? { shotId: pick(call.input.shotId) } : {}),
        ...(pick(call.input.assetId) !== undefined ? { assetId: pick(call.input.assetId) } : {}),
        ...(typeof call.input.reason === 'string' && call.input.reason.trim()
          ? { reason: clip(call.input.reason.trim(), 120) }
          : {}),
      };
      const event: CreativeCanvasEvent = { runId: defs.runId, ...focus };
      await appendEvents(client, { account, dossier }, [{ type: 'creative.canvas', data: event }]);
      const faceLabel = ({ world: '世界', novel: '正文', video: '分镜', vault: '素材' } as const)[face];
      const target =
        focus.sceneId
          ? '，已经聚焦到这一场'
          : focus.shotId
            ? '，已经聚焦到这一镜'
            : focus.entityId || focus.placeId
              ? '，已经聚焦到这个对象'
              : focus.assetId
                ? '，已经聚焦到这份素材'
                : '';
      const refs: BoardRef[] = [];
      if (focus.workId && focus.sceneId) refs.push({ kind: 'scene', workId: focus.workId, sceneId: focus.sceneId });
      else if (focus.entityId || focus.placeId) refs.push({ kind: 'entity', id: (focus.entityId ?? focus.placeId)! });
      return {
        ok: true,
        text: `已把左侧画布切到「${faceLabel}」${target}${focus.reason ? `（${focus.reason}）` : ''}。`,
        refs,
        step: `切画布：${faceLabel}`,
      };
    }
    case 'vault_browse':
    case 'vault_import_model':
    case 'vault_pull_video':
    case 'vault_quote_and_bind':
    case 'kimodo_synthesize':
    case 'blender_build_scene':
    case 'blender_rescale_scene':
    case 'blender_render_preview':
    case 'scout_real_location':
    case 'swarm_custom_research':
    case 'inspect_place_refs':
    case 'read_stage_space':
    case 'retarget_reference_shot':
    case 'preview_shot_frames':
    case 'record_scene_previews':
    case 'cut_scene':
    case 'vault_decompose_video':
    case 'generate_concept_preview':
    case 'generate_portrait':
    case 'vault_turnaround':
    case 'generate_take': {
      if (role !== 'companion')
        return { ok: false, text: '只有解语花能直接操作 04 公共素材与出图/出片。', refs: [], step: '未执行' };
      if (!vault)
        return {
          ok: false,
          text: '本机的 04 素材 / 出图 / 出片通道没接上，这一步目前做不了；可以照实告诉作者。',
          refs: [],
          step: '未接上',
        };
      const outcome = await runCompanionVaultTool(
        {
          client,
          ...(defs.db ? { db: defs.db } : {}),
          account,
          dossier,
          runId: defs.runId,
          context,
          vault,
        },
        call,
      );
      return outcome;
    }
    case 'suggest_next_step': {
      const targetFace = String(call.input.targetFace ?? '').trim();
      const label = clip(String(call.input.label ?? '').trim(), 60);
      const plan = clip(String(call.input.plan ?? '').trim(), 1200);
      const autoRun = typeof call.input.autoRun === 'boolean' ? call.input.autoRun : undefined;
      if (!['world', 'novel', 'video'].includes(targetFace)) {
        return { ok: false, text: 'targetFace 只能是 world、novel 或 video。', refs: [], step: '跳转卡无效' };
      }
      if (!label || !plan) {
        return { ok: false, text: '跳转卡需要非空的 label 和 plan。', refs: [], step: '跳转卡无效' };
      }
      const nextStep: NextStepAction = {
        targetFace: targetFace as 'world' | 'novel' | 'video',
        label,
        plan,
        ...(autoRun !== undefined ? { autoRun } : {}),
      };
      return {
        ok: true,
        text: `已生成跳转卡「${label}」（目标面：${targetFace}），作者点开即可带着计划继续。`,
        refs: [],
        step: `下一步：${label}`,
        nextStep,
      };
    }
    default:
      return { text: '没有这个工具。', refs: [] };
  }
}

/** 交一条设定提议：写进待确认，并先算「这条提议自己带出来的冲突」。 */
async function createProposal(
  defs: RunToolContext,
  world: CreativeDocument,
  input: {
    kind: Proposal['kind'];
    title: string;
    summary: string;
    ops: unknown[];
    doubts: string[];
    supersedes?: string;
  },
): Promise<{ text: string; refs: BoardRef[]; step?: string; ok?: boolean; image?: { mime: string; base64: string } }> {
  const { client, account, dossier } = defs;
  const state = await loadWorld(client, account, dossier, { lock: true });
  // 时间先用同一个解析器过一遍：认不出就不进待确认，把原因回给模型当场改
  const context = timeContext(state.document);
  for (const op of input.ops as { op?: string; event?: { title?: string; start?: { input?: string }; end?: { input?: string } } }[]) {
    if (op.op !== 'event.add' || !op.event) continue;
    for (const [field, time] of [
      ['开始', op.event.start?.input],
      ['结束', op.event.end?.input],
    ] as const) {
      if (!time) continue;
      const parsed = parseStoryTime(time, context);
      if (!parsed.ok)
        return {
          ok: false,
          step: `提议没交成：「${time}」认不出`,
          text: `这条提议没交成：「${op.event.title ?? '事件'}」的${field}时间「${time}」认不出。可以写 1684-05-03 11:00（T 分隔也行）、1684-05-03 午时、第 3 日 08:00，或相对参照「出城后三天」。改好再交一次。`,
          refs: [],
        };
    }
  }
  const proposal: Proposal = {
    id: randomUUID(),
    kind: input.kind,
    title: input.title,
    summary: input.summary,
    ops: input.ops as unknown as Proposal['ops'],
    origin: { basis: 'inferred', by: 'advisor' },
    runId: defs.runId,
    ...(input.supersedes ? { supersedes: input.supersedes } : {}),
    doubts: input.doubts,
    dependsOn: [],
    conflicts: [],
    status: 'pending',
  };
  // 改版：旧版作废，原因「被新版替代」（契约 §11.2）
  const superseded = input.supersedes
    ? state.document.proposals.find((item) => item.id === input.supersedes)
    : undefined;
  const proposals = state.document.proposals.map((item) =>
    superseded && item.id === superseded.id && (item.status === 'pending' || item.status === 'deferred')
      ? {
          ...item,
          status: 'rejected' as const,
          resolution: { decision: 'rejected' as const, reason: '被新版替代', at: new Date().toISOString(), by: 'agent' as const },
        }
      : item,
  );
  const next: CreativeDocument = { ...state.document, proposals: [...proposals, proposal] };
  await client.query(
    'update creative_world set revision=$3, document=$4::jsonb, updated_at=now() where account_id=$1 and dossier_id=$2',
    [account, dossier, state.revision + 1, JSON.stringify(next)],
  );
  await appendEvents(client, { account, dossier }, [
    { type: 'creative.proposal', data: proposal },
    { type: 'creative.op', data: { revision: state.revision + 1, applied: [] } },
  ]);
  defs.proposals.push(proposal.id);
  // 看板先描一下这条提议动到的现有条目（新条目还没有真 id，等预览画虚影）
  const refs: BoardRef[] = [];
  const seen = new Set<string>();
  const byName = (name?: string | null): string =>
    name ? String(state.document.entities.find((item) => item.name === name || (item.aliases ?? []).includes(name))?.id ?? '') : '';
  const addRef = (kind: BoardRef['kind'], id: string) => {
    if (!id || id.startsWith('pv:') || seen.has(`${kind}:${id}`)) return;
    seen.add(`${kind}:${id}`);
    refs.push({ kind, id } as BoardRef);
  };
  for (const op of proposal.ops as unknown as Record<string, unknown>[]) {
    const opKind = String(op.op ?? '');
    if (opKind === 'entity.add') {
      const entity = op.entity as { place?: { parentId?: string | null } } | undefined;
      if (entity?.place?.parentId) addRef('entity', entity.place.parentId);
      continue;
    }
    if (opKind.startsWith('entity.')) addRef('entity', String(op.id ?? ''));
    else if (opKind.startsWith('event.')) addRef('event', String(op.id ?? ''));
    else if (opKind.startsWith('relation.')) addRef('relation', String(op.id ?? ''));
    else if (opKind.startsWith('rule.')) addRef('rule', String((op.rule as { id?: string } | undefined)?.id ?? op.id ?? ''));
    if (opKind === 'event.add' || opKind === 'event.update') {
      const event = (op.event ?? op.patch ?? {}) as {
        participants?: { entityId?: string; entityName?: string }[];
        placeId?: string | null;
        placeName?: string | null;
      };
      const placeId = event.placeId || byName(event.placeName);
      if (placeId) addRef('entity', placeId);
      for (const participant of event.participants ?? []) addRef('entity', participant.entityId || byName(participant.entityName));
    }
  }
  // 回复里的数量按实际提交的 ops 算，不按模型嘴上说的。
  const counts = { person: 0, place: 0, item: 0, org: 0, event: 0, other: 0 };
  for (const op of proposal.ops as unknown as { op?: string; entity?: { kind?: string } }[]) {
    if (op.op === 'entity.add') {
      const kind = op.entity?.kind;
      if (kind === 'person') counts.person += 1;
      else if (kind === 'place') counts.place += 1;
      else if (kind === 'item') counts.item += 1;
      else if (kind === 'org') counts.org += 1;
      else counts.other += 1;
    } else if (op.op === 'event.add') counts.event += 1;
    else counts.other += 1;
  }
  const actual = [
    counts.person ? `${counts.person} 个人物` : '',
    counts.place ? `${counts.place} 个地点` : '',
    counts.item ? `${counts.item} 个物件` : '',
    counts.org ? `${counts.org} 个组织` : '',
    counts.event ? `${counts.event} 个事件` : '',
  ].filter(Boolean).join('、') || '没有新增条目';
  return {
    ok: true,
    step: '交了提议，画在看板上',
    text: `已交一条设定提议（${proposal.id.slice(0, 8)}）：${proposal.title}。它进了待确认，作者接受才入账。${counts.person || counts.place || counts.item || counts.org || counts.event ? `实际包含：${actual}。` : ''}${superseded ? '上一版已经作废（被新版替代）。' : ''}`,
    refs,
  };
}

const pushFocus = async (
  db: import('../db/database').Database,
  account: string,
  dossier: string,
  data: import('@reinlab/contracts').BoardFocus,
): Promise<void> => {
  await db.withAccount(account, (client) => appendEvents(client, { account, dossier }, [{ type: 'creative.focus', data }]));
};

/** 交提议之后那条 focus 带 proposalId（其余工具不带）。 */
const defs_proposalId = (call: { name: string }, proposals: string[]): string | null =>
  call.name.startsWith('propose_') && proposals.length ? (proposals.at(-1) ?? null) : null;

/** 看板「正在看」的助手档位。 */
const focusModeOf = (role: CreativeRole) =>
  role === 'companion'
    ? ('creative_companion' as const)
    : role === 'director'
      ? ('creative_director' as const)
      : role === 'advisor'
        ? ('creative_advisor' as const)
        : ('creative_writer' as const);

/** 跑一轮：读历史 + 上下文 → 循环调用工具 → 落一条 assistant/message。 */
export async function runTurn(deps: SessionRunDeps, account: string, runId: string, query: string): Promise<void> {
  if (!deps.chat) throw new ApiFailure('ASSISTANT_UNAVAILABLE', 503, '本机没配置模型 key，助手开不了。');
  const meta = await deps.db.withAccount(account, async (client) => {
    const row = (
      await client.query<{ dossier_id: string; input: Record<string, string> }>(
        'select dossier_id, input from run where account_id=$1 and id=$2',
        [account, runId],
      )
    ).rows[0];
    if (!row) throw new ApiFailure('RUN_NOT_FOUND', 404, '运行不存在。');
    await client.query("update run set state='running' where account_id=$1 and id=$2", [account, runId]);
    return row;
  });
  const dossier = meta.dossier_id;
  const role: CreativeRole =
    meta.input.role === 'companion' || meta.input.creativeMode === 'creative_companion'
      ? 'companion'
      : meta.input.role === 'writer' || meta.input.creativeMode === 'creative_writer'
        ? 'writer'
        : meta.input.role === 'director' || meta.input.creativeMode === 'creative_director'
          ? 'director'
          : 'advisor';
  const context: SessionContext = {
    dossierId: dossier,
    workId: meta.input.workId ? String(meta.input.workId) : null,
    sceneId: meta.input.sceneId ? String(meta.input.sceneId) : null,
    ...(meta.input.placeId ? { placeId: String(meta.input.placeId) } : {}),
    ...(typeof meta.input.face === 'string' ? { face: meta.input.face as CreativeFace } : {}),
    ...(meta.input.shotId ? { shotId: String(meta.input.shotId) } : {}),
    ...(meta.input.entityId ? { entityId: String(meta.input.entityId) } : {}),
    ...(meta.input.assetId ? { assetId: String(meta.input.assetId) } : {}),
    autonomyMode: meta.input.autonomyMode === 'auto' ? 'auto' : 'ask',
  };
  const aboutRaw = meta.input.about;
  const about = typeof aboutRaw === 'string' && aboutRaw ? aboutRaw : undefined;
  const say = async (
    who: 'user' | 'assistant',
    text: string,
    key: string,
    extra?: { worldSave?: WorldSaveReceipt; nextStep?: NextStepAction },
  ) => {
    await deps.db.withAccount(account, (client) =>
      appendEvent(client, account, {
        dossierId: dossier,
        runId,
        roleId: 'bench-assist',
        kind: 'message',
        action: `${who}/message`,
        risk: 'read',
        payload: {
          message: { id: `${runId}:${key}`, role: who, content: [{ type: 'text', text }] },
          ...(extra?.worldSave ? { worldSave: extra.worldSave } : {}),
          ...(extra?.nextStep ? { nextStep: extra.nextStep } : {}),
        },
        dedupeKey: `creative-run:${runId}:${key}`,
      }),
    );
  };
  const turnNo = Number((meta.input as { turn?: number }).turn ?? 0);
  const keyBase = `turn-${(meta.input as { turn?: number }).turn ?? Date.now()}`;
  const turnSaveKey = role === 'companion' ? companionTurnToken(runId, turnNo) : `save:${runId}:${turnNo}`;
  // 过程实时写进运行事件流：中间说的话、每次调用工具、工具结果（作者在对话里能看到它到底做了什么）
  const trace = async (kind: 'message' | 'tool', action: string, payload: Record<string, unknown>, key: string) => {
    await deps.db
      .withAccount(account, (client) =>
        appendEvent(client, account, { dossierId: dossier, runId, roleId: 'bench-assist', kind, action, risk: 'read', payload: payload as never, dedupeKey: `creative-run:${runId}:${keyBase}-${key}` }),
      )
      .catch(() => undefined);
  };
  await say('user', query, `${keyBase}-user`);

  const tools =
    role === 'companion'
      ? TOOLS_COMPANION
      : role === 'advisor'
        ? TOOLS_ADVISOR
        : role === 'director'
          ? TOOLS_DIRECTOR
          : TOOLS_WRITER;
  try {
    const history = await deps.db.withAccount(account, (client) => readHistory(client, account, runId));
    const worldState = await deps.db.withAccount(account, (client) => loadWorld(client, account, dossier));
    const world = context.workId
      ? (await deps.db.withAccount(account, (client) => effectiveWorldOf(client, account, dossier, context.workId!))).document
      : worldState.document;
    const legs = await deps.db.withAccount(account, (client) => buildLegs(client, { account, dossier, document: world }));
    const check = runCheck({ document: world, legs, revision: worldState.revision, now: new Date().toISOString() });
    const contextBlock = [
      `当前档案：${dossier}${context.workId ? `｜作品：${context.workId}${context.sceneId ? `｜场景：${context.sceneId}` : ''}` : ''}`,
      ...(role === 'companion'
        ? [
            `作者左侧画布：${({ world: '世界', novel: '正文', video: '分镜', vault: '素材' } as const)[context.face ?? 'world']}${
              context.workId ? `｜作品 ${context.workId}` : ''
            }${context.sceneId ? `｜场 ${context.sceneId}` : ''}${context.placeId ? `｜地点 ${context.placeId}` : ''}${
              context.shotId ? `｜镜头 ${context.shotId}` : ''
            }${context.entityId ? `｜对象 ${context.entityId}` : ''}${context.assetId ? `｜素材 ${context.assetId}` : ''}；自主动作档：${context.autonomyMode ?? 'ask'}。落盘时默认就对着它动手。`,
            '作者要的是成果，不是提议：世界观用 save_world、正文用 save_novel、白模和镜头用 save_stage 直接落盘，落完立刻 focus_canvas 把左侧画布带过去。',
          ]
        : []),
      context.workId ? '（这部作品用的是它自己实际用的设定，不是世界观草稿）' : '（当前是世界观草稿）',
      `最近检查：确定冲突 ${check.conflicts.filter((item) => item.severity === 'hard').length} 条，疑似 ${check.conflicts.filter((item) => item.severity === 'suspect').length} 条，未覆盖 ${check.uncovered.length} 条。`,
      (() => {
        // 对话历史只有文字，模型看不到自己上一轮交过什么：把待确认列出来，免得它说「没提交」或重复交
        const pending = (worldState.document.proposals ?? []).filter((item) => (item as { status?: string }).status === 'pending');
        return pending.length
          ? `待确认里现在有 ${pending.length} 条提议（作者还没处理）：${pending.slice(-8).map((item) => `${item.id.slice(0, 8)}「${item.title}」`).join('；')}。说到提交状态以这里为准。`
          : '待确认里现在没有提议。';
      })(),
      about ? `作者在看板上要改的是这条提议：${about}（交新版时会被它替代）。` : '',
      '要读设定/正文/检查/版本差异用工具；交提议用 propose 工具。回复用 Markdown，简洁。',
      '提议的明细作者会在看板上看到，回复里不复述明细，只说一两句要点和拿不准的地方。',
      '白模和镜头可以在同一轮一起交，不要等作者确认白模再交镜头。',
      '你能看作者的看板：作者说到图、地图、页面上的东西，或问你能不能看到，先调 look 看，再对照设定回答。有没有某个工具以本轮给你的工具列表为准；之前对话里说过「看不到」「没有这个工具」是当时工具没接上，现在已经能用，不要沿用。',
      '要视频素材时用 download_video 下载，不要用别的方式。',
      '要换底图：现实地方交 kind:real + bbox。虚构世界（已有作品里的）先 web_search / web_fetch 查主要地点的相对方位和距离，再用 generate_map 按这些位置画（cities 带 at 坐标），credit 写参考了哪里、版权归原作；查不到的部分自己编，并在回复里说哪些是编的。原创世界就和作者聊清再 generate_map。',
      '下载或拆解失败时先停下来问作者，不要自己按正文往下交白模和镜头表。',
      '白模只给尺寸和关系，坐标由服务端求解器算，不要自己写坐标。',
      `家具的 label 用库里的名字（${FURNITURE_NAMES.map((item) => item.name).join('、')}），尺寸用真实尺寸；可套场景模板：${TEMPLATES.map((item) => item.name).join('、')}。`,
    ].join('\n');
    const messages: ChatMessage[] = [...history];
    // 作者提到看板/图/页面时，服务端先截一张给模型：长对话里模型说过「看不到」会一直沿用，不能只靠它自己调 look
    if (deps.vision && tools.some((tool) => tool.name === 'look') && /看到|看看|看一下|看下|看板|页面|屏幕|截图|这张图|地图|图上|底图/.test(query)) {
      const seen = await deps.db
        .withAccount(account, (client) =>
          runTool({ client, account, dossier, context, role, runId, vision: deps.vision ?? null, ...(deps.vault ? { vault: deps.vault } : {}), db: deps.db, proposals: [] }, { id: 'auto-look', name: 'look', input: { question: query } }),
        )
        .catch((error) => ({ text: `截图失败：${String((error as Error).message).slice(0, 160)}`, refs: [], ok: false }));
      const last = messages[messages.length - 1];
      if (last?.role === 'user')
        last.content += `\n\n（系统已截了作者此刻的看板，交给视觉模型读过，你就是看到了这张图，照它回答，不要说看不到：）\n${seen.text}`;
      if (seen.ok === false)
        await deps.db.withAccount(account, (client) => appendEvents(client, { account, dossier }, [{ type: 'creative.tool', data: { name: 'look', ok: false, text: seen.text.slice(0, 300) } }]));
    }
    const proposals: string[] = [];
    let finalText = '';
    let lastToolText = '';
    let nudged = false;
    let madeWhitebox = false;
    let madeShots = false;
    let blockedByShots: string | null = null;
    let turnWorldSave: WorldSaveReceipt | undefined;
    let turnNextStep: NextStepAction | undefined;
    let baseRevision = worldState.revision;
    for (let step = 0; step < 6; step += 1) {
      const turn = await callChat(deps.chat, {
        system: `${ROLE_PROMPT[role]}\n\n${contextBlock}`,
        messages,
        tools,
      });
      await recordUsage(deps.db, account, dossier, runId, deps.chat, turn.usage);
      if (turn.toolCalls.length) {
        messages.push({ role: 'assistant', content: turn.text || '（调用工具）' });
        if (turn.text.trim()) await trace('message', 'assistant/progress', { text: turn.text.trim() }, `s${step}-say`);
        const results: string[] = [];
        for (const [index, call] of turn.toolCalls.entries()) {
          await trace('tool', 'tool/call', { name: call.name, label: TOOL_LABEL[call.name] ?? call.name, input: JSON.stringify(call.input).slice(0, 400) }, `s${step}-c${index}-call`);
          const outcome = await deps.db.withAccount(account, (client) =>
            runTool(
              {
                client,
                account,
                dossier,
                context,
                role,
                runId,
                turn: turnNo,
                baseRevision,
                ...(about ? { about } : {}),
                ...(deps.download ? { download: deps.download } : {}),
                ...(deps.web ? { web: deps.web } : {}),
                ...(deps.vision ? { vision: deps.vision } : {}),
                ...(deps.vault ? { vault: deps.vault } : {}),
                db: deps.db,
                proposals,
              },
              call,
            ),
          );
          if (outcome.worldSave) {
            turnWorldSave = mergeWorldSave(turnWorldSave, outcome.worldSave);
            if (typeof outcome.worldSave.revision === 'number' && outcome.worldSave.revision > baseRevision)
              baseRevision = outcome.worldSave.revision;
          }
          if (outcome.nextStep && !turnNextStep) turnNextStep = outcome.nextStep;
          // 看板「正在看」：每次读工具推一条，refs 是这次读到的东西，step 服务端写（契约 §11.4）
          const focus = focusStep(call.name, call.input);
          // 交提议失败时 step 写真实原因（不能一律写「交了提议」）
          await pushFocus(deps.db, account, dossier, {
            runId,
            mode: focusModeOf(role),
            step: outcome.step ?? focus.step,
            refs: outcome.refs.length ? outcome.refs : focus.refs,
            proposalId: outcome.ok === false ? null : defs_proposalId(call, proposals),
            done: false,
          });
          await trace('tool', 'tool/result', { name: call.name, ok: outcome.ok !== false, text: outcome.text.slice(0, 600) }, `s${step}-c${index}-result`);
          lastToolText = outcome.text;
          // 交提议失败要留一条可查的记录：作者说「没看到你说的提交」时能对上
          if (outcome.ok === false) {
            await deps.db
              .withAccount(account, (client) =>
                appendEvents(client, { account, dossier }, [{ type: 'creative.tool', data: { name: call.name, ok: false, text: outcome.text.slice(0, 300) } }]),
              )
              .catch(() => undefined);
          }
          if (call.name === 'propose_whitebox' && outcome.ok !== false) madeWhitebox = true;
          if (call.name === 'propose_shots' && outcome.ok !== false) madeShots = true;
          // 镜头因为「房间没几何」等硬阻塞被退回：直接把原因发给作者、结束这一轮（不许再交白模绕圈）。
          // 坐标越界不是死局：把具体错误放进工具结果，让导演在同一轮里改完重交。
          if (call.name === 'propose_shots' && outcome.ok === false && outcome.step !== ROOM_COORD_STEP) {
            blockedByShots = outcome.text;
            break;
          }
          results.push(`【${call.name}】\n${outcome.text}`);
        }
        if (blockedByShots) {
          finalText = blockedByShots;
          break;
        }
        messages.push({ role: 'user', content: results.join('\n\n') });
        finalText = turn.text;
        continue;
      }
      // 导演：交了白模却没交镜头 → 提醒一次，把镜头表也交上（验收要求同一轮交完）
      if (
        role === 'director' &&
        context.sceneId &&
        !nudged &&
        madeWhitebox &&
        !madeShots
      ) {
        nudged = true;
        messages.push({ role: 'user', content: '白模提议已经交上了。现在把这一场的镜头表也用 propose_shots 交上（每镜 4–10 秒、至少一个人物），不要等作者确认白模。' });
        madeWhitebox = false;
        continue;
      }
      // 46：顾问声称已记入或已交，但本轮既没 save_world 也没交提议：只提醒一次，允许纯对话正常结束
      if (role === 'advisor' && !nudged && !turnWorldSave && proposals.length === 0 && /已记入|已提交|已交|交上/.test(turn.text)) {
        nudged = true;
        messages.push({ role: 'assistant', content: turn.text });
        messages.push({ role: 'user', content: '系统检查：这一轮你没有调用 save_world，世界观里没有新增或改动。作者已定下的内容请直接调一次 save_world 记入；若只是讨论不落盘，请如实回复即可。' });
        continue;
      }
      finalText = turn.text;
      break;
    }
    // 模型没给正文（比如最后只调了工具就停）：把工具的结果/拒绝原因当回复，别让作者看到空白
    // 「（调用工具）」这类占位字也算空：把最后一次工具的结果/退回原因当回复
    if (/^[（(]\s*调用工具\s*[)）]$/.test(finalText.trim())) finalText = '';
    if (!finalText.trim() && lastToolText.trim()) finalText = lastToolText.trim();
    if (!finalText.trim()) finalText = '这一步没有写出回复。';
    if (!turnWorldSave) {
      turnWorldSave = (await deps.db.withAccount(account, (client) => findTurnWorldSave(client, account, dossier, turnSaveKey)).catch(() => null)) ?? undefined;
    }
    await say('assistant', finalText, `${keyBase}-assistant`, {
      ...(turnWorldSave ? { worldSave: turnWorldSave } : {}),
      ...(turnNextStep ? { nextStep: turnNextStep } : {}),
    });
    await pushFocus(deps.db, account, dossier, {
      runId,
      mode: focusModeOf(role),
      step: '完成',
      refs: [],
      done: true,
    });
    await deps.db.withAccount(account, async (client) => {
      await client.query("update run set state='completed', ended_at=now(), input=jsonb_set(input,'{turn}', to_jsonb(coalesce((input->>'turn')::int,0)+1)) where account_id=$1 and id=$2", [account, runId]);
    });
  } catch (error) {
    const message = error instanceof ApiFailure ? error.message : String((error as Error)?.message ?? error);
    const recoveredSave = await deps.db
      .withAccount(account, (client) => findTurnWorldSave(client, account, dossier, turnSaveKey))
      .catch(() => null);
    await deps.db
      .withAccount(account, async (client) => {
        await appendEvent(client, account, {
          dossierId: dossier,
          runId,
          roleId: 'bench-assist',
          kind: 'message',
          action: 'assistant/message',
          risk: 'read',
          payload: {
            message: { id: `${runId}:${keyBase}-error`, role: 'assistant', content: [{ type: 'text', text: `这一步没成：${clip(message, 300)}` }] },
            ...(recoveredSave ? { worldSave: recoveredSave } : {}),
          },
          dedupeKey: `creative-run:${runId}:${keyBase}-error`,
        });
        await client.query("update run set state='completed', ended_at=now() where account_id=$1 and id=$2", [account, runId]);
      })
      .catch(() => undefined);
    await pushFocus(deps.db, account, dossier, {
      runId,
      mode: focusModeOf(role),
      step: '完成',
      refs: [],
      done: true,
    }).catch(() => undefined);
  }
}

export { paragraphsOf, wordsOf };

/** DSH 迁移：三个角色的工具集、中文标签、超时与插件参数清单。 */
export const CREATIVE_ROLE_TOOLS = {
  advisor: TOOLS_ADVISOR,
  writer: TOOLS_WRITER,
  director: TOOLS_DIRECTOR,
  companion: TOOLS_COMPANION,
} as const;

export const CREATIVE_TOOL_LABEL = TOOL_LABEL;

export const CREATIVE_TOOL_TIMEOUTS: Record<string, number> = {
  look: 180_000,
  generate_map: 300_000,
  fetch_map_source: 300_000,
  download_video: 30_000,
  save_world: 90_000,
  save_novel: 90_000,
  save_stage: 90_000,
  focus_canvas: 30_000,
  suggest_next_step: 30_000,
  propose_setting: 90_000,
  propose_basemap: 90_000,
  propose_text_edit: 90_000,
  propose_whitebox: 90_000,
  propose_shots: 90_000,
  vault_browse: 60_000,
  vault_import_model: 300_000,
  vault_pull_video: 600_000,
  vault_quote_and_bind: 90_000,
  kimodo_synthesize: 600_000,
  blender_build_scene: 360_000,
  blender_rescale_scene: 240_000,
  blender_render_preview: 360_000,
  scout_real_location: 60_000,
  swarm_custom_research: 60_000,
  inspect_place_refs: 90_000,
  record_scene_previews: 360_000,
  cut_scene: 120_000,
  vault_decompose_video: 1_200_000,
  generate_concept_preview: 600_000,
  generate_portrait: 600_000,
  vault_turnaround: 300_000,
  generate_take: 1_200_000,
};

export type CreativeToolManifestEntry = {
  name: string;
  description: string;
  label: string;
  timeoutMs: number;
  /** 原样保留嵌套 schema（object 的 properties/required、array 的 items），只补一个 required 标记。 */
  parameters: Record<string, Record<string, unknown>>;
};

/** Anthropic JSON Schema → DSH 参数 DSL：嵌套 required 数组变成子项 required:true。 */
function toDshParam(field: Record<string, unknown>, required = false): Record<string, unknown> {
  const { properties, required: requiredList, items, additionalProperties, oneOf, minItems, maxItems, ...rest } = field;
  const rawType = Array.isArray(field.type) ? (field.type.find((item) => item !== 'null') ?? 'string') : field.type;
  const type = rawType ?? (oneOf ? undefined : 'string');
  const out: Record<string, unknown> = { ...rest, ...(type ? { type } : {}), ...(required ? { required: true } : {}) };
  if (oneOf && Array.isArray(oneOf)) {
    out.oneOf = oneOf.map((branch) => toDshParam(branch as Record<string, unknown>));
    return out;
  }
  if (type === 'object') {
    const requiredNames = new Set(Array.isArray(requiredList) ? (requiredList as string[]) : []);
    out.additionalProperties = additionalProperties === true;
    if (properties && typeof properties === 'object')
      out.properties = Object.fromEntries(
        Object.entries(properties as Record<string, Record<string, unknown>>).map(([key, value]) => [
          key,
          toDshParam(value, requiredNames.has(key)),
        ]),
      );
  }
  if (type === 'array' && items && typeof items === 'object') out.items = toDshParam(items as Record<string, unknown>);
  return out;
}

/** 把 Anthropic 风格的 input_schema 转成 DSH 插件的参数表（递归，保留对象/数组）。 */
export function creativeToolManifest(role: CreativeRole): CreativeToolManifestEntry[] {
  const tools = CREATIVE_ROLE_TOOLS[role] ?? TOOLS_ADVISOR;
  return tools.map((tool) => {
    const schema = tool.input_schema as { properties?: Record<string, Record<string, unknown>>; required?: string[] };
    const required = new Set(schema.required ?? []);
    const parameters: CreativeToolManifestEntry['parameters'] = {};
    for (const [name, field] of Object.entries(schema.properties ?? {})) {
      parameters[name] = toDshParam(field as Record<string, unknown>, required.has(name));
    }
    return {
      name: tool.name,
      description: tool.description,
      label: TOOL_LABEL[tool.name] ?? tool.name,
      timeoutMs: CREATIVE_TOOL_TIMEOUTS[tool.name] ?? 120_000,
      parameters,
    };
  });
}
