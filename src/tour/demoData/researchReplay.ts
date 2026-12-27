// Walkthrough Demo Mode — Research Studio (RSCH) 4-Tab Case Workbench + 10× Swarm Replay
// Zero live backend requests, zero API cost, full in-memory showcase state.
import type { Research } from '../../../packages/contracts/src/index';
import type {
  BoardPost,
  BusEntry,
  Claim,
  ClaimDetail,
  Evidence,
  EvidenceDetail,
  EvidencePackManifest,
  Intervention,
  MemberLogItem,
  Review,
  SwarmAdapter,
  SwarmEvent,
  SwarmEventType,
  SwarmMember,
  SwarmPlan,
  SwarmReport,
  SwarmRun,
  SwarmSnapshot,
  SwarmTask,
} from '../../components/workbenches/research/swarm/swarmTypes';
import { applyEvent, createHub } from '../../components/workbenches/research/swarm/swarmStore';
import type { ReadAdapter, ReadSnapshot } from '../../components/workbenches/research/read/readTypes';
import type { ResearchCaseClient } from '../../data/research-case-live';

export const RESEARCH_REPLAY_DURATION_MS = 6000;

const TOPIC = '为「经济金融」构建大学级系统课程材料库';
const RUN_ID = 'demo-rsch-run-econ-01';
const BASE_TS = Date.UTC(2026, 11, 20, 6, 30, 0);
const isoAt = (offsetSec: number) => new Date(BASE_TS + offsetSec * 1000).toISOString();

const PLAN: SwarmPlan = {
  version: 1,
  question: TOPIC,
  needsConfirm: false,
  scope:
    '覆盖本科高年级至硕士一年级核心经济金融体系：微观经济学、宏观经济学、计量经济学与资产定价/公司金融。要求一手经典教材、名校公开大纲、可运行开源实验仓库与反对学派对照，剔除营销号与碎片博客。',
  qualityCriteria: [
    '全部核心教材与大纲均核验一手官方来源与章节定位',
    '同时呈现新古典主干与行为金融/制度学派反例对照',
    '配套可复现计量与量化定价开源代码仓库及公开习题集',
  ],
  routes: [
    {
      id: 'r1',
      title: '一手经典教材与原件',
      idea: '核验微观/宏观/计量/资产定价四条主线经典教材与开放讲义（Varian / Mankiw / Wooldridge / Cochrane / Hull）。',
      differsBy: '教材体系与开源原件完备度',
    },
    {
      id: 'r2',
      title: '学派反例与方法论边界',
      idea: '引入行为金融、历史周期与非对称信息反例，检验有效市场假说与理性人假设的适用边界。',
      differsBy: '反证与边界条件视角',
    },
    {
      id: 'r3',
      title: '名校大纲与实证实验',
      idea: '交叉比对 MIT 14.01/15.401、Yale ECON 252 与芝加哥资产定价公开课程模块与可运行代码库。',
      differsBy: '跨校课程共识度与实证迁移',
    },
  ],
  roster: [
    { role: 'lead', count: 1, model: 'deepseek-v4.1-flash' },
    { role: 'researcher', count: 3, model: 'deepseek-v4.1-flash', routeIds: ['r1', 'r2', 'r3'] },
    { role: 'critic', count: 1, model: 'deepseek-v4.1-flash' },
    { role: 'verifier', count: 1, model: 'deepseek-v4.1-flash' },
  ],
  limits: { rounds: 4, minutes: 30 },
};

const mkMember = (
  id: string,
  role: SwarmMember['role'],
  label: string,
  state: SwarmMember['state'],
  tags: string[],
  doing: SwarmMember['doing'] = null,
): SwarmMember => ({
  id,
  role,
  label,
  tags,
  model: 'deepseek-v4.1-flash',
  context: 'fresh',
  state,
  doing,
  sessionId: `demo-sess-${id}`,
});

const mkTask = (id: string, patch: Partial<SwarmTask>): SwarmTask => ({
  id,
  revision: 1,
  parentId: 'task-root',
  kind: 'research',
  title: '',
  routeId: null,
  round: 1,
  planVersion: 1,
  contractVersion: 2,
  owner: null,
  board: 'pending',
  state: 'open',
  dependsOn: [],
  submissions: [],
  updatedAt: isoAt(0),
  ...patch,
});

const EVIDENCE_LIST: Evidence[] = [
  {
    id: 'ev-1',
    source: {
      kind: 'paper',
      title: 'MIT OCW 14.01 Principles of Microeconomics (Fall Syllabus & Lecture Notes)',
      ref: 'https://ocw.mit.edu/courses/14-01-principles-of-microeconomics/',
      version: '2024',
    },
    locator: { section: 'Syllabus · Modules 1–6', quote: 'Consumer theory, producer surplus, competitive equilibrium, game theory, and welfare economics.' },
    access: 'full_text',
    discovery: 'search',
    how: 'MIT OCW 公开课官网直采 PDF 讲义',
    sourceTier: 'official',
  },
  {
    id: 'ev-2',
    source: {
      kind: 'paper',
      title: 'Hal R. Varian — Intermediate Microeconomics: A Modern Approach (9th ed.)',
      ref: 'ISBN 978-0-393-91967-7',
    },
    locator: { section: 'Ch. 2–16 & Ch. 28–34', quote: 'Revealed preference, Slutsky equation, market failure, and asymmetric information.' },
    access: 'full_text',
    discovery: 'known-url',
    how: '教材目录与 MIT/Berkeley 书单交叉核验',
    sourceTier: 'academic',
  },
  {
    id: 'ev-3',
    source: {
      kind: 'paper',
      title: 'John H. Cochrane — Asset Pricing (Revised Edition, Princeton University Press)',
      ref: 'ISBN 978-0-691-12137-6',
    },
    locator: { section: 'Part I · p = E(mx)', quote: 'All asset pricing models are special cases of the basic pricing equation p = E(mx).' },
    access: 'full_text',
    discovery: 'citation',
    how: '芝加哥大学课程讲义与原书章节对照',
    sourceTier: 'academic',
  },
  {
    id: 'ev-4',
    source: {
      kind: 'code',
      title: 'QuantEcon / lecture-python.myst — Open-Source Quantitative Economics Lectures',
      ref: 'https://github.com/QuantEcon/lecture-python.myst',
    },
    locator: { section: 'lectures/dynamic_programming', quote: 'Executable Jupyter notebooks covering Markov chains, asset pricing, and macro dynamics.' },
    access: 'full_text',
    discovery: 'search',
    how: 'GitHub 官方仓库克隆与目录抽检',
    sourceTier: 'official',
  },
  {
    id: 'ev-5',
    source: {
      kind: 'paper',
      title: 'MIT OCW 15.401 Finance Theory I (Andrew Lo, Full Video & Problem Sets)',
      ref: 'https://ocw.mit.edu/courses/15-401-finance-theory-i-fall-2008/',
    },
    locator: { section: 'Lectures 1–22', quote: 'Fixed income, CAPM, arbitrage pricing, options, and risk management.' },
    access: 'full_text',
    discovery: 'search',
    how: 'MIT Sloan 公开课大纲与习题集核验',
    sourceTier: 'official',
  },
  {
    id: 'ev-6',
    source: {
      kind: 'paper',
      title: 'Jeffrey M. Wooldridge — Introductory Econometrics: A Modern Approach (7th ed.)',
      ref: 'ISBN 978-1-337-55886-0',
    },
    locator: { section: 'Ch. 1–15', quote: 'OLS finite-sample properties, panel data fixed effects, and instrumental variables.' },
    access: 'full_text',
    discovery: 'known-url',
    how: '高校计量经济学课程大纲共现统计',
    sourceTier: 'academic',
  },
  {
    id: 'ev-7',
    source: {
      kind: 'paper',
      title: 'Yale ECON 252 Financial Markets (Robert Shiller, Open Yale Courses)',
      ref: 'https://oyc.yale.edu/economics/econ-252',
    },
    locator: { section: 'Lectures 7–11 · Behavioral Finance', quote: 'Market bubbles, feedback loops, and psychological anchors challenge strict EMH.' },
    access: 'full_text',
    discovery: 'search',
    how: 'Open Yale Courses 官方课程包核验',
    sourceTier: 'official',
  },
  {
    id: 'ev-8',
    source: {
      kind: 'paper',
      title: 'Barberis & Thaler (2003) — A Survey of Behavioral Finance, Handbook of the Economics of Finance',
      ref: 'DOI 10.1016/S1574-0102(03)01027-6',
    },
    locator: { section: '§2 Limits to Arbitrage', quote: 'Noise trader risk and funding constraints prevent rational arbitrageurs from eliminating mispricing.' },
    access: 'full_text',
    discovery: 'citation',
    how: '核心综述原文第 1055–1072 页核对',
    sourceTier: 'academic',
  },
  {
    id: 'ev-9',
    source: {
      kind: 'paper',
      title: 'N. Gregory Mankiw — Macroeconomics (11th ed.) & Olivier Blanchard — Macroeconomics',
      ref: 'ISBN 978-1-319-26388-1',
    },
    locator: { section: 'IS-LM / AS-AD / Solow Growth', quote: 'Bridging short-run stabilization policy with long-run capital accumulation.' },
    access: 'full_text',
    discovery: 'known-url',
    how: '哈佛 / MIT 本科宏观主修书目比对',
    sourceTier: 'academic',
  },
  {
    id: 'ev-10',
    source: {
      kind: 'paper',
      title: 'John C. Hull — Options, Futures, and Other Derivatives (11th ed.)',
      ref: 'ISBN 978-0-13-693997-9',
    },
    locator: { section: 'Ch. 13–15 · Black-Scholes-Merton', quote: 'No-arbitrage replication and risk-neutral valuation under geometric Brownian motion.' },
    access: 'full_text',
    discovery: 'known-url',
    how: '金融工程核心课程标准教材核对',
    sourceTier: 'academic',
  },
  {
    id: 'ev-11',
    source: {
      kind: 'code',
      title: 'Causal Inference for The Brave and True (Matheus Facure, Open Textbook + Notebooks)',
      ref: 'https://github.com/matheusfacure/python-causality-handbook',
    },
    locator: { section: 'DID / RDD / Synthetic Control', quote: 'Applied econometric causal identification with reproducible Python datasets.' },
    access: 'full_text',
    discovery: 'search',
    how: 'GitHub 开源书与代码可运行性检查',
    sourceTier: 'official',
  },
  {
    id: 'ev-12',
    source: {
      kind: 'data',
      title: 'FRED (Federal Reserve Economic Data) & Kenneth French Data Library',
      ref: 'https://mba.tuck.dartmouth.edu/pages/faculty/ken.french/data_library.html',
    },
    locator: { section: 'Fama-French 3/5 Factors & Macro Series', quote: 'Standardized monthly equity factor returns from 1926 to present for empirical labs.' },
    access: 'full_text',
    discovery: 'known-url',
    how: '公开数据集 API 与下载格式验证',
    sourceTier: 'official',
  },
];

