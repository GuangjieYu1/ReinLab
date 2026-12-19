import path from "node:path";
import { homedir } from "node:os";
import type { Database } from "../db/database";
import { loadCapabilityCatalog, type CapabilityCatalog } from "../mcp/registry";
import { paperHandlers, type PaperDeposit } from "../mcp/papers";
import {
  commitRegistration,
  existingByDigest,
  prepareRegistration,
  type WorkspaceRoots,
} from "../mcp/register";
import type { CardDeposit, CapabilityHandler } from "../mcp/handler";
import { kernelCardHandlers } from "./cards";
import { ApiFailure } from "../api/errors";
import type { TokenClaims } from "../mcp/token";
import type { AuthorizedCapability } from "../mcp/handler";
import type { KernelToolCall } from "../api/kernel-tools";
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  SensingBus,
  type ProbeAssetInput,
  type SensingBusDeps,
  type SensingContext,
} from "../sensing/bus";

export type DispatchDependencies = {
  db: Database;
  cacheRoot: string;
  deposit: PaperDeposit;
  cardDeposit: CardDeposit;
  /** Test seam: replace the frozen-schema card layer with a recording double. */
  cardHandlers?: (db: Database, deposit: CardDeposit) => Record<string, unknown>;
  /** Transport override for tests; production uses the pinned HTTP client. */
  http?: Parameters<typeof paperHandlers>[3];
  /** 宿主上的内核根：用来定位当前档案的工作区（工作区登记论文要用）。 */
  kernelHome?: string;
  /**
   * 群研的研究服务：计划入库、队员记录上报都走它。
   * 用取值函数是为了不把构造顺序写死（内核服务要在它之后建）。
   */
  swarm?: () => import("../swarm/service").SwarmService | undefined;
  /**
   * 共享 SensingBus 依赖或实例（可传取值函数，避免构造顺序写死）。
   * 兼容 sensing / sensingBus / sensingDeps 三种注入名。
   */
  sensing?: SensingRuntimeSource;
  sensingBus?: SensingRuntimeSource;
  sensingDeps?: SensingBusDeps | (() => SensingBusDeps | undefined);
  catalog?: CapabilityCatalog;
};

/** 感知依赖、真实总线或共享门面（按调用上下文动态绑定）。 */
export type SensingRuntimeSource =
  | SensingBus
  | SensingBusDeps
  | (() => SensingBus | SensingBusDeps | undefined);

const sensingContextStore = new AsyncLocalStorage<SensingContext>();
const registeredSensingDeps = new WeakMap<object, SensingBusDeps>();

export function currentSensingContext(): SensingContext | undefined {
  return sensingContextStore.getStore();
}

export function withSensingContext<T>(
  context: SensingContext,
  work: () => Promise<T> | T,
): Promise<T> {
  return sensingContextStore.run(context, async () => work());
}

/**
 * 共享感知总线门面：上层（存活整个进程）只拿一个 SensingBus 引用，
 * 真正执行时按当前已鉴权调用上下文创建/复用绑定到该成员与路线的实例。
 */
export function createContextualSensingBus(
  resolveDeps: () => SensingBusDeps | undefined,
  fallbackContext?: () => SensingContext | undefined,
): SensingBus {
  const delegates = new Map<string, SensingBus>();
  const contextOf = (): SensingContext => {
    const context = sensingContextStore.getStore() ?? fallbackContext?.();
    if (!context)
      throw new ApiFailure("AUTH_CONTEXT_INVALID", 401, "感知总线缺少已鉴权上下文。");
    return context;
  };
  const keyOf = (context: SensingContext) =>
    [
      context.account,
      context.dossier,
      context.run,
      context.member,
      context.role,
      context.routeId ?? "",
      context.taskId ?? "",
      context.sessionId ?? "",
    ].join("|");
  const bus = (): SensingBus => {
    const deps = resolveDeps();
    if (!deps)
      throw new ApiFailure("CAPABILITY_UNAVAILABLE", 503, "感知总线尚未接入（缺少依赖）。");
    const context = contextOf();
    const key = keyOf(context);
    let delegate = delegates.get(key);
    if (!delegate) {
      delegate = new SensingBus(deps, context);
      registeredSensingDeps.set(delegate, deps);
      if (delegates.size >= 500) delegates.clear();
      delegates.set(key, delegate);
    }
    return delegate;
  };
  const methods = [
    "webSearch",
    "socialSearch",
    "paperSearch",
    "webFetch",
    "webFetchBatch",
    "readLink",
    "readDocSection",
    "grepDoc",
    "geoPlaces",
    "geoRoute",
    "weather",
    "probeAsset",
  ] as const;
  const facade: Record<string, unknown> = {
    get context(): SensingContext {
      return contextOf();
    },
  };
  for (const method of methods) {
    facade[method] = (...args: unknown[]) =>
      (bus() as unknown as Record<string, (...inner: unknown[]) => unknown>)[method](...args);
  }
  return facade as unknown as SensingBus;
}

