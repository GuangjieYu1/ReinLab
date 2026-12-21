import { Automation } from "@reinlab/contracts";
import { ApiFailure } from "../../api/errors";
import { canonicalJson, hashCanonical } from "../common";
import { deepClone } from "../common";
import { validateCronUtc } from "../worker/cron";

export type Lane = "ingest" | "clean" | "analyze" | "aggregate" | "alert";
export const LANE_ORDER: Lane[] = ["ingest", "clean", "analyze", "aggregate", "alert"];

export function laneOf(kind: Automation.ConfigKind): Lane {
  switch (kind) {
    case "source_table":
    case "source_http":
    case "source_sys_events":
      return "ingest";
    case "filter":
      return "clean";
    case "derive":
    case "lookup_baseline":
    case "python_sandbox":
      return "analyze";
    case "window_agg":
    case "group_agg":
      return "aggregate";
    case "rule_eval":
    case "alert_sink":
      return "alert";
  }
}

export type FlowValidation = {
  hard: Automation.Issue[];
  soft: Automation.Issue[];
  order: string[];
};

export function emptyIssue(code: string, message: string, extra: Partial<Automation.Issue> = {}): Automation.Issue {
  return { code, message, retryable: false, ...extra };
}

export function topoOrder(ir: Automation.FlowIR): { order: string[]; cycle: string[] } {
  const ids = ir.nodes.map((n) => n.id).sort();
  const incoming = new Map<string, Set<string>>();
  const outgoing = new Map<string, Set<string>>();
  for (const id of ids) {
    incoming.set(id, new Set());
    outgoing.set(id, new Set());
  }
  for (const edge of ir.edges) {
    if (!incoming.has(edge.to) || !outgoing.has(edge.from)) continue;
    incoming.get(edge.to)!.add(edge.from);
    outgoing.get(edge.from)!.add(edge.to);
  }
  const indeg = new Map<string, number>();
  for (const id of ids) indeg.set(id, incoming.get(id)!.size);
  const queue = ids.filter((id) => indeg.get(id) === 0).sort();
  const order: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    order.push(id);
    for (const next of [...outgoing.get(id)!].sort()) {
      const left = (indeg.get(next) ?? 0) - 1;
      indeg.set(next, left);
      if (left === 0) {
        queue.push(next);
        queue.sort();
      }
    }
  }
  const cycle = ids.filter((id) => !order.includes(id));
  return { order, cycle };
}