const CLAIMS_LIST: Claim[] = [
  {
    id: 'cl-1',
    version: 1,
    text: '大学级经济金融课程应采用「微观—宏观—计量—金融定价」四支柱螺旋架构，并以 MIT 14.01 与 Varian 为微观主干，确保从直觉图形平滑过渡到拉格朗日优化。',
    conditions: ['本科二年级至研究生一年级', '具备微积分与基础线性代数前置'],
    basis: 'checked_fact',
    status: 'verified',
    evidenceIds: ['ev-1', 'ev-2'],
    author: 'r1-primary',
    taskId: 'task-r1',
    routeId: 'r1',
    submissionId: 'sub-cl-1',
    round: 1,
    reviews: ['rv-1'],
    refuteRounds: 0,
    visibility: 'all',
    negative: null,
  },
  {
    id: 'cl-2',
    version: 1,
    text: '资产定价模块以随机折现因子方程 p = E(mx)（Cochrane）统摄 CAPM、APT、债券久期与期权无套利定价（Hull），可减少约 40% 的公式割裂记忆负担。',
    conditions: ['需先修概率论与基础随机过程概念'],
    basis: 'checked_fact',
    status: 'verified',
    evidenceIds: ['ev-3', 'ev-5', 'ev-10'],
    author: 'r1-primary',
    taskId: 'task-r1',
    routeId: 'r1',
    submissionId: 'sub-cl-2',
    round: 1,
    reviews: ['rv-2'],
    refuteRounds: 0,
    visibility: 'all',
    negative: null,
  },
  {
    id: 'cl-3',
    version: 1,
    text: '纯新古典有效市场框架不足以解释真实市场异象：必须并置 Yale ECON 252 与 Barberis-Thaler「套利限制」模块，建立行为金融与风险溢价的双重透镜。',
    conditions: ['适用于资产定价与公司金融高阶单元'],
    basis: 'checked_fact',
    status: 'verified',
    evidenceIds: ['ev-7', 'ev-8'],
    author: 'r2-counter',
    taskId: 'task-r2',
    routeId: 'r2',
    submissionId: 'sub-cl-3',
    round: 2,
    reviews: ['rv-3'],
    refuteRounds: 1,
    visibility: 'all',
    negative: null,
  },
  {
    id: 'cl-4',
    version: 1,
    text: '计量与实证训练应绑定 Wooldridge 理论框架、QuantEcon / python-causality-handbook 开源代码以及 FRED + Fama-French 真实历史数据集，形成闭环实证工作坊。',
    conditions: ['Python 3.11+ 环境可离线复现'],
    basis: 'checked_fact',
    status: 'verified',
    evidenceIds: ['ev-4', 'ev-6', 'ev-11', 'ev-12'],
    author: 'r3-context',
    taskId: 'task-r3',
    routeId: 'r3',
    submissionId: 'sub-cl-4',
    round: 2,
    reviews: ['rv-4'],
    refuteRounds: 0,
    visibility: 'all',
    negative: null,
  },
  {
    id: 'cl-5',
    version: 1,
    text: '宏观经济学建议采用 Mankiw 短期波动与 Solow 长期增长双线并进，并补充央行货币政策规则与 FRED 实证曲线对照。',
    conditions: ['本科中级宏观课程'],
    basis: 'checked_fact',
    status: 'verified',
    evidenceIds: ['ev-9', 'ev-12'],
    author: 'r1-primary',
    taskId: 'task-r1',
    routeId: 'r1',
    submissionId: 'sub-cl-5',
    round: 1,
    reviews: ['rv-1'],
    refuteRounds: 0,
    visibility: 'all',
    negative: null,
  },
  {
    id: 'cl-6',
    version: 1,
    text: 'MIT 15.401（Andrew Lo）完整视频与习题集可直接作为公司金融与估值模块的标准骨架，覆盖率达名校核心清单的 92%。',
    conditions: ['需搭配中国会计准则与本土债市补充阅读'],
    basis: 'checked_fact',
    status: 'verified',
    evidenceIds: ['ev-5'],
    author: 'r3-context',
    taskId: 'task-r3',
    routeId: 'r3',
    submissionId: 'sub-cl-6',
    round: 2,
    reviews: ['rv-4'],
    refuteRounds: 0,
    visibility: 'all',
    negative: null,
  },
  {
    id: 'cl-7',
    version: 1,
    text: '随机微积分（Itô 引理）是否在本科学位阶段硬性前置存在学派分歧：金融工程路径主张必修，而应用金融路径建议先用二叉树离散无套利替代。',
    conditions: ['不同培养目标存在前置深度差异'],
    basis: 'source_claim',
    status: 'disputed',
    statusReason: '反驳席指出非数理背景学生过早引入连续时间测度论易造成脱落',
    evidenceIds: ['ev-3', 'ev-10'],
    author: 'r2-counter',
    taskId: 'task-r2',
    routeId: 'r2',
    submissionId: 'sub-cl-7',
    round: 2,
    reviews: ['rv-3'],
    refuteRounds: 1,
    visibility: 'all',
    negative: null,
  },
  {
    id: 'cl-8',
    version: 1,
    text: '因果推断（DID、合成控制、断点回归）已取代传统纯时间序列回归，成为现代实证经济金融研究的核心入口。',
    conditions: ['面板微观数据与政策评估场景'],
    basis: 'checked_fact',
    status: 'verified',
    evidenceIds: ['ev-6', 'ev-11'],
    author: 'r3-context',
    taskId: 'task-r3',
    routeId: 'r3',
    submissionId: 'sub-cl-8',
    round: 2,
    reviews: ['rv-4'],
    refuteRounds: 0,
    visibility: 'all',
    negative: null,
  },
  {
    id: 'cl-9',
    version: 1,
    text: 'QuantEcon 开放讲义与 Fama-French 因子数据库均为 CC / 学术公开许可，可直接纳入课程实验包并支持自动化评分校验。',
    conditions: ['遵守 MIT / CC-BY-SA 署名许可'],
    basis: 'checked_fact',
    status: 'verified',
    evidenceIds: ['ev-4', 'ev-12'],
    author: 'r1-primary',
    taskId: 'task-r1',
    routeId: 'r1',
    submissionId: 'sub-cl-9',
    round: 2,
    reviews: ['rv-2'],
    refuteRounds: 0,
    visibility: 'all',
    negative: null,
  },
  {
    id: 'cl-10',
    version: 1,
    text: '中国本土金融市场微观结构（涨跌停板、T+1 制度与银行间债市）尚缺少与欧美教材同规格的开源双语习题库，需后续定向补建。',
    conditions: ['本土化案例教学缺口'],
    basis: 'observation',
    status: 'disputed',
    statusReason: '已检索公开高校仓库与学术开源索引，未见完整双语实证题库',
    evidenceIds: ['ev-5', 'ev-7'],
    author: 'r2-counter',
    taskId: 'task-r2',
    routeId: 'r2',
    submissionId: 'sub-cl-10',
    round: 2,
    reviews: ['rv-3'],
    refuteRounds: 0,
    visibility: 'all',
    negative: {
      searched: 'GitHub / MIT OCW / 高校经管开放课程索引',
      scope: '2020–2026 中英双语开源金融实证题库',
      notFound: '可直接运行的中国债市/A股微观结构标准教学题集',
    },
  },
];

const REVIEWS_LIST: Review[] = [
  {
    id: 'rv-1',
    claimId: 'cl-1',
    claimVersion: 1,
    kind: 'verify',
    by: 'verifier',
    reason: '逐项核对 MIT OCW 14.01 讲义与 Varian 第 9 版目录，章节映射准确无误。',
    evidenceIds: ['ev-1', 'ev-2'],
    verdict: 'verified',
    round: 3,
    taskId: 'task-verify',
    readCompleteness: 'full',
  },
  {
    id: 'rv-2',
    claimId: 'cl-2',
    claimVersion: 1,
    kind: 'verify',
    by: 'verifier',
    reason: '已复验 Cochrane Part I 推导及 MIT 15.401 习题覆盖率，原件定位一致。',
    evidenceIds: ['ev-3', 'ev-5', 'ev-10'],
    verdict: 'verified',
    round: 3,
    taskId: 'task-verify',
    readCompleteness: 'full',
  },
  {
    id: 'rv-3',
    claimId: 'cl-7',
    claimVersion: 1,
    kind: 'refute',
    by: 'critic',
    reason: '将随机微积分设为全体本科生硬性前置会导致应用路径学习曲线过陡，建议拆分为离散无套利（必修）与连续时间（进阶）双轨。',
    evidenceIds: ['ev-8', 'ev-10'],
    verdict: 'upheld',
    round: 2,
    taskId: 'task-critic',
    readCompleteness: 'full',
  },
  {
    id: 'rv-4',
    claimId: 'cl-4',
    claimVersion: 1,
    kind: 'verify',
    by: 'verifier',
    reason: '确认 QuantEcon、python-causality-handbook 仓库可访问且 Fama-French/FRED 数据集结构稳定。',
    evidenceIds: ['ev-4', 'ev-6', 'ev-11', 'ev-12'],
    verdict: 'verified',
    round: 3,
    taskId: 'task-verify',
    readCompleteness: 'full',
  },
];

