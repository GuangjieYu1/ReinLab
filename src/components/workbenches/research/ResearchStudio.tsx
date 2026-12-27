import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Research } from "../../../../packages/contracts/src/index";
import type { BenchProps } from "../WorkbenchStudio";
import BenchFrame from "../BenchFrame";
import { CODES } from "../benches";
import { navigate } from "../../../nav";
import type { ResearchCaseClient } from "../../../data/research-case-live";
import type { SwarmAdapter } from "./swarm/swarmTypes";
import type { ReadAdapter } from "./read/readTypes";
import ReadMode from "./read/ReadMode";
import ResearchBench from "./ResearchBench";
import SwarmMode from "./swarm/SwarmMode";
import MasterDeliverableView from "./MasterDeliverableView";
import CaseVaultView from "./CaseVaultView";
import AutoLabView from "./AutoLabView";
import { upstreamBenchHref } from "./ResearchCaseSidebar";
import "./research-case.css";

// 研究台工作面：
// - live 模式（研究案卷工作台，55-redesign + 55a §6）：默认「定稿」/「群研」/「证据库」/「自研」四面壳；
//   「精读」退役归课程台（仅保留 ?mode=read 深链兼容和非 live 示例演示）。
// - SwarmMode.tsx 零改动，外层仅在存在多轮群研时加一条轻切换栏。

type MockMode = "read" | "swarm" | "auto";
type CaseFace = "master" | "swarm" | "vault" | "lab" | "read";

const MOCK_MODES: { id: MockMode; label: string; en: string }[] = [
  { id: "read", label: "精读", en: "READ" },
  { id: "swarm", label: "群研", en: "SWARM" },
  { id: "auto", label: "自研", en: "AUTO" },
];
const MOCK_DEFAULT: MockMode[] = ["read", "swarm", "auto", "auto"];
const LATER: Record<MockMode, string> = { read: "", swarm: "第三期", auto: "第一期末" };

const CASE_TABS: { id: Exclude<CaseFace, "read">; label: string; en: string }[] = [
  { id: "master", label: "定稿", en: "MASTER" },
  { id: "swarm", label: "群研", en: "SWARM" },
  { id: "vault", label: "证据库", en: "VAULT" },
  { id: "lab", label: "自研", en: "LAB" },
];

const RUN_STATE_ZH: Record<string, string> = {
  clarifying: "澄清中",
  awaiting_confirm: "待确认",
  running: "运行中",
  waiting_user: "等你回答",
  paused: "已暂停",
  near_limit: "近上限",
  finishing: "收尾中",
  awaiting_review: "待复核",
  done: "已完成",
  partial: "部分完成",
  unresolved: "未解决",
  cancelled: "已取消",
  failed: "失败",
};

export type LiveResearchProps = BenchProps & {
  available?: MockMode[];
  adapter?: ReadAdapter;
  swarmAdapter?: SwarmAdapter;
  caseClient?: ResearchCaseClient;
  createSwarmAdapter?: (dossierId: string, selectedRunId?: string | null) => SwarmAdapter;
};

export default function ResearchStudio(props: LiveResearchProps) {
  if (props.caseClient && props.dossier?.id) {
    return <LiveResearchCaseStudio {...props} dossierId={props.dossier.id} caseClient={props.caseClient} />;
  }
  return <MockResearchStudio {...props} />;
}