export function validateFlowIr(input: Automation.FlowIR): FlowValidation {
  const hard: Automation.Issue[] = [];
  const soft: Automation.Issue[] = [];
  const parsed = Automation.FlowIR.safeParse(input);
  if (!parsed.success) {
    for (const issue of parsed.error.issues.slice(0, 16)) {
      hard.push(
        emptyIssue(
          "IR_SCHEMA_INVALID",
          issue.message.slice(0, 400),
          issue.path[0] === "nodes" && typeof issue.path[1] === "number"
            ? { nodeId: (input.nodes?.[issue.path[1] as number] as any)?.id }
            : {},
        ),
      );
    }
    return { hard, soft, order: [] };
  }
  const ir = parsed.data;
  const nodeById = new Map<string, Automation.NodeSpec>();
  for (const node of ir.nodes) {
    if (nodeById.has(node.id))
      hard.push(emptyIssue("DUPLICATE_NODE_ID", `节点 ID 重复：${node.id}`, { nodeId: node.id }));
    nodeById.set(node.id, node);
  }
  const edgeIds = new Set<string>();
  const inPorts = new Map<string, Automation.Edge[]>();
  const outEdges = new Map<string, Automation.Edge[]>();
  for (const edge of ir.edges) {
    if (edgeIds.has(edge.id))
      hard.push(emptyIssue("DUPLICATE_EDGE_ID", `边 ID 重复：${edge.id}`));
    edgeIds.add(edge.id);
    if (!nodeById.has(edge.from))
      hard.push(emptyIssue("DANGLING_EDGE", `边 ${edge.id} 的起点不存在。`));
    if (!nodeById.has(edge.to))
      hard.push(emptyIssue("DANGLING_EDGE", `边 ${edge.id} 的终点不存在。`));
    if (edge.from === edge.to)
      hard.push(emptyIssue("SELF_EDGE", `节点 ${edge.from} 不能连接自己。`));
    const from = nodeById.get(edge.from);
    const to = nodeById.get(edge.to);
    if (edge.port === "rejected" && from?.kind !== "filter")
      hard.push(emptyIssue("REJECTED_PORT_FORBIDDEN", "rejected 仅 filter 节点可发出。"));
    if (from && to) {
      const lf = LANE_ORDER.indexOf(laneOf(from.kind));
      const lt = LANE_ORDER.indexOf(laneOf(to.kind));
      if (lt < lf)
        hard.push(
          emptyIssue("REVERSE_LANE_EDGE", `不允许逆泳道连接：${from.kind} → ${to.kind}。`, {
            nodeId: from.id,
          }),
        );
    }
    if (edge.port === "out") {
      if (!inPorts.has(edge.to)) inPorts.set(edge.to, []);
      inPorts.get(edge.to)!.push(edge);
    }
    if (!outEdges.has(edge.from)) outEdges.set(edge.from, []);
    outEdges.get(edge.from)!.push(edge);
  }
  const ruleIds = new Map<string, string>();
  for (const node of ir.nodes) {
    const lane = laneOf(node.kind);
    const incoming = inPorts.get(node.id) ?? [];
    const outgoing = outEdges.get(node.id) ?? [];
    if (lane === "ingest" && incoming.length > 0)
      hard.push(emptyIssue("SOURCE_HAS_INPUT", "源节点不能有入边。", { nodeId: node.id }));
    if (node.kind === "alert_sink" && outgoing.length > 0)
      hard.push(emptyIssue("SINK_HAS_OUTPUT", "alert_sink 不能有出边。", { nodeId: node.id }));
    if (lane !== "ingest" && incoming.length === 0)
      soft.push(emptyIssue("MISSING_INPUT", "节点缺少输入连接。", { nodeId: node.id }));
    if (node.kind === "rule_eval") {
      if (ruleIds.has(node.config.ruleId))
        hard.push(
          emptyIssue("DUPLICATE_RULE_ID", `ruleId 重复：${node.config.ruleId}`, {
            nodeId: node.id,
            field: "ruleId",
          }),
        );
      ruleIds.set(node.config.ruleId, node.id);
      const sinkEdges = outgoing.filter((e) => {
        const target = nodeById.get(e.to);
        return e.port === "out" && target?.kind === "alert_sink";
      });
      if (sinkEdges.length !== 1 || outgoing.length !== 1)
        soft.push(
          emptyIssue("RULE_SINK_INVALID", "rule_eval 必须直连且只连一个 alert_sink。", {
            nodeId: node.id,
          }),
        );
    }
    if (node.kind === "source_sys_events")
      soft.push(
        emptyIssue("SOURCE_NOT_ENABLED", "系统事件源仅供系统投影，不参与可执行流程。", {
          nodeId: node.id,
        }),
      );
    if (node.kind === "derive") {
      const seen = new Set<string>();
      for (const assign of node.config.assign) {
        if (seen.has(assign.as.id))
          hard.push(
            emptyIssue("DUPLICATE_FIELD", `derive 重复赋值字段：${assign.as.id}`, {
              nodeId: node.id,
              field: assign.as.id,
            }),
          );
        seen.add(assign.as.id);
      }
    }
    if (node.kind === "window_agg" || node.kind === "group_agg") {
      const measures = new Set<string>();
      for (const m of node.config.measures) {
        if (measures.has(m.as))
          hard.push(
            emptyIssue("DUPLICATE_FIELD", `聚合输出别名重复：${m.as}`, {
              nodeId: node.id,
              field: m.as,
            }),
          );
        measures.add(m.as);
      }
    }
  }
  let cronTriggers = 0;
  for (const trigger of ir.triggers) {
    if (trigger.kind !== "cron") continue;
    cronTriggers += 1;
    if (cronTriggers > 1) {
      hard.push(
        emptyIssue(
          "DUPLICATE_CRON_TRIGGER",
          "同一条流程只允许一个 cron 触发器（auto_schedule 每流程一行）。",
        ),
      );
      continue;
    }
    const cron = validateCronUtc(trigger.utc);
    if (!cron.ok)
      hard.push(
        emptyIssue(
          "CRON_INVALID",
          `Cron 表达式不合法：${cron.error ?? trigger.utc}`,
        ),
      );
  }
  for (const tap of ir.taps) {
    if (!nodeById.has(tap.nodeId))
      hard.push(emptyIssue("TAP_NODE_MISSING", `Tap ${tap.id} 指向不存在的节点。`));
  }
  const { order, cycle } = topoOrder(ir);
  if (cycle.length)
    hard.push(
      emptyIssue("CYCLE_DETECTED", `流程存在环：${cycle.slice(0, 8).join("、")}`, {
        nodeId: cycle[0],
      }),
    );
  if (ir.nodes.length > Automation.MAX_NODES)
    hard.push(emptyIssue("TOO_MANY_NODES", "节点数超过 128 上限。"));
  if (ir.edges.length > Automation.MAX_EDGES)
    hard.push(emptyIssue("TOO_MANY_EDGES", "边数超过 256 上限。"));
  if (ir.nodes.length === 0) {
    soft.push(emptyIssue("EMPTY_FLOW", "草稿还是空的。"));
  } else {
    if (!ir.nodes.some((n) => laneOf(n.kind) === "ingest"))
      soft.push(emptyIssue("MISSING_SOURCE", "至少需要一个源节点。"));
    if (!ir.nodes.some((n) => n.kind === "alert_sink"))
      soft.push(emptyIssue("MISSING_SINK", "至少需要一个告警终端 alert_sink。"));
    if (ir.triggers.length === 0)
      soft.push(emptyIssue("MISSING_TRIGGER", "发布前至少需要一个触发器。"));
    const roots = ir.nodes.filter((n) => laneOf(n.kind) === "ingest").map((n) => n.id);
    const reach = new Set<string>(roots);
    const queue = [...roots];
    while (queue.length) {
      const id = queue.shift()!;
      for (const edge of outEdges.get(id) ?? []) {
        if (!reach.has(edge.to)) {
          reach.add(edge.to);
          queue.push(edge.to);
        }
      }
    }
    for (const node of ir.nodes) {
      if (!reach.has(node.id))
        soft.push(emptyIssue("UNREACHABLE_NODE", "节点从源不可达。", { nodeId: node.id }));
      if (
        laneOf(node.kind) !== "ingest" &&
        node.kind !== "alert_sink" &&
        !outEdges.has(node.id)
      )
        soft.push(emptyIssue("DEAD_END_NODE", "节点不是告警终端却没有下游。", { nodeId: node.id }));
    }
  }
  return { hard, soft, order };
}

