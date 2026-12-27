import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SwarmContract } from "@reinlab/contracts";
import {
  publicWebSearch,
  resultsRelevantToQuery,
  unwrapBingUrl,
} from "../src/model/public-web-search";
import { createWebToolsCore } from "../src/model/web-tools-proxy";
import { readExploreLink } from "../src/sensing/links";
import {
  configureDocumentStore,
  grepDocument,
  readDocumentSection,
  storeDocument,
} from "../src/sensing/documents";
import { createSensingBus } from "../src/sensing/bus";
import { fetchPublicBytes, isTunFakeIp } from "../src/sensing/preflight";
import { SwarmDriver } from "../src/swarm/driver";
import { buildAuditClaimsContract, draftSwarmContract } from "../src/swarm/contract-drafter";
import { KernelAuth } from "../src/kernel/auth";
import { SwarmService } from "../src/swarm/service";
import {
  configureDeliveryRuntime,
  deliverContractResult,
  maybeExtractDeliveryBeforeFreeze,
} from "../src/swarm/delivery";
import { kernelFixture } from "./kernel-fixture";

function minimalPdfBytes(text: string): Buffer {
  const escaped = text.replace(/([()\\])/g, "\\$1");
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const objs = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n",
    `4 0 obj << /Length ${Buffer.byteLength(stream, "utf8")} >> stream\n${stream}\nendstream endobj\n`,
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(out, "utf8"));
    out += obj;
  }
  const xrefPos = Buffer.byteLength(out, "utf8");
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
  out += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, "utf8");
}