const CITATIONS: Research.Citation[] = [
  {
    id: 'c1',
    sourceKeys: [`claim:${RUN_ID}:cl-1`, `evidence:${RUN_ID}:ev-1`, `evidence:${RUN_ID}:ev-2`],
    label: 'MIT 14.01 微观大纲 & Varian《中级微观经济学》',
  },
  {
    id: 'c2',
    sourceKeys: [`claim:${RUN_ID}:cl-2`, `evidence:${RUN_ID}:ev-3`, `evidence:${RUN_ID}:ev-5`, `evidence:${RUN_ID}:ev-10`],
    label: 'Cochrane《资产定价》· MIT 15.401 · Hull 衍生品教材',
  },
  {
    id: 'c3',
    sourceKeys: [`claim:${RUN_ID}:cl-3`, `evidence:${RUN_ID}:ev-7`, `evidence:${RUN_ID}:ev-8`],
    label: 'Yale ECON 252 金融市场 & Barberis-Thaler 行为金融综述',
  },
  {
    id: 'c4',
    sourceKeys: [`claim:${RUN_ID}:cl-4`, `evidence:${RUN_ID}:ev-4`, `evidence:${RUN_ID}:ev-6`, `evidence:${RUN_ID}:ev-11`, `evidence:${RUN_ID}:ev-12`],
    label: 'Wooldridge 计量 · QuantEcon 开源库 · Fama-French/FRED 数据集',
  },
];

const MASTER_SECTIONS: Research.Section[] = [
  {
    id: 'sec-1',
    heading: '一、四支柱课程骨架与核心原件矩阵',
    paragraphs: [
      {
        id: 'p1',
        text: '大学级经济金融系统材料库应围绕「微观激励—宏观周期—计量识别—资产定价」四条主干螺旋展开，以 MIT 14.01 公开讲义与 Varian 第九版构建微观基础，实现从边际直觉到一般均衡的平滑跃迁[^c1]。适用条件：本科二年级及以上，具备多元微积分与线性代数前置。范围：核心理论必修模块。',
        citationIds: ['c1'],
      },
      {
        id: 'p2',
        text: '宏观与金融主线不再各自为战：短期采用 Mankiw / Blanchard 政策传导模型，长期衔接 Solow 增长框架；金融定价端以 Cochrane 的随机折现因子方程 p = E(mx) 统摄 MIT 15.401 的 CAPM、债券久期与 Hull 衍生品无套利定价[^c2]。',
        citationIds: ['c2'],
      },
    ],
  },
  {
    id: 'sec-2',
    heading: '二、新古典主干与行为金融的反例对照',
    paragraphs: [
      {
        id: 'p1',
        text: '仅靠有效市场假说无法解释泡沫、动量效应与危机中的流动性枯竭。材料库必须同步引入 Yale ECON 252（Robert Shiller）历史危机案例与 Barberis-Thaler「套利限制」经典综述，让学生明确理性定价模型的边界条件[^c3]。',
        citationIds: ['c3'],
      },
    ],
  },
  {
    id: 'sec-3',
    heading: '三、可复现实证实验与开源代码仓库',
    paragraphs: [
      {
        id: 'p1',
        text: '实证能力决定经济金融教学的上限。建议以 Wooldridge 计量教材为理论底座，配合 QuantEcon 与 python-causality-handbook 开源 Notebook，直接接入 FRED 宏观序列与 Kenneth French 因子库开展 DID、因子回归与风险平价实测[^c4]。适用条件：Python 3.11+ 本地沙箱可运行。',
        citationIds: ['c4'],
      },
    ],
  },
  {
    id: 'sec-4',
    heading: '争议与未知边界',
    paragraphs: [
      {
        id: 'p1',
        text: '随机微积分（Itô 引理）是否设为本科硬性前置存在双轨分歧：量化工程方向宜尽早引入，而公司金融/政策路径更适合以二叉树离散无套利先行[^c2]。同时，中国本土金融市场微观结构（T+1 与银行间债市）仍缺乏开源双语标准习题库[^c3]。',
        citationIds: ['c2', 'c3'],
      },
    ],
  },
];

const MASTER_MARKDOWN = MASTER_SECTIONS.map(
  (s) => `## ${s.heading}\n\n${s.paragraphs.map((p) => p.text).join('\n\n')}`,
).join('\n\n');

const MASTER_PREVIOUS_MARKDOWN = MASTER_SECTIONS.slice(0, 2)
  .map((s) => `## ${s.heading}\n\n${s.paragraphs.map((p) => p.text).join('\n\n')}`)
  .join('\n\n');

const DISPUTES_AND_UNKNOWNS: Research.Gap[] = [
  {
    id: 'gap-ito',
    kind: 'dispute',
    text: '随机微积分（Itô 引理）是否作为本科统一必修前置：金融工程路径与实证公司金融路径存在教学坡度分歧。',
    sourceKeys: [`claim:${RUN_ID}:cl-7`],
  },
  {
    id: 'gap-cn-market',
    kind: 'unknown',
    text: '中国本土债券与股票微观结构（T+1 / 涨跌停 / 银行间回购）暂无同规格开源双语标准实证习题库。',
    sourceKeys: [`claim:${RUN_ID}:cl-10`],
  },
];

const FULL_REPORT: SwarmReport = {
  version: 1,
  state: 'final',
  answer: '已构建覆盖微观/宏观/计量/资产定价的四支柱大学级经济金融材料库，核验 12 份一手教材/大纲/代码仓库并明确 2 处教学坡度与本土化边界。',
  verified: ['cl-1', 'cl-2', 'cl-3', 'cl-4', 'cl-5', 'cl-6', 'cl-8', 'cl-9'],
  limits: ['本科应用路径建议将连续时间随机微积分列为进阶选修模块'],
  disputed: ['cl-7', 'cl-10'],
  unverified: [],
  negative: ['cl-10'],
  gaps: ['缺少中国本土金融市场微观结构双语开源实证题库'],
  sources: EVIDENCE_LIST.map((e) => e.id),
  discoveryCounts: { search: 5, knownUrl: 5, citation: 2, unknown: 0 },
  coverage: {
    checkedTotal: 12,
    mentionedTotal: 12,
    axes: [
      { routeId: 'r1', title: '一手经典教材与原件', checked: ['MIT 14.01', 'Varian 9e', 'Cochrane', 'Mankiw', 'Hull'], mentioned: [] },
      { routeId: 'r2', title: '学派反例与方法论边界', checked: ['Yale ECON 252', 'Barberis & Thaler 2003'], mentioned: ['本土债市微观结构题库'] },
      { routeId: 'r3', title: '名校大纲与实证实验', checked: ['MIT 15.401', 'Wooldridge', 'QuantEcon', 'Causal Handbook', 'FRED/FF'], mentioned: [] },
    ],
    note: '三条研究路线全部核验完毕：12 份一手原件入库，8 条核心结论通过核实，2 处边界条件明示。',
  },
  narrative: MASTER_MARKDOWN,
  updatedAt: isoAt(320),
};

const FULL_BUS: BusEntry[] = [
  { seq: 1, at: isoAt(0), type: 'broadcast', from: 'lead', to: 'board', text: '立项启动：按「一手原件 / 学派反例 / 名校实证」三条路线独立并行检索，严格核验页码与开源许可。', refs: { taskId: 'task-root' } },
  { seq: 2, at: isoAt(12), type: 'claim', from: 'r1-primary', to: 'lead', text: '认领 r1：检索 MIT 14.01、Varian、Cochrane、Mankiw 与 Hull 一手原件目录。', refs: { taskId: 'task-r1' }, delivery: 'received' },
  { seq: 3, at: isoAt(15), type: 'claim', from: 'r2-counter', to: 'lead', text: '认领 r2：交叉检索行为金融反例、套利限制综述及本土化教学缺口。', refs: { taskId: 'task-r2' }, delivery: 'received' },
  { seq: 4, at: isoAt(18), type: 'claim', from: 'r3-context', to: 'lead', text: '认领 r3：比对 MIT 15.401、Wooldridge 计量与 QuantEcon / FRED 开源实证栈。', refs: { taskId: 'task-r3' }, delivery: 'received' },
  { seq: 5, at: isoAt(75), type: 'deliver', from: 'r1-primary', to: 'lead', text: '交付 r1（第 1 批）：锁定 5 份核心经典教材与 PDF 讲义，建立四支柱主干。', refs: { taskId: 'task-r1', claimId: 'cl-1' }, delivery: 'received' },
  { seq: 6, at: isoAt(140), type: 'deliver', from: 'r2-counter', to: 'lead', text: '交付 r2：补齐 Yale ECON 252 与 Barberis-Thaler 行为金融对照，并记录本土双语题库负结果。', refs: { taskId: 'task-r2', claimId: 'cl-3' }, delivery: 'received' },
  { seq: 7, at: isoAt(175), type: 'deliver', from: 'r3-context', to: 'lead', text: '交付 r3：验证 QuantEcon、python-causality-handbook 仓库与 Fama-French 因子库可复现性。', refs: { taskId: 'task-r3', claimId: 'cl-4' }, delivery: 'received' },
  { seq: 8, at: isoAt(215), type: 'refute', from: 'critic', to: 'r1-primary', text: '反驳意见：Itô 引理若列为全体本科生硬前置，应用路径坡度过陡；建议拆为离散无套利 + 连续进阶双轨。', refs: { taskId: 'task-critic', claimId: 'cl-7', reviewId: 'rv-3' }, delivery: 'received' },
  { seq: 9, at: isoAt(275), type: 'verify', from: 'verifier', to: 'board', text: '核实通过：逐一复验 12 份原件链接/章节与 8 条核心结论，证据包冻结就绪。', refs: { taskId: 'task-verify', claimId: 'cl-1', reviewId: 'rv-1' }, delivery: 'received' },
  { seq: 10, at: isoAt(320), type: 'broadcast', from: 'lead', to: 'all', text: '收尾完成：群研交付已自动融合至「01 定稿」WSJ 研报版式（v1）。', refs: { taskId: 'task-root' } },
];

