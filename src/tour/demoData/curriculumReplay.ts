// Walkthrough Demo Mode — Curriculum Studio (CURR) LiveCurriculum Adapter + 10× Fast-Forward Replay
// Zero live backend requests, zero API cost, rich in-memory course: 「数理统计与概率论」.
import type {
  AnatomyProgressInfo,
  GameProgressInfo,
  LiveCurriculumAdapter,
  TtsAudioResult,
  TutorStreamHandlers,
} from '../../data/curriculum-live';

export const CURRICULUM_REPLAY_DURATION_MS = 5000;

const SUBJECT = '数理统计与概率论';
const BASE_TS = Date.UTC(2026, 11, 18, 9, 0, 0);
const isoAt = (min: number) => new Date(BASE_TS + min * 60_000).toISOString();

function makeSlides(unitTitle: string, lessonNo: string, lessonTitle: string, formulaLatex: string, bullets: string[]) {
  return {
    url: '',
    scenes: [
      {
        id: `sc-${lessonNo}-1`,
        type: 'slide',
        title: `${lessonTitle} · 核心直觉与定理框架`,
        narration: `欢迎进入《${unitTitle}》第 ${lessonNo} 节：${lessonTitle}。我们先从直觉与核心公式切入。`,
        content: {
          canvas: {
            viewportSize: 1000,
            viewportRatio: 0.5625,
            background: { type: 'solid', color: '#fbfaf6' },
            elements: [
              {
                id: 'el-kicker',
                type: 'text',
                left: 56,
                top: 40,
                width: 880,
                height: 36,
                defaultColor: '#ff7a1a',
                content: `<p style="font-size:14px;font-weight:700;letter-spacing:0.14em;">RHINE LAB · ${SUBJECT} · LESSON ${lessonNo}</p>`,
              },
              {
                id: 'el-title',
                type: 'text',
                left: 56,
                top: 84,
                width: 880,
                height: 64,
                defaultColor: '#141213',
                content: `<h1 style="font-size:34px;font-weight:800;margin:0;">${lessonTitle}</h1>`,
              },
              {
                id: 'el-band',
                type: 'shape',
                left: 56,
                top: 162,
                width: 888,
                height: 112,
                fill: '#f1efe9',
              },
              {
                id: 'el-formula',
                type: 'latex',
                left: 84,
                top: 184,
                width: 832,
                height: 68,
                align: 'center',
                color: '#141213',
                latex: formulaLatex,
              },
              {
                id: 'el-body',
                type: 'text',
                left: 56,
                top: 302,
                width: 888,
                height: 210,
                defaultColor: '#2a2826',
                content: `<ul style="font-size:20px;line-height:1.75;margin:0;padding-left:22px;">${bullets.map((b) => `<li>${b}</li>`).join('')}</ul>`,
              },
            ],
          },
        },
      },
      {
        id: `sc-${lessonNo}-2`,
        type: 'slide',
        title: `${lessonTitle} · 推导步骤与边界反例`,
        narration: '接下来我们对照 Casella & Berger 原书定理，拆解假设条件与常见误区。',
        content: {
          canvas: {
            viewportSize: 1000,
            viewportRatio: 0.5625,
            background: { type: 'solid', color: '#fbfaf6' },
            elements: [
              {
                id: 'el-h2',
                type: 'text',
                left: 56,
                top: 48,
                width: 880,
                height: 54,
                defaultColor: '#141213',
                content: `<h2 style="font-size:28px;font-weight:800;margin:0;">边界条件检验 · 为什么不能直接套结论？</h2>`,
              },
              {
                id: 'el-box',
                type: 'shape',
                left: 56,
                top: 126,
                width: 888,
                height: 356,
                fill: '#f3f1ec',
              },
              {
                id: 'el-detail',
                type: 'text',
                left: 84,
                top: 156,
                width: 832,
                height: 296,
                defaultColor: '#1e1c1a',
                content: `<p style="font-size:20px;line-height:1.8;"><strong>1. 独立同分布（i.i.d.）与有限方差：</strong>柯西分布（Cauchy）不存在数学期望，其样本均值不收敛到常数，大数定律在此失效。</p><p style="font-size:20px;line-height:1.8;"><strong>2. 样本量与偏态修正：</strong>强右偏分布下，n=30 的经验阈值并不足以让 CLT 近似成立，须结合 Berry-Esseen 界评估误差。</p>`,
              },
            ],
          },
        },
      },
      {
        id: `sc-${lessonNo}-3`,
        type: 'quiz',
        title: '随堂概念排雷',
        content: {
          type: 'quiz',
          question: '若独立同分布随机变量服从标准柯西分布，随着样本量 n → ∞，样本均值 X̄_n 的分布如何变化？',
          options: [
            { label: 'A', text: '依概率收敛至 0（弱大数定律成立）' },
            { label: 'B', text: '仍服从标准柯西分布，不会集中到任何常数' },
            { label: 'C', text: '渐近服从正态分布 N(0, 1/n)' },
          ],
          answer: 1,
          explanation: '标准柯西分布特征函数为 exp(-|t|)，n 个独立柯西均值特征函数依然是 exp(-|t|)，方差与期望皆不存在。',
        },
      },
    ],
  };
}

