/**
 * Dynamic closed-set blueprint validator derived from DryRunProfile (+ optional FlowIR).
 * Zero hallucination: rejects any CockpitBlueprint referencing a nodeId not in profile.nodes,
 * a field not in that node's profiled columns, or an edgeId not in FlowIR.
 */
import { z } from "zod";
import { Automation, AutomationCockpit } from "@reinlab/contracts";
import { ApiFailure } from "../../api/errors";

export type ClosedSchemaIssue = {
  path: string;
  message: string;
};

type ProfileIndex = {
  nodeIds: Set<string>;
  fieldsByNode: Map<string, Set<string>>;
  edgeSourceById: Map<string, string> | null;
};

function buildIndex(
  profile: AutomationCockpit.DryRunProfile,
  ir?: Automation.FlowIR,
): ProfileIndex {
  const nodeIds = new Set<string>(Object.keys(profile.nodes));
  const fieldsByNode = new Map<string, Set<string>>();
  for (const [nodeId, node] of Object.entries(profile.nodes)) {
    fieldsByNode.set(
      nodeId,
      new Set(node.columns.map((col) => col.fieldId)),
    );
  }
  let edgeSourceById: Map<string, string> | null = null;
  if (ir) {
    edgeSourceById = new Map<string, string>();
    for (const edge of ir.edges) {
      edgeSourceById.set(edge.id, edge.from);
    }
  }
  return { nodeIds, fieldsByNode, edgeSourceById };
}

function checkNodeExists(
  index: ProfileIndex,
  nodeId: string,
  path: (string | number)[],
  ctx: z.RefinementCtx,
): boolean {
  if (!index.nodeIds.has(nodeId)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path,
      message: `Unknown nodeId "${nodeId}" not present in DryRunProfile.nodes.`,
    });
    return false;
  }
  return true;
}

function checkFieldExists(
  index: ProfileIndex,
  nodeId: string,
  field: string,
  path: (string | number)[],
  ctx: z.RefinementCtx,
): void {
  const fields = index.fieldsByNode.get(nodeId);
  if (!fields || !fields.has(field)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path,
      message: `Unknown field "${field}" on node "${nodeId}" not present in profiled columns.`,
    });
  }
}

function validateBinding(
  binding: AutomationCockpit.BindingExpr,
  index: ProfileIndex,
  basePath: (string | number)[],
  ctx: z.RefinementCtx,
): void {
  if (binding.kind === "entity_col") {
    if (checkNodeExists(index, binding.nodeId, [...basePath, "nodeId"], ctx)) {
      checkFieldExists(index, binding.nodeId, binding.field, [...basePath, "field"], ctx);
    }
    return;
  }
  if (binding.kind === "node_metric") {
    if (checkNodeExists(index, binding.nodeId, [...basePath, "nodeId"], ctx)) {
      if (binding.field) {
        checkFieldExists(index, binding.nodeId, binding.field, [...basePath, "field"], ctx);
      }
    }
    return;
  }
  if (binding.kind === "series_col") {
    if (checkNodeExists(index, binding.nodeId, [...basePath, "nodeId"], ctx)) {
      checkFieldExists(index, binding.nodeId, binding.xField, [...basePath, "xField"], ctx);
      checkFieldExists(index, binding.nodeId, binding.yField, [...basePath, "yField"], ctx);
      if (binding.baselineField) {
        checkFieldExists(
          index,
          binding.nodeId,
          binding.baselineField,
          [...basePath, "baselineField"],
          ctx,
        );
      }
      if (binding.groupBy) {
        checkFieldExists(index, binding.nodeId, binding.groupBy, [...basePath, "groupBy"], ctx);
      }
    }
    return;
  }
  if (binding.kind === "edge_payload") {
    if (index.edgeSourceById) {
      const fromNodeId = index.edgeSourceById.get(binding.edgeId);
      if (!fromNodeId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [...basePath, "edgeId"],
          message: `Unknown edgeId "${binding.edgeId}" not present in FlowIR.edges.`,
        });
        return;
      }
      checkFieldExists(index, fromNodeId, binding.field, [...basePath, "field"], ctx);
    } else {
      // Without IR edge map, require the field to exist on at least one profiled node.
      const existsAnywhere = [...index.fieldsByNode.values()].some((set) => set.has(binding.field));
      if (!existsAnywhere) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [...basePath, "field"],
          message: `Unknown edge_payload field "${binding.field}" not present on any profiled node.`,
        });
      }
    }
  }
}

