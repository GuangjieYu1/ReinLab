# PRD 49 · 课程台（CURR）四态教学引擎同台对比

- **分支**：`codex/curriculum-engines`（基于 `codex/curriculum-2` @ `8c3895c`）
- **目标**：在 `04 深度学习` 里保留现有 OpenMAIC（模式 0，对照组）不变，新增一套共享**真实材料锚点抽取层** + **CoMeT 确定性脚手架/BKT 底座** + **3 套原生教学引擎**，支持同一节课一键四态切换对比：
  - `openmaic`（`0 · OpenMAIC 原版`）：对照组，原封不动读取 `lesson.classroom`。
  - `microstep`（`1 · 微步闯关舱`）：去 PPT，5～6 张强类型微步卡 + POE 预测解锁实验 + CoMeT 4 级渐隐 + 费曼学徒通关门。
  - `livingbook`（`2 · 互动活书舱`）：DeepTutor/LearnLM 范式，可滚动受控核心正文 + 页码溯源角标 + 原位折叠提取 + 双栏原文对照 + 双人 30s 语音胶囊。
  - `gatedslide`（`3 · 锚点阻断 PPT`）：兼容 OpenMAIC 放映机，强制插入材料锚点页与苏格拉底阻断门（未过关锁下一页）。
- **硬约束**：全部在 ReinLab 控制面内轻量实现，不部署外部 DeepTutor / VideoRAG / tutor-mcp / 新版 OpenMAIC 进程；所有大模型调用走现有 `models.ts`（预算上限 + 用量记账）；**严禁伪造页码、定理原文、视频时间戳、代码片段或 URL**。

---

## 1. 数据结构扩展（`services/control/src/curriculum/types.ts`）

保持 `CURRICULUM_SCHEMA_VERSION = 1` 向后兼容，全部新增字段均为可选并在 `normalizeProject` / `normalizeNode` / `normalizeLesson` / `normalizeProfile` 中平滑缺省：

```ts
export const LESSON_ENGINES = ["microstep", "livingbook", "gatedslide"] as const;
export type LessonEngineId = (typeof LESSON_ENGINES)[number];
export type PedagogicalMode = "worked_first" | "productive_failure" | "express";

export interface TextbookAnchor {
  id: string;                 // 如 "tb-M07-01"
  materialId: string;         // 对应 project.materials[].id
  sourceTitle: string;
  url: string;
  pageRange: [number, number] | null; // 真实页码范围；本地文本无页码时为 null
  sectionTitle: string;
  verbatimExcerpt: string;    // 真实抽取的原文片段（<= 2200 字）
  symbolTable: Record<string, string>; // 关键符号定义，编译时必须沿用
}

export interface VideoAnchor {
  id: string;                 // 如 "yt-M09-01"
  materialId: string;
  sourceTitle: string;
  videoId: string;            // 11 位 YouTube ID
  url: string;
  startSec: number;
  endSec: number;             // endSec > startSec，建议 60~210 秒
  transcriptSnippet: string;  // 对应时间段的真实字幕（<= 1200 字）
  keyTakeaway: string;
}

export interface RepoAnchor {
  id: string;                 // 如 "gh-M13-01"
  materialId: string;
  repo: string;               // "owner/repo"
  url: string;
  filePath: string;
  lineRange: [number, number];
  verbatimCode: string;       // 100% 原始未修改代码（<= 2400 字）
  symbolNotes: string;
}

export interface MaterialAnchorPack {
  extractedAt: string;
  nodeId: string;
  textbookAnchors: TextbookAnchor[];
  videoAnchors: VideoAnchor[];
  repoAnchors: RepoAnchor[];
  warnings: string[];         // 抓取失败/跳过原因，如实展示不静默
}
```

挂载点：
- `CurriculumNode.anchors?: MaterialAnchorPack | null`（按单元缓存，同单元 12 节共享）。
- `NodeLesson.variants?: Partial<Record<LessonEngineId, LessonVariantRecord>>`（不碰 `lesson.classroom`）。
- `LearnerProfile` 新增可选字段：
  - `bktMastery?: Record<string, number>`（按 `nodeId` 或概念 key 记录 `[0.05, 0.99]` 掌握度，默认 `0.35`）。
  - `misconceptionTags?: string[]`（最多 16 条高频错因标签）。
  - `pedagogicalMode?: PedagogicalMode`（由当前单元掌握度推导）。