describe("Swarm v2 Batch 3.1", () => {
  it("项 3：公网零费用搜索解包 Bing、反毒化过滤、中文优先 so360，且付费 402 自动降级", async () => {
    const encoded = Buffer.from("https://www.nppa.gov.cn/xxfb/tzgs/202108/t20210830_666285.html").toString("base64url");
    expect(unwrapBingUrl(`https://www.bing.com/ck/a?u=a1${encoded}&ntb=1`)).toBe(
      "https://www.nppa.gov.cn/xxfb/tzgs/202108/t20210830_666285.html",
    );
    expect(
      resultsRelevantToQuery("未成年人防沉迷", [
        { title: "未（汉字）_百度百科", url: "https://baike.baidu.com/item/未", snippet: "汉字释义" },
      ]),
    ).toBe(false);

    const soHtml = `<ul><li class="res-list"><h3 class="res-title"><a href="https://www.so.com/link?m=x" data-mdurl="https://www.thepaper.cn/newsDetail_forward_33577341">未成年人网络防沉迷指南</a></h3><p class="res-desc">最新防沉迷实测与政策解读</p></li></ul>`;
    const fetchedUrls: string[] = [];
    const res = await publicWebSearch("未成年人防沉迷", {
      fetchImpl: (async (url: string | URL) => {
        fetchedUrls.push(String(url));
        return new Response(soHtml, { status: 200, headers: { "content-type": "text/html" } });
      }) as typeof fetch,
    });
    expect(res.provider).toBe("so360");
    expect(res.results[0]?.url).toBe("https://www.thepaper.cn/newsDetail_forward_33577341");
    expect(fetchedUrls[0]).toContain("www.so.com/s?q=");

    // web-tools-proxy：preferFreeFallback=true 不调付费源且零费用；显式走付费源遇 402 自动回落。
    const paidForward = vi.fn(async () => new Response('{"error":{"message":"Insufficient Balance"}}', { status: 402 }));
    const { privateKey } = generateKeyPairSync("ed25519");
    const auth = new KernelAuth(privateKey);
    const noteSources = vi.fn(async () => undefined);
    const coreFree = createWebToolsCore({
      auth,
      now: () => 1700000000,
      providerBaseUrl: "https://api.deepseek.com",
      providerKey: "",
      feeCny: "0.005",
      forward: paidForward as any,
      record: vi.fn(async () => undefined),
      noteSources,
      preferFreeFallback: true,
      fallbackSearch: async () => ({
        provider: "so360",
        results: [{ title: "测试结果", url: "https://example.org/a", snippet: "摘要" }],
      }),
    });
    const outFree = await coreFree.search({ account: "acc", dossier: "dos", run: "run", query: "防沉迷" });
    expect(outFree.ok).toBe(true);
    expect(paidForward).not.toHaveBeenCalled();
    expect(noteSources).toHaveBeenCalledTimes(1);

    const corePaid402 = createWebToolsCore({
      auth,
      now: () => 1700000000,
      providerBaseUrl: "https://api.deepseek.com",
      providerKey: "dummy",
      feeCny: "0.005",
      forward: paidForward as any,
      record: vi.fn(async () => undefined),
      preferFreeFallback: false,
      fallbackSearch: async () => ({
        provider: "bing",
        results: [{ title: "Fallback", url: "https://example.org/b", snippet: "ok" }],
      }),
    });
    const out402 = await corePaid402.search({ account: "acc", dossier: "dos", run: "run", query: "nodejs" });
    expect(out402.ok).toBe(true);
    expect(paidForward).toHaveBeenCalledTimes(1);
    if (out402.ok) expect(out402.payload.results[0].url).toBe("https://example.org/b");
  });

  it("项 2：国内短信验证码登录页自动走本机 Chrome CDP，真 CAPTCHA 与 404 不绕过/不穿透", async () => {
    const cdpReader = vi.fn(async () => ({
      ok: true as const,
      url: "https://bj.ke.com/chengjiao/c1111027380321/",
      finalUrl: "https://bj.ke.com/chengjiao/c1111027380321/",
      platform: "bj.ke.com",
      title: "望京西园三区成交记录",
      author: null,
      text: "2026-11-28 87.49平米 348万",
      imageUrls: [],
      downloadedImages: [],
      sourceNote: "已通过本机真实 Chrome 读取",
      httpStatus: 200,
    }));
    // 场景 A：302 跳登录页且页面含“短信验证码登录”与 JS 字段 captcha，不能误判为真 CAPTCHA，应调用 Chrome CDP。
    const loginHtml = `<html><head><title>登录</title><script>var captchaMode=false;</script></head><body><h1>请登录</h1><p>支持手机号短信验证码登录，获取验证码后查看完整成交明细</p></body></html>`;
    const rLogin = await readExploreLink({
      url: "https://bj.ke.com/chengjiao/c1111027380321/",
      saveImages: false,
      fetchImpl: (async (u: string | URL) => {
        if (String(u).includes("/chengjiao/")) {
          return new Response("", { status: 302, headers: { location: "https://clogin.ke.com/login" } });
        }
        return new Response(loginHtml, { status: 200, headers: { "content-type": "text/html" } });
      }) as typeof fetch,
      detectChromeCdp: async () => true,
      readWithChromeCdp: cdpReader,
    });
    expect(rLogin.ok).toBe(true);
    expect(cdpReader).toHaveBeenCalledTimes(1);

    // 场景 B：真 CAPTCHA（拖动滑块/人机验证），绝不调 Chrome 绕过。
    cdpReader.mockClear();
    const rCaptcha = await readExploreLink({
      url: "https://example.org/protected",
      saveImages: false,
      fetchImpl: (async () =>
        new Response("<html><title>安全验证</title><body>请拖动滑块完成人机验证</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        })) as typeof fetch,
      detectChromeCdp: async () => true,
      readWithChromeCdp: cdpReader,
    });
    expect(rCaptcha.ok).toBe(false);
    if (!rCaptcha.ok) expect(rCaptcha.captchaBlocked).toBe(true);
    expect(cdpReader).not.toHaveBeenCalled();

    // 场景 C：404 直接返回失败，不穿透第 6 档调 Chrome。
    cdpReader.mockClear();
    const r404 = await readExploreLink({
      url: "https://example.org/missing",
      saveImages: false,
      fetchImpl: (async () => new Response("Not Found", { status: 404, headers: { "content-type": "text/html" } })) as typeof fetch,
      detectChromeCdp: async () => true,
      readWithChromeCdp: cdpReader,
    });
    expect(r404.ok).toBe(false);
    expect(cdpReader).not.toHaveBeenCalled();
  });

  it("项 1 + 2 + 4（真 Postgres）：PDF 原生读页与 grep、web_fetch/read_link 缓存隔离、冻结前自动抽取保底与坏 URL 硬拦截", async () => {
    const f = await kernelFixture();
    const home = mkdtempSync(path.join(tmpdir(), "reinlab-b31-"));
    try {
      const db = f.db;
      configureDocumentStore({ database: db, kernelHome: home });
      const dossierId = f.dossier;
      const contract: SwarmContract = {
        version: 2,
        question: "验证 Batch 3.1 四项能力",
        mode: "discovery",
        interactionPolicy: "autonomous",
        coverageDimensions: [{ id: "core", label: "核心核验", minVerified: 1 }],
        assetRequirements: [],
        budget: { rounds: 2, minutes: 30, maxConcurrent: 2, maxCny: 5 },
        deliverySchema: {
          type: "object",
          required: ["summary", "sourceUrl"],
          properties: {
            summary: { type: "string" },
            sourceUrl: { type: "string" },
          },
          additionalProperties: false,
        },
      };
      const kernelStub: any = {
        isLive: () => false,
        submit: vi.fn(async () => ({ ok: true })),
        cancel: vi.fn(async () => undefined),
        sendInbox: vi.fn(async () => ({ ok: true })),
      };
      let extractPayload: { data: any; bindings?: any[] } = {
        data: { summary: "已验证结论", sourceUrl: "https://example.org/report.pdf" },
        // 故意给重复/重叠 pointer，验证 sanitizeAutoBindings 去重不抛异常
        bindings: [
          { pointer: "/summary", from: "claim", claimId: "placeholder", claimVersion: 1 },
        ],
      };
      const swarm = new SwarmService({
        db,
        kernel: kernelStub,
        extractDelivery: async () => extractPayload,
      });
      const created = await db.withAccount(f.account, (client) =>
        swarm.createRun(client, f.account, dossierId, contract.question, {
          contract,
          autoPlan: true,
          enqueueStart: false,
        }),
      );
      const runId = created.runId;

      // 项 4：probeDirectPdf 落库 swarm_document，随后 readDocumentSection & grepDocument 可直接命中 PDF 原文。
      await f.admin.query(
        `insert into swarm_source_hit(account_id, run_id, url, kind) values($1, $2, $3, 'search')
         on conflict do nothing`,
        [f.account, runId, "https://example.org/report.pdf"],
      );
      const pdfBytes = minimalPdfBytes("CNNIC Fifth Survey: 32.0 percent parent account usage");
      const preflightDeps = {
        fetch: async (reqUrl: string) => ({
          finalUrl: reqUrl,
          status: 200,
          headers: { "content-type": "application/pdf" },
          bytes: pdfBytes,
          chain: [{ url: reqUrl, status: 200 }],
        }),
      };
      const liveReadLink = vi.fn(async () => ({
        ok: true as const,
        url: "https://bj.ke.com/chengjiao/c1111027380321/",
        finalUrl: "https://bj.ke.com/chengjiao/c1111027380321/",
        platform: "bj.ke.com",
        title: "真实成交页",
        author: null,
        text: "望京西园三区成交明细 348万",
        imageUrls: [],
        downloadedImages: [],
        sourceNote: "Chrome CDP",
        httpStatus: 200,
      }));
      const bus = createSensingBus(
        { database: db, web: {} as any, readLink: liveReadLink, preflight: preflightDeps },
        { account: f.account, dossier: dossierId, run: runId, member: "verifier", role: "verifier" },
      );
      const probed = await bus.probeAsset({
        kind: "direct_pdf",
        url: "https://example.org/report.pdf",
      });
      expect(probed, JSON.stringify(probed)).toMatchObject({ passed: true });
      const pdfDocId = String(probed.docId ?? probed.evidence?.docId ?? "");
      expect(pdfDocId.length).toBeGreaterThan(5);
      const receiptRow = (
        await f.admin.query(
          `select doc_id from swarm_receipt where account_id=$1 and run_id=$2 and id=$3`,
          [f.account, runId, probed.receiptId],
        )
      ).rows[0];
      expect(receiptRow?.doc_id).toBe(pdfDocId);
      const sec = await readDocumentSection(f.account, runId, pdfDocId, { sectionId: "page-1", limit: 20 });
      expect(sec.text).toContain("CNNIC Fifth Survey");
      const grep = await grepDocument(f.account, runId, pdfDocId, { query: "32.0 percent" });
      expect(grep.total).toBeGreaterThan(0);

      // 项 2（缓存隔离）：web_fetch 存 CAPTCHA 空壳后，read_link 不被短路而是实际触发 reader。
      await storeDocument({
        account: f.account,
        runId,
        url: "https://bj.ke.com/chengjiao/c1111027380321/",
        urlKey: "https://bj.ke.com/chengjiao/c1111027380321/",
        finalUrl: "https://hip.ke.com/captcha",
        readProfile: "web_fetch",
        title: "CAPTCHA",
        markdown: "请完成验证",
        httpStatus: 200,
      });
      const docAfter = await bus.readLink({ url: "https://bj.ke.com/chengjiao/c1111027380321/" });
      expect(liveReadLink).toHaveBeenCalledTimes(1);
      expect(docAfter.title).toBe("真实成交页");

      // 项 1：near_limit 催交幂等（同一 planVersion 跨轮只发一次）。
      await db.withAccount(f.account, async (client) => {
        const first = await swarm.nudgeDeliveryIfNeeded(client, f.account, runId, 1, 1);
        const second = await swarm.nudgeDeliveryIfNeeded(client, f.account, runId, 1, 2);
        expect(first).toBe(true);
        expect(second).toBe(false);
      });

      // 写入一条带真实来源证据的主张，再测试冻结前自动抽取保底与坏 URL 硬拦截。
      await f.admin.query(
        `insert into swarm_source_hit(account_id, run_id, url, kind) values($1, $2, $3, 'search')
         on conflict do nothing`,
        [f.account, runId, "https://example.org/report.pdf"],
      );
      const evId = randomUUID();
      const claimId = randomUUID();
      const subId = `sub-${randomUUID()}`;
      await f.admin.query(
        `insert into swarm_evidence(
           id, account_id, run_id, submission_id, source, locator, access, how, dedupe_key, discovery, doc_id, probe_id
         ) values($1, $2, $3, $4, '{"kind":"web","url":"https://example.org/report.pdf","title":"CNNIC"}'::jsonb, '{"page":1,"quote":"32.0 percent"}'::jsonb, 'full_text', 'read', $5, 'search', $6, $7::uuid)`,
        [evId, f.account, runId, subId, `dk-${evId}`, pdfDocId, probed.probeId],
      );
      await f.admin.query(
        `insert into swarm_claim(
           account_id, run_id, id, submission_id, version, text, conditions, basis, status, author, round, dimension_ids
         ) values($1, $2, $3, $4, 1, 'CNNIC 第五次调查 32.0%', '[]'::jsonb, 'checked_fact', 'verified', 'lead', 1, '["core"]'::jsonb)`,
        [f.account, runId, claimId, subId],
      );
      await f.admin.query(
        `insert into swarm_claim_evidence(account_id, run_id, claim_id, claim_version, evidence_id)
         values($1, $2, $3, 1, $4)`,
        [f.account, runId, claimId, evId],
      );

      // 先测坏 URL 在必填非 nullable 字段必须被拒绝（绝不放行编造 URL）。
      extractPayload = {
        data: { summary: "含编造链接", sourceUrl: "https://fabricated.evil.example/fake.pdf" },
        bindings: [],
      };
      configureDeliveryRuntime({
        extractDelivery: async () => extractPayload,
      });
      const rejected = await db.withAccount(f.account, (client) =>
        maybeExtractDeliveryBeforeFreeze(client, f.account, runId),
      );
      expect(rejected).toBe(false);

      // 重置 autoExtracted 标记，测试合法 URL + 真实主张在漏给 bindings 时自动补合法绑定并落盘非空 data。
      await f.admin.query(
        `update swarm_run set delivery_draft = '{}'::jsonb where account_id=$1 and run_id=$2`,
        [f.account, runId],
      );
      extractPayload = {
        data: { summary: "CNNIC 第五次调查 32.0%", sourceUrl: "https://example.org/report.pdf" },
        bindings: [],
      };
      const ok = await db.withAccount(f.account, (client) =>
        maybeExtractDeliveryBeforeFreeze(client, f.account, runId),
      );
      expect(ok).toBe(true);
      const savedDraft = (
        await f.admin.query(`select delivery_draft from swarm_run where account_id=$1 and run_id=$2`, [
          f.account,
          runId,
        ])
      ).rows[0].delivery_draft;
      expect(savedDraft?.draft?.data).toEqual({
        summary: "CNNIC 第五次调查 32.0%",
        sourceUrl: "https://example.org/report.pdf",
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
      await f.close();
    }
  });

  it("isTunFakeIp 仅识别 RFC 2544 TUN Fake-IP 网段，直连字面 198.18.x.x 仍被 fetchPublicBytes 拒绝", async () => {
    expect(isTunFakeIp("198.18.0.42")).toBe(true);
    expect(isTunFakeIp("198.19.255.1")).toBe(true);
    expect(isTunFakeIp("::ffff:198.18.1.9")).toBe(true);
    expect(isTunFakeIp("198.20.0.1")).toBe(false);
    expect(isTunFakeIp("127.0.0.1")).toBe(false);
    expect(isTunFakeIp("10.0.0.1")).toBe(false);
    expect(isTunFakeIp("192.168.1.1")).toBe(false);
    await expect(fetchPublicBytes("http://198.18.0.42/test.png")).rejects.toMatchObject({
      code: "PREFLIGHT_EGRESS_DENIED",
    });
  });

  it("80% 费用软水位不计入在途 reserved 预留，仅已结算/未知超过 80% 才切 near_limit", async () => {
    const f = await kernelFixture();
    try {
      const db = f.db;
      const dossierId = f.dossier;
      const contract: SwarmContract = {
        version: 2,
        mode: "supplement",
        interactionPolicy: "autonomous",
        question: "补充核查单条数据",
        targets: [{ targetId: "t1", label: "目标1", requiredDimensions: ["d1"] }],
        coverageDimensions: [{ id: "d1", label: "维度1", minVerified: 1 }],
        assetRequirements: [],
        budget: { rounds: 1, minutes: 5, maxConcurrent: 2, maxCny: 2 },
        deliverySchema: { type: "object", properties: { summary: { type: "string" } } },
        retention: { archiveEvidencePack: true, archiveJunk: false },
      };
      const swarm = new SwarmService({
        db,
        kernel: {
          isLive: () => false,
          submit: vi.fn(async () => ({ ok: true })),
          cancel: vi.fn(async () => undefined),
          sendInbox: vi.fn(async () => ({ ok: true })),
        } as any,
      });
      const created = await db.withAccount(f.account, (client) =>
        swarm.createRun(client, f.account, dossierId, contract.question, {
          contract,
          autoPlan: true,
          enqueueStart: false,
        }),
      );
      const runId = created.runId;
      await f.admin.query(
        `update swarm_run set state='running', active_since=now() where account_id=$1 and run_id=$2`,
        [f.account, runId],
      );
      // 写入已结算 0.50 元 + 两条在途预留共 1.30 元（总计 1.80 >= 1.60，但已结算仅 0.50 < 1.60）
      await f.admin.query(
        `insert into swarm_spend_hold(account_id,run_id,request_key,reserved_cny,actual_cny,state)
         values($1,$2,'req-settled',0.5,0.5,'settled'),
               ($1,$2,'req-inflight-1',0.65,null,'reserved'),
               ($1,$2,'req-inflight-2',0.65,null,'reserved')`,
        [f.account, runId],
      );
      const driver = new SwarmDriver({
        db,
        execute: async () => undefined,
        onNearLimit: async () => undefined,
      });
      await driver.scanAccount(f.account);
      const stateAfterReserved = (
        await f.admin.query(
          `select state from swarm_run where account_id=$1 and run_id=$2`,
          [f.account, runId],
        )
      ).rows[0].state;
      expect(stateAfterReserved).toBe("running");

      // 再写入已结算 1.20 元（已结算合计 1.70 >= 1.60）：应切 near_limit
      await f.admin.query(
        `insert into swarm_spend_hold(account_id,run_id,request_key,reserved_cny,actual_cny,state)
         values($1,$2,'req-settled-2',1.2,1.2,'settled')`,
        [f.account, runId],
      );
      await driver.scanAccount(f.account);
      const stateAfterSettled = (
        await f.admin.query(
          `select state from swarm_run where account_id=$1 and run_id=$2`,
          [f.account, runId],
        )
      ).rows[0].state;
      expect(stateAfterSettled).toBe("near_limit");
    } finally {
      await f.close();
    }
  });

  it("create_contract（draftSwarmContract）与 audit_claims 编译产物 100% 通过 validateSwarmContract", async () => {
    // 1) 确定性兜底（Magpie 离线或输出非法 JSON 时自动降级仍合法）
    const draftedFallback = await draftSwarmContract(
      {
        objective: "调研国内大模型推理框架 vLLM 与 SGLang 在 FP8 下的吞吐对比",
        mode: "discovery",
        expectedOutput: "需要对比表、关键论文/仓库来源与未核实项",
        assetKinds: ["git_repo", "direct_pdf"],
        budget: { rounds: 2, minutes: 10, maxConcurrent: 3, maxCny: 3 },
      },
      {
        callLlmJson: async () => ({ json: { version: 999, broken: true } }),
      },
    );
    expect(draftedFallback.source).toBe("deterministic");
    expect(draftedFallback.contract.version).toBe(2);
    expect(draftedFallback.contract.mode).toBe("discovery");
    expect(draftedFallback.contract.assetRequirements.map((r) => r.kind)).toEqual([
      "git_repo",
      "direct_pdf",
    ]);

    // 2) Magpie 定制输出合法契约
    const draftedLlm = await draftSwarmContract(
      {
        objective: "核查三家云厂商 2026 年 GPU 实例公开报价",
        mode: "audit",
        targets: [{ targetId: "aws_h200", label: "AWS H200 按需报价" }],
      },
      {
        callLlmJson: async () => ({
          json: {
            version: 2,
            question: "核查 AWS H200 按需公开报价",
            mode: "audit",
            interactionPolicy: "autonomous",
            targets: [
              {
                targetId: "aws_h200",
                label: "AWS H200 按需报价",
                requiredDimensions: ["pricing"],
              },
            ],
            coverageDimensions: [{ id: "pricing", label: "官方定价", minVerified: 1, minPrimary: 1 }],
            assetRequirements: [],
            budget: { rounds: 2, minutes: 10, maxConcurrent: 4, maxCny: 4 },
            deliverySchema: {
              type: "object",
              required: ["summary", "unknowns", "prices"],
              properties: {
                summary: { type: "string" },
                unknowns: { type: "array", items: { type: "string" } },
                prices: { type: "array", items: { type: "string" } },
              },
              additionalProperties: false,
            },
            retention: { archiveEvidencePack: true, archiveJunk: false },
          },
        }),
      },
    );
    expect(draftedLlm.source).toBe("magpie");
    expect(draftedLlm.contract.coverageDimensions[0]?.id).toBe("pricing");

    // 3) Codex 6.3 Astra 论断审查快捷编译
    const audit = buildAuditClaimsContract({
      topic: "未成年人游戏防沉迷提案草稿",
      claims: [
        { id: "c1", statement: "CNNIC 第五次调查显示未成年网民达 1.93 亿", sourceUrl: "https://example.org/cnnic" },
        { statement: "韩国灰姑娘法已于 2021 年废除" },
      ],
    });
    expect(audit.mode).toBe("audit");
    expect(audit.interactionPolicy).toBe("autonomous");
    expect(audit.targets?.length).toBe(2);
    expect(audit.targets?.[0]?.targetId).toBe("c1");
  });

  it("GitHub API 403 限流时自动回落 HTML 仓库探测，webFetchBatch 并发抓页单条失败不拖垮整批", async () => {
    const f = await kernelFixture();
    const home = mkdtempSync(path.join(tmpdir(), "reinlab-b3-gh-"));
    try {
      const db = f.db;
      configureDocumentStore({ database: db, kernelHome: home });
      const swarm = new SwarmService({
        db,
        kernel: {
          isLive: () => false,
          submit: vi.fn(async () => ({ ok: true })),
          cancel: vi.fn(async () => undefined),
          sendInbox: vi.fn(async () => ({ ok: true })),
        } as any,
      });
      const created = await db.withAccount(f.account, (client) =>
        swarm.createRun(client, f.account, f.dossier, "测试 GitHub 兜底与批量抓页", {
          contract: {
            version: 2,
            mode: "discovery",
            interactionPolicy: "autonomous",
            question: "测试 GitHub 兜底与批量抓页",
            coverageDimensions: [{ id: "d1", label: "维度1", minVerified: 1 }],
            assetRequirements: [],
            budget: { rounds: 4, minutes: 20, maxConcurrent: 2, maxCny: 5 },
            deliverySchema: { type: "object", properties: { summary: { type: "string" } } },
          },
          driverVersion: 2,
        }),
      );
      const runId = created.runId;
      const bus = createSensingBus(
        {
          database: db,
          web: {
            search: async () => ({ ok: true, results: [] }),
            fetch: async ({ url }) => {
              if (url.includes("fail.example")) {
                return { ok: false, code: "HTTP_502", status: 502, message: "bad gateway" };
              }
              return {
                ok: true,
                payload: {
                  url,
                  title: `Title for ${url}`,
                  content: `# Heading\n\nBody text for ${url}`,
                  mimeType: "text/markdown",
                },
              };
            },
          },
          preflight: {
            database: db,
            fetch: async (url) => {
              if (url.startsWith("https://api.github.com/")) {
                return {
                  status: 403,
                  finalUrl: url,
                  contentType: "application/json",
                  bytes: Buffer.from(JSON.stringify({ message: "API rate limit exceeded" })),
                  chain: [{ url, status: 403 }],
                };
              }
              if (url === "https://github.com/alpacahq/alpaca-py") {
                const html = `<html><head><title>alpacahq/alpaca-py</title></head><body>
                  <script type="application/json">{"payload":{"repo":{"defaultBranch":"master"},"refInfo":{"currentOid":"0123456789abcdef0123456789abcdef01234567"},"tree":{"items":[{"name":"alpaca","path":"alpaca","contentType":"directory"},{"name":"pyproject.toml","path":"pyproject.toml","contentType":"file"}]}}}</script>
                  <span>Apache-2.0 license</span>
                </body></html>`;
                return {
                  status: 200,
                  finalUrl: url,
                  contentType: "text/html",
                  bytes: Buffer.from(html),
                  chain: [{ url, status: 200 }],
                };
              }
              if (url.startsWith("https://raw.githubusercontent.com/alpacahq/alpaca-py/")) {
                return {
                  status: 200,
                  finalUrl: url,
                  contentType: "text/plain",
                  bytes: Buffer.from('[project]\nname = "alpaca-py"\n'),
                  chain: [{ url, status: 200 }],
                };
              }
              return { status: 404, finalUrl: url, contentType: "text/plain", bytes: Buffer.alloc(0), chain: [] };
            },
          },
        },
        {
          account: f.account,
          dossier: f.dossier,
          run: runId,
          member: "r1",
          role: "researcher",
        },
      );

      const probed = await bus.probeAsset({
        kind: "git_repo",
        url: "https://github.com/alpacahq/alpaca-py",
      });
      expect(probed.passed).toBe(true);
      expect((probed.measurements as any).canonicalRepo).toBe("alpacahq/alpaca-py");
      expect((probed.measurements as any).fallback).toBe("github_html");
      expect((probed.measurements as any).license).toBe("Apache-2.0");

      const batch = await bus.webFetchBatch({
        urls: [
          "https://ok1.example/a",
          "https://fail.example/b",
          "https://ok2.example/c",
          "https://ok1.example/a",
        ],
      });
      expect(batch.okCount).toBe(2);
      expect(batch.failCount).toBe(1);
      expect(batch.items).toHaveLength(3);
      expect(batch.items[0]?.ok).toBe(true);
      expect(batch.items[1]?.ok).toBe(false);
      expect(batch.items[2]?.ok).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
      await f.close();
    }
  });

  it("深层数组剪枝只剔除损坏子媒体，不误删父记录 places[0]；合法 itemId 可作 evidenceId 凭证", async () => {
    const f = await kernelFixture();
    const home = mkdtempSync(path.join(tmpdir(), "reinlab-b3-prune-"));
    try {
      const db = f.db;
      configureDocumentStore({ database: db, kernelHome: home });
      const contract: SwarmContract = {
        version: 2,
        question: "远古海洋展厅采景测试",
        mode: "discovery",
        interactionPolicy: "autonomous",
        targets: [{ targetId: "place-1", label: "远古海洋展厅" }],
        coverageDimensions: [{ id: "multi_angle_visuals", label: "多视角", minVerified: 1 }],
        assetRequirements: [],
        budget: { rounds: 4, minutes: 30, maxConcurrent: 2, maxCny: 10 },
        deliverySchema: {
          type: "object",
          required: ["places"],
          additionalProperties: false,
          properties: {
            places: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                required: ["placeId", "media"],
                additionalProperties: false,
                properties: {
                  placeId: { type: "string" },
                  media: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["evidenceId", "caption"],
                      additionalProperties: false,
                      properties: {
                        evidenceId: { type: "string", minLength: 1 },
                        caption: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      };
      const kernelStub: any = {
        isLive: () => false,
        submit: vi.fn(async () => ({ ok: true })),
        cancel: vi.fn(async () => undefined),
        sendInbox: vi.fn(async () => ({ ok: true })),
      };
      let extractPayload: { data: any; bindings?: any[] } = { data: null, bindings: [] };
      const swarm = new SwarmService({
        db,
        kernel: kernelStub,
        extractDelivery: async () => extractPayload,
      });
      const created = await db.withAccount(f.account, (client) =>
        swarm.createRun(client, f.account, f.dossier, contract.question, {
          contract,
          driverVersion: 2,
        }),
      );
      const runId = created.runId;
      const doc = await storeDocument({
        account: f.account,
        runId,
        url: "https://nmmc.example/hall",
        finalUrl: "https://nmmc.example/hall",
        title: "远古海洋展厅",
        pageType: "article",
        markdown: "# 远古海洋展厅\n\n三叶虫与菊石化石展柜实拍。",
        httpStatus: 200,
      });
      await swarm.submitResearch(f.account, runId, {
        kind: "claim",
        member: "lead",
        submissionId: `sub-${randomUUID()}`,
        targetId: "place-1",
        dimensionIds: ["multi_angle_visuals"],
        claim: { text: "远古海洋展厅包含三叶虫化石展柜", basis: "checked_fact" },
        evidence: [
          {
            docId: doc.id,
            source: { kind: "web", title: "远古海洋展厅", ref: "https://nmmc.example/hall" },
            locator: { section: "正文", quote: "三叶虫与菊石化石展柜实拍" },
            access: "full_text",
            how: "宿主抓取",
          },
        ],
      });
      // 第 0 条用合法 doc.id，第 1 条故意放编造 evidenceId -> 应只剔除 media[1]，保留 places[0] 与 media[0]！
      extractPayload = {
        data: {
          places: [
            {
              placeId: "place-1",
              media: [
                { evidenceId: doc.id, caption: "合法实拍" },
                { evidenceId: "fabricated-fake-id", caption: "坏条目" },
              ],
            },
          ],
        },
        bindings: [],
      };
      const ok = await db.withAccount(f.account, (client) =>
        maybeExtractDeliveryBeforeFreeze(client, f.account, runId),
      );
      expect(ok).toBe(true);
      const saved = (
        await f.admin.query("select delivery_draft from swarm_run where account_id=$1 and run_id=$2", [
          f.account,
          runId,
        ])
      ).rows[0].delivery_draft;
      expect(saved?.draft?.data?.places).toHaveLength(1);
      expect(saved?.draft?.data?.places?.[0]?.media).toEqual([
        { evidenceId: doc.id, caption: "合法实拍" },
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
      await f.close();
    }
  });

  it("deliverContractResult 支持省略 bindings 自动补齐且仍拦截伪造 URL；1 条测试桩不阻断冻结前自动抽取", async () => {
    const f = await kernelFixture();
    const home = mkdtempSync(path.join(tmpdir(), "reinlab-b3-autobind-"));
    try {
      const db = f.db;
      configureDocumentStore({ database: db, kernelHome: home });
      let extractPayload: { data: unknown; bindings: unknown[] } | null = null;
      const swarm = new SwarmService({
        db,
        kernel: {
          isLive: () => false,
          submit: vi.fn(async () => ({ ok: true })),
          cancel: vi.fn(async () => undefined),
          sendInbox: vi.fn(async () => ({ ok: true })),
        } as any,
        extractDelivery: async () => extractPayload as any,
      });
      const created = await db.withAccount(f.account, (client) =>
        swarm.createRun(client, f.account, f.dossier, "自动补齐 bindings 与替换测试桩", {
          contract: {
            version: 2,
            mode: "discovery",
            interactionPolicy: "autonomous",
            question: "自动补齐 bindings 与替换测试桩",
            coverageDimensions: [{ id: "d1", label: "大纲", minVerified: 1 }],
            assetRequirements: [],
            budget: { rounds: 2, minutes: 20, maxConcurrent: 2, maxCny: 5 },
            deliverySchema: {
              type: "object",
              required: ["summary", "materials"],
              properties: {
                summary: { type: "string" },
                materials: {
                  type: "array",
                  minItems: 1,
                  items: {
                    type: "object",
                    required: ["title", "url"],
                    properties: {
                      title: { type: "string" },
                      url: { type: "string" },
                    },
                  },
                },
              },
            },
          },
          driverVersion: 2,
        }),
      );
      const runId = created.runId;
      const doc1 = await storeDocument({
        account: f.account,
        runId,
        url: "https://ocw.mit.edu/courses/15-401/",
        finalUrl: "https://ocw.mit.edu/courses/15-401/",
        title: "MIT 15.401",
        pageType: "article",
        markdown: "MIT Finance Theory I syllabus.",
        httpStatus: 200,
      });
      const doc2 = await storeDocument({
        account: f.account,
        runId,
        url: "https://oyc.yale.edu/economics/econ-252",
        finalUrl: "https://oyc.yale.edu/economics/econ-252",
        title: "Yale ECON 252",
        pageType: "article",
        markdown: "Yale Financial Markets syllabus.",
        httpStatus: 200,
      });
      await swarm.submitResearch(f.account, runId, {
        kind: "claim",
        member: "lead",
        submissionId: `sub-${randomUUID()}`,
        dimensionIds: ["d1"],
        claim: { text: "MIT 15.401 与 Yale ECON 252 均为公开名校大纲", basis: "checked_fact" },
        evidence: [
          {
            docId: doc1.id,
            source: { kind: "web", title: "MIT 15.401", ref: "https://ocw.mit.edu/courses/15-401/" },
            locator: { section: "正文", quote: "Finance Theory I" },
            access: "full_text",
            how: "宿主抓取",
          },
          {
            docId: doc2.id,
            source: { kind: "web", title: "Yale ECON 252", ref: "https://oyc.yale.edu/economics/econ-252" },
            locator: { section: "正文", quote: "Financial Markets" },
            access: "full_text",
            how: "宿主抓取",
          },
        ],
      });
      // 写入一条与上述 claim 无直接 probe_id 关联的已通过探针，验证宿主自动补齐 /summary 绑定时
      // 不会混入不可追溯的 probeIds 导致 BINDING_INVALID。
      const detachedProbeId = randomUUID();
      const detachedReceiptId = `rcpt-${randomUUID()}`;
      await db.withAccount(f.account, async (client) => {
        await client.query(
          `insert into swarm_receipt(account_id,run_id,id,member,op,normalized_key,details,observed_at)
           values($1::uuid,$2::uuid,$3,'lead','probe',$4,$5::jsonb,now())`,
          [
            f.account,
            runId,
            detachedReceiptId,
            "https://github.com/amadeus4dev/amadeus-python",
            JSON.stringify({ finalUrl: "https://github.com/amadeus4dev/amadeus-python" }),
          ],
        );
        await client.query(
          `insert into swarm_probe(id,account_id,run_id,receipt_id,target_key,requirement_id,rule_version,passed,reason,measurements,observed_at)
           values($1::uuid,$2::uuid,$3::uuid,$4,'__global__','global',$5,true,'ok',$6::jsonb,now())`,
          [
            detachedProbeId,
            f.account,
            runId,
            detachedReceiptId,
            "preflight-v2",
            JSON.stringify({
              kind: "git_repo",
              canonicalRepo: "amadeus4dev/amadeus-python",
              url: "https://github.com/amadeus4dev/amadeus-python",
              finalUrl: "https://github.com/amadeus4dev/amadeus-python",
            }),
          ],
        );
      });
      // 1) 省略 bindings 但含伪造 URL -> 仍被严格拦截
      await expect(
        deliverContractResult(f.account, runId, {
          data: {
            summary: "含伪造网址",
            materials: [{ title: "Fake", url: "https://fake.invalid/never-fetched" }],
          },
        }),
      ).rejects.toMatchObject({ status: 422, code: "BINDING_INVALID" });

      // 2) 省略 bindings 且混合 claim 文档 URL 与独立探针 GitHub URL -> 自动补齐绑定不得撞 probeIds 校验
      const stubRes = await deliverContractResult(f.account, runId, {
        data: {
          summary: "binding probe test record",
          materials: [
            { title: "MIT 15.401", url: "https://ocw.mit.edu/courses/15-401/" },
            { title: "amadeus-python", url: "https://github.com/amadeus4dev/amadeus-python" },
          ],
        },
      });
      expect(stubRes.accepted).toBe(true);
      expect(stubRes.schemaErrors).toEqual([]);

      // 3) 冻结前自动抽取应识破测试桩并用完整 2 条交付覆写
      extractPayload = {
        data: {
          summary: "已整合 2 门名校大纲",
          materials: [
            { title: "MIT 15.401", url: "https://ocw.mit.edu/courses/15-401/" },
            { title: "Yale ECON 252", url: "https://oyc.yale.edu/economics/econ-252" },
          ],
        },
        bindings: [],
      };
      const replaced = await db.withAccount(f.account, (client) =>
        maybeExtractDeliveryBeforeFreeze(client, f.account, runId),
      );
      expect(replaced).toBe(true);
      const saved = (
        await f.admin.query("select delivery_draft from swarm_run where account_id=$1 and run_id=$2", [
          f.account,
          runId,
        ])
      ).rows[0].delivery_draft;
      expect(saved?.draft?.data?.summary).toBe("已整合 2 门名校大纲");
      expect(saved?.draft?.data?.materials).toHaveLength(2);
    } finally {
      rmSync(home, { recursive: true, force: true });
      await f.close();
    }
  });
});