function MockResearchStudio(props: LiveResearchProps) {
  const available =
    props.available ??
    (new URLSearchParams(location.search).get("modes")?.split(",") as MockMode[] | undefined);
  const ok = (m: MockMode) => !available || available.includes(m);
  const [mode, setMode] = useState<MockMode>(() => {
    const d = MOCK_DEFAULT[props.file] ?? "read";
    return ok(d) ? d : "read";
  });
  const [inbox, setInbox] = useState<Record<MockMode, string[]>>({ read: [], swarm: [], auto: [] });
  const switcher = (
    <div className="rs-modes" role="group" aria-label="研究模式">
      <span className="rh-micro">MODE</span>
      {MOCK_MODES.map((m) =>
        ok(m.id) ? (
          <button key={m.id} aria-pressed={m.id === mode} onClick={() => setMode(m.id)}>
            <b>{m.en}</b>
            {m.label}
            {inbox[m.id].length ? <em>{inbox[m.id].length}</em> : null}
          </button>
        ) : (
          <button
            key={m.id}
            aria-pressed={false}
            aria-disabled="true"
            data-later
            title={`真实模式下${m.label}将在${LATER[m.id]}接入`}
            onClick={(e) => e.preventDefault()}
          >
            <b>{m.en}</b>
            {m.label}
            <small>{LATER[m.id]}</small>
          </button>
        ),
      )}
    </div>
  );
  const dispatch = (to: "swarm" | "auto", text: string) => {
    setInbox((b) => ({ ...b, [to]: [...b[to], text] }));
    if (ok(to)) setMode(to);
  };
  if (mode === "read") return <ReadMode key="read" {...props} modeSwitch={switcher} onDispatch={dispatch} />;
  if (mode === "auto")
    return <ResearchBench key="auto" {...props} modeSwitch={switcher} inbox={inbox.auto[inbox.auto.length - 1] ?? null} />;
  return (
    <SwarmMode
      key="swarm"
      {...props}
      modeSwitch={switcher}
      question={inbox.swarm[inbox.swarm.length - 1] ?? null}
      onDispatch={dispatch}
    />
  );
}