```ts
export interface CometState {
  level: 1 | 2 | 3 | 4;       // H1 元认知 -> H2 子目标 -> H3 骨架 -> H4 局部样例
  attempts: number;
  passed: boolean;
  takeUpCount: number;
  lastFeedback?: string;
  history: Array<{
    role: "user" | "assistant";
    text: string;
    level: 1 | 2 | 3 | 4;
    at: string;
  }>;
}

export interface LessonVariantRecord {
  engine: LessonEngineId;
  compiledAt: string;
  model: string;
  pedagogicalMode: PedagogicalMode;
  anchorIds: string[];        // 本变体实际引用的真实锚点 ID 列表
  payload: MicroStepLessonPayload | LivingBookLessonPayload | GatedSlideLessonPayload;
  interactionState: Record<string, CometState>; // key = stepId / blockId / gateId
  usage?: ModelUsage;
}
```

---

## 2. 共享材料锚点抽取层（`services/control/src/curriculum/anchors.ts`）

入口：`extractNodeAnchors(accountId, dossierId, nodeId, { force?: boolean })`

1. **缓存命中**：若 `!force && node.anchors` 且至少有 1 条锚点，直接返回缓存。
2. **候选材料**：取该单元 `node.boundMaterials` 对应的 `status === "kept"` 材料（若某模态未绑定则补充同项目 `kept` 材料中的同类项），按三模态分别限量抽取（最多 2 份教材、2 份视频、1 份仓库，单次总耗时受控在 ~25s 内）。
3. **三模态轻量真实抽取**：
   - **PDF / 教材**：
     - 若 `material.excerpt` 已存在（用户上传书摘），直接切分生成 `TextbookAnchor`（`pageRange: null`）。
     - 若为公网 PDF URL（`.pdf` 或响应 `Content-Type: application/pdf`）：先走 `assertPublicUrl` + `curl`（不经 shell，限 `<= 15MB`、超时 15s）下到临时文件 → `pdfinfo` 查总页数 → `pdftotext -f 1 -l 12` 提取前 12 页目录/前言；再基于单元 `title + objectives + materialScopes[matId]` 定位最相关的 1～2 个页码窗口（每次最多 6 页，如 `pdftotext -f p1 -l p2`）→ 截取真实原文片段（`verbatimExcerpt`）并抽简洁 `symbolTable`（仅 1 次轻量 JSON 模型调用或规则截取，**要求原文逐字保留**）。
   - **YouTube 视频 / 播放列表**：
     - 复用 `media.ts` 提取 `videoId`（若是 playlist URL，先用 `yt-dlp --flat-playlist --playlist-items 1-3 --dump-single-json` 取前 2 个真实视频 ID）。
     - 用 `yt-dlp --skip-download --write-auto-subs --write-subs --sub-langs "en.*,zh.*" --sub-format json3/vtt`（超时 15s，不经过 shell）抓取真实带时间戳字幕；解析 VTT/JSON3 成带 `[sec]` 段落，选出与本单元最贴合的 1～2 段 `60~210s` 连续片段，输出真实 `videoId / startSec / endSec / transcriptSnippet`。
   - **GitHub 仓库**：
     - 规范化 `github.com/<owner>/<repo>` / `api.github.com/repos/<owner>/<repo>`，走 `assertPublicUrl` + `curl` 调 GitHub Tree API（优先 `main`/`master`）或根内容接口，筛出与学科最相关的源码/教程/测试文件（`.py/.ts/.sage/.ipynb/.md`，单文件 `<= 120KB`），拉取 `raw.githubusercontent.com` 原文，截取关键连续代码段（`lineRange: [start, end]`，`verbatimCode` 100% 原始未改）。
4. **降级与真实性铁律**：
   - 任何单源下载/解析/超时失败都捕获进 `warnings`，绝不拖垮整体流程；
   - 严禁让模型凭空编造 `verbatimExcerpt`、`pageRange`、`videoId`、`startSec/endSec` 或 `verbatimCode`。

---

## 3. 共享认知脚手架与轻量 BKT（`services/control/src/curriculum/scaffolding.ts`）