const looksLikeSensingDeps = (value: unknown): value is SensingBusDeps =>
  Boolean(
    value &&
      typeof value === "object" &&
      "database" in (value as object) &&
      "web" in (value as object),
  );

const sensingDepsOf = (value: object): SensingBusDeps | undefined =>
  registeredSensingDeps.get(value) ??
  ((value as { deps?: unknown }).deps as SensingBusDeps | undefined);

const sensingContextFromCall = (call: KernelToolCall): SensingContext => {
  const rawMember =
    typeof call.member === "string" && call.member.trim()
      ? call.member
      : typeof call.args?.member === "string"
        ? call.args.member
        : "";
  const member = rawMember.trim();
  if (!member)
    throw new ApiFailure("AUTH_CONTEXT_INVALID", 401, "感知调用缺少已鉴权成员身份。");
  const role =
    typeof call.role === "string" && call.role.trim() ? call.role.trim() : "researcher";
  return {
    account: call.account,
    dossier: call.dossier,
    run: call.run,
    member,
    role,
    ...(call.sessionId !== undefined ? { sessionId: call.sessionId } : {}),
    ...(call.taskId !== undefined ? { taskId: call.taskId } : {}),
    ...(call.routeId !== undefined ? { routeId: call.routeId } : {}),
  };
};

const firstString = (...values: unknown[]): string | undefined => {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
};
const optionalNumber = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
};
const optionalBool = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;
const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const lngLatOf = (value: unknown): [number, number] | undefined => {
  if (Array.isArray(value) && value.length >= 2) {
    const lng = Number(value[0]);
    const lat = Number(value[1]);
    if (Number.isFinite(lng) && Number.isFinite(lat)) return [lng, lat];
    return undefined;
  }
  const record = recordOf(value);
  if (record) {
    const lng = Number(record.lng ?? record.lon ?? record.longitude);
    const lat = Number(record.lat ?? record.latitude);
    if (Number.isFinite(lng) && Number.isFinite(lat)) return [lng, lat];
  }
  return undefined;
};
const timezoneOf = (args: Record<string, unknown>): string | null | undefined => {
  const raw = args.timezone !== undefined ? args.timezone : args.tz;
  if (raw === null) return null;
  if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
  return undefined;
};
const docIdOf = (args: Record<string, unknown>): string | undefined => {
  const direct = firstString(args.docId, args.doc_id, args.handleId, args.handle_id);
  if (direct) return direct;
  const handle = args.handle;
  if (typeof handle === "string" && handle.trim()) return handle.trim();
  const handleRecord = recordOf(handle);
  return handleRecord ? firstString(handleRecord.id, handleRecord.docId, handleRecord.doc_id) : undefined;
};
const normalizeEvidenceEntry = (entry: Record<string, unknown>): Record<string, unknown> => {
  const out = { ...entry };
  const aliases: Array<[string, string]> = [
    ["docId", "doc_id"],
    ["probeId", "probe_id"],
    ["sourceLevel", "source_level"],
    ["sourceCriterion", "source_criterion"],
    ["sourceTier", "source_tier"],
    ["observedAt", "observed_at"],
  ];
  for (const [camel, snake] of aliases)
    if (out[camel] === undefined && out[snake] !== undefined) out[camel] = out[snake];
  return out;
};
const normalizeAliasFields = (
  raw: Record<string, unknown>,
  aliases: Array<[string, string]>,
): Record<string, unknown> => {
  const out = { ...raw };
  for (const [camel, snake] of aliases)
    if (out[camel] === undefined && out[snake] !== undefined) out[camel] = out[snake];
  if (Array.isArray(out.evidence))
    out.evidence = out.evidence.map((entry) => {
      const record = recordOf(entry);
      return record ? normalizeEvidenceEntry(record) : entry;
    });
  return out;
};
const normalizeProbeInput = (raw: Record<string, unknown>): ProbeAssetInput => {
  for (const key of [
    "ruleVersion",
    "rule_version",
    "storageKey",
    "storage_key",
    "bytes",
    "bytes_base64",
    "bytesBase64",
    "base64",
  ]) {
    if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined)
      throw new ApiFailure("PROBE_INPUT_INVALID", 422, `探针不接受 ${key} 注入。`, {
        path: key,
        reasonCode: "probe_input_conflict",
        errors: [{ path: key, message: `探针不接受 ${key} 注入。` }],
      });
  }
  const out: Record<string, unknown> = { ...raw };
  for (const key of [
    "member",
    "memberId",
    "role",
    "routeId",
    "route_id",
    "sessionId",
    "session_id",
    "taskId",
    "task_id",
    "storageKey",
    "storage_key",
    "ruleVersion",
    "rule_version",
    "bytes",
    "bytes_base64",
    "bytesBase64",
    "base64",
  ])
    delete out[key];
  const aliases: Array<[string, string]> = [
    ["targetKey", "target_key"],
    ["requirementId", "requirement_id"],
    ["dimensionId", "dimension_id"],
    ["fieldPath", "field_path"],
    ["docId", "doc_id"],
    ["sourceUrl", "source_url"],
    ["allowNetwork", "allow_network"],
    ["minWidth", "min_width"],
    ["minHeight", "min_height"],
    ["maxBytes", "max_bytes"],
    ["maxAspectRatio", "max_aspect_ratio"],
    ["minChars", "min_chars"],
    ["maxCount", "max_count"],
    ["requireCaptions", "require_captions"],
    ["pageUrl", "page_url"],
    ["pageTitle", "page_title"],
    ["placeReceiptId", "place_receipt_id"],
    ["geoReceiptId", "geo_receipt_id"],
    ["poiId", "poi_id"],
    ["poiIndex", "poi_index"],
    ["targetName", "target_name"],
    ["targetId", "target_id"],
    ["claimedAt", "claimed_at"],
    ["rawAt", "raw_at"],
    ["sourceReceiptId", "source_receipt_id"],
    ["parentReceiptId", "parent_receipt_id"],
  ];
  for (const [camel, snake] of aliases)
    if (out[camel] === undefined && out[snake] !== undefined) out[camel] = out[snake];
  delete out.bytes;
  delete out.storageKey;
  delete out.ruleVersion;
  delete out.taskId;
  delete out.task_id;
  return out as ProbeAssetInput;
};