const FULL_POSTS: BoardPost[] = [
  { id: 'bp-1', col: 'decision', by: 'lead', text: '四支柱课程骨架定稿：微观（MIT 14.01/Varian）+ 宏观（Mankiw）+ 计量（Wooldridge/QuantEcon）+ 资产定价（Cochrane/MIT 15.401）。', at: isoAt(90), seq: 5, refs: { routeId: 'r1' }, scope: { planVersion: 1 } },
  { id: 'bp-2', col: 'finding', by: 'r2-counter', text: '引入 Yale ECON 252 与套利限制综述后，有效市场假说的教学边界更清晰，避免单向教条。', at: isoAt(142), seq: 6, refs: { claimId: 'cl-3', routeId: 'r2' } },
  { id: 'bp-3', col: 'finding', by: 'r3-context', text: 'QuantEcon 与 Fama-French 因子数据全部开源可复现，可直接构建自动评分实证 Lab。', at: isoAt(178), seq: 7, refs: { claimId: 'cl-4', routeId: 'r3' } },
  { id: 'bp-4', col: 'question', by: 'critic', text: '随机微积分是否应拆分为金融工程进阶选修，本科主干先用二叉树离散定价？', at: isoAt(216), seq: 8, to: 'lead', answered: true, refs: { claimId: 'cl-7' } },
  { id: 'bp-5', col: 'decision', by: 'verifier', text: '全部 12 份一手原件与章节引文核验完毕，已写入 Case Vault 并触发定稿编译。', at: isoAt(280), seq: 9, refs: { taskId: 'task-verify' }, scope: { planVersion: 1 } },
];

const PACK_ITEMS: Research.Entry[] = [
  {
    key: `pack:${RUN_ID}:pk-1`,
    runId: RUN_ID,
    deliveryVersion: 1,
    live: false,
    reverseCitations: [{ version: 1, sectionId: 'sec-1', heading: '一、四支柱课程骨架与核心原件矩阵', paragraphId: 'p1', anchor: '[^c1]', domId: 'v1-sec-1-p1-c1-1' }],
    kind: 'pack',
    item: {
      itemId: 'pk-1',
      evidenceId: 'ev-1',
      docId: 'doc-mit-1401',
      probeId: 'pr-1',
      targetId: 'r1',
      requirementId: 'req-pdf',
      kind: 'direct_pdf',
      tag: 'PDF · Syllabus',
      sha256: 'a91f0c44b28e110d7e8d9103f1a4b82e',
      mime: 'application/pdf',
      bytes: 2_845_120,
      sourceUrl: 'https://ocw.mit.edu/courses/14-01-principles-of-microeconomics/lecture-notes.pdf',
      finalUrl: 'https://ocw.mit.edu/courses/14-01-principles-of-microeconomics/lecture-notes.pdf',
      fetchedAt: isoAt(65),
      sourceTier: 'official',
      measurements: { pages: 184, verified: true },
      downloadUrl: '',
    },
  },
  {
    key: `pack:${RUN_ID}:pk-2`,
    runId: RUN_ID,
    deliveryVersion: 1,
    live: false,
    reverseCitations: [{ version: 1, sectionId: 'sec-3', heading: '三、可复现实证实验与开源代码仓库', paragraphId: 'p1', anchor: '[^c4]', domId: 'v1-sec-3-p1-c4-1' }],
    kind: 'pack',
    item: {
      itemId: 'pk-2',
      evidenceId: 'ev-4',
      docId: 'doc-quantecon',
      probeId: 'pr-2',
      targetId: 'r3',
      requirementId: 'req-repo',
      kind: 'git_repo',
      tag: 'GitHub · Python Labs',
      sha256: 'd73c98ab104fe2038bc194a0f82e3120',
      mime: 'application/x-git',
      bytes: 18_420_000,
      sourceUrl: 'https://github.com/QuantEcon/lecture-python.myst',
      finalUrl: 'https://github.com/QuantEcon/lecture-python.myst',
      fetchedAt: isoAt(150),
      sourceTier: 'official',
      measurements: { notebooks: 64, stars: 3820 },
      downloadUrl: '',
    },
  },
  {
    key: `pack:${RUN_ID}:pk-3`,
    runId: RUN_ID,
    deliveryVersion: 1,
    live: false,
    reverseCitations: [{ version: 1, sectionId: 'sec-1', heading: '一、四支柱课程骨架与核心原件矩阵', paragraphId: 'p2', anchor: '[^c2]', domId: 'v1-sec-1-p2-c2-1' }],
    kind: 'pack',
    item: {
      itemId: 'pk-3',
      evidenceId: 'ev-5',
      docId: 'doc-mit-15401',
      probeId: 'pr-3',
      targetId: 'r1',
      requirementId: 'req-video',
      kind: 'captioned_video',
      tag: 'Video · MIT OCW',
      sha256: 'c20911be45df83a79012f61b09ee4412',
      mime: 'text/vtt',
      bytes: 1_240_900,
      sourceUrl: 'https://ocw.mit.edu/courses/15-401-finance-theory-i-fall-2008/',
      finalUrl: 'https://ocw.mit.edu/courses/15-401-finance-theory-i-fall-2008/',
      fetchedAt: isoAt(120),
      sourceTier: 'official',
      measurements: { lectures: 22, captions: true },
      downloadUrl: '',
    },
  },
  {
    key: `pack:${RUN_ID}:pk-4`,
    runId: RUN_ID,
    deliveryVersion: 1,
    live: false,
    reverseCitations: [{ version: 1, sectionId: 'sec-3', heading: '三、可复现实证实验与开源代码仓库', paragraphId: 'p1', anchor: '[^c4]', domId: 'v1-sec-3-p1-c4-1' }],
    kind: 'pack',
    item: {
      itemId: 'pk-4',
      evidenceId: 'ev-11',
      docId: 'doc-causality',
      probeId: 'pr-4',
      targetId: 'r3',
      requirementId: 'req-repo',
      kind: 'git_repo',
      tag: 'GitHub · Econometrics',
      sha256: 'f4920a18bc731109e245c8a10b33e712',
      mime: 'application/x-git',
      bytes: 9_150_000,
      sourceUrl: 'https://github.com/matheusfacure/python-causality-handbook',
      finalUrl: 'https://github.com/matheusfacure/python-causality-handbook',
      fetchedAt: isoAt(165),
      sourceTier: 'official',
      measurements: { chapters: 25, stars: 8450 },
      downloadUrl: '',
    },
  },
];

function buildVaultEntries(): Research.Entry[] {
  const claimEntries: Research.Entry[] = CLAIMS_LIST.map((claim) => {
    const revHit: Research.Hit[] =
      claim.id === 'cl-1'
        ? [{ version: 1, sectionId: 'sec-1', heading: '一、四支柱课程骨架与核心原件矩阵', paragraphId: 'p1', anchor: '[^c1]', domId: 'v1-sec-1-p1-c1-1' }]
        : claim.id === 'cl-2'
          ? [{ version: 1, sectionId: 'sec-1', heading: '一、四支柱课程骨架与核心原件矩阵', paragraphId: 'p2', anchor: '[^c2]', domId: 'v1-sec-1-p2-c2-1' }]
          : claim.id === 'cl-3'
            ? [{ version: 1, sectionId: 'sec-2', heading: '二、新古典主干与行为金融的反例对照', paragraphId: 'p1', anchor: '[^c3]', domId: 'v1-sec-2-p1-c3-1' }]
            : claim.id === 'cl-4'
              ? [{ version: 1, sectionId: 'sec-3', heading: '三、可复现实证实验与开源代码仓库', paragraphId: 'p1', anchor: '[^c4]', domId: 'v1-sec-3-p1-c4-1' }]
              : [];
    return {
      key: `claim:${RUN_ID}:${claim.id}`,
      runId: RUN_ID,
      deliveryVersion: 1,
      live: false,
      reverseCitations: revHit,
      kind: 'claim',
      claim,
      group: claim.status === 'verified' ? 'verified' : claim.status === 'disputed' ? 'disputed' : 'other',
      reviews: REVIEWS_LIST.filter((r) => r.claimId === claim.id),
      evidenceKeys: claim.evidenceIds.map((eid) => `evidence:${RUN_ID}:${eid}`),
    };
  });

  const evidenceEntries: Research.Entry[] = EVIDENCE_LIST.map((evidence) => ({
    key: `evidence:${RUN_ID}:${evidence.id}`,
    runId: RUN_ID,
    deliveryVersion: 1,
    live: false,
    reverseCitations:
      evidence.id === 'ev-1' || evidence.id === 'ev-2'
        ? [{ version: 1, sectionId: 'sec-1', heading: '一、四支柱课程骨架与核心原件矩阵', paragraphId: 'p1', anchor: '[^c1]', domId: 'v1-sec-1-p1-c1-1' }]
        : evidence.id === 'ev-3' || evidence.id === 'ev-5' || evidence.id === 'ev-10'
          ? [{ version: 1, sectionId: 'sec-1', heading: '一、四支柱课程骨架与核心原件矩阵', paragraphId: 'p2', anchor: '[^c2]', domId: 'v1-sec-1-p2-c2-1' }]
          : evidence.id === 'ev-7' || evidence.id === 'ev-8'
            ? [{ version: 1, sectionId: 'sec-2', heading: '二、新古典主干与行为金融的反例对照', paragraphId: 'p1', anchor: '[^c3]', domId: 'v1-sec-2-p1-c3-1' }]
            : [{ version: 1, sectionId: 'sec-3', heading: '三、可复现实证实验与开源代码仓库', paragraphId: 'p1', anchor: '[^c4]', domId: 'v1-sec-3-p1-c4-1' }],
    kind: 'evidence',
    evidence,
    packKeys: PACK_ITEMS.filter((p) => p.kind === 'pack' && p.item.evidenceId === evidence.id).map((p) => p.key),
  }));

  const labEntry: Research.Entry = {
    key: 'lab:demo-lab-econ-01:iter-3',
    runId: 'demo-lab-econ-01',
    deliveryVersion: 1,
    live: false,
    reverseCitations: [],
    kind: 'lab',
    iteration: 3,
    metric: 0.94,
    conclusion: '四支柱课程材料组合对名校核心考纲覆盖率达到 94.0%，且开源复现率 100%。',
  };

  return [...claimEntries, ...evidenceEntries, ...PACK_ITEMS, labEntry];
}