export function assertValidDraft(ir: Automation.FlowIR): FlowValidation {
  const validation = validateFlowIr(ir);
  if (validation.hard.length)
    throw new ApiFailure(
      "FLOW_INVALID",
      422,
      validation.hard[0]!.message,
      { issues: validation.hard },
    );
  return validation;
}

export function compileForExecution(ir: Automation.FlowIR): string[] {
  const validation = validateFlowIr(ir);
  if (validation.hard.length)
    throw new ApiFailure("FLOW_INVALID", 422, validation.hard[0]!.message, {
      issues: validation.hard,
    });
  const complete = validation.soft.filter((issue) =>
    ["MISSING_INPUT", "MISSING_SINK", "RULE_SINK_INVALID", "UNREACHABLE_NODE"].includes(
      issue.code,
    ),
  );
  if (complete.length)
    throw new ApiFailure("FLOW_INCOMPLETE", 422, complete[0]!.message, {
      issues: complete,
    });
  const order = validation.order;
  const reachable = new Set<string>();
  const roots = ir.nodes
    .filter((n) => laneOf(n.kind) === "ingest")
    .map((n) => n.id);
  for (const r of roots) reachable.add(r);
  const byId = new Map(ir.nodes.map((n) => [n.id, n]));
  for (const id of order) {
    if (!reachable.has(id)) continue;
    for (const e of ir.edges) if (e.from === id) reachable.add(e.to);
  }
  return order.filter((id) => reachable.has(id) && byId.has(id));
}

export function ruleIdentityOf(node: Extract<Automation.NodeSpec, { kind: "rule_eval" }>): unknown {
  return {
    ruleId: node.config.ruleId,
    entity: node.config.entity,
    time: node.config.time,
    direction: node.config.direction,
    score: node.config.score,
  };
}

export function nodeSemanticHash(
  node: Automation.NodeSpec,
  inputLineage: unknown = null,
): string {
  return hashCanonical({
    kind: node.kind,
    config: node.config,
    inputLineage,
  });
}

export type PatchResult = {
  ir: Automation.FlowIR;
  changedIds: string[];
  issues: Automation.Issue[];
  hash: string;
};