const PLACEHOLDER_SCOPE = {
  grants: [],
  memory: { layers: [], refs: null, assignedCitations: false },
} as const;

/**
 * Route an allowed kernel tool to the existing business handlers.
 *
 * The kernel token carries account/dossier/run only; the handlers still get a
 * capability context so their account scoping and page/anchor rules stay in
 * force. No budget reservation or capability digest is synthesized here.
 */
export function createKernelDispatch(dependencies: DispatchDependencies) {
  let catalog: CapabilityCatalog | undefined = dependencies.catalog;
  let handlers: ReturnType<typeof paperHandlers> | undefined;
  let cards: Record<string, CapabilityHandler> | undefined;

  const loadCatalog = async () => {
    catalog ??= await loadCapabilityCatalog();
    return catalog;
  };
  const catalogFor = (current: CapabilityCatalog) => current;
  const paper = async () => {
    catalog ??= await loadCapabilityCatalog();
    handlers ??= paperHandlers(
      dependencies.db,
      dependencies.cacheRoot,
      dependencies.deposit,
      dependencies.http,
    );
    return { catalog, handlers };
  };

  const sensingBusFor = (context: SensingContext): SensingBus => {
    const source = dependencies.sensing ?? dependencies.sensingDeps ?? dependencies.sensingBus;
    const value = typeof source === "function" ? source() : source;
    if (!value)
      throw new ApiFailure(
        "CAPABILITY_UNAVAILABLE",
        503,
        "感知总线尚未在本进程接入（缺少 shared SensingBus）。",
      );
    if (looksLikeSensingDeps(value)) {
      const bus = new SensingBus(value, context);
      registeredSensingDeps.set(bus, value);
      return bus;
    }
    if (value instanceof SensingBus) {
      const deps = sensingDepsOf(value);
      if (deps && looksLikeSensingDeps(deps)) {
        const bus = new SensingBus(deps, context);
        registeredSensingDeps.set(bus, deps);
        return bus;
      }
      return value;
    }
    // 测试替身/共享门面：保证 context 始终是本次已鉴权上下文，而不是 args 自报。
    const plain =
      value &&
      typeof value === "object" &&
      (Object.getPrototypeOf(value) === Object.prototype ||
        Object.getPrototypeOf(value) === null);
    if (plain) {
      return new Proxy(value as SensingBus, {
        get(target, prop, receiver) {
          if (prop === "context") return context;
          const member = Reflect.get(target, prop, receiver);
          return typeof member === "function" ? member.bind(receiver) : member;
        },
      });
    }
    return value as SensingBus;
  };

  return async function dispatch(call: KernelToolCall): Promise<unknown> {
    const contextFor = (current: CapabilityCatalog): AuthorizedCapability =>
      ({
        claims: {
          account: call.account,
          dossier: call.dossier,
          run: call.run,
          role: "research-read",
        } as unknown as TokenClaims,
        scope: PLACEHOLDER_SCOPE as unknown as AuthorizedCapability["scope"],
        catalog: current,
      }) as AuthorizedCapability;

    if (call.server === "cards") {
      // 卡片里的 paperId 可能是论文站点的 id（W…/arXiv 号），而页码回执按资产 id 记录：
      // 落卡前把它换成这次运行下载的资产 id，引用才核得上。
      call = { ...call, args: await withAssetId(dependencies.db, call) };
      // 内核运行没有 run_harness 行，冻结清单那条卡片写入路径在这里必然 403；
      // 用内核自己的写入器：同样的卡片规范和「引用必须来自本轮读过的页」。
      cards ??= dependencies.cardHandlers
        ? (dependencies.cardHandlers(dependencies.db, dependencies.cardDeposit) as Record<
            string,
            CapabilityHandler
          >)
        : kernelCardHandlers(dependencies.db);
      const handler = cards[`cards.${call.tool}`];
      if (!handler)
        throw new ApiFailure("KERNEL_TOOL_UNSUPPORTED", 501, "该卡片工具尚未接入。");
      const catalog = catalogFor(await loadCatalog());
      return handler(contextFor(catalog), call.args, randomUUID());
    }
    if (call.server === "sensing") {
      const context = sensingContextFromCall(call);
      const args = (call.args ?? {}) as Record<string, unknown>;
      return withSensingContext(context, async () => {
        const bus = sensingBusFor(context);
        switch (call.tool) {
          case "web_search": {
            const extraRecord = recordOf(args.extra);
            const extra: Record<string, unknown> = { ...(extraRecord ?? {}) };
            if (!extraRecord) {
              for (const key of [
                "platform",
                "source",
                "date",
                "timeRange",
                "time_range",
                "location",
                "site",
                "limit",
                "queries",
                "freshness",
                "lang",
                "country",
              ])
                if (args[key] !== undefined) extra[key] = args[key];
            }
            const query = firstString(args.query, args.q) ?? "";
            return bus.webSearch({
              query,
              ...(Object.keys(extra).length ? { extra } : {}),
              ...(firstString(args.parentReceiptId, args.parent_receipt_id)
                ? {
                    parentReceiptId: firstString(
                      args.parentReceiptId,
                      args.parent_receipt_id,
                    ),
                  }
                : {}),
              ...(firstString(args.sourceReceiptId, args.source_receipt_id)
                ? {
                    sourceReceiptId: firstString(
                      args.sourceReceiptId,
                      args.source_receipt_id,
                    ),
                  }
                : {}),
            });
          }
          case "social_search":
            return bus.socialSearch({
              platform: firstString(args.platform, args.site, args.channel) ?? "",
              query: firstString(args.query, args.q) ?? "",
              ...(optionalNumber(args.limit) !== undefined
                ? { limit: optionalNumber(args.limit) }
                : {}),
              ...(firstString(args.parentReceiptId, args.parent_receipt_id)
                ? {
                    parentReceiptId: firstString(
                      args.parentReceiptId,
                      args.parent_receipt_id,
                    ),
                  }
                : {}),
              ...(firstString(args.sourceReceiptId, args.source_receipt_id)
                ? {
                    sourceReceiptId: firstString(
                      args.sourceReceiptId,
                      args.source_receipt_id,
                    ),
                  }
                : {}),
            });
          case "paper_search":
            return bus.paperSearch({
              query: firstString(args.query, args.q) ?? "",
              ...(optionalNumber(args.limit) !== undefined
                ? { limit: optionalNumber(args.limit) }
                : {}),
              ...(firstString(args.source) ? { source: firstString(args.source) } : {}),
              ...(firstString(args.parentReceiptId, args.parent_receipt_id)
                ? {
                    parentReceiptId: firstString(
                      args.parentReceiptId,
                      args.parent_receipt_id,
                    ),
                  }
                : {}),
              ...(firstString(args.sourceReceiptId, args.source_receipt_id)
                ? {
                    sourceReceiptId: firstString(
                      args.sourceReceiptId,
                      args.source_receipt_id,
                    ),
                  }
                : {}),
            });
          case "web_fetch":
            return bus.webFetch({
              url: firstString(args.url) ?? "",
              ...(firstString(args.readProfile, args.read_profile, args.profile)
                ? { readProfile: firstString(args.readProfile, args.read_profile, args.profile) }
                : {}),
              ...(firstString(args.parentReceiptId, args.parent_receipt_id)
                ? {
                    parentReceiptId: firstString(
                      args.parentReceiptId,
                      args.parent_receipt_id,
                    ),
                  }
                : {}),
              ...(firstString(args.sourceReceiptId, args.source_receipt_id)
                ? {
                    sourceReceiptId: firstString(
                      args.sourceReceiptId,
                      args.source_receipt_id,
                    ),
                  }
                : {}),
            });
          case "web_fetch_batch": {
            const rawUrls = Array.isArray(args.urls)
              ? args.urls.filter((u): u is string => typeof u === "string" && u.trim() !== "")
              : [];
            return bus.webFetchBatch({
              urls: rawUrls,
              ...(firstString(args.readProfile, args.read_profile, args.profile)
                ? { readProfile: firstString(args.readProfile, args.read_profile, args.profile) }
                : {}),
              ...(firstString(args.parentReceiptId, args.parent_receipt_id)
                ? {
                    parentReceiptId: firstString(
                      args.parentReceiptId,
                      args.parent_receipt_id,
                    ),
                  }
                : {}),
              ...(firstString(args.sourceReceiptId, args.source_receipt_id)
                ? {
                    sourceReceiptId: firstString(
                      args.sourceReceiptId,
                      args.source_receipt_id,
                    ),
                  }
                : {}),
            });
          }
          case "read_link":
            return bus.readLink({
              url: firstString(args.url) ?? "",
              ...(firstString(args.readProfile, args.read_profile, args.profile)
                ? { readProfile: firstString(args.readProfile, args.read_profile, args.profile) }
                : {}),
              ...(optionalBool(args.saveImages ?? args.save_images) !== undefined
                ? { saveImages: optionalBool(args.saveImages ?? args.save_images) }
                : {}),
              ...(optionalNumber(args.maxImages ?? args.max_images) !== undefined
                ? { maxImages: optionalNumber(args.maxImages ?? args.max_images) }
                : {}),
              ...(firstString(args.browserProfileDir, args.browser_profile_dir)
                ? {
                    browserProfileDir: firstString(
                      args.browserProfileDir,
                      args.browser_profile_dir,
                    ),
                  }
                : {}),
              ...(firstString(args.parentReceiptId, args.parent_receipt_id)
                ? {
                    parentReceiptId: firstString(
                      args.parentReceiptId,
                      args.parent_receipt_id,
                    ),
                  }
                : {}),
              ...(firstString(args.sourceReceiptId, args.source_receipt_id)
                ? {
                    sourceReceiptId: firstString(
                      args.sourceReceiptId,
                      args.source_receipt_id,
                    ),
                  }
                : {}),
            });
          case "doc_section":
            return bus.readDocSection({
              docId: docIdOf(args) ?? "",
              ...(firstString(args.sectionId, args.section_id, args.section)
                ? { sectionId: firstString(args.sectionId, args.section_id, args.section) }
                : {}),
              ...(optionalNumber(args.offset) !== undefined
                ? { offset: optionalNumber(args.offset) }
                : {}),
              ...(optionalNumber(args.limit) !== undefined
                ? { limit: optionalNumber(args.limit) }
                : {}),
              ...(firstString(args.cursor, args.nextCursor, args.page_token, args.pageToken)
                ? {
                    cursor: firstString(
                      args.cursor,
                      args.nextCursor,
                      args.page_token,
                      args.pageToken,
                    ),
                  }
                : {}),
              ...(firstString(args.parentReceiptId, args.parent_receipt_id)
                ? {
                    parentReceiptId: firstString(
                      args.parentReceiptId,
                      args.parent_receipt_id,
                    ),
                  }
                : {}),
              ...(firstString(args.probeId, args.probe_id)
                ? { probeId: firstString(args.probeId, args.probe_id) }
                : {}),
              ...(firstString(args.sidecar)
                ? { sidecar: firstString(args.sidecar) }
                : {}),
            });
          case "doc_grep":
            return bus.grepDoc({
              docId: docIdOf(args) ?? "",
              query: firstString(args.query, args.q, args.pattern) ?? "",
              ...(optionalBool(args.regex) !== undefined
                ? { regex: optionalBool(args.regex) }
                : {}),
              ...(optionalNumber(args.limit) !== undefined
                ? { limit: optionalNumber(args.limit) }
                : {}),
              ...(optionalNumber(args.context) !== undefined
                ? { context: optionalNumber(args.context) }
                : {}),
              ...(optionalBool(args.caseSensitive ?? args.case_sensitive) !== undefined
                ? { caseSensitive: optionalBool(args.caseSensitive ?? args.case_sensitive) }
                : {}),
              ...(firstString(args.parentReceiptId, args.parent_receipt_id)
                ? {
                    parentReceiptId: firstString(
                      args.parentReceiptId,
                      args.parent_receipt_id,
                    ),
                  }
                : {}),
            });
          case "geo_places": {
            const near = lngLatOf(args.near);
            return bus.geoPlaces({
              q: firstString(args.q, args.query, args.name, args.place) ?? "",
              ...(near ? { near } : {}),
              ...(firstString(args.provider) ? { provider: firstString(args.provider) } : {}),
              ...(timezoneOf(args) !== undefined ? { timezone: timezoneOf(args) } : {}),
              ...(optionalNumber(args.limit) !== undefined
                ? { limit: optionalNumber(args.limit) }
                : {}),
              ...(firstString(args.targetKey, args.target_key)
                ? { targetKey: firstString(args.targetKey, args.target_key) }
                : {}),
              ...(firstString(args.targetId, args.target_id)
                ? { targetId: firstString(args.targetId, args.target_id) }
                : {}),
              ...(firstString(args.parentReceiptId, args.parent_receipt_id)
                ? {
                    parentReceiptId: firstString(
                      args.parentReceiptId,
                      args.parent_receipt_id,
                    ),
                  }
                : {}),
              ...(firstString(args.sourceReceiptId, args.source_receipt_id)
                ? {
                    sourceReceiptId: firstString(
                      args.sourceReceiptId,
                      args.source_receipt_id,
                    ),
                  }
                : {}),
            });
          }
          case "geo_route": {
            const receipts = {
              ...(firstString(args.parentReceiptId, args.parent_receipt_id)
                ? {
                    parentReceiptId: firstString(
                      args.parentReceiptId,
                      args.parent_receipt_id,
                    ),
                  }
                : {}),
              ...(firstString(args.sourceReceiptId, args.source_receipt_id)
                ? {
                    sourceReceiptId: firstString(
                      args.sourceReceiptId,
                      args.source_receipt_id,
                    ),
                  }
                : {}),
            };
            const timezone = timezoneOf(args);
            if (args.kind === "multi" || Array.isArray(args.points)) {
              const rawPoints = Array.isArray(args.points) ? args.points : [];
              return bus.geoRoute({
                kind: "multi",
                points: rawPoints.map((raw, index) => {
                  const record = recordOf(raw) ?? {};
                  const at = lngLatOf(record.at ?? record.coordinates ?? raw) ?? [0, 0];
                  return {
                    name: firstString(record.name, record.label) ?? `点${index + 1}`,
                    at,
                  };
                }),
                ...(firstString(args.mode)
                  ? { mode: firstString(args.mode) as "auto" | "walking" | "driving" | "transit" }
                  : {}),
                ...(firstString(args.city) ? { city: firstString(args.city) } : {}),
                ...(timezone !== undefined ? { timezone } : {}),
                ...(firstString(args.targetKey, args.target_key)
                  ? { targetKey: firstString(args.targetKey, args.target_key) }
                  : {}),
                ...receipts,
              });
            }
            const from = lngLatOf(args.from);
            const to = lngLatOf(args.to);
            const waypoints = Array.isArray(args.waypoints)
              ? args.waypoints.map((point) => lngLatOf(point)).filter(Boolean)
              : undefined;
            return bus.geoRoute({
              kind: "single",
              mode: (firstString(args.mode) ?? "walking") as
                | "walking"
                | "driving"
                | "transit",
              from: from ?? [0, 0],
              to: to ?? [0, 0],
              ...(waypoints && waypoints.length
                ? { waypoints: waypoints as [number, number][] }
                : {}),
              ...(firstString(args.city) ? { city: firstString(args.city) } : {}),
              ...(firstString(args.provider) ? { provider: firstString(args.provider) } : {}),
              ...(timezone !== undefined ? { timezone } : {}),
              ...(firstString(args.targetKey, args.target_key)
                ? { targetKey: firstString(args.targetKey, args.target_key) }
                : {}),
              ...receipts,
            });
          }
          case "weather": {
            const at = lngLatOf(args.at ?? args.coordinates) ?? [0, 0];
            const window = recordOf(args.window);
            return bus.weather({
              at,
              timezone: firstString(args.timezone, args.tz) ?? "",
              day: firstString(args.day, args.date) ?? "",
              ...(window
                ? {
                    window: {
                      start: String(window.start ?? ""),
                      end: String(window.end ?? ""),
                    },
                  }
                : args.window === null
                  ? { window: null }
                  : {}),
              ...(firstString(args.targetKey, args.target_key)
                ? { targetKey: firstString(args.targetKey, args.target_key) }
                : {}),
              ...(firstString(args.parentReceiptId, args.parent_receipt_id)
                ? {
                    parentReceiptId: firstString(
                      args.parentReceiptId,
                      args.parent_receipt_id,
                    ),
                  }
                : {}),
              ...(firstString(args.sourceReceiptId, args.source_receipt_id)
                ? {
                    sourceReceiptId: firstString(
                      args.sourceReceiptId,
                      args.source_receipt_id,
                    ),
                  }
                : {}),
              ...(optionalNumber(args.timeoutMs ?? args.timeout_ms) !== undefined
                ? { timeoutMs: optionalNumber(args.timeoutMs ?? args.timeout_ms) }
                : {}),
              ...(args.now !== undefined && args.now !== null
                ? { now: new Date(args.now as string | number) }
                : {}),
            });
          }
          case "probe_asset":
            return bus.probeAsset(normalizeProbeInput(args));
          default:
            throw new ApiFailure("KERNEL_TOOL_UNSUPPORTED", 501, "该感知工具尚未接入。");
        }
      });
    }
    if (call.server === "swarm") {
      const swarm = dependencies.swarm?.();
      if (!swarm)
        throw new ApiFailure("KERNEL_TOOL_UNSUPPORTED", 501, "群研服务尚未就绪。");
      if (call.tool === "plan") {
        // 负责人交计划：入库、等用户确认，不当成开跑。
        return swarm.publishPlan(call.account, call.run, call.args);
      }
      if (call.tool === "meta") {
        const input = call.args as {
          kind?: unknown;
          refId?: unknown;
          data?: unknown;
          targetId?: unknown;
          dimensionIds?: unknown;
          scope?: unknown;
          validWindow?: unknown;
        };
        if (
          (input?.kind !== "task" && input?.kind !== "member") ||
          typeof input.refId !== "string" ||
          !input.data ||
          typeof input.data !== "object"
        )
          throw new ApiFailure("INVALID_INPUT", 400, "登记内容不完整。");
        const data = input.data as Record<string, unknown>;
        const field = (key: "targetId" | "dimensionIds" | "scope" | "validWindow") =>
          input[key] !== undefined ? input[key] : data[key];
        const targetId = field("targetId");
        const dimensionIds = field("dimensionIds");
        const scope = field("scope");
        const validWindow = field("validWindow");
        return swarm.registerMeta(call.account, call.run, {
          kind: input.kind,
          refId: input.refId,
          data,
          ...(targetId !== undefined ? { targetId } : {}),
          ...(dimensionIds !== undefined ? { dimensionIds } : {}),
          ...(scope !== undefined ? { scope } : {}),
          ...(validWindow !== undefined ? { validWindow } : {}),
        });
      }
      if (call.tool === "submit") {
        const context = sensingContextFromCall(call);
        const args = normalizeAliasFields((call.args ?? {}) as Record<string, unknown>, [
          ["docId", "doc_id"],
          ["probeId", "probe_id"],
          ["sourceLevel", "source_level"],
          ["sourceCriterion", "source_criterion"],
          ["sourceTier", "source_tier"],
          ["observedAt", "observed_at"],
        ]);
        const claim = args.claim && typeof args.claim === "object" ? (args.claim as Record<string, unknown>) : {};
        const field = (key: "targetId" | "dimensionIds" | "scope" | "validWindow") =>
          args[key] !== undefined ? args[key] : claim[key];
        const targetId = field("targetId");
        const dimensionIds = field("dimensionIds");
        const scope = field("scope");
        const validWindow = field("validWindow");
        return withSensingContext(context, () =>
          swarm.submitResearch(call.account, call.run, {
            ...args,
            ...(targetId !== undefined ? { targetId } : {}),
            ...(dimensionIds !== undefined ? { dimensionIds } : {}),
            ...(scope !== undefined ? { scope } : {}),
            ...(validWindow !== undefined ? { validWindow } : {}),
          } as never),
        );
      }
      // v2 资产探针：按已鉴权成员上下文走共享 SensingBus。
      if (call.tool === "probe") {
        const context = sensingContextFromCall(call);
        const normalized = normalizeProbeInput(recordOf(call.args) ?? {});
        return withSensingContext(context, () =>
          swarm.probeAsset(call.account, call.run, normalized),
        );
      }
      if (call.tool === "deliver")
        return swarm.deliverContractResult(call.account, call.run, call.args);
      if (call.tool === "coverage") return swarm.coverage(call.account, call.run);
      if (call.tool === "narrative")
        return swarm.writeNarrative(call.account, call.run, call.args as never);
      if (call.tool === "review") {
        const context = sensingContextFromCall(call);
        return withSensingContext(context, () =>
          swarm.reviewResearch(
            call.account,
            call.run,
            normalizeAliasFields((call.args ?? {}) as Record<string, unknown>, [
              ["readReceipt", "read_receipt"],
              ["receiptIds", "receipt_ids"],
              ["outcome", "outcome"],
              ["conflictRefs", "conflict_refs"],
            ]) as never,
          ),
        );
      }
      if (call.tool === "review_delivery") {
        return swarm.reviewDelivery(
          call.account,
          call.run,
          normalizeAliasFields((call.args ?? {}) as Record<string, unknown>, [
            ["draftVersion", "draft_version"],
          ]) as never,
        );
      }
      if (call.tool === "query")
        return swarm.queryResearch(call.account, call.run, call.args as never);
      if (call.tool === "approach")
        return swarm.registerApproach(call.account, call.run, call.args);
      if (call.tool === "status") {
        const snapshot = await swarm.snapshot(call.account, call.run);
        return {
          state: snapshot.run.state,
          planVersion: snapshot.run.planVersion,
          limits: snapshot.run.limits,
          used: snapshot.run.used,
          round: snapshot.run.round,
          members: snapshot.members.map((member) => ({
            name: member.id,
            role: member.role,
            state: member.state,
          })),
          tasks: snapshot.tasks.map((task) => ({
            id: task.id,
            title: task.title,
            state: task.state,
            owner: task.owner,
          })),
        };
      }
      return swarm.reportMemberLog(call.account, call.run, call.args as never);
    }
    if (call.server === "papers") {
      const { catalog: current, handlers: table } = await paper();
      // 工作区登记走自己的两段式流程，不是既有远程 handler。
      if (call.tool === "register")
        return registerPaper(dependencies, contextFor(current), call);
      const handler = table[`papers.${call.tool}`];
      if (!handler) throw new ApiFailure("KERNEL_TOOL_UNSUPPORTED", 501, "该论文工具尚未接入。");
      // 读页的 assetId 也可能是 arXiv / OpenAlex 号：本轮已下载过就换成资产 id，
      // 否则这次读页被拒，模型会绕去抓网页，页码依据就落不了库。
      if (call.tool === "pages" && typeof call.args?.assetId === "string")
        call = { ...call, args: await withAssetId(dependencies.db, call) };
      const result = await handler(contextFor(current), call.args, randomUUID());
      // Reading a page is a citation receipt: the card check requires these rows,
      // so the kernel path records them the same way the old engine did.
      if (call.tool === "pages") await recordPageReads(dependencies.db, call, result);
      return result;
    }
    throw new ApiFailure("KERNEL_TOOL_UNSUPPORTED", 501, "该工具尚未接入。");
  };
}

