import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { Automation, AutomationCockpit } from "@reinlab/contracts";
import { AVIATION_TEMPLATE_IR } from "../src/automation/templates/aviation-pack";
import { AI_PULSE_TEMPLATE, OPENSKY_TEMPLATE } from "../src/automation/templates/public-templates";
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
          return { rows: [], rowCount: 0 };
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
      `/v1/automation/flows/${dossierId}/cockpit/frame?entityKey=4b1801`,
    );
    expect(frameRes.status).toBe(200);
    const frameBody = await frameRes.json();
    expect(frameBody.blueprint.theme.archetype).toBe("atc");
    expect(frameBody.blueprint.centerpiece.kind).toBe("POLAR_RADAR");
    expect(frameBody.frame.entities.length).toBeGreaterThanOrEqual(5);
    expect(frameBody.frame.centerpieceData.data.lockedId).toBe("4b1801");
    expect(frameBody.ir.nodes.length).toBe(OPENSKY_TEMPLATE.ir.nodes.length);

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
});