export function buildClosedBlueprintSchema(
  profile: AutomationCockpit.DryRunProfile,
  ir?: Automation.FlowIR,
): z.ZodType<AutomationCockpit.CockpitBlueprint> {
  const index = buildIndex(profile, ir);

  return AutomationCockpit.CockpitBlueprint.superRefine((bp, ctx) => {
    // 1. entityTable bindings
    validateBinding(bp.entityTable.entityKeyBinding, index, ["entityTable", "entityKeyBinding"], ctx);
    validateBinding(bp.entityTable.severityBinding, index, ["entityTable", "severityBinding"], ctx);
    if (bp.entityTable.entityKeyBinding.kind === "entity_col") {
      const keyNode = bp.entityTable.entityKeyBinding.nodeId;
      if (index.nodeIds.has(keyNode)) {
        checkFieldExists(index, keyNode, bp.entityTable.labelField, ["entityTable", "labelField"], ctx);
      }
    }
    bp.entityTable.columns.forEach((col, i) => {
      validateBinding(col.binding, index, ["entityTable", "columns", i, "binding"], ctx);
    });
    const colIds = new Set(bp.entityTable.columns.map((c) => c.id));
    if (!colIds.has(bp.entityTable.defaultSort.columnId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["entityTable", "defaultSort", "columnId"],
        message: `defaultSort.columnId "${bp.entityTable.defaultSort.columnId}" is not in entityTable.columns.`,
      });
    }

    // 2. nodeBindings
    for (const [nodeId, spec] of Object.entries(bp.nodeBindings)) {
      checkNodeExists(index, nodeId, ["nodeBindings", nodeId], ctx);
      validateBinding(spec.heroMetric, index, ["nodeBindings", nodeId, "heroMetric"], ctx);
      validateBinding(spec.xrayBinding, index, ["nodeBindings", nodeId, "xrayBinding"], ctx);
      if (spec.capsuleBinding) {
        validateBinding(spec.capsuleBinding, index, ["nodeBindings", nodeId, "capsuleBinding"], ctx);
      }
    }

    // 3. centerpiece bindings
    for (const [key, binding] of Object.entries(bp.centerpiece.bindings)) {
      validateBinding(binding, index, ["centerpiece", "bindings", key], ctx);
    }

    // 4. dockSlots bindings
    bp.dockSlots.forEach((slot, slotIdx) => {
      for (const [key, binding] of Object.entries(slot.bindings)) {
        validateBinding(binding, index, ["dockSlots", slotIdx, "bindings", key], ctx);
      }
    });

    // 5. alertRouting
    bp.alertRouting.streamRuleNodeIds.forEach((nodeId, idx) => {
      checkNodeExists(index, nodeId, ["alertRouting", "streamRuleNodeIds", idx], ctx);
    });
    if (bp.alertRouting.emergencyThreshold) {
      const et = bp.alertRouting.emergencyThreshold;
      if (checkNodeExists(index, et.nodeId, ["alertRouting", "emergencyThreshold", "nodeId"], ctx)) {
        checkFieldExists(index, et.nodeId, et.field, ["alertRouting", "emergencyThreshold", "field"], ctx);
      }
    }

    // 6. subsystems (optional hierarchical zoom partitions)
    if (bp.subsystems) {
      const tapIdSet = ir ? new Set(ir.taps.map((t) => t.id)) : null;
      bp.subsystems.forEach((sub, sIdx) => {
        sub.nodeIds.forEach((nodeId, nIdx) => {
          checkNodeExists(index, nodeId, ["subsystems", sIdx, "nodeIds", nIdx], ctx);
        });
        if (tapIdSet && sub.tapIds) {
          sub.tapIds.forEach((tapId, tIdx) => {
            if (!tapIdSet.has(tapId)) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["subsystems", sIdx, "tapIds", tIdx],
                message: `Unknown tapId "${tapId}" not present in FlowIR.taps.`,
              });
            }
          });
        }
      });
    }
  });
}

export function validateBlueprintClosed(
  blueprint: unknown,
  profile: AutomationCockpit.DryRunProfile,
  ir?: Automation.FlowIR,
):
  | { ok: true; data: AutomationCockpit.CockpitBlueprint }
  | { ok: false; issues: ClosedSchemaIssue[] } {
  const schema = buildClosedBlueprintSchema(profile, ir);
  const parsed = schema.safeParse(blueprint);
  if (parsed.success) return { ok: true, data: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    })),
  };
}

export function assertBlueprintClosed(
  blueprint: unknown,
  profile: AutomationCockpit.DryRunProfile,
  ir?: Automation.FlowIR,
): AutomationCockpit.CockpitBlueprint {
  const res = validateBlueprintClosed(blueprint, profile, ir);
  if (!res.ok) {
    throw new ApiFailure(
      "BLUEPRINT_CLOSED_SCHEMA_VIOLATION",
      422,
      `CockpitBlueprint 校验失败（封闭集合拦截）：${res.issues[0]?.message ?? "invalid binding"}`,
      { issues: res.issues },
    );
  }
  return res.data;
}