/**
 * 工作区登记：两段式。`__phase=prepare` 只读文件、算摘要、整理元数据（供审批绑定内容）；
 * `__phase=commit` 在批准之后重新校验摘要并正式入档。
 */
async function registerPaper(
  dependencies: DispatchDependencies,
  context: AuthorizedCapability,
  call: KernelToolCall,
): Promise<unknown> {
  const roots = workspaceRoots(dependencies, call);
  const phase = (call.args as any)?.__phase;
  if (phase === "commit") {
    const prepared = await prepareRegistration(call.args as any, roots);
    return dependencies.db.withAccount(call.account, (client) =>
      commitRegistration(client, { deposit: dependencies.deposit, context, cacheRoot: dependencies.cacheRoot }, {
        account: call.account,
        dossier: call.dossier,
        run: call.run,
        prepared,
        expectedDigest: String((call.args as any).__digest ?? prepared.digest),
      }),
    );
  }
  const prepared = await prepareRegistration(call.args as any, roots);
  const existing = await dependencies.db.withAccount(call.account, (client) =>
    existingByDigest(client, call.account, call.dossier, prepared.digest),
  );
  return {
    phase: "prepare",
    digest: prepared.digest,
    existing,
    metadata: prepared.metadata,
    path: prepared.absolute,
  };
}