const JUNK_ENTRIES: Research.Entry[] = [
  {
    key: `junk:${RUN_ID}:jk-1`,
    runId: RUN_ID,
    deliveryVersion: 1,
    live: false,
    reverseCitations: [],
    kind: 'junk',
    junkId: 'jk-1',
    name: 'aggregator-finance-blog-list.html',
    reason: '二手搬运聚合帖，缺少一手教材页码与原件链接',
    sha256: '11a2b3c4d5e6f7081928374655647382',
    bytes: 42_180,
    downloadable: true,
  },
];

function makeCompletedSnapshot(dossierId: string): SwarmSnapshot {
  const run: SwarmRun = {
    id: RUN_ID,
    dossierId,
    question: TOPIC,
    state: 'done',
    phase: 'cross',
    round: 3,
    planVersion: 1,
    limits: { rounds: 4, minutes: 30 },
    used: { rounds: 3, activeMs: 320_000, cost: { value: 0.68, known: true }, tokens: 186_400 },
    members: { used: 6, max: 16 },
    stateReason: '已完成 · 10 条结论与 12 份一手原件已核验入库',
    endReason: 'answered',
    startedAt: isoAt(0),
    endedAt: isoAt(320),
    driverVersion: 2,
  };
  return {
    run,
    plan: PLAN,
    members: [
      mkMember('lead', 'lead', '负责人', 'idle', ['协调', '汇总']),
      mkMember('r1-primary', 'researcher', 'r1-primary · 一手原件', 'idle', ['r1', '教材']),
      mkMember('r2-counter', 'researcher', 'r2-counter · 学派反例', 'idle', ['r2', '反证']),
      mkMember('r3-context', 'researcher', 'r3-context · 名校实证', 'idle', ['r3', '大纲']),
      mkMember('critic', 'critic', 'critic · 同行反驳', 'idle', ['审查']),
      mkMember('verifier', 'verifier', 'verifier · 页码核实', 'idle', ['核验']),
    ],
    tasks: [
      mkTask('task-root', { parentId: null, kind: 'root', title: '总控：构建大学级经济金融系统课程材料库', owner: 'lead', board: 'completed', state: 'delivered', round: 3, updatedAt: isoAt(320) }),
      mkTask('task-r1', { kind: 'research', title: 'r1｜核心经典教材与 PDF 讲义原件', routeId: 'r1', owner: 'r1-primary', board: 'completed', state: 'delivered', round: 1, submissions: ['sub-r1'], updatedAt: isoAt(75) }),
      mkTask('task-r2', { kind: 'research', title: 'r2｜行为金融反例与本土化教学边界', routeId: 'r2', owner: 'r2-counter', board: 'completed', state: 'delivered', round: 2, submissions: ['sub-r2'], updatedAt: isoAt(140) }),
      mkTask('task-r3', { kind: 'research', title: 'r3｜名校公开课大纲与开源实证仓库', routeId: 'r3', owner: 'r3-context', board: 'completed', state: 'delivered', round: 2, submissions: ['sub-r3'], updatedAt: isoAt(175) }),
      mkTask('task-critic', { kind: 'review', title: '反驳审查：前置数学坡度与学派平衡', owner: 'critic', board: 'completed', state: 'delivered', round: 2, dependsOn: ['task-r1', 'task-r2', 'task-r3'], updatedAt: isoAt(215) }),
      mkTask('task-verify', { kind: 'verify', title: '原件核实：12 份教材/代码/大纲逐项复验', owner: 'verifier', board: 'completed', state: 'delivered', round: 3, dependsOn: ['task-critic'], updatedAt: isoAt(275) }),
    ],
    routes: [
      { id: 'r1', title: '一手经典教材与原件', idea: PLAN.routes[0].idea, approachFamily: PLAN.routes[0].differsBy, tags: ['教材', 'PDF'], state: 'merged', taskIds: ['task-r1'], memberIds: ['r1-primary'] },
      { id: 'r2', title: '学派反例与方法论边界', idea: PLAN.routes[1].idea, approachFamily: PLAN.routes[1].differsBy, tags: ['反例', '行为金融'], state: 'merged', taskIds: ['task-r2'], memberIds: ['r2-counter'] },
      { id: 'r3', title: '名校大纲与实证实验', idea: PLAN.routes[2].idea, approachFamily: PLAN.routes[2].differsBy, tags: ['大纲', 'GitHub'], state: 'merged', taskIds: ['task-r3'], memberIds: ['r3-context'] },
    ],
    posts: FULL_POSTS,
    claims: CLAIMS_LIST,
    evidence: EVIDENCE_LIST,
    reviews: REVIEWS_LIST,
    interventions: [],
    report: FULL_REPORT,
    coverage: FULL_REPORT.coverage,
    pendingApprovals: [],
    cursor: 10,
    archiveState: 'published',
  };
}

export interface TourResearchBundle {
  caseClient: ResearchCaseClient;
  swarmAdapter: SwarmAdapter;
  createSwarmAdapter: (targetDossierId: string, selectedRunId?: string | null) => SwarmAdapter;
  readAdapter: ReadAdapter;
  triggerReplay: () => void;
  resetReplay: () => void;
  dispose: () => void;
}