function buildDemoMaterials(verifiedCount: number) {
  const all = [
    {
      id: 'M01',
      type: 'textbook',
      title: 'Statistical Inference (2nd Edition)',
      authors: 'George Casella & Roger L. Berger',
      venue: 'Duxbury / Cengage',
      year: 2002,
      url: 'https://www.cengage.com/c/statistical-inference-2e-casella/',
      note: '数理统计金标准教材：覆盖指数族、充分统计量、Rao-Blackwell 与 Neyman-Pearson 引理。',
      reason: 'MIT / Stanford / 清华三校共识核心教材',
      status: 'kept',
      uploaded: false,
      evidencePack: true,
      chapters: ['Ch.1 Probability Theory', 'Ch.5 Properties of a Random Sample', 'Ch.7 Point Estimation', 'Ch.8 Hypothesis Testing'],
    },
    {
      id: 'M02',
      type: 'textbook',
      title: 'A First Course in Probability (10th Edition)',
      authors: 'Sheldon M. Ross',
      venue: 'Pearson',
      year: 2019,
      url: 'https://www.pearson.com/en-us/subject-catalog/p/first-course-in-probability-a/P200000006301',
      note: '组合概率、条件期望与极限定理直觉极佳，含大量经典贝叶斯建模例题。',
      reason: '概率直觉与习题训练主教材',
      status: 'kept',
      uploaded: false,
      evidencePack: true,
      chapters: ['Ch.3 Conditional Probability', 'Ch.7 Properties of Expectation', 'Ch.8 Limit Theorems'],
    },
    {
      id: 'M03',
      type: 'textbook',
      title: '概率论与数理统计（第五版）',
      authors: '盛骤 · 谢式千 · 潘承毅',
      venue: '高等教育出版社',
      year: 2020,
      url: 'https://www.hep.com.cn/',
      note: '国内高校规范术语与标准分布表对照，便于双语公式与考研/竞赛题型衔接。',
      reason: '中文规范术语与例题底座',
      status: verifiedCount >= 3 ? 'kept' : 'need_upload',
      uploaded: false,
      evidencePack: verifiedCount >= 3,
      chapters: ['第2章 随机变量及其分布', '第5章 大数定律及中心极限定理', '第7章 参数估计'],
    },
    {
      id: 'M04',
      type: 'video',
      title: 'MIT 18.650 Statistics for Applications (Philippe Rigollet)',
      authors: 'MIT OpenCourseWare',
      venue: 'MIT OCW',
      year: 2016,
      url: 'https://ocw.mit.edu/courses/18-650-statistics-for-applications-fall-2016/',
      note: '完整 24 讲英文字幕视频与讲义，严格推导 MLE 渐近正态性与 Fisher 信息量。',
      reason: '名校一线课堂推导示范',
      status: verifiedCount >= 4 ? 'kept' : 'need_upload',
      uploaded: false,
      evidencePack: verifiedCount >= 4,
      duration: '24 Lectures · 31h',
    },
    {
      id: 'M05',
      type: 'video',
      title: 'Harvard Stat 110: Probability (Joe Blitzstein)',
      authors: 'Harvard University',
      venue: 'HarvardX / YouTube',
      year: 2018,
      url: 'https://projects.iq.harvard.edu/stat110',
      note: '以故事证明法讲透条件概率、期望线性性与共轭先验。',
      reason: '最佳条件期望与直觉视频课',
      status: verifiedCount >= 5 ? 'kept' : 'need_upload',
      uploaded: false,
      evidencePack: verifiedCount >= 5,
      duration: '34 Lectures · 28h',
    },
    {
      id: 'M06',
      type: 'github',
      title: 'reinlab/prob-stats-interactive-labs',
      authors: 'MIT / Stanford / Open Stats Notebooks',
      venue: 'GitHub',
      year: 2026,
      url: 'https://github.com/prob-stats-interactive-labs',
      note: '可运行 Python 蒙特卡洛实验：CLT 抽样分布、极大似然优化与贝叶斯后验更新。',
      reason: '开源交互实验仓库',
      status: verifiedCount >= 6 ? 'kept' : 'need_upload',
      uploaded: false,
      evidencePack: verifiedCount >= 6,
      stars: 2480,
    },
  ];
  return all;
}