/** 当前档案的工作区：宿主机目录 + 容器里看到的同一目录。 */
function workspaceRoots(dependencies: DispatchDependencies, call: KernelToolCall): WorkspaceRoots {
  const base = dependencies.kernelHome ?? path.join(homedir(), ".local/state/reinlab/kernel");
  return {
    host: path.join(base, "accounts", call.account, "dossiers", call.dossier),
    container: "/opt/reinlab-account/dossiers/" + call.dossier,
  };
}

async function recordPageReads(
  db: Database,
  call: KernelToolCall,
  result: Record<string, unknown>,
): Promise<void> {
  const assetId = typeof result?.assetId === "string" ? result.assetId : "";
  const pages = Array.isArray(result?.pages) ? result.pages : [];
  if (!assetId || pages.length === 0) return;
  await db.withAccount(call.account, async (client) => {
    for (const entry of pages as Array<{ page?: unknown; text?: unknown }>) {
      const page = Number(entry?.page);
      const text = typeof entry?.text === "string" ? entry.text : "";
      if (!Number.isSafeInteger(page) || page < 1 || !text) continue;
      const digest = createHash("sha256").update(text).digest("hex");
      await client.query(
        `insert into paper_page_read(account_id,dossier_id,run_id,asset_id,page,text_sha256,page_text)
         values($1,$2,$3,$4,$5,$6,$7)
         on conflict do nothing`,
        [call.account, call.dossier, call.run, assetId, page, digest, text.slice(0, 4 * 1024 * 1024)],
      );
    }
  });
}