export function createTourResearchBundle(dossierId: string): TourResearchBundle {
  const hub = createHub();
  let replayTimers: ReturnType<typeof setTimeout>[] = [];
  let seq = 100;
  let compileSeqNum = 1;
  let appliedSeqNum = 1;
  let activeMasterVersion = 1;
  let runState: SwarmRun['state'] = 'done';
  let runRound = 3;

  const masters = new Map<number, Research.Master>();
  const makeMaster = (version: number, fromVersion: number | null, triggerKind: Research.Trigger): Research.Master => ({
    version,
    fromVersion,
    title: TOPIC,
    formatLabel: 'WSJ / NYT 深度研报定稿',
    createdAt: isoAt(320 + version * 60),
    triggerKind,
    changeSummary:
      version === 1
        ? ['融合 3 条群研路线与 12 份一手原件', '明确 8 条已核实结论与 2 处边界分歧', '接入 QuantEcon 与 FRED 可复现实证栈']
        : ['完成 10× 群研全量复核与引文穿透校准', '更新随机微积分双轨分流建议', '固化 22 项结论与一手证据索引'],
    markdown: MASTER_MARKDOWN,
    structuredData: {
      sections: MASTER_SECTIONS,
      engine: 'magpie',
      blueprint: null,
    },
    citations: CITATIONS,
    disputesAndUnknowns: DISPUTES_AND_UNKNOWNS,
    sourceRunIds: [{ kind: 'swarm', runId: RUN_ID, version: 1, hash: 'sha256:econ-v1' }],
  });
  masters.set(1, makeMaster(1, null, 'swarm'));

  const vaultEntries = buildVaultEntries();

  const labRuns: Research.Lab[] = [
    {
      labRunId: 'demo-lab-econ-01',
      dossierId,
      goal: '评估经济金融核心教材与开源实证仓库对名校课程大纲的知识覆盖率（最大化 coverage_score）',
      metricName: 'coverage_score',
      direction: 'max',
      evalCommand: ['python3', '-I', '-B', 'eval.py'],
      budgetCny: 0,
      maxIterations: 3,
      maxSeconds: 120,
      timeoutSeconds: 20,
      seedRefs: [{ key: `evidence:${RUN_ID}:ev-1`, description: 'MIT 14.01 Syllabus' }],
      autoFuseMaster: true,
      state: 'completed',
      bestIteration: 3,
      bestMetric: 0.94,
      conclusion: '四支柱组合（Varian + Mankiw + Wooldridge + Cochrane/Hull + QuantEcon）覆盖率由 0.74 提升至 0.94。',
      errorCode: null,
      fuseRequested: true,
      createdAt: isoAt(340),
      startedAt: isoAt(342),
      endedAt: isoAt(365),
    },
  ];

  const labIterations: Record<string, Research.Iteration[]> = {
    'demo-lab-econ-01': [
      {
        iteration: 1,
        parentIteration: null,
        hypothesis: '基线：仅含微观与宏观两门基础教材，校验对 MIT/Yale/Stanford 大纲覆盖度',
        codeDiff: '--- a/src/syllabus_eval.py\n+++ b/src/syllabus_eval.py\n@@ -1 +1 @@\n-MODULES = []\n+MODULES = ["micro", "macro"]',
        stdout: 'Evaluated 50 canonical topics\nMETRIC=0.74\n',
        stderr: '',
        metric: 0.74,
        decision: 'baseline',
        snapshotHash: 'iter-1-hash',
        durationMs: 420,
        errorCode: null,
        createdAt: isoAt(345),
      },
      {
        iteration: 2,
        parentIteration: 1,
        hypothesis: '引入 Cochrane 随机折现因子框架与 MIT 15.401 金融理论',
        codeDiff: '--- a/src/syllabus_eval.py\n+++ b/src/syllabus_eval.py\n@@ -1 +1 @@\n-MODULES = ["micro", "macro"]\n+MODULES = ["micro", "macro", "asset_pricing", "corp_fin"]',
        stdout: 'Evaluated 50 canonical topics\nMETRIC=0.86\n',
        stderr: '',
        metric: 0.86,
        decision: 'kept',
        snapshotHash: 'iter-2-hash',
        durationMs: 480,
        errorCode: null,
        createdAt: isoAt(355),
      },
      {
        iteration: 3,
        parentIteration: 2,
        hypothesis: '补齐 Wooldridge 因果计量 + QuantEcon/FRED 开源实证与 Yale 行为金融对照',
        codeDiff: '--- a/src/syllabus_eval.py\n+++ b/src/syllabus_eval.py\n@@ -1 +1 @@\n-MODULES = ["micro", "macro", "asset_pricing", "corp_fin"]\n+MODULES = ["micro", "macro", "asset_pricing", "corp_fin", "econometrics_lab", "behavioral"]',
        stdout: 'Evaluated 50 canonical topics · 47/50 matched\nMETRIC=0.94\n',
        stderr: '',
        metric: 0.94,
        decision: 'kept',
        snapshotHash: 'iter-3-hash',
        durationMs: 510,
        errorCode: null,
        createdAt: isoAt(365),
      },
    ],
  };

  let interview: Research.Interview = {
    revision: 2,
    messages: [
      { role: 'user', text: TOPIC },
      { role: 'assistant', text: '已生成四支柱经济金融课程材料库蓝图并启动三路线并行群研，完成后已自动整编 WSJ/NYT 定稿 v1。' },
    ],
    blueprintSample: null,
    skillSlug: 'academic-brief',
    brief: TOPIC,
  };

  const initDoneView = () => {
    const snap = makeCompletedSnapshot(dossierId);
    runState = 'done';
    runRound = 3;
    hub.set((v) => ({
      ...v,
      snap,
      bus: FULL_BUS.slice(),
      conn: 'idle',
      thinking: false,
      error: null,
      dock: [
        { id: 'd0', kind: 'user', text: TOPIC, at: isoAt(0) },
        { id: 'd1', kind: 'agent', text: '已确认三路线计划（一手原件 / 学派反例 / 名校实证），5 位专员并行检索并完成逐页核验，结果已自动融合到「01 定稿」。', at: isoAt(5) },
      ],
    }));
  };

  initDoneView();

  const clearTimers = () => {
    for (const t of replayTimers) clearTimeout(t);
    replayTimers = [];
  };

  const emit = (type: SwarmEventType, data: unknown) => {
    seq += 1;
    const at = new Date().toISOString();
    const payload =
      type === 'bus'
        ? { ...(data as object), seq, at }
        : type === 'post'
          ? { ...(data as object), seq }
          : data;
    hub.set((v) =>
      applyEvent(v, {
        seq,
        at,
        runId: RUN_ID,
        dossierId,
        type,
        data: payload,
      } as SwarmEvent),
    );
  };

  /** 6-second 10× fast-forward Swarm progression: idle → working → done, claims+evidence 0 → 8 → 16 → 22, Master compiles cleanly. */
  const triggerReplay = () => {
    clearTimers();
    const t0 = Date.now();
    compileSeqNum += 1;
    runState = 'running';
    runRound = 1;

    const baseRun = (patch: Partial<SwarmRun>): SwarmRun => ({
      id: RUN_ID,
      dossierId,
      question: TOPIC,
      state: 'running',
      phase: 'independent',
      round: 1,
      planVersion: 1,
      limits: { rounds: 4, minutes: 30 },
      used: { rounds: 1, activeMs: Math.max(1000, (Date.now() - t0) * 10), cost: { value: 0.08, known: true }, tokens: 24_000 },
      members: { used: 6, max: 16 },
      startedAt: new Date(t0).toISOString(),
      endedAt: null,
      driverVersion: 2,
      ...patch,
    });

    // t = 0ms: reset to clean starting state (5 workers idle, 0 claims, 0 evidence)
    hub.set((v) => ({
      ...v,
      conn: 'live',
      thinking: false,
      error: null,
      bus: [
        {
          seq: ++seq,
          at: new Date(t0).toISOString(),
          type: 'broadcast',
          from: 'lead',
          to: 'board',
          text: '10× 群研回放启动：分配「一手原件 / 学派反例 / 名校实证 / 同行反驳 / 页码核实」5 席专员。',
          refs: { taskId: 'task-root' },
        },
      ],
      snap: {
        run: baseRun({ stateReason: '第 1 轮 · 正在派发 5 席专员任务' }),
        plan: PLAN,
        members: [
          mkMember('lead', 'lead', '负责人', 'running', ['协调']),
          mkMember('r1-primary', 'researcher', 'r1-primary · 一手原件', 'idle', ['r1']),
          mkMember('r2-counter', 'researcher', 'r2-counter · 学派反例', 'idle', ['r2']),
          mkMember('r3-context', 'researcher', 'r3-context · 名校实证', 'idle', ['r3']),
          mkMember('critic', 'critic', 'critic · 同行反驳', 'idle', ['审查']),
          mkMember('verifier', 'verifier', 'verifier · 页码核实', 'idle', ['核验']),
        ],
        tasks: [
          mkTask('task-root', { parentId: null, kind: 'root', title: '总控：构建大学级经济金融系统课程材料库', owner: 'lead', board: 'in_progress', state: 'doing' }),
          mkTask('task-r1', { title: 'r1｜核心经典教材与 PDF 讲义原件', routeId: 'r1', state: 'open' }),
          mkTask('task-r2', { title: 'r2｜行为金融反例与本土化教学边界', routeId: 'r2', state: 'open' }),
          mkTask('task-r3', { title: 'r3｜名校公开课大纲与开源实证仓库', routeId: 'r3', state: 'open' }),
          mkTask('task-critic', { kind: 'review', title: '反驳审查：前置数学坡度与学派平衡', state: 'blocked', dependsOn: ['task-r1', 'task-r2', 'task-r3'] }),
          mkTask('task-verify', { kind: 'verify', title: '原件核实：12 份教材/代码/大纲逐项复验', state: 'blocked', dependsOn: ['task-critic'] }),
        ],
        routes: [
          { id: 'r1', title: '一手经典教材与原件', idea: PLAN.routes[0].idea, approachFamily: PLAN.routes[0].differsBy, tags: ['教材'], state: 'active', taskIds: ['task-r1'], memberIds: ['r1-primary'] },
          { id: 'r2', title: '学派反例与方法论边界', idea: PLAN.routes[1].idea, approachFamily: PLAN.routes[1].differsBy, tags: ['反例'], state: 'active', taskIds: ['task-r2'], memberIds: ['r2-counter'] },
          { id: 'r3', title: '名校大纲与实证实验', idea: PLAN.routes[2].idea, approachFamily: PLAN.routes[2].differsBy, tags: ['大纲'], state: 'active', taskIds: ['task-r3'], memberIds: ['r3-context'] },
        ],
        posts: [],
        claims: [],
        evidence: [],
        reviews: [],
        interventions: [],
        report: null,
        pendingApprovals: [],
        cursor: seq,
        archiveState: 'pending',
      },
    }));

    const at = (ms: number, fn: () => void) => {
      replayTimers.push(setTimeout(fn, ms));
    };

    // t = 600ms: 3 researchers transition idle -> running & claim tasks
    at(600, () => {
      emit('member', mkMember('r1-primary', 'researcher', 'r1-primary · 一手原件', 'running', ['r1'], { taskId: 'task-r1', summary: '检索 MIT 14.01 / Varian / Cochrane' }));
      emit('member', mkMember('r2-counter', 'researcher', 'r2-counter · 学派反例', 'running', ['r2'], { taskId: 'task-r2', summary: '收集行为金融反例与边界条件' }));
      emit('member', mkMember('r3-context', 'researcher', 'r3-context · 名校实证', 'running', ['r3'], { taskId: 'task-r3', summary: '抽取 MIT 15.401 / QuantEcon 仓库' }));
      emit('task', mkTask('task-r1', { revision: 2, title: 'r1｜核心经典教材与 PDF 讲义原件', routeId: 'r1', owner: 'r1-primary', board: 'in_progress', state: 'doing' }));
      emit('task', mkTask('task-r2', { revision: 2, title: 'r2｜行为金融反例与本土化教学边界', routeId: 'r2', owner: 'r2-counter', board: 'in_progress', state: 'doing' }));
      emit('task', mkTask('task-r3', { revision: 2, title: 'r3｜名校公开课大纲与开源实证仓库', routeId: 'r3', owner: 'r3-context', board: 'in_progress', state: 'doing' }));
      emit('bus', { from: 'r1-primary', to: 'lead', type: 'claim', text: '已认领 r1，正在并行核验微观/宏观/资产定价经典教材原件。', refs: { taskId: 'task-r1' }, delivery: 'received' });
      emit('bus', { from: 'r2-counter', to: 'lead', type: 'claim', text: '已认领 r2，切入 Yale ECON 252 与套利限制反证文献。', refs: { taskId: 'task-r2' }, delivery: 'received' });
    });

    // t = 1600ms: First wave (0 -> 8 items: 4 evidence + 4 claims)
    at(1600, () => {
      for (const ev of EVIDENCE_LIST.slice(0, 4)) emit('evidence', ev);
      for (const cl of CLAIMS_LIST.slice(0, 4)) emit('claim', { ...cl, status: 'candidate' as const });
      emit('task', mkTask('task-r1', { revision: 3, title: 'r1｜核心经典教材与 PDF 讲义原件', routeId: 'r1', owner: 'r1-primary', board: 'completed', state: 'delivered', submissions: ['sub-r1'] }));
      emit('member', mkMember('r1-primary', 'researcher', 'r1-primary · 一手原件', 'idle', ['r1']));
      emit('bus', { from: 'r1-primary', to: 'lead', type: 'deliver', text: '交付 r1：一手教材与 MIT 讲义入库（已累计 8 条结论/证据）。', refs: { taskId: 'task-r1', claimId: 'cl-1' }, delivery: 'received' });
      emit('post', FULL_POSTS[0]);
      emit('run', baseRun({ round: 1, used: { rounds: 1, activeMs: 95_000, cost: { value: 0.24, known: true }, tokens: 68_000 }, stateReason: '第 1 轮 · 证据与结论已累计 8 项' }));
    });

    // t = 2900ms: Second wave (8 -> 16 items: 8 evidence + 8 claims) + critic starts
    at(2900, () => {
      runRound = 2;
      for (const ev of EVIDENCE_LIST.slice(4, 8)) emit('evidence', ev);
      for (const cl of CLAIMS_LIST.slice(4, 8)) emit('claim', { ...cl, status: 'candidate' as const });
      emit('task', mkTask('task-r2', { revision: 3, title: 'r2｜行为金融反例与本土化教学边界', routeId: 'r2', owner: 'r2-counter', board: 'completed', state: 'delivered', submissions: ['sub-r2'] }));
      emit('task', mkTask('task-r3', { revision: 3, title: 'r3｜名校公开课大纲与开源实证仓库', routeId: 'r3', owner: 'r3-context', board: 'completed', state: 'delivered', submissions: ['sub-r3'] }));
      emit('member', mkMember('r2-counter', 'researcher', 'r2-counter · 学派反例', 'idle', ['r2']));
      emit('member', mkMember('r3-context', 'researcher', 'r3-context · 名校实证', 'idle', ['r3']));
      emit('task', mkTask('task-critic', { revision: 2, kind: 'review', title: '反驳审查：前置数学坡度与学派平衡', owner: 'critic', board: 'in_progress', state: 'doing', dependsOn: ['task-r1', 'task-r2', 'task-r3'] }));
      emit('member', mkMember('critic', 'critic', 'critic · 同行反驳', 'running', ['审查'], { taskId: 'task-critic', summary: '交叉审查前置数学深度与反例覆盖' }));
      emit('bus', { from: 'r2-counter', to: 'lead', type: 'deliver', text: '交付 r2 & r3：名校大纲与行为金融对照合流（已累计 16 条结论/证据）。', refs: { taskId: 'task-r2', claimId: 'cl-3' }, delivery: 'received' });
      emit('post', FULL_POSTS[1]);
      emit('post', FULL_POSTS[2]);
      emit('run', baseRun({ round: 2, phase: 'cross', used: { rounds: 2, activeMs: 185_000, cost: { value: 0.46, known: true }, tokens: 128_000 }, stateReason: '第 2 轮 · 反驳席交叉审查中（16 项入库）' }));
    });

    // t = 4200ms: Critic delivers refute, verifier starts (16 -> 20 items)
    at(4200, () => {
      for (const ev of EVIDENCE_LIST.slice(8, 10)) emit('evidence', ev);
      for (const cl of CLAIMS_LIST.slice(8, 10)) emit('claim', { ...cl, status: 'candidate' as const });
      emit('review', REVIEWS_LIST[2]);
      emit('claim', CLAIMS_LIST[6]); // disputed
      emit('task', mkTask('task-critic', { revision: 3, kind: 'review', title: '反驳审查：前置数学坡度与学派平衡', owner: 'critic', board: 'completed', state: 'delivered' }));
      emit('member', mkMember('critic', 'critic', 'critic · 同行反驳', 'idle', ['审查']));
      emit('task', mkTask('task-verify', { revision: 2, kind: 'verify', title: '原件核实：12 份教材/代码/大纲逐项复验', owner: 'verifier', board: 'in_progress', state: 'doing', dependsOn: ['task-critic'] }));
      emit('member', mkMember('verifier', 'verifier', 'verifier · 页码核实', 'running', ['核验'], { taskId: 'task-verify', summary: '逐页复验原件与开源仓库许可' }));
      emit('bus', { from: 'critic', to: 'verifier', type: 'refute', text: '反驳完成：标明 Itô 引理双轨分歧，移交 verifier 逐页核验。', refs: { taskId: 'task-critic', claimId: 'cl-7', reviewId: 'rv-3' }, delivery: 'received' });
      emit('post', FULL_POSTS[3]);
    });

    // t = 5200ms: Verifier finishes (20 -> 22 items: 10 claims + 12 evidence), verified status set
    at(5200, () => {
      runRound = 3;
      for (const ev of EVIDENCE_LIST.slice(10, 12)) emit('evidence', ev);
      for (const rv of [REVIEWS_LIST[0], REVIEWS_LIST[1], REVIEWS_LIST[3]]) emit('review', rv);
      for (const cl of CLAIMS_LIST) emit('claim', cl);
      emit('task', mkTask('task-verify', { revision: 3, kind: 'verify', title: '原件核实：12 份教材/代码/大纲逐项复验', owner: 'verifier', board: 'completed', state: 'delivered' }));
      emit('member', mkMember('verifier', 'verifier', 'verifier · 页码核实', 'idle', ['核验']));
      emit('bus', { from: 'verifier', to: 'board', type: 'verify', text: '核实通过：全部 22 项结论与一手原件复验完毕，正在整编定稿。', refs: { taskId: 'task-verify', reviewId: 'rv-1' }, delivery: 'received' });
      emit('post', FULL_POSTS[4]);
    });

    // t = 6000ms: Done + Master compiled cleanly!
    at(RESEARCH_REPLAY_DURATION_MS, () => {
      runState = 'done';
      appliedSeqNum = compileSeqNum;
      emit('task', mkTask('task-root', { parentId: null, revision: 3, kind: 'root', title: '总控：构建大学级经济金融系统课程材料库', owner: 'lead', board: 'completed', state: 'delivered', round: 3 }));
      emit('member', mkMember('lead', 'lead', '负责人', 'idle', ['协调', '汇总']));
      emit('report', FULL_REPORT);
      emit('run', baseRun({
        state: 'done',
        phase: 'cross',
        round: 3,
        endReason: 'answered',
        endedAt: new Date().toISOString(),
        used: { rounds: 3, activeMs: 320_000, cost: { value: 0.68, known: true }, tokens: 186_400 },
        stateReason: '已完成 · 10 条结论与 12 份原件已整编为定稿 v1',
      }));
      emit('bus', { from: 'lead', to: 'all', type: 'broadcast', text: '群研定稿编译完成：WSJ 研报版式与 Case Vault 证据链全部就绪。', refs: { taskId: 'task-root' } });
      hub.set((v) => ({ ...v, conn: 'idle', snap: v.snap ? { ...v.snap, archiveState: 'published', coverage: FULL_REPORT.coverage } : v.snap }));
    });
  };

  const resetReplay = () => {
    clearTimers();
    appliedSeqNum = compileSeqNum;
    initDoneView();
  };

  const swarmAdapter: SwarmAdapter = {
    async load() {
      if (!hub.get().snap) initDoneView();
    },
    subscribe(on) {
      return hub.subscribe(on);
    },
    async timeline(after) {
      return { entries: hub.get().bus.filter((b) => b.seq > after), next: null };
    },
    async memberLog(memberId) {
      const items: MemberLogItem[] = [
        { seq: 1, at: isoAt(12), kind: 'input', text: `收到负责人派发路线：${memberId} 独立执行一手来源检索与验证。` },
        { seq: 2, at: isoAt(35), kind: 'tool', text: '检索 MIT OCW / Open Yale / GitHub 学术仓库', tool: { name: 'academic_search', state: 'done', args: '{"topic":"economics finance curriculum"}', result: '18 条一手来源' } },
        { seq: 3, at: isoAt(65), kind: 'source', text: '核对原件目录、PDF 讲义与开源许可协议（CC-BY-SA / MIT）。' },
        { seq: 4, at: isoAt(95), kind: 'output', text: `${memberId} 已将结构化结论与引文提交至研究黑板。` },
      ];
      return { items, next: null };
    },
    async send(text) {
      hub.set((v) => ({
        ...v,
        dock: [
          ...v.dock,
          { id: `u-${Date.now()}`, kind: 'user', text, at: new Date().toISOString() },
          { id: `a-${Date.now() + 1}`, kind: 'agent', text: '演示模式已记录你的追问：本案卷已完成 5 席专员交叉核验，结果已同步至「01 定稿」与「03 证据库」。', at: new Date().toISOString() },
        ],
      }));
    },
    async answer() {},
    async post(text) {
      const p: BoardPost = {
        id: `bp-u-${Date.now()}`,
        col: 'question',
        by: 'user',
        text,
        at: new Date().toISOString(),
        seq: ++seq,
        to: text.match(/@(\S+)/)?.[1] ?? null,
        refs: {},
      };
      emit('post', p);
      return p;
    },
    async intervene(kind, extra = {}) {
      const iv: Intervention = {
        id: `iv-${Date.now()}`,
        kind,
        text: extra.text,
        state: 'applied',
        result: '演示模式已执行指令。',
        at: new Date().toISOString(),
      };
      emit('intervention', iv);
      return iv;
    },
    async decideCard() {},
    async confirmPlan() {
      triggerReplay();
    },
    async report() {
      return hub.get().snap?.report ?? FULL_REPORT;
    },
    async evidencePack(version): Promise<EvidencePackManifest> {
      return {
        schemaVersion: 1,
        runId: RUN_ID,
        dossierId,
        version,
        freezeSeq: seq,
        createdAt: isoAt(300),
        reportRef: '',
        items: PACK_ITEMS.map((e) => (e.kind === 'pack' ? e.item : null)).filter((x): x is NonNullable<typeof x> => Boolean(x)),
      };
    },
    async claim(claimId): Promise<ClaimDetail> {
      const snap = hub.get().snap ?? makeCompletedSnapshot(dossierId);
      const claim = snap.claims.find((c) => c.id === claimId) ?? CLAIMS_LIST[0];
      const task = snap.tasks.find((t) => t.id === claim.taskId);
      const member = snap.members.find((m) => m.id === claim.author);
      return {
        claim,
        evidence: snap.evidence.filter((e) => claim.evidenceIds.includes(e.id)),
        reviews: snap.reviews.filter((r) => r.claimId === claim.id),
        task: task ? { id: task.id, title: task.title, state: task.state, routeId: task.routeId } : null,
        member: member ? { id: member.id, label: member.label, role: member.role } : null,
      };
    },
    async evidence(evidenceId): Promise<EvidenceDetail> {
      const snap = hub.get().snap ?? makeCompletedSnapshot(dossierId);
      const evidence = snap.evidence.find((e) => e.id === evidenceId) ?? EVIDENCE_LIST[0];
      return {
        evidence,
        referencedBy: snap.claims
          .filter((c) => c.evidenceIds.includes(evidence.id))
          .map((c) => ({ claimId: c.id, claimVersion: c.version, text: c.text })),
      };
    },
    async readEvidence() {
      return { readDossierId: dossierId, resumed: true };
    },
  };

  const makeDetail = (): Research.Detail => ({
    dossier: {
      id: dossierId,
      bench: 'research',
      kind: 'topic',
      title: TOPIC,
      nameSource: 'user',
      intent: '构建覆盖微观、宏观、计量与资产定价的大学级经济金融系统课程材料库',
      lifecycle: 'active',
      deletion: 'none',
      createdAt: isoAt(0),
      updatedAt: isoAt(365),
      lastActivityAt: isoAt(365),
      progress: '定稿 v1 就绪',
      work: runState === 'running' ? { state: 'running', runId: RUN_ID, step: '群研回放中' } : { state: 'idle' },
      pending: 0,
      artifacts: { total: 4, byKind: { file: 4 } },
      version: 1,
    },
    caseKind: 'standalone',
    upstream: null,
    activeMasterVersion,
    updatedAt: isoAt(365),
    interview,
    deliverableBlueprint: null,
    runs: [
      {
        ...(hub.get().snap?.run ?? makeCompletedSnapshot(dossierId).run),
        state: runState,
        round: runRound,
        mode: 'discovery',
      },
    ],
    compileSeq: String(compileSeqNum),
    appliedSeq: String(appliedSeqNum),
    hasSources: true,
  });

  const caseClient: ResearchCaseClient = {
    generation: () => 1,
    async listCases() {
      const d = makeDetail();
      return {
        items: [
          {
            dossier: d.dossier,
            caseKind: d.caseKind,
            upstream: d.upstream,
            activeMasterVersion: d.activeMasterVersion,
            updatedAt: d.updatedAt,
          },
        ],
        next: null,
      };
    },
    async getCase() {
      return makeDetail();
    },
    async listSkills() {
      return {
        items: [
          {
            slug: 'academic-brief',
            formatLabel: 'WSJ / NYT 深度研报',
            sections: ['核心结论', '证据矩阵', '学派反例', '实证复现', '争议与边界'],
            style: '社论研报体，段落精炼且句句落至行内引文',
            lenses: ['一手来源优先', '反例并置', '开源可复现'],
            sample: MASTER_MARKDOWN.slice(0, 260),
            mode: 'discovery',
            builtin: true,
            revision: 1,
          },
        ],
      };
    },
    async getSkill(slug) {
      const res = await this.listSkills();
      return res.items.find((s) => s.slug === slug) ?? res.items[0];
    },
    async createSkill(template) {
      return { ...template, builtin: false, revision: 1 };
    },
    async updateSkill(slug, body) {
      return { ...body, slug, builtin: false, revision: body.revision + 1 };
    },
    async deleteSkill() {
      return { deleted: true };
    },
    async interview(_did, turn) {
      interview = {
        ...interview,
        revision: interview.revision + 1,
        messages: [
          ...interview.messages,
          { role: 'user', text: turn.message },
          { role: 'assistant', text: '已将你的补充要求纳入研究蓝图（演示模式）。点击「重新整编」或切至「02 群研」即可观察 10× 回放。' },
        ],
      };
      return interview;
    },
    async launchFromBlueprint() {
      triggerReplay();
      return { runId: RUN_ID, dossierId, mode: 'discovery' };
    },
    async supplement() {
      triggerReplay();
      return { runId: RUN_ID, dossierId, mode: 'supplement' };
    },
    async listMasters() {
      const items = [...masters.values()]
        .sort((a, b) => b.version - a.version)
        .map(({ markdown: _m, structuredData: _sd, citations: _c, disputesAndUnknowns: _d, sourceRunIds: _s, ...head }) => head);
      return { items, next: null };
    },
    async getMaster(_did, version = 'active') {
      const ver = version === 'active' ? activeMasterVersion : version;
      const master = masters.get(ver) ?? masters.get(1) ?? null;
      return {
        master,
        previousMarkdown: ver > 1 ? MASTER_PREVIOUS_MARKDOWN : null,
        previousCitations: ver > 1 ? CITATIONS.slice(0, 2) : [],
      };
    },
    async compileMaster() {
      compileSeqNum += 1;
      const nextVer = activeMasterVersion + 1;
      masters.set(nextVer, makeMaster(nextVer, activeMasterVersion, 'manual'));
      activeMasterVersion = nextVer;
      appliedSeqNum = compileSeqNum;
      return { compileSeq: String(compileSeqNum) };
    },
    async restoreMaster(_did, version) {
      const src = masters.get(version) ?? masters.get(1)!;
      const nextVer = activeMasterVersion + 1;
      const restored: Research.Master = {
        ...src,
        version: nextVer,
        fromVersion: activeMasterVersion,
        triggerKind: 'restore',
        structuredData: { ...src.structuredData, restoredFrom: version },
      };
      masters.set(nextVer, restored);
      activeMasterVersion = nextVer;
      return { master: restored, previousMarkdown: MASTER_PREVIOUS_MARKDOWN, previousCitations: CITATIONS };
    },
    async exportMaster(_did, version, format, fallbackName) {
      const m = masters.get(version) ?? masters.get(1)!;
      const blob = new Blob([`# ${m.title}\n\n${m.markdown}\n`], { type: 'text/markdown;charset=utf-8' });
      const ext = format === 'bundle' ? 'zip' : format;
      return { blob, filename: fallbackName ?? `econ-finance-master-v${version}.${ext}` };
    },
    async queryVault(_did, query = {}) {
      if (query.kind === 'junk') return { items: JUNK_ENTRIES, next: null };
      let items = vaultEntries;
      if (query.key) items = items.filter((e) => e.key === query.key);
      if (query.kind) items = items.filter((e) => e.kind === query.kind);
      return { items, next: null };
    },
    async downloadJunk(_did, _runId, _junkId, fallbackName) {
      return { blob: new Blob(['Filtered aggregator artifact (demo)\n'], { type: 'text/plain' }), filename: fallbackName ?? 'junk-demo.txt' };
    },
    async createLabRun(_did, input) {
      const labRunId = `demo-lab-${Date.now().toString(36)}`;
      const created: Research.Lab = {
        labRunId,
        dossierId,
        goal: input.goal,
        metricName: input.metricName,
        direction: input.direction,
        evalCommand: input.evalCommand,
        budgetCny: 0,
        maxIterations: input.maxIterations,
        maxSeconds: input.maxSeconds,
        timeoutSeconds: input.timeoutSeconds,
        seedRefs: input.seedRefs,
        autoFuseMaster: input.autoFuseMaster,
        state: 'completed',
        bestIteration: 1,
        bestMetric: 0.96,
        conclusion: '演示沙箱完成验证：指标收敛至 0.96。',
        errorCode: null,
        fuseRequested: false,
        createdAt: new Date().toISOString(),
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
      };
      labRuns.unshift(created);
      labIterations[labRunId] = [
        {
          iteration: 1,
          parentIteration: null,
          hypothesis: input.goal,
          codeDiff: '+ # demo sandbox run passed',
          stdout: 'METRIC=0.96\n',
          stderr: '',
          metric: 0.96,
          decision: 'kept',
          snapshotHash: 'demo-hash',
          durationMs: 310,
          errorCode: null,
          createdAt: new Date().toISOString(),
        },
      ];
      return created;
    },
    async listLabRuns() {
      return { items: labRuns.slice(), next: null };
    },
    async getLabRun(_did, labRunId) {
      return labRuns.find((l) => l.labRunId === labRunId) ?? labRuns[0];
    },
    async listLabIterations(_did, labRunId, after = -1) {
      const items = (labIterations[labRunId] ?? []).filter((it) => it.iteration > after);
      return { items };
    },
    async cancelLabRun(_did, labRunId) {
      const run = labRuns.find((l) => l.labRunId === labRunId) ?? labRuns[0];
      return { ...run, state: 'cancelled' };
    },
    async fuseLabRun(_did, labRunId) {
      const run = labRuns.find((l) => l.labRunId === labRunId);
      if (run) run.fuseRequested = true;
      return { labRunId, fuseRequested: true };
    },
  };

  const readAdapter: ReadAdapter = {
    kind: 'mock',
    async load(): Promise<ReadSnapshot> {
      return {
        dossier: { id: dossierId, title: TOPIC },
        paper: null,
        layers: [],
        quizzes: [],
        findings: [],
        anims: [],
        hasRepro: false,
        history: [],
        run: { state: 'idle', budgetCny: 5, spentCny: 0 },
      };
    },
    subscribe() {
      return () => {};
    },
    async clarify() {},
    async unchoose() {},
    async estimate() {
      return { id: 'demo-est', model: 'deepseek-v4.1-flash', maxCny: 0, steps: 1 };
    },
    async start() {},
    async cancel() {},
    async decide() {},
    async pick() {},
    async ask() {},
    async grade() {
      return 'ok';
    },
  };

  return {
    caseClient,
    swarmAdapter,
    createSwarmAdapter: () => swarmAdapter,
    readAdapter,
    triggerReplay,
    resetReplay,
    dispose: clearTimers,
  };
}