function buildDemoNodes(progressLevel: 0 | 1 | 2 | 3) {
  const u1Status = progressLevel >= 1 ? 'mastered' : 'learning';
  const u2Status = progressLevel >= 3 ? 'mastered' : 'learning';
  const u3Status = progressLevel >= 2 ? 'learning' : 'locked';
  const u4Status = progressLevel >= 3 ? 'learning' : 'locked';

  const makeLessonList = (unitId: string, unitTitle: string, titles: [string, string, string][], seenCount: number) =>
    titles.map(([no, title, anchor], idx) => ({
      no,
      title,
      anchor,
      gen: { status: 'succeeded', progress: 100 },
      progress: {
        page: 0,
        seen: idx < seenCount ? [0, 1, 2] : idx === seenCount ? [0] : [],
      },
      classroom:
        idx === 0
          ? makeSlides(
              unitTitle,
              no,
              title,
              unitId === 'U1'
                ? 'P(A \\mid B) = \\frac{P(B \\mid A)P(A)}{\\sum_i P(B \\mid A_i)P(A_i)}'
                : unitId === 'U2'
                  ? '\\frac{\\bar{X}_n - \\mu}{\\sigma / \\sqrt{n}} \\xrightarrow{d} \\mathcal{N}(0, 1)'
                  : '\\hat{\\theta}_{\\mathrm{MLE}} = \\arg\\max_{\\theta} \\sum_{i=1}^{n} \\ln f(x_i; \\theta)',
              [
                `主干定位：对接 ${anchor} 一手定理与证明脉络`,
                '结构拆解：先建立样本空间与测度直觉，再检验边界反例',
                '闭环验收：学完本节后可直接进入闭卷考场完成 3 题盲审',
              ],
            )
          : makeSlides(
              unitTitle,
              no,
              title,
              '\\mathbb{E}[X] = \\mathbb{E}[\\mathbb{E}[X \\mid Y]], \\quad \\mathrm{Var}(X) = \\mathbb{E}[\\mathrm{Var}(X\\mid Y)] + \\mathrm{Var}(\\mathbb{E}[X\\mid Y])',
              [
                `原书锚点：${anchor}`,
                '重点掌握条件期望全概率分解与方差分解（EVE 定律）',
                '可在右侧伴学区输入 /白板 展开可视化推导图',
              ],
            ),
    }));

  return [
    {
      id: 'U1',
      title: '概率空间与条件独立',
      summary: '从 Kolmogorov 公理化概率空间出发，掌握全概率公式、贝叶斯更新与条件独立结构。',
      status: u1Status,
      prerequisites: [],
      objectives: [
        '严格写出概率三元组 (Ω, F, P) 并识别 σ-代数边界',
        '熟练运用贝叶斯定理处理多阶段后验更新与基率谬误',
        '区分两两独立、相互独立与条件独立',
      ],
      materials: ['M01', 'M02', 'M05'],
      lessons: makeLessonList(
        'U1',
        '概率空间与条件独立',
        [
          ['01', 'Kolmogorov 公理化与事件域', 'M01 · Ch.1.2 / M02 · Ch.2'],
          ['02', '条件概率与贝叶斯推断直觉', 'M02 · Ch.3.3 / M05 · Lec 4'],
          ['03', '条件独立与 d-分离雏形', 'M01 · Ch.1.3'],
          ['04', '离散经典分布族（二项/泊松/几何）', 'M02 · Ch.4'],
          ['05', '概率母函数与随机和', 'M02 · Ch.7.5'],
          ['06', '单元综合例题与反例清单', 'M03 · 第1章'],
        ],
        progressLevel >= 1 ? 6 : 3,
      ),
      anchors: {
        textbookAnchors: [
          { materialId: 'M01', label: 'Casella & Berger §1.2.1', page: 'p.8–14', excerpt: 'A function P with domain B is called a probability function if it satisfies Kolmogorov Axioms.' },
        ],
        repoAnchors: [
          { materialId: 'M06', path: 'labs/01_bayes_updating.ipynb', lines: 'L12–L68', excerpt: 'Beta-Binomial conjugate sequential posterior simulator.' },
        ],
        videoAnchors: [
          { materialId: 'M05', title: 'Harvard Stat 110 · Lec 4 Conditional Probability', timestamp: '14:20–26:10' },
        ],
      },
    },
    {
      id: 'U2',
      title: '随机变量与极限定理',
      summary: '系统掌握多元联合分布、条件期望、大数定律（WLLN/SLLN）与中心极限定理（CLT）及其失效反例。',
      status: u2Status,
      prerequisites: ['U1'],
      objectives: [
        '运用变量变换法与雅可比行列式推导导出分布',
        '掌握大数定律四种收敛模式与中心极限定理误差界',
        '能够构造柯西分布反例说明无限方差导致的收敛失效',
      ],
      materials: ['M01', 'M02', 'M03', 'M06'],
      lessons: makeLessonList(
        'U2',
        '随机变量与极限定理',
        [
          ['01', '多元联合密度与雅可比变换', 'M01 · Ch.4.3'],
          ['02', '全期望与全方差公式（EVE 定律）', 'M05 · Lec 24'],
          ['03', '依概率收敛与几乎必然收敛', 'M01 · Ch.5.5'],
          ['04', '中心极限定理与 Berry-Esseen 界', 'M02 · Ch.8.3 / M06 · CLT Lab'],
          ['05', '特征函数与极限定理证明', 'M01 · Ch.2.3'],
          ['06', '重尾分布与 CLT 失效反例剖析', 'M06 · cauchy_fail.ipynb'],
        ],
        progressLevel >= 3 ? 6 : progressLevel >= 2 ? 4 : 2,
      ),
      anchors: {
        textbookAnchors: [
          { materialId: 'M01', label: 'Casella & Berger §5.5', page: 'p.232–240', excerpt: 'Convergence concepts: in probability, almost surely, and in distribution.' },
        ],
        repoAnchors: [
          { materialId: 'M06', path: 'labs/02_clt_berry_esseen.ipynb', lines: 'L1–L95', excerpt: 'Interactive sampling distribution convergence across Uniform, Exponential, and Cauchy.' },
        ],
        videoAnchors: [],
      },
    },
    {
      id: 'U3',
      title: '参数估计与假设检验',
      summary: '围绕充分统计量、极大似然估计（MLE）、Cramér-Rao 下界与 Neyman-Pearson 最强检验构建统计推断核心。',
      status: u3Status,
      prerequisites: ['U2'],
      objectives: [
        '利用因子分解定理求指数族充分完全统计量',
        '推导 MLE 的 Fisher 信息量与渐近正态置信区间',
        '构建似然比检验（LRT）并权衡第一类与第二类错误',
      ],
      materials: ['M01', 'M03', 'M04', 'M06'],
      lessons: makeLessonList(
        'U3',
        '参数估计与假设检验',
        [
          ['01', '极大似然估计与 Fisher 信息量', 'M01 · Ch.7.2 / M04 · Lec 5'],
          ['02', '充分统计量与 Rao-Blackwell 定理', 'M01 · Ch.6.2'],
          ['03', 'Cramér-Rao 不等式与有效估计量', 'M01 · Ch.7.3'],
          ['04', 'Neyman-Pearson 引理与似然比检验', 'M01 · Ch.8.3 / M04 · Lec 11'],
        ],
        progressLevel >= 3 ? 2 : 0,
      ),
      anchors: { textbookAnchors: [], repoAnchors: [], videoAnchors: [] },
    },
    {
      id: 'U4',
      title: '贝叶斯推断与线性模型',
      summary: '打通共轭先验、后验预测分布与最小二乘回归的几何投影视角，直连现代机器学习统计基础。',
      status: u4Status,
      prerequisites: ['U3'],
      objectives: [
        '建立共轭先验模型并推导 MAP 与后验均值估计',
        '从高斯-马尔可夫定理与投影矩阵视角理解线性回归',
      ],
      materials: ['M01', 'M04', 'M06'],
      lessons: makeLessonList(
        'U4',
        '贝叶斯推断与线性模型',
        [
          ['01', '共轭先验与贝叶斯风险最小化', 'M01 · Ch.7.2.3'],
          ['02', '高斯-马尔可夫定理与正交投影', 'M04 · Lec 17'],
        ],
        0,
      ),
      anchors: { textbookAnchors: [], repoAnchors: [], videoAnchors: [] },
    },
  ];
}