### 3.1 CoMeT 四级确定性提示状态机（纯函数，易于 TDD）
- 4 级定义：
  - `1 (H1)`：元认知线索（只点方向或反问检查点，**严禁透露方法或结论**）
  - `2 (H2)`：子目标指向（拆出一个当前只需解决的小步骤，**严禁给最终答案**）
  - `3 (H3)`：结构框架 / 证明骨架 / 代码填空槽（给出骨架但关键一步留给学生）
  - `4 (H4)`：局部样例（Worked Partial Example，演示半步并让学生补完收尾）
- 状态转移 `nextCometState(prev, evalResult)`:
  - `evalResult = { passed: boolean; takeUp: boolean; errorTag?: string }`
  - 若 `passed === true`：`{ ...prev, passed: true, attempts: prev.attempts + 1 }`
  - 若 `passed === false && takeUp === true`：**渐隐回退** `level = 1`, `takeUpCount += 1`（学生已经接住关键思路，把主动权还回去）
  - 若 `passed === false && takeUp === false`：**按需升级** `level = Math.min(4, prev.level + 1) as 1|2|3|4`
- 防越级泄题守卫 `validateHintContract(level, feedback, expectedAnswer)`:
  - 当 `level <= 2` 且 `feedback` 包含完整标准答案的核心结论串或超长直给推导时，自动标记 `violated: true`，由调用方触发一次短重写或截断兜底为安全引导句。

### 3.2 轻量 BKT 掌握度更新与编译档位
- 标准 4 参数 BKT（默认 `pInit=0.35, pTransit=0.12, pSlip=0.10, pGuess=0.15`）：
  - `updateBkt(pPrior, correct, hintLevel)`:
    - 独立答对（`correct && hintLevel <= 1`）按标准正确贝叶斯更新 + 迁移；
    - 靠高提示答对（`correct && hintLevel >= 3`）仅给予折半后验更新（避免假掌握）；
    - 答错按错误贝叶斯更新 + 少量学习迁移。
  - 结果 clamp 在 `[0.05, 0.99]`，写回 `profile.bktMastery[nodeId]`。
- `selectPedagogicalMode(p)`:
  - `p <= 0.40` → `"worked_first"`（样例与视频切片先行，低坡度挖空）
  - `0.40 < p < 0.75` → `"productive_failure"`（问题先行 + CoMeT 渐隐，视频退为卡壳锦囊）
  - `p >= 0.75` → `"express"`（跳过铺垫，直奔反例构造 / 原码找错 / 费曼答辩）

---

## 4. 三套原生教学引擎 DSL（`services/control/src/curriculum/engines.ts`）

所有编译器入参：`{ project, node, lesson, anchors, pedagogicalMode }`，走 `models.ts` 单次结构化 JSON 调用（`json: true`），编译后做**锚点真实性校验**（剔除任何不在 `anchors` 中的伪造 `anchorIds`；缺失某模态时自动省略对应块/卡）。

### 4.1 引擎 1：`microstep`（微步闯关舱）
```ts
export type MicroStepCard =
  | {
      id: string;
      kind: "derivation_cloze";
      title: string;
      anchorIds: string[];
      sourceQuote: string;          // 引自 TextbookAnchor
      symbolTable: Record<string, string>;
      setupMd: string;              // 已知条件与推导前文（含 KaTeX）
      clozePrompt: string;          // 挖空的关键一步问题
      scaffoldingCards: string[];   // 3~4 张苏格拉底认知动作卡片文案
      hints: [string, string, string, string]; // 预编译 H1~H4 兜底提示
      expectedKeyPoints: string[];
      solutionMd: string;
    }
  | {
      id: string;
      kind: "poe_lab";
      title: string;
      anchorIds: string[];
      predictQuestion: string;      // POE 预测题（提交后才解锁实验画布）
      predictOptions: Array<{ value: string; label: string }>;
      predictAnswer: string;
      observePrompt: string;
      explainPrompt: string;
      html: string;                 // 自包含单文件交互实验（禁止外链阻塞 CDN！）
    }
  | {
      id: string;
      kind: "video_clip";
      title: string;
      anchorIds: string[];          // 必含真实 VideoAnchor
      videoId: string;
      startSec: number;
      endSec: number;
      defaultCollapsed: boolean;    // worked_first=false；其余=true（锦囊模式）
      checkQuestion: string;
      expectedKeyPoints: string[];
      hints: [string, string, string, string];
    }
  | {
      id: string;
      kind: "code_or_counterexample";
      subtype: "repo_bug_hunt" | "proof_flaw_hunt" | "counterexample_build";
      title: string;
      anchorIds: string[];
      artifactLabel: string;        // 如 "sagemath: arith/misc.py#L120-L155" 或 "带隐蔽漏洞的证明"
      lines: Array<{ no: number; text: string }>; // 逐行可点选定位（原码或证明行）
      flawLineNo?: number;          // 找漏洞/找 Bug 题目标行号
      prompt: string;
      scaffoldingCards: string[];
      expectedKeyPoints: string[];
      hints: [string, string, string, string];
      solutionMd: string;
    }
  | {
      id: string;
      kind: "feynman_gate";
      title: string;
      anchorIds: string[];
      menteePersona: string;        // 持有典型迷思的学徒角色
      menteeMisconception: string;  // 学徒开场抛出的错误直觉/反问
      passingCriteria: string[];    // 说服学徒的 2~3 条核心要点
    };

export interface MicroStepLessonPayload {
  summary: string;
  cards: MicroStepCard[];           // 4~6 张，末尾必为 feynman_gate
}
```

