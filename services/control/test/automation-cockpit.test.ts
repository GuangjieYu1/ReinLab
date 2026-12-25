import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { Automation, AutomationCockpit } from "@reinlab/contracts";
import { AVIATION_TEMPLATE_IR } from "../src/automation/templates/aviation-pack";
import {
  AI_PULSE_TEMPLATE,
  BETTAFISH_RADAR_TEMPLATE,
  CACHE_AUDIT_MESH_TEMPLATE,
  MODEL_EVAL_ARENA_TEMPLATE,
  OPENSKY_TEMPLATE,
} from "../src/automation/templates/public-templates";
import { runSequentialModelEval } from "../src/automation/cockpit/eval-runner";
import {
  adoptSwarmRepo,
  buildAutoSwarmContract,
} from "../src/automation/cockpit/swarm-bridge";
import { validateSwarmContract } from "../src/swarm/contract";
import { validateProgramSource } from "../src/automation/engine/python";
import {
  parseBaiduHotRecords,
  parseBilibiliHotRecords,
} from "../src/automation/connectors/public-feeds";
import { compileForExecution } from "../src/automation/ir/compiler";
import {
  designSystemPrompt,
  sanitizeModelOutput,
  validateCandidateForExecution,
} from "../src/automation/assistant/oncall";
import { derivePalette, wcagContrastRatio } from "../src/automation/cockpit/color-engine";
import { profileFlowExecution } from "../src/automation/cockpit/profiler";
import {
  applyBlueprintPatch,
  clearCockpitBlueprintCache,
  compileCockpitBlueprint,
} from "../src/automation/cockpit/compiler";
import { validateBlueprintClosed } from "../src/automation/cockpit/closed-schema";
import { projectCockpitFrame } from "../src/automation/cockpit/binding-resolver";
import {
  advanceCockpitLiveTick,
  clearCockpitLiveSessions,
  createCockpitLiveSession,
} from "../src/automation/cockpit/live-stream";
import { sourceRecordUid, type DatasetRecord } from "../src/automation/engine/engine";
import { hashCanonical } from "../src/automation/common";
import { registerAutomationApi } from "../src/api/automation-api";
import { ApiFailure } from "../src/api/errors";
import type { ApiEnv } from "../src/api/context";
import type { Database } from "../src/db/database";