function buildExams() {
  return {
    U1: {
      id: 'EXAM-STAT-U1-01',
      nodeId: 'U1',
      calibratedDifficulty: 'L2',
      calibrationNote: '按当前 L2 规范实操与中等推导侧写命题，覆盖公理边界、贝叶斯更新与条件独立辨析。',
      questions: [
        {
          id: 'Q1',
          archetype: 'human_benchmark',
          max: 35,
          prompt:
            '某罕见病在人群中的真实患病率为 0.5%，检测试剂的灵敏度 P(+|D)=98%，特异度 P(-|D^c)=96%。(1) 请写出一名随机受检者初筛呈阳性时真实患病的后验概率 P(D|+)；(2) 若该受检者改用独立试剂复测仍呈阳性，后验概率跃升至多少？请简述基率谬误的直观含义。',
          rubric: '正确列出全概率分母并算得第一次约 10.96%、第二次约 75.1%，清晰解释先验基率影响。',
        },
        {
          id: 'Q2',
          archetype: 'concept_probe',
          max: 35,
          prompt:
            '构造一个包含 3 个事件 A, B, C 的反例，证明「两两独立」并不能推出「相互独立」，并说明在什么条件下 P(A∩B|C) = P(A|C)P(B|C) 成立。',
          rubric: '给出掷两枚均匀硬币（A=首次正面，B=次次正面，C=两次同面）等有效反例并准确区分条件独立。',
        },
        {
          id: 'Q3',
          archetype: 'applied_synthesis',
          max: 30,
          prompt:
            '在贝叶斯 A/B 测试中，假设转化率 θ ~ Beta(2, 8)，新观测到 20 次曝光中产生 6 次转化。(1) 写出后验分布参数；(2) 比较后验均值与极大似然估计（MLE）的差异并解释正则化效应。',
          rubric: '后验为 Beta(8, 22)，后验均值 8/30 ≈ 0.267，低于 MLE 0.30，体现先验向低转化率收缩。',
        },
      ],
      attempts: [],
    },
    U2: {
      id: 'EXAM-STAT-U2-01',
      nodeId: 'U2',
      calibratedDifficulty: 'L2',
      calibrationNote: '聚焦中心极限定理边界条件、柯西反例与方差分解推导。',
      questions: [
        {
          id: 'Q1',
          archetype: 'concept_probe',
          max: 40,
          prompt:
            '解释为什么标准柯西分布不满足弱大数定律与中心极限定理，并从特征函数 φ(t)=e^{-|t|} 证明样本均值与单个样本同分布。',
          rubric: '明确指出期望与方差不存在，并用独立和特征函数乘积推导完成证明。',
        },
        {
          id: 'Q2',
          archetype: 'human_benchmark',
          max: 30,
          prompt: '利用全期望与全方差公式（EVE 定律）求复合泊松分布 S = ∑_{i=1}^N X_i 的均值与方差（其中 N ~ Poisson(λ) 与 i.i.d. X_i 独立）。',
          rubric: '给出 E[S]=λE[X] 及 Var(S)=λE[X^2]。',
        },
        {
          id: 'Q3',
          archetype: 'applied_synthesis',
          max: 30,
          prompt: '在右偏对数正态分布抽样中，n=30 时正态近似为何会出现显著覆盖不足？给出两种工程修正策略。',
          rubric: '提及偏度导致的 Berry-Esseen 残差项，并给出对数变换 / Bootstrap / 增大样本量等合理策略。',
        },
      ],
      attempts: [],
    },
  };
}

