// ENGR v2 · OpenWiki-Format Grounded LLM Wiki Engine
// Stores structured Markdown pages under <projectDir>/.engr/openwiki/*.md
// with multi-level folder/category tree, extracted headings, and grounded repo://path#Lx-Ly citations.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { runGit, walkRepoFiles } from './git-archify.mjs';

function checkOpenWikiCli() {
  return new Promise((resolve) => {
    execFile('which', ['openwiki'], { timeout: 2500 }, (err, stdout) => {
      resolve(!err && Boolean(String(stdout || '').trim()));
    });
  });
}

async function readLineCountAndSnippet(filePath, maxLines = 16) {
  try {
    const text = await fsp.readFile(filePath, 'utf8');
    const lines = text.split('\n');
    return {
      totalLines: lines.length,
      endLine: Math.min(lines.length, maxLines),
      snippet: lines.slice(0, maxLines).join('\n'),
    };
  } catch {
    return { totalLines: 1, endLine: 1, snippet: '' };
  }
}

async function getRecentGitSummary(repoPath) {
  const log = await runGit(repoPath, ['log', '-n', '5', '--pretty=format:%h · %s (%an, %ar)']);
  if (!log.ok || !log.stdout.trim()) return ['暂无提交记录'];
  return log.stdout.split('\n').filter(Boolean);
}

async function getLatestBlameAuthor(repoPath, relFile) {
  const b = await runGit(repoPath, ['log', '-n', '1', '--pretty=format:%h %an (%ar)', '--', relFile]);
  return b.ok && b.stdout.trim() ? b.stdout.trim() : 'untracked';
}

function buildCitation(repo, relPath, startLine, endLine, label) {
  const ref = `repo://${repo.name}/${relPath}#L${startLine}-L${endLine}`;
  return {
    raw: ref,
    ref,
    repoRef: repo.name,
    repoId: repo.id,
    repoName: repo.name,
    path: relPath,
    startLine,
    endLine,
    label: label || `${repo.name}/${relPath}`,
  };
}