export function applyPatchOps(
  baseIr: Automation.FlowIR,
  ops: Automation.FlowPatchOp[],
  options: { identityBaseIr?: Automation.FlowIR | null } = {},
): PatchResult {
  const draft = deepClone(baseIr);
  const changed = new Set<string>();
  const deletedNodeIds = new Set<string>();
  const deletedTapIds = new Set<string>();
  const deletedEdgeIds = new Set<string>();
  for (const rawOp of ops) {
    const parsed = Automation.FlowPatchOp.safeParse(rawOp);
    if (!parsed.success) {
      throw new ApiFailure("PATCH_INVALID", 422, "补丁操作不符合契约。", {
        issues: parsed.error.issues.slice(0, 8).map((i) => ({
          code: "PATCH_OP_INVALID",
          message: i.message.slice(0, 300),
          retryable: false,
        })),
      });
    }
    const op = parsed.data;
    const findNode = (id: string) => draft.nodes.find((n) => n.id === id);
    switch (op.op) {
      case "setParams": {
        const index = draft.nodes.findIndex((n) => n.id === op.id);
        const node = draft.nodes[index];
        if (!node)
          throw new ApiFailure("NODE_NOT_FOUND", 422, `找不到节点 ${op.id}。`);
        if (node.kind !== op.kind)
          throw new ApiFailure("KIND_MISMATCH", 422, `节点 ${op.id} 的类型不是 ${op.kind}。`);
        if (Object.keys(op.changes).length === 0)
          throw new ApiFailure("PATCH_INVALID", 422, "setParams 至少需要改动一个字段。");
        const merged = Automation.NodeSpec.safeParse({
          ...node,
          config: { ...node.config, ...(op.changes as Record<string, unknown>) },
        });
        if (!merged.success) {
          throw new ApiFailure("PATCH_INVALID", 422, "节点参数不符合该类型的 schema。", {
            issues: merged.error.issues.slice(0, 8).map((i) => ({
              code: "PARAM_INVALID",
              nodeId: op.id,
              message: `${i.path.join(".")}: ${i.message}`.slice(0, 300),
              retryable: false,
            })),
          });
        }
        draft.nodes[index] = merged.data as Automation.NodeSpec;
        changed.add(op.id);
        break;
      }
      case "addNode": {
        const node = op.node as Automation.NodeSpec;
        if (findNode(node.id) || deletedNodeIds.has(node.id))
          throw new ApiFailure("NODE_ID_CONFLICT", 422, `节点 ID 已存在或曾被删除：${node.id}`);
        if (draft.nodes.length >= Automation.MAX_NODES)
          throw new ApiFailure("TOO_MANY_NODES", 422, "节点数超过 128 上限。");
        draft.nodes.push(node);
        changed.add(node.id);
        break;
      }
      case "removeNode": {
        const node = findNode(op.id);
        if (!node) throw new ApiFailure("NODE_NOT_FOUND", 422, `找不到节点 ${op.id}。`);
        if (draft.edges.some((e) => e.from === op.id || e.to === op.id))
          throw new ApiFailure("NODE_HAS_EDGES", 422, `删除节点 ${op.id} 前必须先显式断开所有边。`);
        if (draft.taps.some((t) => t.nodeId === op.id))
          throw new ApiFailure("NODE_HAS_TAPS", 422, `删除节点 ${op.id} 前必须先拆掉 Tap。`);
        if (draft.suppressedSentinels.some((s) => s.nodeId === op.id))
          throw new ApiFailure("NODE_HAS_SUPPRESSION", 422, `删除节点 ${op.id} 前必须清理忽略记录。`);
        draft.nodes = draft.nodes.filter((n) => n.id !== op.id);
        deletedNodeIds.add(op.id);
        changed.add(op.id);
        break;
      }
      case "rename": {
        const node = findNode(op.id);
        if (!node) throw new ApiFailure("NODE_NOT_FOUND", 422, `找不到节点 ${op.id}。`);
        node.title = op.title;
        changed.add(op.id);
        break;
      }
      case "connect": {
        const edge = op.edge;
        if (draft.edges.some((e) => e.id === edge.id) || deletedEdgeIds.has(edge.id))
          throw new ApiFailure("EDGE_ID_CONFLICT", 422, `边 ID 已存在：${edge.id}`);
        if (draft.edges.length >= Automation.MAX_EDGES)
          throw new ApiFailure("TOO_MANY_EDGES", 422, "边数超过 256 上限。");
        if (!findNode(edge.from) || !findNode(edge.to))
          throw new ApiFailure("DANGLING_EDGE", 422, "边引用了不存在的节点。");
        draft.edges.push(edge);
        changed.add(edge.id);
        break;
      }
      case "disconnect": {
        if (!draft.edges.some((e) => e.id === op.id))
          throw new ApiFailure("EDGE_NOT_FOUND", 422, `找不到边 ${op.id}。`);
        draft.edges = draft.edges.filter((e) => e.id !== op.id);
        deletedEdgeIds.add(op.id);
        changed.add(op.id);
        break;
      }
      case "attachTap": {
        if (!findNode(op.tap.nodeId))
          throw new ApiFailure("NODE_NOT_FOUND", 422, `Tap 指向不存在的节点 ${op.tap.nodeId}。`);
        if (draft.taps.some((t) => t.id === op.tap.id) || deletedTapIds.has(op.tap.id))
          throw new ApiFailure("TAP_ID_CONFLICT", 422, `Tap ID 已存在：${op.tap.id}`);
        if (draft.taps.length >= 64)
          throw new ApiFailure("TOO_MANY_TAPS", 422, "Tap 数超过 64 上限。");
        draft.taps.push(op.tap);
        changed.add(op.tap.id);
        break;
      }
      case "detachTap": {
        if (!draft.taps.some((t) => t.id === op.id))
          throw new ApiFailure("TAP_NOT_FOUND", 422, `找不到 Tap ${op.id}。`);
        draft.taps = draft.taps.filter((t) => t.id !== op.id);
        deletedTapIds.add(op.id);
        changed.add(op.id);
        break;
      }
      case "suppress": {
        if (!findNode(op.key.nodeId))
          throw new ApiFailure("NODE_NOT_FOUND", 422, "忽略项指向不存在的节点。");
        const exists = draft.suppressedSentinels.some(
          (s) =>
            s.nodeId === op.key.nodeId &&
            s.code === op.key.code &&
            s.field === op.key.field,
        );
        if (!exists) draft.suppressedSentinels.push(op.key);
        changed.add(op.key.nodeId);
        break;
      }
      case "unsuppress": {
        draft.suppressedSentinels = draft.suppressedSentinels.filter(
          (s) =>
            !(
              s.nodeId === op.key.nodeId &&
              s.code === op.key.code &&
              s.field === op.key.field &&
              s.semanticHash === op.key.semanticHash
            ),
        );
        changed.add(op.key.nodeId);
        break;
      }
      case "setTrigger": {
        draft.triggers = draft.triggers.filter((t) => t.kind !== op.trigger.kind);
        draft.triggers.push(op.trigger);
        if (draft.triggers.length > 16)
          throw new ApiFailure("TOO_MANY_TRIGGERS", 422, "触发器超过 16 个。");
        break;
      }
      case "removeTrigger": {
        draft.triggers = draft.triggers.filter((t) => t.kind !== op.kind);
        break;
      }
    }
  }
  const parsed = Automation.FlowIR.safeParse(draft);
  if (!parsed.success)
    throw new ApiFailure("PATCH_INVALID", 422, "补丁应用后的流程 IR 不合法。", {
      issues: parsed.error.issues.slice(0, 8).map((i) => ({
        code: "IR_SCHEMA_INVALID",
        message: i.message.slice(0, 300),
        retryable: false,
      })),
    });
  validateFlowIr(parsed.data);
  const finalIr = parsed.data as Automation.FlowIR;
  // 规则身份跨版本锁定：同 ruleId 的实体/时间/方向/评分表达式不可改写。
  if (options.identityBaseIr) {
    const oldRules = new Map<string, Automation.NodeSpec>();
    for (const node of options.identityBaseIr.nodes)
      if (node.kind === "rule_eval") oldRules.set(node.config.ruleId, node);
    for (const node of finalIr.nodes) {
      if (node.kind !== "rule_eval") continue;
      const old = oldRules.get(node.config.ruleId);
      if (!old || old.kind !== "rule_eval") continue;
      if (canonicalJson(ruleIdentityOf(node)) !== canonicalJson(ruleIdentityOf(old))) {
        throw new ApiFailure(
          "RULE_IDENTITY_CHANGED",
          422,
          `规则 ${node.config.ruleId} 的目标或实体定义发生变化；变更身份请使用新 ruleId。`,
          {
            issues: [
              emptyIssue(
                "RULE_IDENTITY_CHANGED",
                `规则 ${node.config.ruleId} 的实体、时间、方向或评分表达式不可变。`,
                { nodeId: node.id, field: "ruleId" },
              ),
            ],
          },
        );
      }
    }
  }
  const validation = validateFlowIr(finalIr);
  if (validation.hard.length)
    throw new ApiFailure("FLOW_INVALID", 422, validation.hard[0]!.message, {
      issues: validation.hard,
    });
  return {
    ir: finalIr,
    changedIds: [...changed],
    issues: validation.soft,
    hash: hashCanonical(finalIr),
  };
}

export function irHashOf(ir: Automation.FlowIR): string {
  return hashCanonical(ir);
}