function buildProject(dossierId: string, stage: 0 | 1 | 2 | 3) {
  const verifiedCount = stage === 0 ? 2 : stage === 1 ? 4 : stage === 2 ? 5 : 6;
  const scoutStatus = stage === 3 ? 'done' : stage === 2 ? 'normalizing' : 'running';
  const round = stage === 0 ? 1 : stage === 1 ? 2 : 3;
  const evidenceCount = stage === 0 ? 8 : stage === 1 ? 15 : stage === 2 ? 20 : 24;
  const claimsCount = stage === 0 ? 5 : stage === 1 ? 11 : stage === 2 ? 16 : 20;

  return {
    id: dossierId,
    subject: SUBJECT,
    step: 2,
    contractConfirmed: true,
    createdAt: isoAt(0),
    updatedAt: isoAt(90),
    searchContract: {
      subject: SUBJECT,
      goal: '从零建立严谨的大学级概率论与数理统计直觉，打通大数定律、极大似然估计、假设检验与贝叶斯推断，并能用 Python 蒙特卡洛复现全部核心定理。',
      background: '具备大学微积分与基础线性代数，熟悉 Python 编程。',
      depth: 'L2 · 规范实操与中等推导（对接 MIT 18.650 / Casella & Berger）',
      constraints: '每周 6 小时 · 周期 8 周 · 双语教材与开源实验结合',
      deliverables: '4 个技能单元 · 18 节交互微课 · 闭卷盲审考场',
    },
    clarify: {
      messages: [
        { role: 'user', text: '我想系统学习数理统计与概率论，既要有严谨推导，也要能做 Python 模拟实验。' },
        { role: 'assistant', text: '已为你拟定课程契约：以 Casella & Berger 与 Sheldon Ross 为双教材主干，交叉比对 MIT 18.650、Stanford STATS 116 与清华大学大纲，并配套蒙特卡洛实验仓。' },
      ],
    },
    scout: {
      status: scoutStatus,
      swarm: {
        dossierId: 'mock-research-0',
        runId: 'demo-curr-scout-run',
        round,
        membersCount: 5,
        evidenceCount,
        claimsCount,
      },
      gaps:
        stage < 3
          ? [
              { targetId: 'U2', kind: 'missing_code', label: 'CLT 重尾反例 Notebook 校验中', status: 'working' },
            ]
          : [],
    },
    perspectives: [
      {
        name: '理论数理席 · MIT 18.650 标准',
        note: '锁定 Casella & Berger 第 2 版为主线，确保充分统计量、Rao-Blackwell 与 Neyman-Pearson 证明闭环无缺口。',
      },
      {
        name: '直觉建模席 · Harvard Stat 110 视角',
        note: '用 Sheldon Ross 与 Stat 110 的条件期望故事法化解抽象测度门槛，前置强化贝叶斯更新与反例辨析。',
      },
      {
        name: '计算实证席 · 开源仿真校验',
        note: '为大数定律、CLT 失效（柯西分布）与 MLE 渐近方差配齐可运行 Python Notebook，实现“先看见收敛、再证定理”。',
      },
    ],
    syllabi: [
      {
        id: 'MIT-18.650',
        university: 'MIT',
        course: '18.650 Statistics for Applications',
        url: 'https://ocw.mit.edu/courses/18-650-statistics-for-applications-fall-2016/',
        modules: ['概率空间与条件独立', '极限定理与渐近收敛', '极大似然与 Fisher 信息', '假设检验与 LRT', '贝叶斯推断与线性回归'],
      },
      {
        id: 'STANFORD-116',
        university: 'Stanford',
        course: 'STATS 116 Theory of Probability',
        url: 'https://statistics.stanford.edu/',
        modules: ['概率空间与条件独立', '随机变量与多元变换', '条件期望与方差分解', '极限定理与渐近收敛'],
      },
      {
        id: 'TSINGHUA-STAT',
        university: '清华大学',
        course: '概率论与数理统计',
        url: 'https://www.tsinghua.edu.cn/',
        modules: ['概率空间与条件独立', '随机变量与多元变换', '极限定理与渐近收敛', '极大似然与 Fisher 信息', '假设检验与 LRT'],
      },
    ],
    materials: buildDemoMaterials(verifiedCount),
    nodes: buildDemoNodes(stage),
    exams: buildExams(),
    learnerProfile: {
      calibratedDifficulty: 'L2',
      preferredStyle: 'platonic',
      targetDepth: 'L2 · 规范实操与中等推导',
      disciplineLens: {
        label: '数理统计导师',
        shortBadge: 'STAT · 严谨推导',
        focus: '反例点拨 · 边界前提核对 · 推导直觉并重',
      },
      masteredConcepts: stage >= 1 ? ['Kolmogorov 概率公理', '贝叶斯后验更新', '全方差公式'] : ['Kolmogorov 概率公理'],
      blindSpots: ['重尾分布下的中心极限定理失效条件'],
    },
    tutorThreads: {
      U1: [
        {
          id: 'th-u1-1',
          title: '贝叶斯基率谬误与条件独立',
          active: true,
          updatedAt: isoAt(45),
          messages: [
            { role: 'user', text: '为什么检测试剂准确率高达 98%，阳性后真实患病概率却只有 11% 左右？' },
            {
              role: 'assistant',
              text: '好问题！因为**先验患病率（0.5%）极低**，人群中 99.5% 的健康基数哪怕只有 4% 假阳性，绝对人数也会远超真阳性。\n\n你可以试算一下：10,000 人里有多少真阳性，又有多少假阳性？',
            },
          ],
        },
      ],
      U2: [
        {
          id: 'th-u2-1',
          title: '为什么柯西分布不满足大数定律？',
          active: true,
          updatedAt: isoAt(70),
          messages: [
            { role: 'user', text: '中心极限定理不是说样本量够大就趋近正态吗，为什么柯西分布不行？' },
            {
              role: 'assistant',
              text: '关键在于 **CLT 要求有限方差（σ² < ∞）**。柯西分布尾巴太重，偶尔冒出的极端样本值就能瞬间拉偏整个样本均值。\n\n从特征函数看，$\\varphi_{\\bar X_n}(t) = (e^{-|t|/n})^n = e^{-|t|}$，无论 n 多大，均值依然服从原柯西分布。',
            },
          ],
        },
      ],
    },
  };
}