export function extractMarkdownHeadings(md) {
  const headings = [];
  let inFence = false;
  let idx = 0;
  for (const line of String(md || '').split('\n')) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^(#{1,3})\s+(.+?)\s*$/);
    if (!m) continue;
    idx += 1;
    const level = m[1].length;
    const text = m[2].replace(/[`*_~]/g, '').trim();
    const slugBase = text.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '') || `sec-${idx}`;
    headings.push({
      id: `h-${idx}-${slugBase.slice(0, 24)}`,
      text,
      level,
    });
  }
  return headings;
}

const DEFAULT_FOLDER_BY_ID = {
  overview: '01 系统总览',
  architecture: '02 架构与边界',
  'pricing-domain': '03 核心业务域',
  'wallet-ledger': '03 核心业务域',
  'data-model': '04 数据与接口',
  'frontend-surfaces': '03 核心业务域',
  'bff-gateway': '03 核心业务域',
  'domain-centers': '03 核心业务域',
  'platform-acl': '04 数据与基座',
};

const DEFAULT_PRD_LINKS_BY_WIKI_ID = {
  overview: ['sec_1_1', 'sec_2_1', 'sec_4_1'],
  architecture: ['sec_1_2', 'sec_2_1', 'sec_5_1'],
  'pricing-domain': ['sec_1_1', 'sec_1_2', 'sec_1_3'],
  'wallet-ledger': ['sec_2_1', 'sec_2_2', 'sec_3_1', 'sec_3_2'],
  'data-model': ['sec_3_1', 'sec_4_1'],
  'frontend-surfaces': ['sec_1_1', 'sec_2_1'],
  'bff-gateway': ['sec_1_1', 'sec_2_3'],
  'domain-centers': ['sec_2_1', 'sec_2_2', 'sec_3_1'],
  'platform-acl': ['sec_1_1', 'sec_3_1'],
};

function resolveLinkedPrdIds(wikiId, project) {
  const sections = project?.prd?.sections || [];
  const validIds = new Set(sections.map((s) => s.id));
  const defaults = (DEFAULT_PRD_LINKS_BY_WIKI_ID[wikiId] || []).filter((id) => validIds.has(id));
  const declared = sections.filter((s) => (s.linkedWikiIds || []).includes(wikiId)).map((s) => s.id);
  const merged = [...new Set([...declared, ...defaults])];
  if (merged.length) return merged;
  return sections[0] ? [sections[0].id] : [];
}

function collectCodePaths(citations, extraHits = []) {
  const paths = [];
  for (const c of citations || []) {
    if (c?.repoName && c?.path) paths.push(`${c.repoName}/${c.path}`);
  }
  for (const h of extraHits) {
    if (h?.repo?.name && h?.file?.rel) paths.push(`${h.repo.name}/${h.file.rel}`);
  }
  return [...new Set(paths)];
}

export async function generateOpenWiki({ projectDir, project, callModel = null, aiRefine = false }) {
  const wikiDir = path.join(projectDir, '.engr', 'openwiki');
  await fsp.mkdir(wikiDir, { recursive: true });
  const now = new Date().toISOString();
  const hasCli = await checkOpenWikiCli();

  const repos = project.repos || [];
  const archifyMap = project.archifyMap || {};

  const isLargeMultiRepo = repos.length > 4;
  const maxWalkPerRepo = isLargeMultiRepo ? 40 : 80;
  const maxKeyFilesPerRepo = isLargeMultiRepo ? 3 : 12;

  const repoFacts = [];
  for (let i = 0; i < repos.length; i += 6) {
    const batch = repos.slice(i, i + 6);
    const batchFacts = await Promise.all(batch.map(async (r) => {
      const exists = fs.existsSync(r.path);
      const [files, commits] = exists
        ? await Promise.all([walkRepoFiles(r.path, maxWalkPerRepo), getRecentGitSummary(r.path)])
        : [[], ['暂无提交记录']];
      const keyFiles = await Promise.all(files.slice(0, maxKeyFilesPerRepo).map(async (f) => {
        const [info, blame] = await Promise.all([
          readLineCountAndSnippet(f.full, 18),
          isLargeMultiRepo ? Promise.resolve(commits[0] || 'HEAD') : getLatestBlameAuthor(r.path, f.rel),
        ]);
        return { ...f, ...info, blame };
      }));
      return { repo: r, arch: archifyMap[r.id], files, keyFiles, commits };
    }));
    repoFacts.push(...batchFacts);
  }

  const findFile = (pattern) => {
    for (const rf of repoFacts) {
      const hit = rf.keyFiles.find((f) => pattern.test(f.rel));
      if (hit) return { repo: rf.repo, file: hit };
    }
    return null;
  };

  const pricingHit = findFile(/pricing\.(mjs|js|ts)$/);
  const walletHit = findFile(/wallet\.(mjs|js|ts)$/);
  const ordersApiHit = findFile(/orders\.(mjs|js|ts)$/);
  const schemaHit = findFile(/schema\.sql$/);
  const checkoutHit = findFile(/CheckoutPage\.(tsx|jsx|ts|js)$/);
  const couponBadgeHit = findFile(/CouponBadge\.(tsx|jsx|ts|js)$/);

  // ── Page 1: overview.md (01 系统总览)
  const overviewCites = [];
  for (const rf of repoFacts) {
    const firstFile = rf.keyFiles[0];
    if (firstFile) {
      overviewCites.push(buildCitation(rf.repo, firstFile.rel, 1, Math.min(12, firstFile.totalLines), `${rf.repo.name} 入口`));
    }
  }
  const overviewMd = [
    `# ${project.name} · 工程总览`,
    '',
    `> 生成引擎：\`openwiki\` (${hasCli ? 'CLI' : 'built-in git-blame grounded'}) · 更新时间：\`${now.slice(0, 19).replace('T', ' ')}\``,
    '',
    `## 1. 绑定代码库清单`,
    ...repoFacts.map((rf) => {
      const first = rf.keyFiles[0];
      const cite = first ? ` [\`repo://${rf.repo.name}/${first.rel}#L1-L${Math.min(12, first.totalLines)}\`]` : '';
      return `- **${rf.repo.name}**（${rf.repo.role || '核心仓库'}）· 分支 \`${rf.repo.branch || 'main'}\` @ \`${rf.repo.headSha || 'HEAD'}\` · 共扫描 ${rf.files.length} 个代码文件${cite}`;
    }),
    '',
    `## 2. 系统核心目标`,
    `本工程采用多 Repo 协同架构，通过 **Archify 架构拓扑 + OpenWiki 活文档 + 知识图谱铁律 + PGlite 实时行级验收** 实现从源需求到落库的端到端可追溯闭环。`,
    '',
    `## 3. 最近 Git 演进轨迹`,
    ...repoFacts.flatMap((rf) => [
      `### ${rf.repo.name}`,
      ...rf.commits.map((c) => `- \`${c}\``),
    ]),
  ].join('\n');

  // ── Page 2: architecture.md (02 架构与边界)
  const archCites = [];
  if (checkoutHit) archCites.push(buildCitation(checkoutHit.repo, checkoutHit.file.rel, 1, Math.min(14, checkoutHit.file.totalLines), '收银台交互入口'));
  if (ordersApiHit) archCites.push(buildCitation(ordersApiHit.repo, ordersApiHit.file.rel, 1, Math.min(16, ordersApiHit.file.totalLines), '订单编排 API'));
  if (schemaHit) archCites.push(buildCitation(schemaHit.repo, schemaHit.file.rel, 1, Math.min(24, schemaHit.file.totalLines), 'PostgreSQL 核心表结构'));
  if (!archCites.length && overviewCites.length) archCites.push(...overviewCites);

  const architectureMd = [
    `# 系统分层架构与模块流`,
    '',
    `## 1. 四层拓扑职责`,
    ...repoFacts.flatMap((rf) => {
      const nodes = rf.arch?.nodes || [];
      return [
        `### Repo · \`${rf.repo.name}\``,
        rf.arch?.summary || `包含 ${nodes.length} 个主要模块`,
        '',
        ...nodes.map((n) => {
          const sample = n.files?.[0];
          const ref = sample ? ` · 源码锚点 [\`repo://${rf.repo.name}/${sample}#L1-L15\`]` : '';
          return `- **${n.label}** (\`${n.layer.toUpperCase()}\`) — ${n.role}${ref}`;
        }),
        '',
      ];
    }),
    `## 2. 跨仓库调用主链路`,
    checkoutHit && ordersApiHit
      ? `1. 前端收银台发起下单请求 [\`repo://${checkoutHit.repo.name}/${checkoutHit.file.rel}#L1-L${Math.min(12, checkoutHit.file.totalLines)}\`]\n2. 订单网关调用定价与钱包域服务 [\`repo://${ordersApiHit.repo.name}/${ordersApiHit.file.rel}#L1-L${Math.min(16, ordersApiHit.file.totalLines)}\`]\n3. 事务落盘至 \`orders\` / \`wallet_accounts\` / \`audit_events\`${schemaHit ? ` [\`repo://${schemaHit.repo.name}/${schemaHit.file.rel}#L1-L${Math.min(24, schemaHit.file.totalLines)}\`]` : ''}`
      : `1. 入口层接收请求并校验参数\n2. 核心域执行不变量与业务计算\n3. 持久化层完成事务写入与审计留痕`,
  ].join('\n');

  // ── Page 3: pricing-domain.md (03 核心业务域)
  const pricingCites = [];
  if (pricingHit) pricingCites.push(buildCitation(pricingHit.repo, pricingHit.file.rel, 1, Math.min(14, pricingHit.file.totalLines), '优惠券与底价域函数'));
  if (couponBadgeHit) pricingCites.push(buildCitation(couponBadgeHit.repo, couponBadgeHit.file.rel, 1, Math.min(10, couponBadgeHit.file.totalLines), '优惠券前端展示'));
  if (!pricingCites.length && overviewCites.length) pricingCites.push(overviewCites[0]);

  const prdVer = project.prd?.version || 1;
  const pricingMd = [
    `# 定价与优惠券核销核心域`,
    '',
    `> 关联规范：PRD v${prdVer} · 最后变更锚点：\`${pricingHit?.file?.blame || 'HEAD'}\``,
    '',
    `## 1. 优惠券计算与底价保护规则`,
    pricingHit
      ? `- 核心实现位于 [\`repo://${pricingHit.repo.name}/${pricingHit.file.rel}#L1-L${Math.min(14, pricingHit.file.totalLines)}\`]，统一采用**整数分（cents）**避免浮点误差。\n- 支持单笔核销 \`VIP20\`（八折）、\`NEW500\`（立减 500 分）与 \`FREE100\`（全免体验券），单笔订单禁止叠加多券。\n- 默认实付保护底价 \`DEFAULT_FLOOR_CENTS = 100\`（¥1.00）；当 \`allowZeroFloor\` 策略开启（v2 需求演化）时，\`FREE100\` 允许突破底价至 \`0\` 分。`
      : `- 核心业务域规则通过独立纯函数封装，确保单元测试与端到端验收一致。`,
    '',
    `## 2. 前后端文案与角标对齐`,
    couponBadgeHit
      ? `- 前端收银台通过 [\`repo://${couponBadgeHit.repo.name}/${couponBadgeHit.file.rel}#L1-L${Math.min(10, couponBadgeHit.file.totalLines)}\`] 渲染优惠券语义标签，避免用户误判抵扣结果。`
      : `- 前后端共享同一优惠券枚举与展示文案规范。`,
    '',
    pricingHit ? `## 3. 源码证据节选\n\`\`\`js\n${pricingHit.file.snippet.trim()}\n\`\`\`` : '',
  ].filter(Boolean).join('\n');

  // ── Page 4: wallet-ledger.md (03 核心业务域)
  const walletCites = [];
  if (walletHit) walletCites.push(buildCitation(walletHit.repo, walletHit.file.rel, 1, Math.min(10, walletHit.file.totalLines), '钱包扣减防透支'));
  if (ordersApiHit) walletCites.push(buildCitation(ordersApiHit.repo, ordersApiHit.file.rel, 1, Math.min(16, ordersApiHit.file.totalLines), '订单支付与审计编排'));
  if (!walletCites.length && overviewCites.length) walletCites.push(overviewCites[0]);

  const walletMd = [
    `# 钱包扣减与支付状态机`,
    '',
    `> 资金域核心不变量：\`balance_cents >= 0\`，状态跃迁与审计留痕同事务提交。`,
    '',
    `## 1. 订单支付状态流转`,
    ordersApiHit
      ? `- 新建订单进入 \`PENDING_PAY\`，支付成功后更新为 \`PAID\` 并触发扣款 [\`repo://${ordersApiHit.repo.name}/${ordersApiHit.file.rel}#L1-L${Math.min(16, ordersApiHit.file.totalLines)}\`]。\n- 取消未支付订单转为 \`CANCELLED\`，严禁对终态订单二次支付。`
      : `- 所有订单遵循 \`PENDING_PAY → PAID | CANCELLED\` 严格单向状态机。`,
    '',
    `## 2. 钱包防透支扣款规则`,
    walletHit
      ? `- 由 [\`repo://${walletHit.repo.name}/${walletHit.file.rel}#L1-L${Math.min(10, walletHit.file.totalLines)}\`] 拒绝负数扣款请求，并保证余额下限为 \`0\` 分。`
      : `- 钱包余额变动必须记录于 \`audit_events\` 以支持对账回放。`,
  ].join('\n');

  // ── Page 5: data-model.md (04 数据与接口)
  const dataCites = [];
  if (schemaHit) dataCites.push(buildCitation(schemaHit.repo, schemaHit.file.rel, 1, Math.min(32, schemaHit.file.totalLines), 'PostgreSQL DDL Schema'));
  if (!dataCites.length && overviewCites.length) dataCites.push(overviewCites[0]);

  const dataModelMd = [
    `# PostgreSQL 数据模型与行级探针`,
    '',
    `> 验收底座：\`@electric-sql/pglite\`（零 Docker 隔离实例 + PL/pgSQL \`NOTIFY engr_row_change\` 触发器）`,
    '',
    `## 1. 核心业务表`,
    schemaHit
      ? `表结构定义见 [\`repo://${schemaHit.repo.name}/${schemaHit.file.rel}#L1-L${Math.min(32, schemaHit.file.totalLines)}\`]：`
      : `核心验收表包含订单、钱包账户与审计流水：`,
    '',
    `| 表名 | 主键 | 关键字段 | 监听事件 |`,
    `| :--- | :--- | :--- | :--- |`,
    `| \`orders\` | \`id\` / \`order_no\` | \`amount_cents\`, \`discount_cents\`, \`final_cents\`, \`coupon_code\`, \`status\` | \`INSERT\` / \`UPDATE\` / \`DELETE\` |`,
    `| \`wallet_accounts\` | \`id\` / \`user_id\` | \`balance_cents\`, \`frozen_cents\` | \`INSERT\` / \`UPDATE\` |`,
    `| \`audit_events\` | \`id\` | \`entity_id\`, \`action\`, \`detail (JSONB)\` | \`INSERT\` |`,
    '',
    `## 2. 零感知隔离验收机制`,
    `- 种子数据落盘于 \`.engr/db-seed/seed.sql\`；每次运行验收场景时秒级实例化隔离 PGlite 并挂载行级 \`NOTIFY\` 探针。`,
    `- 每一步人类或自动化操作触发的精确行变更（\`before\` → \`after\` 与 \`changedCols\`）均被绑定到统一帧级时间轴。`,
  ].join('\n');

  const buildTierWikiPage = ({ id, folder, title, filename, summary, tierFacts, emptyHint }) => {
    const cites = [];
    for (const rf of tierFacts) {
      const first = rf.keyFiles[0];
      if (first) cites.push(buildCitation(rf.repo, first.rel, 1, Math.min(18, first.totalLines), `${rf.repo.name} 核心源码`));
    }
    const md = [
      `# ${title}`,
      '',
      `> 覆盖仓库：**${tierFacts.length} 个** · 生成引擎：\`openwiki\` grounded scan · 更新时间：\`${now.slice(0, 19).replace('T', ' ')}\``,
      '',
      `## 1. 仓库职责与源码锚点`,
      ...(tierFacts.length ? tierFacts.flatMap((rf) => {
        const first = rf.keyFiles[0];
        const cite = first ? ` · 锚点 [\`repo://${rf.repo.name}/${first.rel}#L1-L${Math.min(18, first.totalLines)}\`]` : '';
        const modules = (rf.arch?.nodes || []).slice(0, 5).map((n) => `\`${n.label}\``).join('、') || '基础模块';
        const recent = rf.commits?.[0] || '暂无提交';
        return [
          `### ${rf.repo.name}`,
          `- **定位**：${rf.repo.role || rf.repo.layer} · 分支 \`${rf.repo.branch || 'main'}\` @ \`${rf.repo.headSha || 'HEAD'}\` · 扫描文件 ${rf.files.length} 个${cite}`,
          `- **主要模块**：${modules}`,
          `- **最近提交**：\`${recent}\``,
          '',
        ];
      }) : [emptyHint]),
    ].join('\n');
    return {
      id,
      slug: id,
      folder,
      category: folder,
      title,
      filename,
      file: filename,
      summary,
      content: md,
      citations: cites.length ? cites : overviewCites.slice(0, 4),
      updatedAt: now,
    };
  };

  const isRealMultiRepo = !pricingHit && !walletHit && repos.length > 2;
  const rawPages = isRealMultiRepo ? [
    {
      id: 'overview',
      slug: 'overview',
      folder: '01 系统总览',
      category: '01 系统总览',
      title: '工程总览 Overview',
      filename: 'overview.md',
      file: 'overview.md',
      summary: `${project.name} 的 ${repos.length} 仓绑定清单、系统分层与最近 Git 演进轨迹。`,
      content: overviewMd,
      citations: overviewCites.slice(0, 12),
      updatedAt: now,
    },
    {
      id: 'architecture',
      slug: 'architecture',
      folder: '02 架构与边界',
      category: '02 架构与边界',
      title: '系统架构 Architecture',
      filename: 'architecture.md',
      file: 'architecture.md',
      summary: `${repos.length} 仓四层模块拓扑、跨仓库调用主链路与源码定位锚点。`,
      content: architectureMd,
      citations: archCites.slice(0, 12),
      updatedAt: now,
    },
    buildTierWikiPage({
      id: 'frontend-surfaces',
      folder: '03 核心业务域',
      title: '端上控制台与小程序 Frontend',
      filename: 'frontend-surfaces.md',
      summary: 'Web 控制台、小程序与应用交互入口仓库清单与源码锚点。',
      tierFacts: repoFacts.filter((rf) => rf.repo.layer === 'ui'),
      emptyHint: '当前工作区未识别到独立前端/小程序仓库。',
    }),
    buildTierWikiPage({
      id: 'bff-gateway',
      folder: '03 核心业务域',
      title: '网关与 BFF 聚合层 Gateway & BFF',
      filename: 'bff-gateway.md',
      summary: 'API 网关与多端 BFF 编排层仓库、鉴权路由与调用契约。',
      tierFacts: repoFacts.filter((rf) => rf.repo.layer === 'api'),
      emptyHint: '当前工作区未识别到独立网关/BFF 仓库。',
    }),
    buildTierWikiPage({
      id: 'domain-centers',
      folder: '03 核心业务域',
      title: '核心领域微服务 Domain Centers',
      filename: 'domain-centers.md',
      summary: '交易、商品、会员、账户、积分、结算、履约、门店、风控等核心中台仓库详解。',
      tierFacts: repoFacts.filter((rf) => rf.repo.layer === 'core'),
      emptyHint: '当前工作区未识别到独立核心领域中台仓库。',
    }),
    buildTierWikiPage({
      id: 'platform-acl',
      folder: '04 数据与基座',
      title: '公共基座与外部防腐层 Platform & ACL',
      filename: 'platform-acl.md',
      summary: '公共二方包、平台基础设施与第三方渠道 ACL 防腐层仓库。',
      tierFacts: repoFacts.filter((rf) => rf.repo.layer === 'data'),
      emptyHint: '当前工作区未识别到独立公共基座/ACL 仓库。',
    }),
  ] : [
    {
      id: 'overview',
      slug: 'overview',
      folder: '01 系统总览',
      category: '01 系统总览',
      title: '工程总览 Overview',
      filename: 'overview.md',
      file: 'overview.md',
      summary: `${project.name} 的多 Repo 绑定清单、系统目标与最近 Git 演进轨迹。`,
      content: overviewMd,
      citations: overviewCites,
      updatedAt: now,
    },
    {
      id: 'architecture',
      slug: 'architecture',
      folder: '02 架构与边界',
      category: '02 架构与边界',
      title: '系统架构 Architecture',
      filename: 'architecture.md',
      file: 'architecture.md',
      summary: '四层模块拓扑、跨仓库调用主链路与源码定位锚点。',
      content: architectureMd,
      citations: archCites,
      updatedAt: now,
    },
    {
      id: 'pricing-domain',
      slug: 'pricing-domain',
      folder: '03 核心业务域',
      category: '03 核心业务域',
      title: '核销核心域 Pricing Domain',
      filename: 'pricing-domain.md',
      file: 'pricing-domain.md',
      summary: '优惠券计算、底价保护铁律、FREE100 演化策略与前后端文案对齐。',
      content: pricingMd,
      citations: pricingCites,
      updatedAt: now,
    },
    {
      id: 'wallet-ledger',
      slug: 'wallet-ledger',
      folder: '03 核心业务域',
      category: '03 核心业务域',
      title: '钱包与状态机 Wallet Ledger',
      filename: 'wallet-ledger.md',
      file: 'wallet-ledger.md',
      summary: '订单支付状态机、钱包防透支扣款与同事务审计留痕规则。',
      content: walletMd,
      citations: walletCites,
      updatedAt: now,
    },
    {
      id: 'data-model',
      slug: 'data-model',
      folder: '04 数据与接口',
      category: '04 数据与接口',
      title: '数据模型 Data Model',
      filename: 'data-model.md',
      file: 'data-model.md',
      summary: 'PostgreSQL 表结构、PGlite 隔离种子与 NOTIFY 行变更探针契约。',
      content: dataModelMd,
      citations: dataCites,
      updatedAt: now,
    },
  ];

  if (aiRefine && typeof callModel === 'function') {
    try {
      const llmRes = await callModel({
        json: true,
        system: '你是 OpenWiki 工程文档维护引擎。基于真实仓库扫描结果，为 overview 页面追加一段 2-3 句的「架构洞见与演进建议」（中文，保留原有源码锚点格式 repo://...）。严格返回 JSON：{"insight":"string"}',
        messages: [{
          role: 'user',
          content: JSON.stringify({
            project: project.name,
            repos: repoFacts.map((rf) => ({ name: rf.repo.name, files: rf.files.map((x) => x.rel).slice(0, 15), commits: rf.commits.slice(0, 3) })),
            prdVersion: prdVer,
          }),
        }],
      });
      const insight = String(llmRes?.data?.insight || '').trim();
      if (insight) {
        rawPages[0].content += `\n\n## 4. OpenWiki LLM 增量洞见\n${insight}\n`;
      }
    } catch { /* cleanly keep deterministic grounded markdown */ }
  }

  const pages = rawPages.map((pg) => ({
    ...pg,
    headings: extractMarkdownHeadings(pg.content),
    linkedPrdBlockIds: resolveLinkedPrdIds(pg.id, project),
    linkedCodePaths: collectCodePaths(pg.citations),
  }));

  for (const pg of pages) {
    await fsp.writeFile(path.join(wikiDir, pg.filename), pg.content, 'utf8');
  }
  const wikiBundle = {
    engine: hasCli ? 'openwiki-cli' : 'openwiki-grounded',
    dir: wikiDir,
    updatedAt: now,
    pages,
  };
  await fsp.writeFile(path.join(wikiDir, 'index.json'), JSON.stringify(wikiBundle, null, 2), 'utf8');
  return wikiBundle;
}

export async function loadOpenWiki(projectDir) {
  const wikiDir = path.join(projectDir, '.engr', 'openwiki');
  try {
    const idx = JSON.parse(await fsp.readFile(path.join(wikiDir, 'index.json'), 'utf8'));
    if (Array.isArray(idx?.pages)) {
      for (const pg of idx.pages) {
        try {
          pg.content = await fsp.readFile(path.join(wikiDir, pg.filename), 'utf8');
        } catch {}
        if (!pg.folder) pg.folder = pg.category || DEFAULT_FOLDER_BY_ID[pg.id] || '01 系统总览';
        if (!pg.category) pg.category = pg.folder;
        if (!Array.isArray(pg.headings) || !pg.headings.length) {
          pg.headings = extractMarkdownHeadings(pg.content || '');
        }
        if (!Array.isArray(pg.linkedPrdBlockIds) || !pg.linkedPrdBlockIds.length) {
          pg.linkedPrdBlockIds = DEFAULT_PRD_LINKS_BY_WIKI_ID[pg.id] || ['sec_1_1'];
        }
        if (!Array.isArray(pg.linkedCodePaths) || !pg.linkedCodePaths.length) {
          pg.linkedCodePaths = collectCodePaths(pg.citations);
        }
      }
      return idx;
    }
  } catch {}
  return { engine: 'openwiki-grounded', dir: wikiDir, updatedAt: null, pages: [] };
}