async function withAssetId(
  db: Database,
  call: KernelToolCall,
): Promise<Record<string, unknown>> {
  const args = { ...(call.args ?? {}) } as Record<string, any>;
  const isAssetId = (value: unknown) =>
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
  const resolve = async (value: unknown): Promise<string | undefined> => {
    if (typeof value !== "string" || value === "" || isAssetId(value)) return undefined;
    const row = (
      await db.withAccount(call.account, (client) =>
        client.query(
          "select id from paper_asset where account_id=$1 and dossier_id=$2 and run_id=$3 and paper_id=$4 order by created_at desc limit 1",
          [call.account, call.dossier, call.run, value],
        ),
      )
    ).rows[0];
    return row?.id;
  };
  // 卡片工具的参数有两种形状：直接把字段摊在 args 上，或者整张卡放在 args.card。
  const card = (args.card && typeof args.card === "object" && !Array.isArray(args.card))
    ? (args.card as Record<string, any>)
    : args;
  const mapped = await resolve(card.paperId ?? card.assetId);
  if (mapped) {
    if (card.paperId) card.paperId = mapped;
    if (card.assetId) card.assetId = mapped;
  }
  if (Array.isArray(card.evidence)) {
    for (const entry of card.evidence) {
      const asset = await resolve(entry?.paperId);
      if (asset) entry.paperId = asset;
    }
  }
  if (Array.isArray(card.items)) {
    for (const item of card.items) {
      if (!Array.isArray(item?.citations)) continue;
      for (const citation of item.citations) {
        const asset = await resolve(citation?.paperId);
        if (asset) citation.paperId = asset;
      }
    }
  }
  // 分层讲解卡的页码依据挂在 body[].refs[] 上，那里同样按资产 id 核账。
  // 模型照样会写 arXiv / OpenAlex 号，不换就会被 schema 整张拒掉。
  if (Array.isArray(card.body)) {
    for (const entry of card.body) {
      if (!Array.isArray(entry?.refs)) continue;
      for (const ref of entry.refs) {
        const asset = await resolve(ref?.paperId);
        if (asset) ref.paperId = asset;
      }
    }
  }
  return args;
}