export interface TourCurriculumAdapter extends LiveCurriculumAdapter {
  triggerReplay: () => void;
  resetReplay: () => void;
}

export function createTourCurriculumAdapter(dossierId: string): TourCurriculumAdapter {
  let stage: 0 | 1 | 2 | 3 = 3;
  let project = buildProject(dossierId, stage);
  let replayTimers: ReturnType<typeof setTimeout>[] = [];
  let selectedModel = 'deepseek-v4.1-flash';

  const clearTimers = () => {
    for (const t of replayTimers) clearTimeout(t);
    replayTimers = [];
  };

  const healthPayload = () => ({
    deepseekReady: true,
    deepseekConfigured: true,
    swarmReady: true,
    openmaicReady: true,
    spentCny: 0.42,
    budgetCny: 10,
    usageKnown: true,
    calls: 12,
    unknownCalls: 0,
    estUnknownCny: 0,
    modelId: selectedModel,
    models: [
      { id: 'deepseek-v4.1-flash', model: 'deepseek-v4.1-flash', providerLabel: 'OpenCode Go', selected: selectedModel === 'deepseek-v4.1-flash' },
      { id: 'gpt-6.2-astra', model: 'gpt-6.2-astra', providerLabel: 'Codex', selected: selectedModel === 'gpt-6.2-astra' },
    ],
  });

  /** 5-second fast-forward indexing & skill-node progression replay. */
  const triggerReplay = () => {
    clearTimers();
    stage = 0;
    project = buildProject(dossierId, 0);

    // If LiveCurriculum Step 2 is mounted and idle, click #curr-scout-audit so runtime.ts
    // immediately fetches POST /scout/audit -> updates DOM & starts polling cleanly.
    if (typeof document !== 'undefined') {
      const auditBtn = document.querySelector<HTMLButtonElement>('#curr-scout-audit');
      const startBtn = document.querySelector<HTMLButtonElement>('#curr-scout-start');
      if (auditBtn && !auditBtn.disabled) {
        auditBtn.click();
      } else if (startBtn && !startBtn.disabled) {
        startBtn.click();
      }
    }

    replayTimers.push(
      setTimeout(() => {
        stage = 1;
        project = buildProject(dossierId, 1);
      }, 1500),
      setTimeout(() => {
        stage = 2;
        project = buildProject(dossierId, 2);
      }, 3100),
      setTimeout(() => {
        stage = 3;
        project = buildProject(dossierId, 3);
      }, CURRICULUM_REPLAY_DURATION_MS - 300),
    );
  };

  const resetReplay = () => {
    clearTimers();
    stage = 3;
    project = buildProject(dossierId, 3);
  };

  return {
    dossierId,
    triggerReplay,
    resetReplay,
    async health() {
      return healthPayload();
    },
    async setModel(id: string) {
      selectedModel = id;
      return { ok: true, health: healthPayload() };
    },
    async get() {
      return { project: structuredClone(project) };
    },
    async rawApi(method, path, body) {
      const p = path.split('?')[0];
      if (p === '/api/health' || p === '/v1/curriculum/health') return healthPayload();
      if (p === '/api/model' || p === '/v1/curriculum/model') {
        const b = body as { id?: string } | undefined;
        if (b?.id) selectedModel = b.id;
        return { ok: true, health: healthPayload() };
      }
      if (p === '/api/projects') return { projects: [structuredClone(project)] };

      if (method === 'GET' && /\/projects\/[^/]+$/.test(p)) {
        return { project: structuredClone(project) };
      }
      if (method === 'POST' && /\/scout(\/audit|\/supplement)?$/.test(p)) {
        if (stage === 3) {
          stage = 0;
          project = buildProject(dossierId, 0);
        }
        return { project: structuredClone(project) };
      }
      if (method === 'POST' && /\/scout\/finish$/.test(p)) {
        clearTimers();
        stage = 3;
        project = buildProject(dossierId, 3);
        return { project: structuredClone(project) };
      }
      if (method === 'POST' && /\/map$/.test(p)) {
        project = { ...project, step: 3 };
        return { project: structuredClone(project) };
      }
      if (method === 'PATCH' && /\/materials\//.test(p)) {
        const mid = decodeURIComponent(p.split('/materials/')[1] ?? '');
        const b = body as { status?: string } | undefined;
        if (b?.status) {
          project = {
            ...project,
            materials: project.materials.map((m) => (m.id === mid ? { ...m, status: b.status! } : m)),
          };
        }
        return { project: structuredClone(project) };
      }
      if (method === 'PUT' && /\/contract$/.test(p)) {
        const b = body as { contract?: Record<string, string>; confirm?: boolean } | undefined;
        project = {
          ...project,
          searchContract: { ...project.searchContract, ...(b?.contract ?? {}) },
          contractConfirmed: b?.confirm ? true : project.contractConfirmed,
        };
        return { project: structuredClone(project) };
      }
      if (method === 'POST' && /\/clarify$/.test(p)) {
        const b = body as { message?: string } | undefined;
        project.clarify.messages.push(
          { role: 'user', text: b?.message ?? '' },
          { role: 'assistant', text: '已记录你的课程目标微调，材料清单与技能地图将自动对齐（演示模式）。' },
        );
        return { project: structuredClone(project), changed: ['goal'] };
      }
      if (method === 'PUT' && /\/progress$/.test(p)) {
        return { ok: true, project: structuredClone(project) };
      }
      if (method === 'POST' && /\/exam\/generate$/.test(p)) {
        return { project: structuredClone(project) };
      }
      if (method === 'POST' && /\/exam\/submit$/.test(p)) {
        const m = p.match(/\/nodes\/([^/]+)\/exam\/submit$/);
        const nid = m?.[1] ?? 'U1';
        const exam = (project.exams as Record<string, any>)[nid];
        const answersMap = ((body as { answers?: Record<string, string> })?.answers ?? {});
        if (exam) {
          const results = exam.questions.map((q: any) => ({
            id: q.id,
            score: Math.round(q.max * 0.9),
            max: q.max,
            errorType: 'mastered',
            comment: '思路严密、公式边界表达准确（演示批改）。',
          }));
          const total = results.reduce((s: number, r: any) => s + r.score, 0);
          const max = results.reduce((s: number, r: any) => s + r.max, 0);
          const attempt = {
            examId: exam.id,
            at: new Date().toISOString(),
            total,
            max,
            ratio: max ? total / max : 1,
            threshold: 0.8,
            passed: true,
            unlocked: nid === 'U1' ? 'U2' : nid === 'U2' ? 'U3' : 'U4',
            answers: exam.questions.map((q: any) => ({ id: q.id, answer: answersMap[q.id] ?? '' })),
            results,
          };
          exam.attempts = [...(exam.attempts ?? []), attempt];
          return { project: structuredClone(project), result: attempt };
        }
        return { project: structuredClone(project) };
      }
      if (method === 'GET' && /\/api\/preview\//.test(p)) {
        return {
          title: '一手教材与公开讲义预览',
          summary: '演示模式展示已核验的章节摘要与核心定理索引，无外部网络抓取。',
          sections: ['1. 概率空间公理化', '2. 条件期望与方差分解', '3. 大数定律与中心极限定理'],
        };
      }
      return { ok: true, project: structuredClone(project) };
    },
    async tutorStream(nodeId, body, handlers: TutorStreamHandlers) {
      const q = String(body.message ?? '请帮我梳理本节核心直觉');
      const reply = `针对「${q.slice(0, 28)}」：建议先写出样本空间与前提假设（独立同分布、有限方差），再检查边界反例。你可以试着把结论放进柯西分布里验证一次。`;
      handlers.onProse?.(reply);
      const list = (project.tutorThreads as Record<string, any[]>)[nodeId] ?? [];
      if (list[0]) {
        list[0].messages.push({ role: 'user', text: q }, { role: 'assistant', text: reply });
      }
      return { ok: true, reply, project: structuredClone(project) };
    },
    async anatomyStream(_nodeId, body, handlers: { onProgress?: (info: AnatomyProgressInfo) => void }) {
      const concept = String(body.concept ?? '中心极限定理');
      handlers.onProgress?.({ stage: 'sanitize', label: '原理剖面就绪', pct: 100, chars: 420, title: concept });
      return {
        artifact: {
          id: `anat-${Date.now()}`,
          title: `${concept} · 原理剖面`,
          metaphor: '高尔顿钉板与正态汇聚',
          concept,
          controlsHint: '演示模式静态剖面示意',
          html: `<div style="padding:24px;font-family:system-ui;"><h3>${concept}</h3><p>随着独立同分布样本量 n 增大，标准化样本均值收敛于标准正态分布 N(0,1)。</p></div>`,
          model: selectedModel,
          createdAt: new Date().toISOString(),
        },
      };
    },
    async gameStream(_nodeId, body, handlers: { onProgress?: (info: GameProgressInfo) => void }) {
      const concept = String(body.focusConcept ?? '贝叶斯更新');
      handlers.onProgress?.({ stage: 'verify', label: '实战关卡就绪', pct: 100, chars: 380, title: concept });
      return {
        artifact: {
          id: `game-${Date.now()}`,
          title: `${concept} · 决策沙盘`,
          tagline: '用后验概率校准每一次观测决策',
          mechanic: '贝叶斯推演',
          objective: '避免基率谬误',
          focusConcept: concept,
          html: `<div style="padding:24px;font-family:system-ui;"><h3>${concept} 决策沙盘</h3><p>演示模式交互预览已就绪。</p></div>`,
          verify: { passed: true, score: 3, total: 3, checks: [] },
          model: selectedModel,
          createdAt: new Date().toISOString(),
        },
      };
    },
    async tts(): Promise<TtsAudioResult> {
      const blob = new Blob([], { type: 'audio/mpeg' });
      return { blob, url: '', engine: 'demo-silent' };
    },
    prefetchTts() {},
    // Inline empty data URIs guarantee ZERO /backend/v1/curriculum/katex/* requests in Demo Mode!
    katexAssetUrl(relPath: string) {
      return relPath.endsWith('.css') ? 'data:text/css,' : 'data:text/javascript,';
    },
    dispose: clearTimers,
  };
}