function LiveResearchCaseStudio({
  dossierId,
  caseClient,
  createSwarmAdapter,
  onSwitchDossier,
  ...props
}: LiveResearchProps & { dossierId: string; caseClient: ResearchCaseClient }) {
  const initialFace = (): CaseFace => {
    const q = new URLSearchParams(window.location.search).get("mode");
    if (q === "read") return "read";
    if (q === "swarm" || q === "vault" || q === "lab") return q;
    // 兼容 resume，但绝不恢复已退役的 READ 顶栏
    const rf = props.resume?.face;
    if (rf === "swarm" || rf === "vault" || rf === "lab") return rf;
    return "master";
  };

  const [face, setFace] = useState<CaseFace>(initialFace);
  const [detail, setDetail] = useState<Research.Detail | null>(null);
  const [detailErr, setDetailErr] = useState<string | null>(null);
  const [selectedRun, setSelectedRun] = useState<{ runId: string; dossierId: string } | null>(null);
  const [jumpTarget, setJumpTarget] = useState<{ version: number; domId: string } | null>(null);
  const [vaultFocusKey, setVaultFocusKey] = useState<string | null>(null);
  const [incomingSeeds, setIncomingSeeds] = useState<Research.Seed[]>([]);
  const [swarmQuestion, setSwarmQuestion] = useState<string | null>(null);
  const redirectedRef = useRef(false);

  const loadDetail = useCallback(async () => {
    const gen = caseClient.generation();
    try {
      const next = await caseClient.getCase(dossierId);
      if (gen !== caseClient.generation()) return;
      setDetail(next);
      setDetailErr(null);
      // 若打开的是旧别名档案，只跳一次到规范根案卷
      if (next.dossier.id !== dossierId && !redirectedRef.current && onSwitchDossier) {
        redirectedRef.current = true;
        onSwitchDossier(next.dossier.id);
        return;
      }
      // 默认选中最新一轮群研
      setSelectedRun((cur) => {
        if (cur && next.runs.some((r) => r.id === cur.runId)) return cur;
        const first = next.runs[0];
        return first ? { runId: first.id, dossierId: first.dossierId } : null;
      });
    } catch (e) {
      if (gen !== caseClient.generation()) return;
      setDetailErr(e instanceof Error ? e.message : "案卷读取失败，请稍后重试。");
    }
  }, [caseClient, dossierId, onSwitchDossier]);

  // 切案卷重置状态
  useEffect(() => {
    redirectedRef.current = false;
    setDetail(null);
    setDetailErr(null);
    setSelectedRun(null);
    setJumpTarget(null);
    setVaultFocusKey(null);
    setIncomingSeeds([]);
    void loadDetail();
  }, [dossierId, loadDetail]);

  // 后台编译中或有进行中群研时每 2s 轮询 Detail 直到 appliedSeq 追平
  const isCompiling = Boolean(detail && detail.compileSeq !== detail.appliedSeq);
  const hasActiveSwarm = Boolean(
    detail?.runs.some(
      (r) => !["done", "partial", "unresolved", "cancelled", "failed"].includes(r.state),
    ),
  );
  useEffect(() => {
    if (!isCompiling && !hasActiveSwarm) return;
    const id = window.setInterval(() => {
      void loadDetail();
    }, 2000);
    return () => window.clearInterval(id);
  }, [isCompiling, hasActiveSwarm, loadDetail]);

  // 切回定稿时顺手刷新一次，确保看到最新融合版
  const switchFace = useCallback(
    (next: CaseFace) => {
      setFace(next);
      if (next !== "read") {
        props.onPosition?.({ face: next });
      }
      if (next === "master") void loadDetail();
    },
    [loadDetail, props],
  );

  // 为当前选中的群研轮次构建 SwarmAdapter（SwarmMode.tsx 零改动）
  const activeRunTargetDossier = selectedRun?.dossierId ?? detail?.dossier.id ?? dossierId;
  const activeRunId = selectedRun?.runId ?? null;
  const swarmAdapter = useMemo(() => {
    if (createSwarmAdapter) return createSwarmAdapter(activeRunTargetDossier, activeRunId);
    return props.swarmAdapter;
  }, [createSwarmAdapter, activeRunTargetDossier, activeRunId, props.swarmAdapter]);

  const upstreamPill = detail?.upstream ? (
    <button
      type="button"
      className="rc-up-pill"
      disabled={!detail.upstream.available}
      title={
        detail.upstream.available
          ? `返回上游 ${CODES[detail.upstream.bench]} 项目：${detail.upstream.title}`
          : "上游项目已删除或不可访问"
      }
      onClick={() => {
        if (detail.upstream?.available) navigate(upstreamBenchHref(detail.upstream));
      }}
    >
      <em>{CODES[detail.upstream.bench]}</em>
      <span>{detail.upstream.title}</span>
      <i>↗</i>
    </button>
  ) : null;

  const modeSwitch = (
    <div className="rc-modes-wrap">
      {upstreamPill}
      <div className="rc-modes" role="group" aria-label="研究案卷工作面">
        {CASE_TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            data-tour-tab={`rsch-${t.id}`}
            aria-pressed={face === t.id}
            onClick={() => switchFace(t.id)}
          >
            <b>{t.en}</b>
            <span>{t.label}</span>
            {t.id === "master" && detail?.activeMasterVersion ? <em>v{detail.activeMasterVersion}</em> : null}
            {t.id === "swarm" && detail?.runs.length ? <em>{detail.runs.length}</em> : null}
          </button>
        ))}
      </div>
    </div>
  );

  // 兼容旧 ?mode=read 深链（仅当显式指定 URL 参数时才渲染，顶栏不露 READ）
  if (face === "read") {
    return (
      <div className="rc-shell">
        <div className="rc-shell-body">
          <ReadMode
            key={`read-${dossierId}`}
            {...props}
            modeSwitch={modeSwitch}
            onDispatch={(to, text) => {
              if (to === "swarm") {
                setSwarmQuestion(text);
                switchFace("swarm");
              } else {
                switchFace("lab");
              }
            }}
          />
        </div>
      </div>
    );
  }

  const frameFaces = CASE_TABS.map((t) => ({
    id: t.id,
    label: t.label,
    en: t.en,
    badge: t.id === "swarm" && detail?.runs.length ? detail.runs.length : undefined,
  }));

  // Tab 2：群研（主导航始终固定在顶栏左侧「01 定稿 / 02 群研 / 03 证据库 / 04 自研」，群研内部四视图放到右侧）
  if (face === "swarm") {
    const runs = detail?.runs ?? [];
    const swarmKey = `${activeRunTargetDossier}:${activeRunId ?? "latest"}`;
    const isAliasHistorical = Boolean(selectedRun && detail && selectedRun.dossierId !== detail.dossier.id);
    return (
      <div className="rc-shell">
        {runs.length > 1 && (
          <div className="rc-run-strip" role="navigation" aria-label="本案卷群研轮次切换">
            <span className="rh-micro">RUNS · {runs.length}</span>
            <div className="rc-run-pills">
              {runs.map((r, idx) => {
                const isSel = r.id === activeRunId;
                return (
                  <button
                    key={r.id}
                    type="button"
                    className="rc-run-pill"
                    data-tour-action="rsch-run-pill"
                    aria-current={isSel || undefined}
                    onClick={() => setSelectedRun({ runId: r.id, dossierId: r.dossierId })}
                    title={r.question}
                  >
                    <span>#{runs.length - idx}</span>
                    <span>{r.mode ?? "swarm"}</span>
                    <em>{RUN_STATE_ZH[r.state] ?? r.state}</em>
                  </button>
                );
              })}
            </div>
            {isAliasHistorical && <small className="rc-muted">合并自历史委托档案（只读回溯）</small>}
          </div>
        )}
        <div className="rc-shell-body">
          <SwarmMode
            key={swarmKey}
            file={props.file}
            reduced={props.reduced}
            chrome={props.chrome}
            modeSwitch={modeSwitch}
            primaryNav={{
              faces: frameFaces,
              active: "swarm",
              onSelect: (id) => switchFace(id as CaseFace),
              extraTools: upstreamPill,
            }}
            question={swarmQuestion}
            swarmAdapter={swarmAdapter}
            onDispatch={() => switchFace("lab")}
          />
        </div>
      </div>
    );
  }

  // Tab 1（定稿）/ Tab 3（证据库）/ Tab 4（自研）共用莱茵生命 BenchFrame 外壳（零多余顶部行）
  const sectionNo = face === "master" ? "001" : face === "vault" ? "003" : "004";

  const statusText = detail
    ? `${detail.caseKind === "delegation_aggregate" ? "跨台关联案卷" : "独立研究案卷"} · ${
        detail.activeMasterVersion ? `定稿 v${detail.activeMasterVersion}` : "待出稿"
      }${isCompiling ? " · 后台整编中" : ""}`
    : "正在读取研究案卷…";

  return (
    <div className="rc-shell">
      <div className="rc-shell-body">
        <BenchFrame
          code="RSCH"
          section={sectionNo}
          file={props.file}
          reduced={props.reduced}
          chrome={props.chrome}
          face={face}
          onFace={(id) => switchFace(id as CaseFace)}
          faces={frameFaces}
          tools={upstreamPill}
          strip={
            !upstreamPill && detail?.activeMasterVersion ? (
              <>
                MASTER V{detail.activeMasterVersion}
                {isCompiling ? (
                  <>
                    {" "}
                    <i>·</i> COMPILING
                  </>
                ) : null}
              </>
            ) : undefined
          }
          shutterPolicy={() => false}
          status={
            <>
              <span>
                <i className="en-sq" />
                {statusText}
              </span>
              {detail && <span>群研 {detail.runs.length} 轮</span>}
            </>
          }
        >
          {detailErr && !detail ? (
            <div className="rc-empty-state">
              <p className="rc-err">{detailErr}</p>
              <button type="button" className="rh-btn" onClick={() => void loadDetail()}>
                重试
              </button>
            </div>
          ) : !detail ? (
            <div className="rc-empty-state">
              <p>正在打开研究案卷……</p>
            </div>
          ) : face === "master" ? (
            <MasterDeliverableView
              dossierId={detail.dossier.id}
              detail={detail}
              client={caseClient}
              jumpTarget={jumpTarget}
              onJumpConsumed={() => setJumpTarget(null)}
              onDetailRefresh={loadDetail}
              onInterviewChange={(next) => setDetail((cur) => (cur ? { ...cur, interview: next } : cur))}
              onLaunchedRun={(started) => {
                setSelectedRun({ runId: started.runId, dossierId: started.dossierId });
                void loadDetail();
                switchFace("swarm");
              }}
              onOpenVaultKey={(key) => {
                setVaultFocusKey(key);
                switchFace("vault");
              }}
            />
          ) : face === "vault" ? (
            <CaseVaultView
              dossierId={detail.dossier.id}
              client={caseClient}
              activeMasterVersion={detail.activeMasterVersion}
              focusKey={vaultFocusKey}
              onClearFocusKey={() => setVaultFocusKey(null)}
              onJumpToMaster={(version, domId) => {
                setJumpTarget({ version, domId });
                switchFace("master");
              }}
              onSendSeedsToLab={(seeds) => {
                setIncomingSeeds(seeds);
                switchFace("lab");
              }}
            />
          ) : (
            <AutoLabView
              dossierId={detail.dossier.id}
              client={caseClient}
              incomingSeeds={incomingSeeds}
              onClearIncomingSeeds={() => setIncomingSeeds([])}
              onFusedToMaster={loadDetail}
            />
          )}
        </BenchFrame>
      </div>
    </div>
  );
}