describe("Operations Cockpit Factory (Phase 1)", () => {
  it("auto-compiles all 3 real templates to distinct archetypes and non-empty real frames", async () => {
    clearCockpitBlueprintCache();

    // 1. OpenSky -> atc + POLAR_RADAR
    const openskyProf = await profileFlowExecution({
      ir: OPENSKY_TEMPLATE.ir,
      asOf: "2026-12-23T12:00:00.000Z",
      allowLiveFetch: false,
    });
    expect(openskyProf.profile.detectedDomainHint).toBe("airspace_geo");
    const openskyBp = compileCockpitBlueprint({
      ir: OPENSKY_TEMPLATE.ir,
      profile: openskyProf.profile,
      options: { title: OPENSKY_TEMPLATE.title },
    });
    expect(openskyBp.theme.archetype).toBe("atc");
    expect(openskyBp.theme.polarity).toBe("dark");
    expect(openskyBp.theme.resolvedPalette.bgCanvas).toBe("#030a08");
    expect(openskyBp.centerpiece.kind).toBe("POLAR_RADAR");
    expect(openskyBp.entityTable.columns.some((c) => c.id === openskyBp.entityTable.labelField)).toBe(false);
    expect(openskyBp.theme.resolvedPalette.contrastRatioPrimary).toBeGreaterThanOrEqual(4.5);
    expect(openskyBp.theme.resolvedPalette.contrastRatioSecondary).toBeGreaterThanOrEqual(4.5);

    const openskyFrame = projectCockpitFrame({
      ir: OPENSKY_TEMPLATE.ir,
      profile: openskyProf.profile,
      blueprint: openskyBp,
      engineResult: openskyProf.engineResult,
      asOf: openskyProf.asOf,
      runId: openskyProf.runId,
    });
    expect(openskyFrame.entities.length).toBeGreaterThanOrEqual(5);
    expect(Object.keys(openskyFrame.nodeFrames).length).toBe(OPENSKY_TEMPLATE.ir.nodes.length);
    expect(openskyFrame.centerpieceData.kind).toBe("POLAR_RADAR");
    if (openskyFrame.centerpieceData.kind === "POLAR_RADAR") {
      expect(openskyFrame.centerpieceData.data.targets.length).toBeGreaterThanOrEqual(5);
      expect(openskyFrame.centerpieceData.data.lockedId).toBeTruthy();
      const alertTargets = openskyFrame.centerpieceData.data.targets.filter(
        (t) => t.status === "critical" || t.status === "warn",
      );
      expect(alertTargets.length).toBeGreaterThanOrEqual(2);
      expect(openskyFrame.centerpieceData.data.targets.some((t) => t.status === "critical")).toBe(
        true,
      );
      expect(openskyFrame.centerpieceData.data.headlineMetric).toContain(
        `${alertTargets.length} ALERT`,
      );
    }
    expect(openskyFrame.dockData).toHaveLength(4);
    // Edge capsules display friendly callsign labels (e.g. SWR188) instead of raw ICAO24
    const firstOpenSkyCapsules = openskyFrame.edgePayloads["e-derive-summary"]?.capsules ?? [];
    expect(firstOpenSkyCapsules.some((c) => c.text.includes("SWR188"))).toBe(true);
    // Ticker & rich streaming diagnostic chart cards (spectrum + trend + waterfall)
    expect(openskyFrame.tickerBadge).toBe("ADS-B LIVE");
    expect((openskyFrame.tickerItems ?? []).length).toBeGreaterThanOrEqual(8);
    expect(openskyFrame.tickerItems!.some((t) => t.text.includes("SWR188"))).toBe(true);
    const openskyKinds = new Set(openskyFrame.streamDiagnostics.map((d) => d.chartKind));
    expect(openskyKinds.has("spectrum")).toBe(true);
    expect(openskyKinds.has("trend")).toBe(true);
    expect(openskyKinds.has("waterfall")).toBe(true);

    // 2. AI Pulse -> editorial + FORCE_CONSTELLATION
    const pulseProf = await profileFlowExecution({
      ir: AI_PULSE_TEMPLATE.ir,
      asOf: "2026-12-23T12:00:00.000Z",
      allowLiveFetch: false,
    });
    expect(pulseProf.profile.detectedDomainHint).toBe("social_sentiment");
    const pulseBp = compileCockpitBlueprint({
      ir: AI_PULSE_TEMPLATE.ir,
      profile: pulseProf.profile,
      options: { title: AI_PULSE_TEMPLATE.title },
    });
    expect(pulseBp.theme.archetype).toBe("editorial");
    expect(pulseBp.theme.polarity).toBe("light");
    expect(pulseBp.centerpiece.kind).toBe("FORCE_CONSTELLATION");
    expect(pulseBp.entityTable.columns.some((c) => c.id === pulseBp.entityTable.labelField)).toBe(false);

    const pulseFrame = projectCockpitFrame({
      ir: AI_PULSE_TEMPLATE.ir,
      profile: pulseProf.profile,
      blueprint: pulseBp,
      engineResult: pulseProf.engineResult,
      asOf: pulseProf.asOf,
      runId: pulseProf.runId,
    });
    expect(pulseFrame.entities.length).toBeGreaterThanOrEqual(3);
    expect(Object.keys(pulseFrame.nodeFrames).length).toBe(AI_PULSE_TEMPLATE.ir.nodes.length);
    expect(pulseFrame.centerpieceData.kind).toBe("FORCE_CONSTELLATION");
    if (pulseFrame.centerpieceData.kind === "FORCE_CONSTELLATION") {
      expect(pulseFrame.centerpieceData.data.satellites.length).toBeGreaterThanOrEqual(3);
    }
    expect(pulseFrame.dockData).toHaveLength(4);
    expect(pulseFrame.tickerBadge).toBe("WIRE LIVE");
    expect((pulseFrame.tickerItems ?? []).length).toBeGreaterThanOrEqual(8);
    const pulseKinds = new Set(pulseFrame.streamDiagnostics.map((d) => d.chartKind));
    expect(pulseKinds.has("spectrum")).toBe(true);
    expect(pulseKinds.has("trend")).toBe(true);
    expect(pulseKinds.has("waterfall")).toBe(true);

    // 3. Aviation Risk -> rhine + MULTI_AXIS_TELEMETRY_SCOPE
    const aviationProf = await profileFlowExecution({
      ir: AVIATION_TEMPLATE_IR,
      asOf: "2026-12-21T12:00:00.000Z",
    });
    expect(aviationProf.profile.detectedDomainHint).toBe("risk_timeseries");
    const aviationBp = compileCockpitBlueprint({
      ir: AVIATION_TEMPLATE_IR,
      profile: aviationProf.profile,
      options: { title: "航空运行与收益风控监测" },
    });
    expect(aviationBp.theme.archetype).toBe("rhine");
    expect(aviationBp.theme.polarity).toBe("light");
    expect(aviationBp.theme.resolvedPalette.bgCanvas).toBe("#efede8");
    expect(aviationBp.theme.resolvedPalette.bgSurface).toBe("#f7f5f0");
    expect(aviationBp.theme.resolvedPalette.textPrimary).toBe("#171514");
    expect(aviationBp.centerpiece.kind).toBe("MULTI_AXIS_TELEMETRY_SCOPE");
    expect(aviationBp.entityTable.columns.some((c) => c.id === aviationBp.entityTable.labelField)).toBe(false);

    const aviationFrame = projectCockpitFrame({
      ir: AVIATION_TEMPLATE_IR,
      profile: aviationProf.profile,
      blueprint: aviationBp,
      engineResult: aviationProf.engineResult,
      asOf: aviationProf.asOf,
      runId: aviationProf.runId,
    });
    expect(aviationFrame.entities.length).toBeGreaterThanOrEqual(10);
    expect(Object.keys(aviationFrame.nodeFrames).length).toBe(AVIATION_TEMPLATE_IR.nodes.length);
    expect(aviationFrame.centerpieceData.kind).toBe("MULTI_AXIS_TELEMETRY_SCOPE");
    if (aviationFrame.centerpieceData.kind === "MULTI_AXIS_TELEMETRY_SCOPE") {
      expect(aviationFrame.centerpieceData.data.axes.length).toBeGreaterThanOrEqual(4);
    }
    expect(aviationFrame.dockData).toHaveLength(4);
    expect(aviationFrame.emergencyAlert).not.toBeNull();
    // Friendly flightNo labels (not raw composite date|route|flight keys) in emergencyAlert and EventLogWaterfall
    expect(aviationFrame.emergencyAlert!.detail).not.toContain("|");
    expect(aviationFrame.emergencyAlert!.headline).not.toContain("|");
    const waterfall = aviationFrame.dockData.find((d) => d.kind === "EVENT_LOG_WATERFALL");
    expect(waterfall).toBeDefined();
    if (waterfall && waterfall.kind === "EVENT_LOG_WATERFALL") {
      expect(waterfall.data.items.length).toBeGreaterThan(0);
      expect(waterfall.data.items.every((item) => !item.title.includes("|"))).toBe(true);
      expect(waterfall.data.items.some((item) => /MU\d+|CZ\d+|3U\d+/.test(item.title))).toBe(true);
    }
    expect(aviationFrame.tickerBadge).toBe("OPS LIVE");
    expect((aviationFrame.tickerItems ?? []).length).toBeGreaterThanOrEqual(8);
    expect(aviationFrame.tickerItems!.some((t) => /MU\d+|CZ\d+|3U\d+/.test(t.text))).toBe(true);
    const aviationKinds = new Set(aviationFrame.streamDiagnostics.map((d) => d.chartKind));
    expect(aviationKinds.has("spectrum")).toBe(true);
    expect(aviationKinds.has("trend")).toBe(true);
    expect(aviationKinds.has("waterfall")).toBe(true);
    const aviationTrend = aviationFrame.streamDiagnostics.find((d) => d.chartKind === "trend");
    expect((aviationTrend?.baselineSeries ?? []).length).toBeGreaterThanOrEqual(2);
    expect((aviationTrend?.formulaSteps ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("rejects hallucinated nodeId, field, and edgeId via closed-schema validator", async () => {
    const profiled = await profileFlowExecution({
      ir: OPENSKY_TEMPLATE.ir,
      asOf: "2026-12-23T12:00:00.000Z",
    });
    const validBp = compileCockpitBlueprint({
      ir: OPENSKY_TEMPLATE.ir,
      profile: profiled.profile,
    });
    expect(validateBlueprintClosed(validBp, profiled.profile, OPENSKY_TEMPLATE.ir).ok).toBe(true);

    // Hallucinated nodeId
    const badNodeBp = structuredClone(validBp);
    badNodeBp.centerpiece.bindings.entity = {
      kind: "entity_col",
      nodeId: "ghostNode999",
      field: "icao24",
    };
    const badNodeRes = validateBlueprintClosed(badNodeBp, profiled.profile, OPENSKY_TEMPLATE.ir);
    expect(badNodeRes.ok).toBe(false);
    if (!badNodeRes.ok) {
      expect(badNodeRes.issues.some((i) => i.message.includes("ghostNode999"))).toBe(true);
    }

    // Hallucinated field on real nodeId
    const badFieldBp = structuredClone(validBp);
    badFieldBp.entityTable.columns[0]!.binding = {
      kind: "entity_col",
      nodeId: "deriveStates",
      field: "hallucinated_mach_number",
    };
    const badFieldRes = validateBlueprintClosed(badFieldBp, profiled.profile, OPENSKY_TEMPLATE.ir);
    expect(badFieldRes.ok).toBe(false);
    if (!badFieldRes.ok) {
      expect(badFieldRes.issues.some((i) => i.message.includes("hallucinated_mach_number"))).toBe(
        true,
      );
    }

    // Hallucinated edgeId
    const badEdgeBp = structuredClone(validBp);
    badEdgeBp.nodeBindings.openskySource!.capsuleBinding = {
      kind: "edge_payload",
      edgeId: "e-nonexistent-edge",
      field: "velocity",
    };
    const badEdgeRes = validateBlueprintClosed(badEdgeBp, profiled.profile, OPENSKY_TEMPLATE.ir);
    expect(badEdgeRes.ok).toBe(false);
    if (!badEdgeRes.ok) {
      expect(badEdgeRes.issues.some((i) => i.message.includes("e-nonexistent-edge"))).toBe(true);
    }
  });

  it("projects distinct real per-node X-Ray values for different entityKeys", async () => {
    const profiled = await profileFlowExecution({
      ir: AVIATION_TEMPLATE_IR,
      asOf: "2026-12-21T12:00:00.000Z",
    });
    const bp = compileCockpitBlueprint({
      ir: AVIATION_TEMPLATE_IR,
      profile: profiled.profile,
    });
    const frame = projectCockpitFrame({
      ir: AVIATION_TEMPLATE_IR,
      profile: profiled.profile,
      blueprint: bp,
      engineResult: profiled.engineResult,
      asOf: profiled.asOf,
      runId: profiled.runId,
    });

    const entityA = "2026-12-09|PVG-SZX|MU5101"; // Golden TP #1 (latest delay 38, baseline 36, score 2)
    const entityB = "2026-12-12|PEK-CAN|CZ3101"; // Golden TP #2 (latest delay 34, baseline 32, score 2)
    const entityFP = "2026-12-20|PVG-SZX|MU5305"; // Active FP breach (latest delay 69, baseline 36, score 33)
    const entityNormal = frame.entities.find(
      (e) =>
        e.entityKey !== entityA &&
        e.entityKey !== entityB &&
        e.entityKey !== entityFP &&
        e.status === "ok" &&
        e.score !== 2 &&
        e.score !== 33,
    )!.entityKey;

    expect(entityNormal).toBeTruthy();

    // Check sourceFlight, baselineDelay, deriveDelay, and delayRisk show distinct real values across entities
    const sourceNode = frame.nodeFrames.sourceFlight!;
    const baseNode = frame.nodeFrames.baselineDelay!;
    const deriveNode = frame.nodeFrames.deriveDelay!;
    const ruleNode = frame.nodeFrames.delayRisk!;

    expect(sourceNode.entityValues[entityA]!.raw).toBe(38);
    expect(sourceNode.entityValues[entityB]!.raw).toBe(34);
    expect(sourceNode.entityValues[entityFP]!.raw).toBe(69);

    expect(baseNode.entityValues[entityA]!.raw).toBe(36);
    expect(baseNode.entityValues[entityB]!.raw).toBe(32);

    expect(deriveNode.entityValues[entityFP]!.raw).toBe(33);
    expect(deriveNode.entityValues[entityA]!.raw).toBe(2);
    expect(deriveNode.entityValues[entityFP]!.raw).not.toBe(
      deriveNode.entityValues[entityNormal]!.raw,
    );

    expect(ruleNode.entityValues[entityFP]!.raw).toBe(33);
    expect(ruleNode.entityValues[entityFP]!.raw).not.toBe(
      ruleNode.entityValues[entityNormal]!.raw,
    );

    // Focusing an entity updates focusedEntityId across centerpiece + dock slots
    const focusedFrame = projectCockpitFrame({
      ir: AVIATION_TEMPLATE_IR,
      profile: profiled.profile,
      blueprint: bp,
      engineResult: profiled.engineResult,
      asOf: profiled.asOf,
      runId: profiled.runId,
      focusedEntityKey: entityFP,
    });
    expect(focusedFrame.centerpieceData.data.focusedEntityId).toBe(entityFP);
    for (const slot of focusedFrame.dockData) {
      expect(slot.data.focusedEntityId).toBe(entityFP);
    }
  });

  it("patches theme/density/dockSlots cleanly and rejects invalid binding patches", async () => {
    const profiled = await profileFlowExecution({
      ir: OPENSKY_TEMPLATE.ir,
      asOf: "2026-12-23T12:00:00.000Z",
    });
    const bp = compileCockpitBlueprint({
      ir: OPENSKY_TEMPLATE.ir,
      profile: profiled.profile,
    });

    const patched = applyBlueprintPatch({
      blueprint: bp,
      patch: {
        theme: {
          archetype: "wandering",
          polarity: "light",
          accentMood: "crimson",
          density: "balanced",
          motion: "hydro_glide",
        },
        dockSlots: [
          {
            slotId: bp.dockSlots[0].slotId,
            kind: "RANKED_DEVIATION_BAR",
            title: "Swapped Ranked Slot",
          },
        ],
      },
      profile: profiled.profile,
      ir: OPENSKY_TEMPLATE.ir,
    });

    expect(patched.theme.archetype).toBe("wandering");
    expect(patched.theme.polarity).toBe("light");
    expect(patched.theme.accentMood).toBe("crimson");
    expect(patched.theme.density).toBe("balanced");
    expect(patched.theme.motion).toBe("hydro_glide");
    expect(patched.theme.resolvedPalette.contrastRatioPrimary).toBeGreaterThanOrEqual(4.5);
    expect(patched.theme.resolvedPalette.contrastRatioSecondary).toBeGreaterThanOrEqual(4.5);
    expect(patched.dockSlots[0].kind).toBe("RANKED_DEVIATION_BAR");
    expect(patched.dockSlots[0].title).toBe("Swapped Ranked Slot");

    // Reject invalid binding in PATCH
    expect(() =>
      applyBlueprintPatch({
        blueprint: patched,
        patch: {
          centerpiece: {
            bindings: {
              entity: { kind: "entity_col", nodeId: "openskySource", field: "not_a_real_column" },
            },
          },
        },
        profile: profiled.profile,
        ir: OPENSKY_TEMPLATE.ir,
      }),
    ).toThrow(/BLUEPRINT_CLOSED_SCHEMA_VIOLATION|封闭集合/);
  });

  it("guarantees WCAG AA >= 4.5 contrast across all archetypes, polarities, and accentMoods, plus generic flow fallback", async () => {
    const archetypes: AutomationCockpit.ThemeArchetype[] = [
      "atc",
      "editorial",
      "rhine",
      "wandering",
    ];
    const polarities: AutomationCockpit.ThemePolarity[] = ["dark", "light"];
    for (const archetype of archetypes) {
      for (const polarity of polarities) {
        const pal = derivePalette({ archetype, polarity, accentMood: "#123456" });
        expect(pal.contrastRatioPrimary).toBeGreaterThanOrEqual(4.5);
        expect(pal.contrastRatioSecondary).toBeGreaterThanOrEqual(4.5);
        expect(wcagContrastRatio(pal.textPrimary, pal.bgSurface)).toBeGreaterThanOrEqual(4.5);
        expect(wcagContrastRatio(pal.textSecondary, pal.bgSurface)).toBeGreaterThanOrEqual(4.5);
      }
    }

    // Generic/unknown flow falls back cleanly to rhine + MULTI_AXIS_TELEMETRY_SCOPE
    const genericIr = Automation.FlowIR.parse({
      schemaVersion: 1,
      nodes: [
        {
          id: "srcCustom",
          kind: "source_table",
          title: "Custom Sensor Feed",
          config: {
            dataset: "custom_sensors",
            lookbackSec: 3600,
            fields: [
              { id: "entityKey", type: "text", nullable: false, role: "entity_id" },
              { id: "eventTime", type: "timestamp", nullable: false, role: "event_time" },
              { id: "tempC", type: "float", nullable: false, role: "metric", unit: "C" },
            ],
          },
          inspect: "tempC",
        },
        {
          id: "tempRule",
          kind: "rule_eval",
          title: "Temperature Guard",
          config: {
            ruleId: "tempGuard",
            entity: ["entityKey"],
            time: "eventTime",
            score: { col: "tempC" },
            direction: "high",
            threshold: 70,
            recover: 55,
            nearMargin: 5,
            policy: {
              m: 1,
              n: 1,
              recoverCount: 1,
              cooldownSec: 600,
              flapWindowSec: 3600,
              maxTransitions: 4,
            },
          },
          inspect: "score",
        },
        {
          id: "tempSink",
          kind: "alert_sink",
          title: "Temp Inbox",
          config: { channel: "inbox" },
        },
      ],
      edges: [
        { id: "e-src-rule", from: "srcCustom", to: "tempRule", port: "out" },
        { id: "e-rule-sink", from: "tempRule", to: "tempSink", port: "out" },
      ],
      triggers: [{ kind: "manual" }],
      taps: [],
      suppressedSentinels: [],
    });

    const records: DatasetRecord[] = [
      {
        dataset: "custom_sensors",
        sourceKey: "s-1",
        revision: 1,
        eventTime: "2026-12-23T11:50:00.000Z",
        availableAt: "2026-12-23T11:50:00.000Z",
        entityKey: "rack-01",
        metric: "tempC",
        value: 42.5,
        unit: "C",
        payload: { tempC: 42.5 },
        contentHash: hashCanonical({ id: "s-1", tempC: 42.5 }),
        uid: sourceRecordUid("custom_sensors", "s-1", 1),
      },
      {
        dataset: "custom_sensors",
        sourceKey: "s-2",
        revision: 1,
        eventTime: "2026-12-23T11:55:00.000Z",
        availableAt: "2026-12-23T11:55:00.000Z",
        entityKey: "rack-02",
        metric: "tempC",
        value: 58.1,
        unit: "C",
        payload: { tempC: 58.1 },
        contentHash: hashCanonical({ id: "s-2", tempC: 58.1 }),
        uid: sourceRecordUid("custom_sensors", "s-2", 1),
      },
    ];

    const genProf = await profileFlowExecution({
      ir: genericIr,
      datasets: { custom_sensors: records },
      asOf: "2026-12-23T12:00:00.000Z",
      allowFallbackSeeds: false,
    });
    expect(genProf.profile.detectedDomainHint).toBe("generic");
    const genBp = compileCockpitBlueprint({
      ir: genericIr,
      profile: genProf.profile,
    });
    expect(genBp.theme.archetype).toBe("rhine");
    expect(genBp.centerpiece.kind).toBe("MULTI_AXIS_TELEMETRY_SCOPE");
    const genFrame = projectCockpitFrame({
      ir: genericIr,
      profile: genProf.profile,
      blueprint: genBp,
      engineResult: genProf.engineResult,
      asOf: genProf.asOf,
      runId: genProf.runId,
    });
    expect(genFrame.entities).toHaveLength(2);
    expect(genFrame.nodeFrames.srcCustom!.entityValues["rack-01"]!.raw).toBe(42.5);
    expect(genFrame.nodeFrames.srcCustom!.entityValues["rack-02"]!.raw).toBe(58.1);
  });

  it("serves POST /cockpit/compile, GET /cockpit/frame (auto-compile), and PATCH /cockpit/blueprint with 422 closed-schema guard", async () => {
    clearCockpitBlueprintCache();
    const accountId = randomUUID();
    const dossierId = randomUUID();
    const flowHash = hashCanonical(OPENSKY_TEMPLATE.ir);
    const receipts = new Map<string, { request_hash: string; status: number; response: unknown }>();

    const fakeClient = {
      async query(sql: string, params: unknown[] = []) {
        const s = sql.toLowerCase();
        if (s.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 0 };
        if (s.includes("from http_request")) {
          const hit = receipts.get(`${params[0]}:${params[1]}`);
          return hit ? { rows: [hit], rowCount: 1 } : { rows: [], rowCount: 0 };
        }
        if (s.includes("insert into http_request")) {
          receipts.set(`${params[0]}:${params[1]}`, {
            request_hash: String(params[2]),
            status: Number(params[3]),
            response: JSON.parse(String(params[4])),
          });
          return { rows: [], rowCount: 1 };
        }
        if (s.includes("from dossier")) {
          return {
            rows: [
              {
                id: dossierId,
                account_id: accountId,
                bench: "automation",
                title: OPENSKY_TEMPLATE.title,
                deletion: "none",
              },
            ],
            rowCount: 1,
          };
        }
        if (s.includes("from auto_flow")) {
          return {
            rows: [
              {
                dossier_id: dossierId,
                kind: "template",
                slug: "opensky",
                active_version: 1,
                head_rev: 1,
                label_epoch: 0,
                history_seq: 0,
                next_run_seq: 0,
                readonly: false,
                created_at: "2026-12-23T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }
        if (s.includes("from auto_revision")) {
          return {
            rows: [
              {
                rev: 1,
                base_version: null,
                ops: [],
                ir: OPENSKY_TEMPLATE.ir,
                hash: flowHash,
                created_at: "2026-12-23T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }
        if (s.includes("from auto_run") || s.includes("from auto_timeseries_record")) {
          if (s.includes("coalesce(max(revision)")) {
            return { rows: [{ rev: 0 }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (s.includes("delete from auto_timeseries_record") || s.includes("do update set")) {
          throw new Error("permission denied for table auto_timeseries_record");
        }
        if (s.includes("insert into auto_timeseries_record")) {
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const fakeDb = {
      async withAccount(_acc: string, fn: (c: any) => Promise<any>) {
        return fn(fakeClient);
      },
      async withAccountSnapshot(_acc: string, fn: (c: any) => Promise<any>) {
        return fn(fakeClient);
      },
    } as unknown as Database;

    const app = new Hono<ApiEnv>();
    app.onError((err, c) => {
      if (err instanceof ApiFailure) {
        return c.json({ code: err.code, message: err.message, details: err.extra }, err.status as any);
      }
      return c.json({ code: "INTERNAL", message: String(err) }, 500);
    });
    app.use("*", async (c, next) => {
      c.set("accountId", accountId);
      await next();
    });
    registerAutomationApi(app, { db: fakeDb });

    // 1. GET /frame auto-compiles when blueprint not yet cached
    const frameRes = await app.request(
      `/v1/automation/flows/${dossierId}/cockpit/frame`,
    );
    expect(frameRes.status).toBe(200);
    const frameBody = await frameRes.json();
    expect(frameBody.blueprint.theme.archetype).toBe("atc");
    expect(frameBody.blueprint.centerpiece.kind).toBe("POLAR_RADAR");
    expect(frameBody.frame.entities.length).toBeGreaterThanOrEqual(5);
    expect(frameBody.frame.centerpieceData.data.lockedId).toBeTruthy();
    expect(frameBody.ir.nodes.length).toBe(OPENSKY_TEMPLATE.ir.nodes.length);

    // 1b. GET /frame?entityKey=<realEntity> locks that exact entity on PolarRadar
    const targetId = frameBody.frame.entities[1]!.entityKey;
    const lockedRes = await app.request(
      `/v1/automation/flows/${dossierId}/cockpit/frame?entityKey=${encodeURIComponent(targetId)}`,
    );
    expect(lockedRes.status).toBe(200);
    const lockedBody = await lockedRes.json();
    expect(lockedBody.frame.centerpieceData.data.lockedId).toBe(targetId);

    // 2. POST /compile hits cache when no overrides
    const compileRes = await app.request(
      `/v1/automation/flows/${dossierId}/cockpit/compile`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": `compile-${randomUUID()}`,
        },
        body: JSON.stringify({}),
      },
    );
    expect(compileRes.status).toBe(200);
    const compileBody = await compileRes.json();
    expect(compileBody.cached).toBe(true);

    // 2b. POST /compile with forceRecompile: true bypasses cache cleanly
    const recompileRes = await app.request(
      `/v1/automation/flows/${dossierId}/cockpit/compile`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": `recompile-${randomUUID()}`,
        },
        body: JSON.stringify({ forceRecompile: true }),
      },
    );
    expect(recompileRes.status).toBe(200);
    const recompileBody = await recompileRes.json();
    expect(recompileBody.cached).toBe(false);
    expect(recompileBody.blueprint.theme.archetype).toBe("atc");

    // 3. PATCH /blueprint updates theme & density cleanly
    const patchRes = await app.request(
      `/v1/automation/flows/${dossierId}/cockpit/blueprint`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": `patch-ok-${randomUUID()}`,
        },
        body: JSON.stringify({
          theme: { archetype: "rhine", polarity: "dark", density: "balanced" },
        }),
      },
    );
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(patchBody.blueprint.theme.archetype).toBe("rhine");
    expect(patchBody.blueprint.theme.density).toBe("balanced");

    // 4. PATCH /blueprint rejects hallucinated field with 422
    const badPatchRes = await app.request(
      `/v1/automation/flows/${dossierId}/cockpit/blueprint`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": `patch-bad-${randomUUID()}`,
        },
        body: JSON.stringify({
          centerpiece: {
            bindings: {
              entity: { kind: "entity_col", nodeId: "deriveStates", field: "ghost_column" },
            },
          },
        }),
      },
    );
    expect(badPatchRes.status).toBe(422);
    const badPatchBody = await badPatchRes.json();
    expect(badPatchBody.code).toBe("BLUEPRINT_CLOSED_SCHEMA_VIOLATION");

    // 5. GET /cockpit/stream returns SSE init + frame events and aborts cleanly
    clearCockpitLiveSessions();
    const ac = new AbortController();
    const sseRes = await app.request(
      `/v1/automation/flows/${dossierId}/cockpit/stream?intervalMs=1000`,
      { signal: ac.signal },
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (let i = 0; i < 6 && (!buf.includes("event: init") || !buf.includes("event: frame")); i += 1) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buf += decoder.decode(chunk.value, { stream: true });
    }
    ac.abort();
    await reader.cancel().catch(() => undefined);
    expect(buf).toContain("event: init");
    expect(buf).toContain("event: frame");
    expect(buf).toContain('"streamStatus":"live_stream"');
    expect(buf).toContain('"tickSeq":1');

    // 6. POST /cockpit/seed succeeds using strictly append-only SELECT + INSERT (no DELETE / DO UPDATE)
    const seedRes = await app.request(`/v1/automation/flows/${dossierId}/cockpit/seed`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": `seed-${randomUUID()}`,
      },
      body: JSON.stringify({
        dataset: "sz_coldchain",
        metric: "tempC",
        unit: "℃",
        rows: [
          { entityKey: "SZ-01", label: "深圳冷库-01", value: 5.2, baseline: 2.0 },
          { entityKey: "SZ-02", label: "深圳冷库-02", value: 1.9, baseline: 2.0 },
        ],
      }),
    });
    expect(seedRes.status).toBe(200);
    const seedBody = await seedRes.json();
    expect(seedBody.inserted).toBe(2);
  });

  it("advances 3 real executeFlow ticks for opensky, ai-pulse, and aviation-risk with moving KPIs and event-driven popupAlerts", async () => {
    clearCockpitBlueprintCache();
    clearCockpitLiveSessions();

    const baseTimeMs = Date.parse("2026-12-24T14:20:00.000Z");

    // 1. OpenSky: aircraft move on PolarRadar, SparkBandSeries shifts, popupAlerts only warn/anomaly
    const skySession = await createCockpitLiveSession({
      accountId: "acc-live",
      dossierId: "dos-opensky",
      title: OPENSKY_TEMPLATE.title,
      ir: OPENSKY_TEMPLATE.ir,
      asOf: new Date(baseTimeMs).toISOString(),
      allowLiveFetch: false,
    });
    const skyT1 = await advanceCockpitLiveTick(skySession, {
      asOf: new Date(baseTimeMs).toISOString(),
    });
    const skyT2 = await advanceCockpitLiveTick(skySession, {
      asOf: new Date(baseTimeMs + 3000).toISOString(),
    });
    const skyT3 = await advanceCockpitLiveTick(skySession, {
      asOf: new Date(baseTimeMs + 6000).toISOString(),
    });

    expect(skyT1.tickSeq).toBe(1);
    expect(skyT2.tickSeq).toBe(2);
    expect(skyT3.tickSeq).toBe(3);
    expect(skyT3.frame.streamStatus).toBe("live_stream");

    const skySpark1 = skyT1.frame.dockData.find((d) => d.kind === "SPARK_BAND_SERIES");
    const skySpark3 = skyT3.frame.dockData.find((d) => d.kind === "SPARK_BAND_SERIES");
    expect(skySpark1?.kind).toBe("SPARK_BAND_SERIES");
    expect(skySpark3?.kind).toBe("SPARK_BAND_SERIES");
    if (skySpark1?.kind === "SPARK_BAND_SERIES" && skySpark3?.kind === "SPARK_BAND_SERIES") {
      expect(skySpark3.data.series.length).toBe(skySpark1.data.series.length + 2);
      expect(skySpark3.data.series.at(-1)!.ts).not.toBe(skySpark1.data.series.at(-1)!.ts);
    }
    if (
      skyT1.frame.centerpieceData.kind === "POLAR_RADAR" &&
      skyT3.frame.centerpieceData.kind === "POLAR_RADAR"
    ) {
      const moved = skyT3.frame.centerpieceData.data.targets.some((t3) => {
        const t1 = skyT1.frame.centerpieceData.kind === "POLAR_RADAR"
          ? skyT1.frame.centerpieceData.data.targets.find((x) => x.id === t3.id)
          : undefined;
        return (
          t1 &&
          (t1.angleDeg !== t3.angleDeg ||
            t1.radiusNorm !== t3.radiusNorm ||
            t1.velocityLabel !== t3.velocityLabel)
        );
      });
      expect(moved).toBe(true);
    }
    for (const tick of [skyT1, skyT2, skyT3]) {
      expect(Array.isArray(tick.frame.popupAlerts)).toBe(true);
      expect(tick.frame.popupAlerts!.every((a) => a.severity === "warn")).toBe(true);
    }

    // 2. AI Pulse: ForceConstellation weights/polarity evolve & SparkBandSeries advances
    const pulseSession = await createCockpitLiveSession({
      accountId: "acc-live",
      dossierId: "dos-pulse",
      title: AI_PULSE_TEMPLATE.title,
      ir: AI_PULSE_TEMPLATE.ir,
      asOf: new Date(baseTimeMs).toISOString(),
      allowLiveFetch: false,
    });
    const pulseT1 = await advanceCockpitLiveTick(pulseSession, {
      asOf: new Date(baseTimeMs).toISOString(),
    });
    const pulseT2 = await advanceCockpitLiveTick(pulseSession, {
      asOf: new Date(baseTimeMs + 3000).toISOString(),
    });
    const pulseT3 = await advanceCockpitLiveTick(pulseSession, {
      asOf: new Date(baseTimeMs + 6000).toISOString(),
    });
    expect(pulseT3.tickSeq).toBe(3);
    if (
      pulseT1.frame.centerpieceData.kind === "FORCE_CONSTELLATION" &&
      pulseT3.frame.centerpieceData.kind === "FORCE_CONSTELLATION"
    ) {
      const sig1 = pulseT1.frame.centerpieceData.data.satellites
        .map((s) => `${s.id}:${s.weight}`)
        .sort()
        .join(",");
      const sig3 = pulseT3.frame.centerpieceData.data.satellites
        .map((s) => `${s.id}:${s.weight}`)
        .sort()
        .join(",");
      expect(sig3).not.toBe(sig1);
    }
    expect(pulseT2.frame.popupAlerts!.every((a) => a.severity === "warn")).toBe(true);

    // 3. Aviation Risk: RankedDeviationBar & SparkBandSeries update across ticks
    const avSession = await createCockpitLiveSession({
      accountId: "acc-live",
      dossierId: "dos-aviation",
      title: "航空运行与收益风控监测",
      ir: AVIATION_TEMPLATE_IR,
      asOf: new Date(baseTimeMs).toISOString(),
    });
    const avT1 = await advanceCockpitLiveTick(avSession, {
      asOf: new Date(baseTimeMs).toISOString(),
    });
    await advanceCockpitLiveTick(avSession, {
      asOf: new Date(baseTimeMs + 3000).toISOString(),
    });
    const avT3 = await advanceCockpitLiveTick(avSession, {
      asOf: new Date(baseTimeMs + 6000).toISOString(),
    });
    expect(avT3.tickSeq).toBe(3);
    const avRanked1 = avT1.frame.dockData.find((d) => d.kind === "RANKED_DEVIATION_BAR");
    const avRanked3 = avT3.frame.dockData.find((d) => d.kind === "RANKED_DEVIATION_BAR");
    if (
      avRanked1?.kind === "RANKED_DEVIATION_BAR" &&
      avRanked3?.kind === "RANKED_DEVIATION_BAR"
    ) {
      const r1 = avRanked1.data.items.map((i) => `${i.id}:${i.value}`).join(",");
      const r3 = avRanked3.data.items.map((i) => `${i.id}:${i.value}`).join(",");
      expect(r3).not.toBe(r1);
    }
    expect(avT3.frame.popupAlerts!.every((a) => a.severity === "warn")).toBe(true);
  });

  it("compiles and streams the 15-node + 2 Side-Tap bettafish-radar workflow with real connector parsers", async () => {
    clearCockpitBlueprintCache();
    clearCockpitLiveSessions();

    // 1. Validate 15 backbone nodes + 2 Side-Taps & IR execution order
    expect(BETTAFISH_RADAR_TEMPLATE.ir.nodes).toHaveLength(15);
    expect(BETTAFISH_RADAR_TEMPLATE.ir.taps).toHaveLength(2);
    const execOrder = compileForExecution(BETTAFISH_RADAR_TEMPLATE.ir);
    expect(execOrder).toHaveLength(15);

    // 2. Verify Baidu Hot & Bilibili Popular real JSON payload parsers
    const nowIso = "2026-12-25T00:55:00.000Z";
    const baiduParsed = parseBaiduHotRecords(
      {
        data: {
          cards: [
            {
              content: [
                {
                  content: [
                    { isTop: true, word: "置顶公告", url: "https://m.baidu.com/s?word=top" },
                    {
                      isTop: false,
                      index: 1,
                      word: "国内机票价格大跳水",
                      hotTag: "3",
                      newHotName: "热",
                      url: "https://m.baidu.com/s?word=flight",
                    },
                    {
                      isTop: false,
                      index: 2,
                      word: "1.6万亿增量市场来了",
                      hotTag: "0",
                      url: "https://m.baidu.com/s?word=market",
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
      nowIso,
    );
    expect(baiduParsed).toHaveLength(2);
    expect(baiduParsed[0]!.payload.platform).toBe("百度热搜");
    expect(baiduParsed[0]!.payload.topic).toBe("国内机票价格大跳水");
    expect(Number(baiduParsed[0]!.payload.heatScore)).toBeGreaterThanOrEqual(85);
    expect(Number(baiduParsed[0]!.payload.controversyScore)).toBeGreaterThanOrEqual(60);

    const biliParsed = parseBilibiliHotRecords(
      {
        data: {
          list: [
            {
              bvid: "BV1cSUDzQEVo",
              title: "年度动画巡礼高燃名场面",
              tname: "综合",
              owner: { name: "特效小哥studio" },
              stat: { view: 1_104_451, danmaku: 2195, reply: 6394, like: 107_692, share: 26_690 },
            },
            {
              bvid: "BV1lowControv",
              title: "舒缓自然风景航拍纪录片",
              tname: "记录",
              owner: { name: "航拍君" },
              stat: { view: 420_000, danmaku: 180, reply: 260, like: 18_000, share: 900 },
            },
          ],
        },
      },
      nowIso,
    );
    expect(biliParsed).toHaveLength(2);
    expect(biliParsed[0]!.payload.platform).toBe("B站热门");
    expect(Number(biliParsed[0]!.payload.heatScore)).toBeGreaterThan(75);
    expect(Number(biliParsed[0]!.payload.controversyScore)).toBeGreaterThan(
      Number(biliParsed[1]!.payload.controversyScore),
    );

    // 3. Profile, compile & project with parsed real records (offline-safe via allowLiveFetch: false)
    const datasets: Record<string, DatasetRecord[]> = {
      "public:baidu_hot": baiduParsed.map((r) => ({
        ...r,
        uid: sourceRecordUid(r.dataset, r.sourceKey, r.revision),
      })),
      "public:bilibili_hot": biliParsed.map((r) => ({
        ...r,
        uid: sourceRecordUid(r.dataset, r.sourceKey, r.revision),
      })),
    };

    const profiled = await profileFlowExecution({
      ir: BETTAFISH_RADAR_TEMPLATE.ir,
      datasets,
      asOf: nowIso,
      allowLiveFetch: false,
    });
    expect(profiled.profile.detectedDomainHint).toBe("social_sentiment");
    expect(Object.keys(profiled.profile.nodes)).toHaveLength(15);

    const bp = compileCockpitBlueprint({
      ir: BETTAFISH_RADAR_TEMPLATE.ir,
      profile: profiled.profile,
      options: { title: BETTAFISH_RADAR_TEMPLATE.title },
    });
    expect(bp.theme.archetype).toBe("editorial");
    expect(bp.theme.density).toBe("war_room");
    expect(bp.centerpiece.kind).toBe("FORCE_CONSTELLATION");

    const frame = projectCockpitFrame({
      ir: BETTAFISH_RADAR_TEMPLATE.ir,
      profile: profiled.profile,
      blueprint: bp,
      engineResult: profiled.engineResult,
      asOf: nowIso,
      runId: profiled.runId,
    });
    // 15 backbone nodes + 2 Side-Tap frames = 17
    expect(Object.keys(frame.nodeFrames)).toHaveLength(17);
    expect(frame.nodeFrames["tap:tapBaiduRaw"]?.internals.summary).toBe("百度热榜冷存");
    expect(frame.nodeFrames["tap:tapBiliRaw"]?.internals.summary).toBe("B站互动快照");
    expect(frame.entities.some((e) => e.label === "国内机票价格大跳水")).toBe(true);
    expect(frame.entities.some((e) => e.label === "年度动画巡礼高燃名场面")).toBe(true);
    // Concise capsules (<= 22 chars) so pills never clutter the 17-node stage
    const allCapsules = Object.values(frame.edgePayloads).flatMap((ep) => ep.capsules);
    expect(allCapsules.length).toBeGreaterThan(0);
    expect(allCapsules.every((c) => Array.from(c.text).length <= 22)).toBe(true);
    expect(frame.tickerBadge).toBe("WIRE LIVE");
    expect((frame.tickerItems ?? []).length).toBeGreaterThanOrEqual(8);
    expect(frame.centerpieceData.kind).toBe("FORCE_CONSTELLATION");
    if (frame.centerpieceData.kind === "FORCE_CONSTELLATION") {
      expect(frame.centerpieceData.data.centerNode.label).toBe("微舆 × TrendRadar");
      expect(frame.centerpieceData.data.satellites.length).toBeLessThanOrEqual(7);
      expect(frame.centerpieceData.data.satellites.some((s) => s.platform === "百度热搜")).toBe(true);
      expect(frame.centerpieceData.data.satellites.some((s) => s.platform === "B站热门")).toBe(true);
    }

    // 4. Advance 3 live SSE ticks cleanly
    const session = await createCockpitLiveSession({
      accountId: "acc-betta",
      dossierId: "dos-betta",
      title: BETTAFISH_RADAR_TEMPLATE.title,
      ir: BETTAFISH_RADAR_TEMPLATE.ir,
      datasets,
      asOf: nowIso,
      allowLiveFetch: false,
    });
    const t1 = await advanceCockpitLiveTick(session, { asOf: nowIso });
    await advanceCockpitLiveTick(session, { asOf: "2026-12-25T00:55:03.000Z" });
    const t3 = await advanceCockpitLiveTick(session, { asOf: "2026-12-25T00:55:06.000Z" });
    expect(t3.tickSeq).toBe(3);
    expect(Object.keys(t3.frame.nodeFrames)).toHaveLength(17);
    if (
      t1.frame.centerpieceData.kind === "FORCE_CONSTELLATION" &&
      t3.frame.centerpieceData.kind === "FORCE_CONSTELLATION"
    ) {
      const s1 = t1.frame.centerpieceData.data.satellites.map((s) => `${s.id}:${s.weight}`).join(",");
      const s3 = t3.frame.centerpieceData.data.satellites.map((s) => `${s.id}:${s.weight}`).join(",");
      expect(s3).not.toBe(s1);
    }
  });

  it("normalizes DeepSeek V4.1 Flash quirks, preserves reply/blueprintPatch/seedDataset, and hot-swaps centerpieceKind & dockKinds", async () => {
    // 1. Forgiving normalization of snake_case ops, string expressions, unsafe recover, flat connect/tap
    const rawFromFlash = {
      reply: "已为您构建深圳冷链 5 节点温湿度风控流水线，超过 4℃ 将触发站内告警，并切换为航电荧光绿深色风格。",
      questions: [],
      claims: [{ text: "冷链温度阈值为 4℃，恢复线为 2.5℃，共监测 8 个冷库。", evidenceIds: [] }],
      missing: [],
      ops: [
        {
          op: "add_node",
          id: "coldSrc",
          kind: "source_table",
          title: "深圳冷库传感器表",
          config: {
            dataset: "sz_coldchain",
            fields: [
              { id: "entityKey", type: "string", role: "entity_id" },
              { id: "eventTime", type: "datetime", role: "event_time" },
              { id: "label", type: "string" },
              { id: "tempC", type: "number", unit: "℃", role: "metric" },
              { id: "humidity", type: "number", unit: "%" },
            ],
          },
        },
        {
          op: "addNode",
          node: {
            id: "cleanTemp",
            kind: "filter",
            title: "异常读数过滤",
            config: { where: "tempC > -40 && tempC < 60" },
          },
        },
        {
          op: "addNode",
          node: {
            id: "deriveDev",
            kind: "derive",
            title: "温差偏离计算",
            config: {
              assign: [
                { as: { id: "tempDelta", type: "float", unit: "℃" }, expr: "tempC - 2" },
              ],
            },
          },
        },
        {
          op: "addNode",
          node: {
            id: "tempRule",
            kind: "rule_eval",
            title: "超4度冷链红线",
            config: {
              score: "tempC",
              direction: "above",
              threshold: 4,
              recover: 5, // deliberately invalid (> threshold) -> normalizer clamps to safe side!
            },
          },
        },
        { op: "addNode", node: { id: "tempSink", kind: "alert_sink", title: "站内告警" } },
        { op: "connect", from: "coldSrc", to: "cleanTemp" },
        { op: "connect", from: "cleanTemp", to: "deriveDev" },
        { op: "connect", from: "deriveDev", to: "tempRule" },
        { op: "connect", from: "tempRule", to: "tempSink" },
        { op: "attach_tap", id: "tapColdRaw", nodeId: "cleanTemp", ttlDays: 7 },
      ],
      blueprintPatch: {
        title: "深圳冷链物流实时风控台",
        archetype: "atc",
        polarity: "dark",
        accentMood: "emerald_radar",
        centerpieceKind: "MULTI_AXIS_TELEMETRY_SCOPE",
        dockKinds: [
          "SPARK_BAND_SERIES",
          "RANKED_DEVIATION_BAR",
          "DISTRIBUTION_HISTO_HEAT",
          "EVENT_LOG_WATERFALL",
        ],
      },
      seedDataset: {
        dataset: "sz_coldchain",
        metric: "tempC",
        unit: "℃",
        rows: [
          { entityKey: "SZ-01", label: "深圳冷库-01", sublabel: "南山", value: 5.4, baseline: 2.0, extra: { humidity: 66 } },
          { entityKey: "SZ-02", label: "深圳冷库-02", sublabel: "前海", value: 2.1, baseline: 2.0, extra: { humidity: 58 } },
          { entityKey: "SZ-03", label: "深圳冷库-03", sublabel: "宝安", value: 4.8, baseline: 2.0, extra: { humidity: 71 } },
          { entityKey: "SZ-04", label: "深圳冷库-04", sublabel: "盐田", value: 1.6, baseline: 2.0, extra: { humidity: 55 } },
        ],
      },
    };

    const sanitized = sanitizeModelOutput({
      raw: rawFromFlash,
      currentIr: Automation.EMPTY_IR,
      bundleInfo: null,
      designReferenceText: "",
    });
    expect(sanitized.validationErrors).toEqual([]);
    expect(sanitized.candidateIr).not.toBeNull();
    expect(sanitized.advice.reply).toContain("深圳冷链");
    expect(sanitized.advice.claims).toHaveLength(1);
    expect(sanitized.advice.blueprintPatch?.archetype).toBe("atc");
    expect(sanitized.advice.blueprintPatch?.centerpieceKind).toBe("MULTI_AXIS_TELEMETRY_SCOPE");
    expect(sanitized.advice.seedDataset?.rows).toHaveLength(4);

    // Compiler + dry-run executeFlow check succeeds cleanly!
    const execCheck = await validateCandidateForExecution(
      sanitized.candidateIr!,
      sanitized.advice.seedDataset,
    );
    expect(execCheck.ok).toBe(true);

    // 2. Profile custom source_table with starter synthesis (no DB needed) & hot-swap centerpieceKind/dockKinds
    const profiled = await profileFlowExecution({
      ir: sanitized.candidateIr!,
      asOf: "2026-12-25T11:00:00.000Z",
      allowLiveFetch: false,
    });
    const bp = compileCockpitBlueprint({
      ir: sanitized.candidateIr!,
      profile: profiled.profile,
      options: { title: "深圳冷链物流实时风控台", preferTheme: "atc" },
    });
    expect(bp.theme.archetype).toBe("atc");

    const swapped = applyBlueprintPatch({
      blueprint: bp,
      patch: {
        title: "深圳冷链 · 星座视图",
        centerpieceKind: "FORCE_CONSTELLATION",
        dockKinds: [
          "RANKED_DEVIATION_BAR",
          "SPARK_BAND_SERIES",
          "EVENT_LOG_WATERFALL",
          "DISTRIBUTION_HISTO_HEAT",
        ],
      },
      profile: profiled.profile,
      ir: sanitized.candidateIr!,
    });
    expect(swapped.title).toBe("深圳冷链 · 星座视图");
    expect(swapped.centerpiece.kind).toBe("FORCE_CONSTELLATION");
    expect(swapped.dockSlots.map((s) => s.kind)).toEqual([
      "RANKED_DEVIATION_BAR",
      "SPARK_BAND_SERIES",
      "EVENT_LOG_WATERFALL",
      "DISTRIBUTION_HISTO_HEAT",
    ]);
    expect(validateBlueprintClosed(swapped, profiled.profile, sanitized.candidateIr!).ok).toBe(true);

    const frame = projectCockpitFrame({
      ir: sanitized.candidateIr!,
      profile: profiled.profile,
      blueprint: swapped,
      engineResult: profiled.engineResult,
      asOf: profiled.asOf,
      runId: profiled.runId,
    });
    expect(frame.entities.length).toBeGreaterThanOrEqual(4);
    expect(frame.centerpieceData.kind).toBe("FORCE_CONSTELLATION");
  });

  it("auto-rewires diamond DUPLICATE_UID_CONFLICT merges and avoids constant rowCount=1 in custom group_agg docks", async () => {
    // Deliberately construct a diamond merge: cleanBili -> deriveA & deriveB -> mergeAgg -> ruleA & ruleB -> sharedSink
    const diamondOps = {
      reply: "菱形汇聚自愈回归测试",
      ops: [
        {
          op: "addNode",
          node: {
            id: "biliSrc",
            kind: "source_http",
            title: "B站热门源",
            config: { connector: "bilibili_hot", fields: [] },
          },
        },
        {
          op: "addNode",
          node: {
            id: "cleanBili",
            kind: "filter",
            title: "B站清洗",
            config: { where: "heatScore >= 20" },
          },
        },
        {
          op: "addNode",
          node: {
            id: "deriveHeat",
            kind: "derive",
            title: "热度派生",
            config: { assign: [{ as: { id: "heatIdx", type: "float" }, expr: "heatScore" }] },
          },
        },
        {
          op: "addNode",
          node: {
            id: "derivePolar",
            kind: "derive",
            title: "极化派生",
            config: { assign: [{ as: { id: "polarIdx", type: "float" }, expr: "controversyScore" }] },
          },
        },
        {
          op: "addNode",
          node: {
            id: "mergeAgg",
            kind: "group_agg",
            title: "话题归因",
            config: {
              keys: ["topic"],
              measures: [
                { as: "rowCount", fn: "count" },
                { as: "maxHeat", fn: "max", col: "heatIdx" },
                { as: "maxPolar", fn: "max", col: "polarIdx" },
                { as: "platform", fn: "last", col: "platform" },
              ],
            },
          },
        },
        {
          op: "addNode",
          node: {
            id: "heatRule",
            kind: "rule_eval",
            title: "热度规则",
            config: {
              ruleId: "dHeatRule",
              entity: ["topic"],
              time: "eventTime",
              score: "maxHeat",
              direction: "high",
              threshold: 85,
              recover: 70,
            },
          },
        },
        {
          op: "addNode",
          node: {
            id: "polarRule",
            kind: "rule_eval",
            title: "极化规则",
            config: {
              ruleId: "dPolarRule",
              entity: ["topic"],
              time: "eventTime",
              score: "maxPolar",
              direction: "high",
              threshold: 65,
              recover: 45,
            },
          },
        },
        { op: "addNode", node: { id: "sharedSink", kind: "alert_sink", title: "告警终端" } },
        { op: "connect", from: "biliSrc", to: "cleanBili" },
        { op: "connect", from: "cleanBili", to: "deriveHeat" },
        { op: "connect", from: "cleanBili", to: "derivePolar" },
        { op: "connect", from: "deriveHeat", to: "mergeAgg" },
        { op: "connect", from: "derivePolar", to: "mergeAgg" },
        { op: "connect", from: "mergeAgg", to: "heatRule" },
        { op: "connect", from: "mergeAgg", to: "polarRule" },
        { op: "connect", from: "heatRule", to: "sharedSink" },
        { op: "connect", from: "polarRule", to: "sharedSink" },
      ],
    };

    const san = sanitizeModelOutput({
      raw: diamondOps,
      currentIr: Automation.EMPTY_IR,
      bundleInfo: null,
      designReferenceText: "",
    });
    expect(san.validationErrors).toEqual([]);
    expect(san.candidateIr).not.toBeNull();

    // Must execute cleanly with ZERO DUPLICATE_UID_CONFLICT!
    const execCheck = await validateCandidateForExecution(san.candidateIr!);
    expect(execCheck.ok).toBe(true);

    // Profile & compile: verify entities > 0, no duplicate topic column, and dock avoids constant rowCount=1
    const prof = await profileFlowExecution({
      ir: san.candidateIr!,
      asOf: "2026-12-25T11:10:00.000Z",
      allowLiveFetch: false,
    });
    const bp = compileCockpitBlueprint({
      ir: san.candidateIr!,
      profile: prof.profile,
    });
    expect(bp.entityTable.columns.some((c) => c.id === "topic" || c.id === bp.entityTable.labelField)).toBe(false);
    const sparkSlot = bp.dockSlots.find((s) => s.kind === "SPARK_BAND_SERIES")!;
    const sparkBinding = sparkSlot.bindings.series;
    expect(sparkBinding?.kind).toBe("series_col");
    if (sparkBinding?.kind === "series_col") {
      expect(sparkBinding.yField).not.toBe("rowCount");
    }
    const rankedSlot = bp.dockSlots.find((s) => s.kind === "RANKED_DEVIATION_BAR")!;
    const rankedBinding = rankedSlot.bindings.value;
    if (rankedBinding?.kind === "entity_col") {
      expect(rankedBinding.field).not.toBe("rowCount");
    }

    const frame = projectCockpitFrame({
      ir: san.candidateIr!,
      profile: prof.profile,
      blueprint: bp,
      engineResult: prof.engineResult,
      asOf: prof.asOf,
      runId: prof.runId,
    });
    expect(frame.entities.length).toBeGreaterThanOrEqual(4);
  });

  it("rejects rule_eval missing upstream column & constant-only group_agg, parses compact exprs, and falls back to varying upstream metric", async () => {
    // 1. Compact no-space arithmetic expression "tempC-2" & "tempC>=4" normalizes cleanly
    const compactSan = sanitizeModelOutput({
      raw: {
        reply: "冷链测试",
        ops: [
          {
            op: "addNode",
            node: {
              id: "src1",
              kind: "source_table",
              title: "冷库源",
              config: {
                dataset: "cold_ds",
                fields: [
                  { id: "entityKey", type: "text", role: "entity_id" },
                  { id: "eventTime", type: "timestamp", role: "event_time" },
                  { id: "tempC", type: "float", role: "metric", unit: "℃" },
                ],
              },
            },
          },
          { op: "addNode", node: { id: "flt1", kind: "filter", title: "过滤", config: { where: "tempC>-30&&tempC<50" } } },
          { op: "addNode", node: { id: "drv1", kind: "derive", title: "温差", config: { assign: [{ as: { id: "deltaT", type: "float" }, expr: "tempC-2" }] } } },
          { op: "addNode", node: { id: "rul1", kind: "rule_eval", title: "超4度", config: { score: "tempC", direction: "high", threshold: 4, recover: 2 } } },
          { op: "addNode", node: { id: "snk1", kind: "alert_sink", title: "投递" } },
          { op: "connect", from: "src1", to: "flt1" },
          { op: "connect", from: "flt1", to: "drv1" },
          { op: "connect", from: "drv1", to: "rul1" },
          { op: "connect", from: "rul1", to: "snk1" },
        ],
      },
      currentIr: Automation.EMPTY_IR,
      bundleInfo: null,
      designReferenceText: "",
    });
    expect(compactSan.validationErrors).toEqual([]);
    expect((await validateCandidateForExecution(compactSan.candidateIr!)).ok).toBe(true);

    // 2. group_agg emitting ONLY rowCount=1 with rule_eval referencing missing maxHeat -> rejected by validateCandidateForExecution
    const badAggSan = sanitizeModelOutput({
      raw: {
        reply: "坏聚合测试",
        ops: [
          { op: "addNode", node: { id: "bSrc", kind: "source_http", title: "B站", config: { connector: "bilibili_hot", fields: [] } } },
          {
            op: "addNode",
            node: {
              id: "badAgg",
              kind: "group_agg",
              title: "坏聚合",
              config: { keys: ["topic"], measures: [{ as: "rowCount", fn: "count" }] },
            },
          },
          {
            op: "addNode",
            node: {
              id: "badRule",
              kind: "rule_eval",
              title: "坏规则",
              config: { ruleId: "badR", entity: ["topic"], time: "eventTime", score: "maxHeat", direction: "high", threshold: 85, recover: 65 },
            },
          },
          { op: "addNode", node: { id: "bSink", kind: "alert_sink", title: "告警" } },
          { op: "connect", from: "bSrc", to: "badAgg" },
          { op: "connect", from: "badAgg", to: "badRule" },
          { op: "connect", from: "badRule", to: "bSink" },
        ],
      },
      currentIr: Automation.EMPTY_IR,
      bundleInfo: null,
      designReferenceText: "",
    });
    expect(badAggSan.candidateIr).not.toBeNull();
    const check = await validateCandidateForExecution(badAggSan.candidateIr!);
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.errors.some((e) => e.includes("RULE_SCORE_COLUMN_MISSING"))).toBe(true);
      expect(check.errors.some((e) => e.includes("GROUP_AGG_ONLY_CONSTANT_COUNT"))).toBe(true);
    }

    // 3. Even on that badAgg flow, compiler cross-node fallback picks varying heatScore from bSrc instead of constant rowCount=1
    const prof = await profileFlowExecution({
      ir: badAggSan.candidateIr!,
      asOf: "2026-12-25T12:05:00.000Z",
      allowLiveFetch: false,
    });
    const bp = compileCockpitBlueprint({ ir: badAggSan.candidateIr!, profile: prof.profile });
    const spark = bp.dockSlots.find((s) => s.kind === "SPARK_BAND_SERIES")!;
    if (spark.bindings.series?.kind === "series_col") {
      expect(spark.bindings.series.yField).not.toBe("rowCount");
    }
  });

  it("compiles 14-node model-eval-arena (12 backbone + 2 Side-Taps) with ATC dark console and vivid green/red PASS/FAIL liquid capsules", async () => {
    const ir = MODEL_EVAL_ARENA_TEMPLATE.ir;
    expect(ir.nodes.length).toBe(12);
    expect(ir.taps.length).toBe(2);
    expect(ir.nodes.length + ir.taps.length).toBe(14);
    expect(() => compileForExecution(ir)).not.toThrow();

    const execGate = await validateCandidateForExecution(ir);
    expect(execGate.ok).toBe(true);

    const profiled = await profileFlowExecution({
      ir,
      asOf: "2026-12-25T14:00:00.000Z",
      allowLiveFetch: false,
    });
    const bp = compileCockpitBlueprint({
      ir,
      profile: profiled.profile,
      options: { title: MODEL_EVAL_ARENA_TEMPLATE.title },
    });
    expect(bp.theme.archetype).toBe("atc");
    expect(bp.theme.polarity).toBe("dark");
    expect(bp.theme.density).toBe("war_room");
    expect(bp.centerpiece.kind).toBe("MULTI_AXIS_TELEMETRY_SCOPE");
    expect(validateBlueprintClosed(bp, profiled.profile, ir).ok).toBe(true);

    const frame = projectCockpitFrame({
      ir,
      profile: profiled.profile,
      blueprint: bp,
      engineResult: profiled.engineResult,
      asOf: profiled.asOf,
      runId: profiled.runId,
    });
    expect(frame.tickerBadge).toBe("EVAL LIVE");
    expect(frame.entities.some((e) => e.status === "ok")).toBe(true);
    expect(frame.entities.some((e) => e.status === "critical")).toBe(true);
    expect(frame.nodeFrames["tap:tapFailCases"]?.internals.summary).toBe("错题冷存库");
    expect(frame.nodeFrames["tap:tapJudgeTrace"]?.internals.summary).toBe("裁判依据冷存");

    // Pipe capsules carry BOTH vivid green PASS (ok) and crimson red FAIL (critical) droplets
    const compareEdge = frame.edgePayloads["e-compare-rule"];
    expect(compareEdge).toBeDefined();
    expect(compareEdge!.capsules.some((c) => c.severity === "ok")).toBe(true);
    expect(compareEdge!.capsules.some((c) => c.severity === "critical")).toBe(true);
  });

  it("runs sequential multi-slot eval runner with deterministic verifiers across SlotA/SlotB/SlotC", async () => {
    const callOrder: number[] = [];
    const fakePort = async (input: { temperature?: number; user: string }) => {
      callOrder.push(input.temperature ?? 0);
      // Slot B (t=0.45) simulates partial drift on CASE-02 while Slot A & C pass cleanly
      if (input.user.includes("深圳市气象台")) {
        return { json: { city: "深圳", tempC: 38.5, alertLevel: "RED" } };
      }
      if (input.user.includes("auto_runs")) {
        if ((input.temperature ?? 0) > 0.2) {
          return { json: { sql: "SELECT * FROM auto_runs WHERE status='FAILED'" } };
        }
        return {
          json: {
            sql: "SELECT * FROM auto_runs WHERE status='FAILED' AND latency_ms > 500 ORDER BY created_at DESC LIMIT 10",
          },
        };
      }
      return { json: { subtotal: 1020, discounted: 867, total: 885 } };
    };

    const res = await runSequentialModelEval({
      magpieChatJson: fakePort,
      caseLimit: 3,
      cooldownMs: 5,
      revision: 2,
    });
    expect(res.summary.mode).toBe("live_magpie");
    expect(res.summary.totalCases).toBe(9);
    expect(res.summary.passedCount).toBe(8);
    expect(res.summary.failedCount).toBe(1);
    expect(res.summary.modelSummary.length).toBe(3);
    expect(res.records.length).toBe(9);
    // Strict sequential slot order: 3x SlotA(0) -> 3x SlotB(0.45) -> 3x SlotC(0)
    expect(callOrder.slice(0, 3)).toEqual([0, 0, 0]);
    expect(callOrder.slice(3, 6)).toEqual([0.45, 0.45, 0.45]);
    expect(callOrder.slice(6, 9)).toEqual([0, 0, 0]);
  });

  it("validates SelectionContext contract, preserves suggestSwarmScout in Advice, and compiles Swarm v2 contract + 3-mode adoption", async () => {
    const sel = Automation.SelectionContext.parse({
      mode: "marquee",
      nodeIds: ["formatCodeCheck", "judgeScorer", "regressionRule"],
      summary: "已框选 3 个裁判与风控节点",
      focusedEntityKey: "CASE-02·SlotB",
    });
    expect(sel.nodeIds.length).toBe(3);
    expect(designSystemPrompt()).toContain("selectionContext");
    expect(designSystemPrompt()).toContain("suggestSwarmScout");

    const sanitized = sanitizeModelOutput({
      raw: {
        reply: "建议先发起 GitHub 开源评测框架侦察，再一键采纳到操控台。",
        ops: [],
        suggestSwarmScout: {
          query: "llm evaluation benchmark framework python",
          reason: "检索高星开源 LLM 评测框架以借鉴裁判与回归门禁设计",
        },
      },
      currentIr: MODEL_EVAL_ARENA_TEMPLATE.ir,
      bundleInfo: null,
      designReferenceText: "",
    });
    expect(sanitized.advice.suggestSwarmScout?.query).toBe("llm evaluation benchmark framework python");
    expect(sanitized.advice.suggestSwarmScout?.reason).toContain("高星开源");

    // Swarm v2 contract strictly passes validateSwarmContract
    const contract = buildAutoSwarmContract({
      topic: "LLM Evaluation Harness",
      objective: "找出最适合接入 ReinLab AUTO 的开源评测框架",
    });
    const validated = validateSwarmContract(contract);
    expect(validated.version).toBe(2);
    expect(validated.mode).toBe("discovery");
    expect(validated.interactionPolicy).toBe("autonomous");
    expect(validated.assetRequirements[0]?.kind).toBe("git_repo");

    // extract_script adoption validates pure Python and falls back safely if model emits forbidden `import os`
    const adopted = await adoptSwarmRepo({
      repoFullName: "confident-ai/deepeval",
      repoUrl: "https://github.com/confident-ai/deepeval",
      architectureSummary: "Deterministic metric evaluation & regression gating",
      coreFiles: ["README.md", "deepeval/"],
      adoptMode: "extract_script",
      userGoal: "提取一个安全无副作用的 Python 回归评分核函数",
      currentIr: Automation.EMPTY_IR,
      magpieChatJson: async () => ({
        json: {
          reply: "已提取纯 Python 评分内核并构建监控流。",
          pythonScript: "import os\ndef transform(rows): return rows",
          ops: [
            {
              op: "addNode",
              node: {
                id: "evalSrc",
                kind: "source_table",
                title: "评测样本源",
                config: {
                  dataset: "deepeval_samples",
                  lookbackSec: 3600,
                  fields: [
                    { id: "entityKey", type: "text", nullable: false, role: "entity_id" },
                    { id: "eventTime", type: "timestamp", nullable: false, role: "event_time" },
                    { id: "value", type: "float", nullable: false, role: "metric" },
                  ],
                },
              },
            },
            {
              op: "addNode",
              node: {
                id: "evalRule",
                kind: "rule_eval",
                title: "回归告警",
                config: {
                  ruleId: "deRule",
                  entity: ["entityKey"],
                  time: "eventTime",
                  score: { col: "value" },
                  direction: "low",
                  threshold: 75,
                  recover: 85,
                },
              },
            },
            { op: "addNode", node: { id: "evalSink", kind: "alert_sink", title: "告警投递" } },
            { op: "connect", from: "evalSrc", to: "evalRule" },
            { op: "connect", from: "evalRule", to: "evalSink" },
          ],
        },
      }),
    });
    expect(adopted.adoptMode).toBe("extract_script");
    expect(adopted.programHash).toBeTruthy();
    expect(adopted.scriptPreview).toBeTruthy();
    expect(() => validateProgramSource(adopted.scriptPreview!)).not.toThrow();
    expect(adopted.scriptPreview).not.toContain("import os");
    expect(adopted.advice.ops.length).toBeGreaterThanOrEqual(5);
  });

  it("normalizes complex multi-layer DAGs: lookup_baseline fallback, ternary/!= exprs, cyclic feedback pruning, acyclic lane promotion, and continuous metric ranking", async () => {
    const complexSan = sanitizeModelOutput({
      raw: {
        reply: "7 层复杂闭环管道已装配。",
        ops: [
          {
            op: "addNode",
            node: {
              id: "ingress",
              kind: "source_table",
              title: "多设备接入",
              config: {
                dataset: "cache_req_stream",
                fields: [
                  { id: "entityKey", type: "string", role: "entity_id" },
                  { id: "eventTime", type: "datetime", role: "event_time" },
                  { id: "isPrivate", type: "int" },
                  { id: "latencyMs", type: "number", unit: "ms", role: "metric" },
                  { id: "waitMs", type: "number", unit: "ms", role: "metric" },
                  { id: "status", type: "varchar", role: "invalid_custom_role" },
                ],
              },
            },
          },
          // lookup_baseline without dataset (common LLM cache-lookup quirk) -> seamlessly promoted to derive
          {
            op: "addNode",
            node: {
              id: "redisCache",
              kind: "lookup_baseline",
              title: "Redis 缓存层",
              config: { keyCol: "entityKey", baselineCol: "latencyMs", versionCol: "status" },
            },
          },
          // derive with ternary, !=, and nested if(...) expression strings
          {
            op: "addNode",
            node: {
              id: "agingQueue",
              kind: "derive",
              title: "老化提权队列",
              config: {
                assign: [
                  { as: { id: "priority", type: "int" }, expr: "waitMs >= 4000 ? 0 : 2" },
                  { as: { id: "notConsumed", type: "bool" }, expr: "status != 'CONSUMED'" },
                ],
              },
            },
          },
          {
            op: "addNode",
            node: {
              id: "poolAgg",
              kind: "group_agg",
              title: "未消费水位汇聚",
              config: {
                keys: ["entityKey"],
                measures: [
                  { as: "latencyMs", fn: "max", col: "latencyMs" },
                  { as: "waitMs", fn: "max", col: "waitMs" },
                  { as: "isPrivate", fn: "max", col: "isPrivate" },
                ],
              },
            },
          },
          // Intermediate rule_eval wired to a downstream derive -> promoted cleanly without orphaning
          {
            op: "addNode",
            node: {
              id: "midTrigger",
              kind: "rule_eval",
              title: "水位触发门",
              config: {
                ruleId: "midTrig",
                entity: ["entityKey"],
                time: "eventTime",
                score: { col: "waitMs" },
                direction: "high",
                threshold: 4000,
                recover: 2000,
              },
            },
          },
          // Post-agg derive node -> promoted monotonically to pass-through group_agg
          {
            op: "addNode",
            node: {
              id: "reviewApprove",
              kind: "derive",
              title: "人工审核回写",
              config: {
                assign: [{ as: { id: "approvedLatency", type: "float" }, expr: "latencyMs" }],
              },
            },
          },
          {
            op: "addNode",
            node: {
              id: "finalRule",
              kind: "rule_eval",
              title: "高延迟/提权告警",
              config: {
                ruleId: "latRule",
                entity: ["entityKey"],
                time: "eventTime",
                score: { col: "waitMs" },
                direction: "high",
                threshold: 4000,
                recover: 2000,
              },
            },
          },
          { op: "addNode", node: { id: "opsSink", kind: "alert_sink", title: "站内告警" } },
          { op: "connect", from: "ingress", to: "redisCache" },
          { op: "connect", from: "redisCache", to: "agingQueue" },
          { op: "connect", from: "agingQueue", to: "poolAgg" },
          { op: "connect", from: "poolAgg", to: "midTrigger" },
          { op: "connect", from: "midTrigger", to: "reviewApprove" },
          { op: "connect", from: "reviewApprove", to: "finalRule" },
          { op: "connect", from: "finalRule", to: "opsSink" },
          // Cyclic feedback edge (opsSink -> redisCache) -> pruned cleanly without failing DAG!
          { op: "connect", from: "opsSink", to: "redisCache" },
          { op: "attachTap", id: "tapCacheAudit", nodeId: "redisCache", at: "post_output", columns: ["latencyMs"], ttlDays: 7 },
        ],
        seedDataset: {
          dataset: "cache_req_stream",
          metric: "latencyMs",
          unit: "ms",
          rows: [
            { entityKey: "REQ-HIT-30", label: "缓存秒回", value: 30, waitMs: 10, isPrivate: 0, status: "HIT" },
            { entityKey: "REQ-PRIV-1", label: "私有订单", value: 420, waitMs: 200, isPrivate: 1, status: "NO_CACHE" },
            { entityKey: "REQ-P0-4500", label: "排队提权P0", value: 4800, waitMs: 4500, isPrivate: 0, status: "UNCONSUMED" },
            { entityKey: "REQ-CONS-90", label: "已消费入库", value: 38, waitMs: 15, isPrivate: 0, status: "CONSUMED" },
          ],
        },
      },
      currentIr: Automation.EMPTY_IR,
      bundleInfo: null,
      designReferenceText: "",
    });

    expect(complexSan.missing).toEqual([]);
    expect(complexSan.validationErrors).toEqual([]);
    expect(complexSan.candidateIr).not.toBeNull();
    expect(complexSan.candidateIr!.nodes.length).toBe(8);
    expect(complexSan.candidateIr!.taps.length).toBe(1);
    // Cyclic feedback edge pruned cleanly
    expect(complexSan.candidateIr!.edges.some((e) => e.from === "opsSink" && e.to === "redisCache")).toBe(false);
    // Top-level seed row properties preserved into extra
    expect(complexSan.advice.seedDataset?.rows[2]?.extra?.waitMs).toBe(4500);
    expect(complexSan.advice.seedDataset?.rows[2]?.extra?.status).toBe("UNCONSUMED");

    const gate = await validateCandidateForExecution(complexSan.candidateIr!, complexSan.advice.seedDataset);
    expect(gate.ok).toBe(true);

    // Continuous latencyMs/waitMs ranked ABOVE binary 0/1 flag isPrivate in bottom docks!
    const asOf = "2026-12-25T18:55:00.000Z";
    const sd = complexSan.advice.seedDataset!;
    const dsRecords: DatasetRecord[] = sd.rows.map((r, idx) => ({
      dataset: sd.dataset,
      sourceKey: `seed:${sd.dataset}:${r.entityKey}`,
      revision: 1,
      eventTime: new Date(Date.parse(asOf) - (sd.rows.length - idx) * 5000).toISOString(),
      availableAt: asOf,
      entityKey: r.entityKey,
      metric: sd.metric,
      value: r.value,
      unit: sd.unit,
      payload: { ...(r.extra ?? {}), entityKey: r.entityKey, [sd.metric]: r.value, label: r.label ?? r.entityKey },
      contentHash: hashCanonical({ ek: r.entityKey, v: r.value }),
      uid: sourceRecordUid(sd.dataset, `seed:${sd.dataset}:${r.entityKey}`, 1),
    }));
    const prof = await profileFlowExecution({
      ir: complexSan.candidateIr!,
      datasets: { [sd.dataset]: dsRecords },
      asOf,
      allowLiveFetch: false,
    });
    const bp = compileCockpitBlueprint({ ir: complexSan.candidateIr!, profile: prof.profile });
    const sparkSlot = bp.dockSlots.find((s) => s.kind === "SPARK_BAND_SERIES")!;
    if (sparkSlot.bindings.series?.kind === "series_col") {
      expect(sparkSlot.bindings.series.yField).not.toBe("isPrivate");
    }
  });

  it("preserves binary 0/1 flags and discrete filter predicates across live SSE ticks 1..4 while continuously evolving latency/wait metrics", async () => {
    clearCockpitLiveSessions();
    const ir = Automation.FlowIR.parse({
      schemaVersion: 1,
      nodes: [
        {
          id: "srcReq",
          kind: "source_table",
          title: "多设备接入源",
          config: {
            dataset: "cache_gate_stream",
            lookbackSec: 3600,
            fields: [
              { id: "entityKey", type: "text", nullable: false, role: "entity_id" },
              { id: "eventTime", type: "timestamp", nullable: false, role: "event_time" },
              { id: "isPrivate", type: "int", nullable: false },
              { id: "isOrder", type: "int", nullable: false },
              { id: "turnIndex", type: "int", nullable: false },
              { id: "cacheLatencyMs", type: "float", nullable: false, role: "metric", unit: "ms" },
              { id: "waitMs", type: "float", nullable: false, role: "metric", unit: "ms" },
            ],
          },
          inspect: "waitMs",
        },
        {
          id: "securityGate",
          kind: "filter",
          title: "安全闸门",
          config: {
            where: {
              fn: "and",
              args: [
                { fn: "eq", args: [{ col: "isPrivate" }, { lit: 0 }] },
                {
                  fn: "and",
                  args: [
                    { fn: "eq", args: [{ col: "isOrder" }, { lit: 0 }] },
                    { fn: "lt", args: [{ col: "turnIndex" }, { lit: 2 }] },
                  ],
                },
              ],
            },
          },
          inspect: "waitMs",
        },
        {
          id: "waitRule",
          kind: "rule_eval",
          title: "排队提权规则",
          config: {
            ruleId: "waitP0",
            entity: ["entityKey"],
            time: "eventTime",
            score: { col: "waitMs" },
            direction: "high",
            threshold: 4000,
            recover: 2000,
            nearMargin: 500,
            policy: {
              m: 1,
              n: 1,
              recoverCount: 1,
              cooldownSec: 300,
              flapWindowSec: 1800,
              maxTransitions: 6,
            },
          },
          inspect: "score",
        },
        { id: "opsSink", kind: "alert_sink", title: "站内告警", config: { channel: "inbox" } },
      ],
      edges: [
        { id: "e1", from: "srcReq", to: "securityGate", port: "out" },
        { id: "e2", from: "securityGate", to: "waitRule", port: "out" },
        { id: "e3", from: "waitRule", to: "opsSink", port: "out" },
      ],
      triggers: [{ kind: "manual" }],
      taps: [],
      suppressedSentinels: [],
    });

    const asOf = "2026-12-25T19:12:00.000Z";
    const rows = [
      { ek: "REQ-HIT-1", isPrivate: 0, isOrder: 0, turnIndex: 1, cacheLatencyMs: 30, waitMs: 12 },
      { ek: "REQ-P0-2", isPrivate: 0, isOrder: 0, turnIndex: 1, cacheLatencyMs: 4200, waitMs: 4400 },
      { ek: "REQ-MID-3", isPrivate: 0, isOrder: 0, turnIndex: 1, cacheLatencyMs: 920, waitMs: 1100 },
      { ek: "REQ-PRIV-4", isPrivate: 1, isOrder: 1, turnIndex: 3, cacheLatencyMs: 380, waitMs: 150 },
    ];
    const datasets: Record<string, DatasetRecord[]> = {
      cache_gate_stream: rows.map((r, idx) => ({
        dataset: "cache_gate_stream",
        sourceKey: `seed:cache_gate_stream:${r.ek}`,
        revision: 1,
        eventTime: new Date(Date.parse(asOf) - (rows.length - idx) * 5000).toISOString(),
        availableAt: asOf,
        entityKey: r.ek,
        metric: "waitMs",
        value: r.waitMs,
        unit: "ms",
        payload: { ...r, entityKey: r.ek },
        contentHash: hashCanonical(r),
        uid: sourceRecordUid("cache_gate_stream", `seed:cache_gate_stream:${r.ek}`, 1),
      })),
    };

    const session = await createCockpitLiveSession({
      accountId: "acct-test",
      dossierId: "dossier-filter-jitter",
      title: "多设备缓存安全闸门流",
      ir,
      flowDigest: hashCanonical(ir),
      datasets,
      asOf,
    });

    const waitSnapshots: number[] = [];
    const latSnapshots: number[] = [];
    for (let tick = 1; tick <= 4; tick += 1) {
      const res = await advanceCockpitLiveTick(session);
      expect(res.frame.tickSeq).toBe(tick);
      // Filter MUST keep passing all 3 non-private rows across every tick (never 0!)
      expect(res.frame.nodeFrames.securityGate?.outRows).toBe(3);
      expect(res.frame.entities.length).toBe(3);
      const p0 = res.frame.entities.find((e) => e.entityKey === "REQ-P0-2");
      expect(p0).toBeDefined();
      expect(typeof p0!.score).toBe("number");
      waitSnapshots.push(p0!.score!);
      const rawRow = session.datasets.cache_gate_stream!.find((r) => r.entityKey === "REQ-P0-2")!;
      expect(rawRow.payload.isPrivate).toBe(0);
      expect(rawRow.payload.isOrder).toBe(0);
      expect(rawRow.payload.turnIndex).toBe(1);
      latSnapshots.push(Number(rawRow.payload.cacheLatencyMs));
    }
    // Continuous metrics visibly evolve across ticks while remaining non-negative!
    expect(new Set(waitSnapshots).size).toBeGreaterThanOrEqual(3);
    expect(new Set(latSnapshots).size).toBeGreaterThanOrEqual(3);
    expect(waitSnapshots.every((v) => v >= 0)).toBe(true);
    expect(latSnapshots.every((v) => v >= 0)).toBe(true);
  });

  it("compiles 34-node cache-audit-mesh (30 backbone + 4 taps) into 6 semantic subsystems S01..S06, isolates private orders, streams live ticks, and auto-partitions all >=6-node flows", async () => {
    clearCockpitLiveSessions();
    const ir = CACHE_AUDIT_MESH_TEMPLATE.ir;
    expect(ir.nodes.length).toBe(30);
    expect(ir.taps.length).toBe(4);
    expect(ir.nodes.length + ir.taps.length).toBe(34);
    expect(() => compileForExecution(ir)).not.toThrow();
    expect((await validateCandidateForExecution(ir)).ok).toBe(true);

    const profiled = await profileFlowExecution({
      ir,
      asOf: "2026-12-26T02:10:00.000Z",
      allowLiveFetch: false,
    });
    const bp = compileCockpitBlueprint({
      ir,
      profile: profiled.profile,
      options: { title: CACHE_AUDIT_MESH_TEMPLATE.title },
    });
    expect(bp.theme.archetype).toBe("wandering");
    expect(bp.theme.polarity).toBe("dark");
    expect(bp.theme.density).toBe("war_room");
    expect(bp.centerpiece.kind).toBe("MULTI_AXIS_TELEMETRY_SCOPE");
    expect(validateBlueprintClosed(bp, profiled.profile, ir).ok).toBe(true);

    // Exact 6 semantic subsystems S01..S06 covering all 30 backbone nodes + 4 taps
    expect(bp.subsystems?.length).toBe(6);
    expect(bp.subsystems!.map((s) => s.id)).toEqual([
      "sub-ingress",
      "sub-cache",
      "sub-queue",
      "sub-vllm",
      "sub-inspect",
      "sub-govern",
    ]);
    expect(bp.subsystems!.map((s) => s.code)).toEqual(["S01", "S02", "S03", "S04", "S05", "S06"]);
    expect(bp.subsystems!.reduce((sum, s) => sum + s.nodeIds.length, 0)).toBe(30);
    expect(bp.subsystems!.reduce((sum, s) => sum + (s.tapIds?.length ?? 0), 0)).toBe(4);

    // Project frame: 9 active public entities + 1 private order isolated in tapPrivateAudit
    const frame = projectCockpitFrame({
      ir,
      profile: profiled.profile,
      blueprint: bp,
      engineResult: profiled.engineResult,
      asOf: profiled.asOf,
      runId: profiled.runId,
    });
    expect(frame.tickerBadge).toBe("MESH LIVE");
    expect(frame.entities.length).toBe(9);
    expect(frame.entities.some((e) => e.status === "critical")).toBe(true);
    expect(frame.entities.some((e) => e.status === "ok")).toBe(true);
    expect(frame.nodeFrames["tap:tapPrivateAudit"]?.internals.summary).toBe("私有审计隔离库");
    expect(frame.nodeFrames["tap:tapPrivateAudit"]?.outRows).toBe(1);
    expect(frame.nodeFrames["tap:tapIntakeRaw"]?.internals.summary).toBe("未消费流水冷存");
    expect(frame.nodeFrames["tap:tapColdBucket"]?.internals.summary).toBe("7天低频观察桶");
    expect(frame.nodeFrames["tap:tapProposalSnap"]?.internals.summary).toBe("建议单归档快照");

    // Live SSE ticks keep all 9 public entities alive while continuously evolving waitMs
    const session = await createCockpitLiveSession({
      accountId: "acct-mesh",
      dossierId: "dossier-mesh-34",
      title: CACHE_AUDIT_MESH_TEMPLATE.title,
      ir,
      flowDigest: hashCanonical(ir),
      datasets: {},
      asOf: "2026-12-26T02:10:00.000Z",
    });
    const peakScores: number[] = [];
    for (let tick = 1; tick <= 3; tick += 1) {
      const res = await advanceCockpitLiveTick(session);
      expect(res.frame.entities.length).toBe(9);
      const top = res.frame.entities.find((e) => e.entityKey === "REQ-A-DINING");
      expect(top?.score).toBeTypeOf("number");
      peakScores.push(top!.score!);
    }
    expect(new Set(peakScores).size).toBeGreaterThanOrEqual(2);

    // Generic subsystem auto-partitioning for other >= 6-node templates
    for (const tmplIr of [
      BETTAFISH_RADAR_TEMPLATE.ir,
      MODEL_EVAL_ARENA_TEMPLATE.ir,
      AVIATION_TEMPLATE_IR,
      OPENSKY_TEMPLATE.ir,
      AI_PULSE_TEMPLATE.ir,
    ]) {
      const p = await profileFlowExecution({
        ir: tmplIr,
        asOf: "2026-12-26T02:10:00.000Z",
        allowLiveFetch: false,
      });
      const b = compileCockpitBlueprint({ ir: tmplIr, profile: p.profile });
      expect(b.subsystems?.length).toBeGreaterThanOrEqual(3);
      expect(b.subsystems!.length).toBeLessThanOrEqual(6);
      const totalAssigned = b.subsystems!.reduce((sum, s) => sum + s.nodeIds.length, 0);
      expect(totalAssigned).toBe(tmplIr.nodes.length);
      expect(validateBlueprintClosed(b, p.profile, tmplIr).ok).toBe(true);
    }
  });
});