### 4.2 引擎 2：`livingbook`（互动活书舱）
```ts
export type LivingBookBlock =
  | {
      id: string;
      kind: "core_text";
      heading: string;
      bodyMd: string;               // 含 KaTeX 与 [M07 p.18] 行内溯源角标
      citations: Array<{ anchorId: string; label: string }>;
    }
  | {
      id: string;
      kind: "inline_retrieval";
      title: string;
      anchorIds: string[];
      promptMd: string;
      scaffoldingCards: string[];
      expectedKeyPoints: string[];
      hints: [string, string, string, string];
      revealSolutionMd: string;
    }
  | {
      id: string;
      kind: "side_by_side";
      title: string;
      anchorIds: string[];
      leftLabel: string;            // 原书定理 / 原码路径+行号
      leftContent: string;          // 逐字原文或原码
      leftIsCode: boolean;
      rightBreakdownMd: string;     // 直白机制拆解
    }
  | {
      id: string;
      kind: "audio_capsule";
      title: string;
      anchorIds: string[];
      studentLine: string;          // 虚拟学生常见错误直觉（<= 140 字）
      tutorLine: string;            // 导师一针见血纠偏（<= 220 字，走现有 MiMo TTS）
    }
  | {
      id: string;
      kind: "trace_summary";
      title: string;
      keyTakeaways: string[];
      watchOutMisconceptions: string[];
    };

export interface LivingBookLessonPayload {
  title: string;
  subtitle: string;
  toc: Array<{ blockId: string; label: string; kind: LivingBookBlock["kind"] }>;
  blocks: LivingBookBlock[];
}
```

### 4.3 引擎 3：`gatedslide`（锚点阻断 PPT）
复用现有 OpenMAIC `scenes[]` 渲染数据结构，支持 5 种 scene：
- `slide`（常规画布，保持 `1000×562.5` + `actions[]` spotlight/speech，**硬限纯讲授页 <= 3 页**）
- `media_anchor`（新增：展示真实原书定理对照、YouTube `[startSec, endSec]` 精剪播放器或 GitHub 原码块，带 `anchorIds`）
- `socratic_gate`（新增：苏格拉底阻断门，含 `promptMd`、`scaffoldingCards`、`hints[4]`、`expectedKeyPoints`、`lockedUntilPassed: true`——未过关锁住下一页按钮）
- `interactive`（交互实验，自包含 HTML 无阻塞 CDN）
- `quiz`（随堂小测）

```ts
export interface GatedSlideLessonPayload {
  scenes: Array<Record<string, unknown>>; // 与 OpenMAIC 渲染管线兼容 + media_anchor / socratic_gate
}
```

---

## 5. 控制面 API 契约（`services/control/src/api/curriculum-api.ts`）

所有路径均需鉴权 + dossier 归属校验 + 预算守卫：

1. **`POST /v1/curriculum/dossiers/:id/nodes/:nodeId/anchors`**
   - Body: `{ force?: boolean }`
   - 行为：抽取（或命中缓存）该单元三模态真实材料锚点，写入 `node.anchors`。
   - 返回：`{ anchors: MaterialAnchorPack, project: PublicProjectView }`
2. **`POST /v1/curriculum/dossiers/:id/nodes/:nodeId/lessons/:idx/variants/:engine`**
   - Params: `engine ∈ { microstep, livingbook, gatedslide }`
   - Body: `{ force?: boolean }`
   - 行为：若 `!force` 且已有该引擎变体则直接返回；若单元尚无 `anchors` 则先自动抽取；随后按 `learnerProfile` 档位编译该变体并落盘 `lesson.variants[engine]`。
   - 返回：`{ variant: LessonVariantRecord, anchors: MaterialAnchorPack, project: PublicProjectView }`
3. **`POST /v1/curriculum/dossiers/:id/nodes/:nodeId/lessons/:idx/variants/:engine/interact`**
   - Body: `{ targetId: string, answer: string, action?: "submit" | "hint" | "feynman_reply", selectedLineNo?: number }`
   - 行为：
     - `action === "hint"`：按当前 CoMeT `level` 直接返回该级受控提示（可不调模型直接用预编译 `hints[level-1]`，零延迟）；
     - `action === "submit" | "feynman_reply"`：用轻量 JSON 模型判定 `{ passed, takeUp, feedback, errorTag }` → 过 `validateHintContract` 守卫 → 过 `nextCometState` 更新升降级/渐隐 → 过 `updateBkt` 回写 `learnerProfile.bktMastery` 与 `misconceptionTags` → 持久化 `variant.interactionState[targetId]`。
   - 返回：`{ state: CometState, feedback: string, passed: boolean, takeUp: boolean, mastery: number, pedagogicalMode: PedagogicalMode, project: PublicProjectView }`

---

## 6. 前端 `04 深度学习` 四态切换台 & 验收标准

1. **四态切换器**：置于 `04` 主舞台顶部导航条（莱茵生命黑墨白纸橙标分段条）：
   `[ 0 · OpenMAIC ]  [ 1 · 微步舱 ]  [ 2 · 活书舱 ]  [ 3 · 锚点PPT ]`
   - 右侧附「`⚓ 已锚定 X 书 / Y 视 / Z 仓`」可展开抽屉，点开直接核验原文页码、视频区间、仓库文件行号与 `warnings`；
   - 切到尚未生成的变体时，舞台内展示该引擎的范式简介 + 一键「基于真实锚点生成此对比版」按钮。
2. **三套渲染器核心交互**：
   - `1 · 微步舱`：顶部闯关进度轨；`derivation_cloze` 显示原书引文/符号表 + 苏格拉底响应卡一键填入 + CoMeT `H1~H4` 指示条；`poe_lab` 提交预测后才渲染交互 HTML；`video_clip` 嵌 YouTube `start/end` 播放器；`code_or_counterexample` 支持点击行号定位漏洞；`feynman_gate` 显示学徒迷思气泡与多轮说服对话。
   - `2 · 活书舱`：左侧小节目录联动滚动；`[M07 p.18]` 溯源角标点击高亮对应原书摘录；`inline_retrieval` 原位作答与 CoMeT 提示；`side_by_side` 左右双栏原文/原码对照；`audio_capsule` 一键用 MiMo V2.5 依次播放学生错觉 + 导师纠偏。
   - `3 · 锚点PPT`：复用现有幻灯片投影、MiMo 朗读与 Spotlight 聚光灯；`media_anchor` 渲染原书/视频/原码对照；`socratic_gate` 未通过时禁用「下一页」按钮并展示 CoMeT 提示阶梯。
3. **真机验收标准（靶子课：数论课 `355870da...` U1 第 1 节）**：
   - 至少抽到真实教材 + YouTube + SageMath GitHub 中可用模态的锚点（无编造，不可达源如实入 `warnings`）；
   - `microstep` / `livingbook` / `gatedslide` 全部成功编译落盘，并与原 `openmaic` 实现 **0ms 一键四态切换**；
   - 实测 CoMeT 提示升级（答错 H1→H2）与渐隐（接住思路→H1）、POE 预测解锁、`socratic_gate` 锁下一页→答对解锁、`audio_capsule` 播放 MiMo 语音；
   - `pnpm exec vitest run services/control/test/curriculum.test.ts` 与新增引擎单测全绿，`pnpm build` 通过。
