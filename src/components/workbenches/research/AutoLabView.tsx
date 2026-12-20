// 研究台 Tab 4：自研实验台（Sandboxed Auto-Research Lab，55a §5 & §6）。
// 真实无网 Docker 容器迭代实验：配置目标/指标/方向/评分脚本/初始代码/导入证据种子与 autoFuseMaster 开关；
// 运行中每 2s 增量拉取 iterations(?after=N)，渲染真实指标 SVG 曲线（常量域上下扩 1、null 断线、最佳阶梯）、
// 按 parentIteration 分组的迭代树、unified diff 视图、stdout/stderr、取消按钮与一键融合进定稿按钮。
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Research } from "../../../../packages/contracts/src/index";
import type { ResearchCaseClient } from "../../../data/research-case-live";

const STATE_ZH: Record<Research.Lab["state"], string> = {
  queued: "排队中",
  running: "运行中",
  cancelling: "正在停止",
  completed: "已完成",
  cancelled: "已取消",
  failed: "已失败",
};

const DECISION_ZH: Record<Research.Iteration["decision"], string> = {
  baseline: "基线",
  kept: "保留最优",
  reverted: "回退",
  error: "执行出错",
};

const MAE_DEMO_EVAL = `import runpy
from pathlib import Path
predict = runpy.run_path(str(Path(__file__).parent / "src/model.py"))["predict"]
pairs = [(1, 2), (3, 6), (5, 10)]
print("METRIC=" + str(sum(abs(predict(x) - y) for x, y in pairs) / len(pairs)))
`;

const MAE_DEMO_MODEL = `def predict(x):
    return x
`;

function isActiveLab(state?: Research.Lab["state"] | null): boolean {
  return state === "queued" || state === "running" || state === "cancelling";
}

export default function AutoLabView({
  dossierId,
  client,
  incomingSeeds,
  onClearIncomingSeeds,
  onFusedToMaster,
}: {
  dossierId: string;
  client: ResearchCaseClient;
  incomingSeeds: Research.Seed[];
  onClearIncomingSeeds: () => void;
  onFusedToMaster: () => Promise<void>;
}) {
  const [runs, setRuns] = useState<Research.Lab[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeLab, setActiveLab] = useState<Research.Lab | null>(null);
  const [iterations, setIterations] = useState<Research.Iteration[]>([]);
  const [selectedIter, setSelectedIter] = useState<number | null>(null);
  const [showNewForm, setShowNewForm] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 新建实验表单状态（默认预填可立即可跑的最小化 MAE 示例）
  const [goal, setGoal] = useState("优化 src/model.py 的 predict(x) 拟合线性样本，使 MAE 降到最低");
  const [metricName, setMetricName] = useState("mae");
  const [direction, setDirection] = useState<"min" | "max">("min");
  const [runtime, setRuntime] = useState<"python" | "node">("python");
  const [maxIterations, setMaxIterations] = useState(3);
  const [maxSeconds, setMaxSeconds] = useState(120);
  const [timeoutSeconds, setTimeoutSeconds] = useState(20);
  const [autoFuseMaster, setAutoFuseMaster] = useState(true);
  const [evalSource, setEvalSource] = useState(MAE_DEMO_EVAL);
  const [modelSource, setModelSource] = useState(MAE_DEMO_MODEL);
  const [seeds, setSeeds] = useState<Research.Seed[]>(incomingSeeds);

  useEffect(() => {
    if (incomingSeeds.length > 0) {
      setSeeds((prev) => {
        const map = new Map(prev.map((s) => [s.key, s]));
        for (const s of incomingSeeds) map.set(s.key, s);
        return [...map.values()];
      });
      setShowNewForm(true);
      onClearIncomingSeeds();
    }
  }, [incomingSeeds, onClearIncomingSeeds]);

  const loadRuns = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const res = await client.listLabRuns(dossierId, { limit: 30 });
      const items = res.items ?? [];
      setRuns(items);
      if (items.length > 0) {
        setSelectedId((cur) => (cur && items.some((x) => x.labRunId === cur) ? cur : items[0].labRunId));
      } else {
        setSelectedId(null);
        setActiveLab(null);
        setIterations([]);
        setShowNewForm(true);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : "实验列表读取失败。");
    } finally {
      setLoading(false);
    }
  }, [client, dossierId]);

  useEffect(() => {
    void loadRuns();
  }, [loadRuns]);

  // 选中某个 labRun 后全量加载它的状态与迭代
  useEffect(() => {
    if (!selectedId) return;
    let alive = true;
    setIterations([]);
    setSelectedIter(null);
    void (async () => {
      try {
        const [lab, itRes] = await Promise.all([
          client.getLabRun(dossierId, selectedId),
          client.listLabIterations(dossierId, selectedId, -1),
        ]);
        if (!alive) return;
        setActiveLab(lab);
        const list = itRes.items ?? [];
        setIterations(list);
        if (list.length > 0) setSelectedIter(list[list.length - 1].iteration);
      } catch (e) {
        if (alive) setErr(e instanceof Error ? e.message : "实验详情读取失败。");
      }
    })();
    return () => {
      alive = false;
    };
  }, [client, dossierId, selectedId]);

  // 运行中每 2 秒增量拉取 (?after=N) + 状态刷新，完成后若 autoFuseMaster 刷新定稿
  useEffect(() => {
    if (!selectedId || !isActiveLab(activeLab?.state)) return;
    let alive = true;
    const id = window.setInterval(() => {
      void (async () => {
        try {
          const after = iterations.length > 0 ? iterations[iterations.length - 1].iteration : -1;
          const [lab, itRes] = await Promise.all([
            client.getLabRun(dossierId, selectedId),
            client.listLabIterations(dossierId, selectedId, after),
          ]);
          if (!alive) return;
          setActiveLab(lab);
          setRuns((prev) => prev.map((r) => (r.labRunId === lab.labRunId ? lab : r)));
          const more = itRes.items ?? [];
          if (more.length > 0) {
            setIterations((prev) => {
              const seen = new Set(prev.map((x) => x.iteration));
              const merged = [...prev, ...more.filter((x) => !seen.has(x.iteration))].sort(
                (a, b) => a.iteration - b.iteration,
              );
              return merged;
            });
            setSelectedIter(more[more.length - 1].iteration);
          }
          if (!isActiveLab(lab.state) && lab.state === "completed" && lab.autoFuseMaster) {
            setNotice("实验已完成，已触发自动融合进「定稿」。");
            await onFusedToMaster();
          }
        } catch {
          /* ignore transient poll error */
        }
      })();
    }, 2000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [client, dossierId, selectedId, activeLab?.state, iterations, onFusedToMaster]);

  const submitNewLab = async () => {
    if (busy) return;
    setBusy(true);
    setErr(null);
    setNotice(null);
    const evalPath = runtime === "python" ? "eval.py" : "eval.mjs";
    const srcPath = runtime === "python" ? "src/model.py" : "src/model.mjs";
    const evalCommand: Research.LabInput["evalCommand"] =
      runtime === "python" ? ["python3", "-I", "-B", "eval.py"] : ["node", "eval.mjs"];
    try {
      const created = await client.createLabRun(dossierId, {
        goal: goal.trim(),
        metricName: metricName.trim(),
        direction,
        evalCommand,
        budgetCny: 0,
        maxIterations,
        maxSeconds,
        timeoutSeconds,
        seedRefs: seeds,
        autoFuseMaster,
        files: [
          { path: evalPath, content: evalSource },
          { path: srcPath, content: modelSource },
        ],
      });
      setRuns((prev) => [created, ...prev]);
      setSelectedId(created.labRunId);
      setActiveLab(created);
      setIterations([]);
      setShowNewForm(false);
      setNotice("已提交无网沙箱实验，正在运行第 0 轮基线评测…");
    } catch (e: any) {
      setErr(
        e?.code === "LAB_SANDBOX_UNAVAILABLE"
          ? `沙箱隔离环境不可用：${e?.message ?? "请检查 Docker / Colima 运行状态"}`
          : e?.code === "LAB_BUSY"
            ? "当前账号已有正在运行的实验，请等它结束或先停止。"
            : e instanceof Error
              ? e.message
              : "启动实验失败。",
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    if (!activeLab || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const updated = await client.cancelLabRun(dossierId, activeLab.labRunId);
      setActiveLab(updated);
      setRuns((prev) => prev.map((r) => (r.labRunId === updated.labRunId ? updated : r)));
    } catch (e) {
      setErr(e instanceof Error ? e.message : "停止实验失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleFuse = async () => {
    if (!activeLab || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await client.fuseLabRun(dossierId, activeLab.labRunId);
      setActiveLab((cur) => (cur ? { ...cur, fuseRequested: true } : cur));
      setNotice("已授权融合本次实验最佳结果，定稿将在后台自动更新。");
      await onFusedToMaster();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "融合定稿失败。");
    } finally {
      setBusy(false);
    }
  };

  const inspected = useMemo(
    () => iterations.find((it) => it.iteration === selectedIter) ?? iterations[iterations.length - 1] ?? null,
    [iterations, selectedIter],
  );

  // SVG 真实指标曲线计算（横轴 iteration，纵轴 metric；常量域上下各扩 1；null 断线；最佳阶梯按 direction）
  const chart = useMemo(() => {
    const W = 560;
    const H = 180;
    const padL = 48;
    const padR = 20;
    const padT = 16;
    const padB = 26;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;
    const validMetrics = iterations.map((i) => i.metric).filter((m): m is number => typeof m === "number" && Number.isFinite(m));
    let yMin = validMetrics.length ? Math.min(...validMetrics) : 0;
    let yMax = validMetrics.length ? Math.max(...validMetrics) : 1;
    if (yMin === yMax) {
      yMin -= 1;
      yMax += 1;
    } else {
      const pad = (yMax - yMin) * 0.1;
      yMin -= pad;
      yMax += pad;
    }
    const maxX = Math.max(1, iterations.length > 0 ? iterations[iterations.length - 1].iteration : 1);
    const xOf = (iter: number) => padL + (iter / maxX) * innerW;
    const yOf = (val: number) => padT + ((yMax - val) / (yMax - yMin)) * innerH;

    // 实测折线段（遇到 null 断线）
    const linePaths: string[] = [];
    let curPath = "";
    for (const it of iterations) {
      if (typeof it.metric === "number" && Number.isFinite(it.metric)) {
        const cmd = curPath ? "L" : "M";
        curPath += `${cmd}${xOf(it.iteration).toFixed(1)},${yOf(it.metric).toFixed(1)} `;
      } else if (curPath) {
        linePaths.push(curPath.trim());
        curPath = "";
      }
    }
    if (curPath) linePaths.push(curPath.trim());

    // 最佳阶梯线（按 activeLab.direction）
    const dir = activeLab?.direction ?? direction;
    let bestSoFar: number | null = null;
    const stepPts: string[] = [];
    for (const it of iterations) {
      if (typeof it.metric === "number" && Number.isFinite(it.metric)) {
        const better =
          bestSoFar === null ||
          (dir === "min" ? it.metric < bestSoFar : it.metric > bestSoFar);
        if (better) {
          if (bestSoFar !== null) {
            stepPts.push(`L${xOf(it.iteration).toFixed(1)},${yOf(bestSoFar).toFixed(1)}`);
          }
          bestSoFar = it.metric;
          stepPts.push(`${stepPts.length ? "L" : "M"}${xOf(it.iteration).toFixed(1)},${yOf(bestSoFar).toFixed(1)}`);
        } else if (bestSoFar !== null) {
          stepPts.push(`L${xOf(it.iteration).toFixed(1)},${yOf(bestSoFar).toFixed(1)}`);
        }
      }
    }

    const ticks = [yMax, (yMax + yMin) / 2, yMin].map((v) => ({
      v,
      y: yOf(v),
      label: Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(2),
    }));

    return { W, H, padL, padR, padT, padB, xOf, yOf, linePaths, stepPath: stepPts.join(" "), ticks };
  }, [iterations, activeLab?.direction, direction]);

  return (
    <div className="rc-lab">
      <header className="rc-lab-bar">
        <div className="rc-lab-bar-left">
          <span className="rh-micro">SANDBOXED AUTO-LAB · ZERO-NETWORK CONTAINER</span>
          {runs.length > 0 && (
            <select
              className="rc-ver-select"
              aria-label="选择实验记录"
              value={selectedId ?? ""}
              onChange={(e) => {
                setSelectedId(e.target.value);
                setShowNewForm(false);
              }}
            >
              {runs.map((r) => (
                <option key={r.labRunId} value={r.labRunId}>
                  {r.labRunId.slice(0, 8)} · {STATE_ZH[r.state]} · {r.metricName}
                  {r.bestMetric !== null ? ` = ${r.bestMetric}` : ""}
                </option>
              ))}
            </select>
          )}
        </div>
        <div className="rc-lab-bar-right">
          {activeLab && isActiveLab(activeLab.state) && (
            <button type="button" className="rh-btn dm-danger" disabled={busy} onClick={() => void handleCancel()}>
              停止实验
            </button>
          )}
          {activeLab && activeLab.state === "completed" && !activeLab.autoFuseMaster && !activeLab.fuseRequested && (
            <button type="button" className="rh-btn is-solid" disabled={busy} onClick={() => void handleFuse()}>
              融合进定稿 →
            </button>
          )}
          {activeLab && (activeLab.autoFuseMaster || activeLab.fuseRequested) && activeLab.state === "completed" && (
            <span className="rc-fused-pill">✓ 已授权融合定稿</span>
          )}
          <button
            type="button"
            className={`rh-btn${showNewForm ? " is-solid" : ""}`}
            onClick={() => setShowNewForm((v) => !v)}
          >
            {showNewForm ? "返回实验监控" : "＋ 新建沙箱实验"}
          </button>
        </div>
      </header>

      {err && (
        <p className="rc-err" role="alert">
          {err}
        </p>
      )}
      {notice && (
        <div className="rc-notice" role="status">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)}>
            关闭
          </button>
        </div>
      )}

      {showNewForm ? (
        <div className="rc-lab-form-wrap">
          <form
            className="rc-lab-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submitNewLab();
            }}
          >
            <div className="rc-lab-form-head">
              <div>
                <h3>配置无网沙箱自研实验</h3>
                <p>
                  第 0 轮运行原始基线；随后每轮由本机 Magpie（零费用）基于上一轮指标与代码提出假设并只修改 <code>src/</code>，在 <code>--network=none</code> 只读容器内实测。
                </p>
              </div>
              <button
                type="button"
                className="rh-btn"
                onClick={() => {
                  setGoal("优化 src/model.py 的 predict(x) 拟合线性样本，使 MAE 降到最低");
                  setMetricName("mae");
                  setDirection("min");
                  setRuntime("python");
                  setMaxIterations(3);
                  setEvalSource(MAE_DEMO_EVAL);
                  setModelSource(MAE_DEMO_MODEL);
                }}
              >
                填入 MAE 示范模板
              </button>
            </div>

            <div className="rc-lab-grid">
              <label className="is-wide">
                <span>实验目标（Goal）</span>
                <input value={goal} onChange={(e) => setGoal(e.target.value)} required />
              </label>
              <label>
                <span>指标名称（ASCII）</span>
                <input value={metricName} onChange={(e) => setMetricName(e.target.value)} required />
              </label>
              <label>
                <span>优化方向</span>
                <select value={direction} onChange={(e) => setDirection(e.target.value as "min" | "max")}>
                  <option value="min">min · 越小越好</option>
                  <option value="max">max · 越大越好</option>
                </select>
              </label>
              <label>
                <span>运行环境</span>
                <select value={runtime} onChange={(e) => setRuntime(e.target.value as "python" | "node")}>
                  <option value="python">Python 3 (eval.py)</option>
                  <option value="node">Node.js (eval.mjs)</option>
                </select>
              </label>
              <label>
                <span>最大尝试轮数（不含基线）</span>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={maxIterations}
                  onChange={(e) => setMaxIterations(Number(e.target.value) || 1)}
                />
              </label>
              <label>
                <span>总时限（秒）</span>
                <input
                  type="number"
                  min={30}
                  max={1800}
                  value={maxSeconds}
                  onChange={(e) => setMaxSeconds(Number(e.target.value) || 120)}
                />
              </label>
              <label>
                <span>单轮超时（秒）</span>
                <input
                  type="number"
                  min={5}
                  max={120}
                  value={timeoutSeconds}
                  onChange={(e) => setTimeoutSeconds(Math.min(120, Math.max(1, Number(e.target.value) || 20)))}
                />
              </label>
            </div>

            <div className="rc-lab-seeds">
              <span className="rh-micro">从本案证据库导入的实验种子（{seeds.length}）</span>
              {seeds.length === 0 ? (
                <small className="rc-muted">可在「证据库」勾选已核实结论/资产送入作为实验背景种子（可选）。</small>
              ) : (
                <ul>
                  {seeds.map((s) => (
                    <li key={s.key}>
                      <span>{s.description || s.key}</span>
                      <button
                        type="button"
                        onClick={() => setSeeds((prev) => prev.filter((x) => x.key !== s.key))}
                      >
                        移除
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="rc-lab-editors">
              <label>
                <span>锁定评分脚本（{runtime === "python" ? "eval.py" : "eval.mjs"} · 模型不可修改）</span>
                <textarea rows={7} value={evalSource} onChange={(e) => setEvalSource(e.target.value)} />
              </label>
              <label>
                <span>初始待优化代码（{runtime === "python" ? "src/model.py" : "src/model.mjs"}）</span>
                <textarea rows={7} value={modelSource} onChange={(e) => setModelSource(e.target.value)} />
              </label>
            </div>

            <footer className="rc-lab-form-foot">
              <label className="rc-check">
                <input
                  type="checkbox"
                  checked={autoFuseMaster}
                  onChange={(e) => setAutoFuseMaster(e.target.checked)}
                />
                <span>实验完成后自动将最佳实证结论融合进「定稿」（生成新版并保留 Diff）</span>
              </label>
              <button type="submit" className="rh-btn is-solid" disabled={busy}>
                {busy ? "启动中…" : "启动无网沙箱实验 →"}
              </button>
            </footer>
          </form>
        </div>
      ) : loading && !activeLab ? (
        <div className="rc-empty-state">
          <p>正在读取实验记录……</p>
        </div>
      ) : !activeLab ? (
        <div className="rc-empty-state">
          <p>该案卷还没有自研实验，点击右上角「＋ 新建沙箱实验」开始。</p>
        </div>
      ) : (
        <div className="rc-lab-dash">
          {/* 顶部 KPI 摘要带 */}
          <div className="rc-lab-kpis">
            <div className="rc-kpi">
              <small>状态</small>
              <b data-state={activeLab.state}>{STATE_ZH[activeLab.state]}</b>
              {activeLab.errorCode && <span className="rc-err-code">{activeLab.errorCode}</span>}
            </div>
            <div className="rc-kpi">
              <small>最优 {activeLab.metricName}（{activeLab.direction}）</small>
              <b>{activeLab.bestMetric !== null ? activeLab.bestMetric : "—"}</b>
              <span>Iter #{activeLab.bestIteration ?? "—"}</span>
            </div>
            <div className="rc-kpi">
              <small>进度</small>
              <b>
                {Math.max(0, iterations.length - 1)} / {activeLab.maxIterations}
              </b>
              <span>基线 + 尝试轮</span>
            </div>
            <div className="rc-kpi is-grow">
              <small>目标与结论</small>
              <p>{activeLab.conclusion || activeLab.goal}</p>
            </div>
          </div>

          <div className="rc-lab-main">
            {/* 左列：SVG 真实指标曲线 + 迭代树 */}
            <div className="rc-lab-left">
              <section className="rc-lab-chart">
                <header>
                  <span className="rh-micro">METRIC CURVE · {activeLab.metricName.toUpperCase()}</span>
                  <div className="rc-chart-legend">
                    <span><i className="is-dot" />实测值</span>
                    <span><i className="is-step" />最优阶梯</span>
                  </div>
                </header>
                <svg viewBox={`0 0 ${chart.W} ${chart.H}`} className="rc-svg" role="img" aria-label="实验指标迭代曲线">
                  {chart.ticks.map((t, i) => (
                    <g key={i}>
                      <line
                        x1={chart.padL}
                        x2={chart.W - chart.padR}
                        y1={t.y}
                        y2={t.y}
                        className="rc-svg-grid"
                      />
                      <text x={chart.padL - 8} y={t.y + 3} textAnchor="end" className="rc-svg-tick">
                        {t.label}
                      </text>
                    </g>
                  ))}
                  {chart.stepPath && <path d={chart.stepPath} className="rc-svg-step" />}
                  {chart.linePaths.map((d, idx) => (
                    <path key={idx} d={d} className="rc-svg-line" />
                  ))}
                  {iterations.map((it) => {
                    if (typeof it.metric !== "number" || !Number.isFinite(it.metric)) return null;
                    const cx = chart.xOf(it.iteration);
                    const cy = chart.yOf(it.metric);
                    const sel = inspected?.iteration === it.iteration;
                    return (
                      <g
                        key={it.iteration}
                        className="rc-svg-pt"
                        data-decision={it.decision}
                        data-sel={sel || undefined}
                        onClick={() => setSelectedIter(it.iteration)}
                      >
                        <circle cx={cx} cy={cy} r={sel ? 6 : 4.5} />
                        <text x={cx} y={chart.H - 6} textAnchor="middle" className="rc-svg-tick">
                          #{it.iteration}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </section>

              <section className="rc-lab-tree">
                <span className="rh-micro">ITERATION TREE · 按父节点谱系（{iterations.length} 轮）</span>
                {iterations.length === 0 ? (
                  <p className="rc-muted">等待容器执行第 0 轮基线评测……</p>
                ) : (
                  <ol>
                    {iterations.map((it) => (
                      <li key={it.iteration}>
                        <button
                          type="button"
                          aria-current={inspected?.iteration === it.iteration || undefined}
                          data-decision={it.decision}
                          onClick={() => setSelectedIter(it.iteration)}
                        >
                          <div className="rc-iter-top">
                            <b>Iter #{it.iteration}</b>
                            {it.parentIteration !== null && <small>← #{it.parentIteration}</small>}
                            <span className={`rc-dec-badge is-${it.decision}`}>{DECISION_ZH[it.decision]}</span>
                            <em>{it.metric !== null ? `${activeLab.metricName}=${it.metric}` : it.errorCode || "null"}</em>
                          </div>
                          <p>{it.hypothesis || "（基线评测）"}</p>
                        </button>
                      </li>
                    ))}
                  </ol>
                )}
              </section>
            </div>

            {/* 右列：选中迭代的假设、Unified Diff 与容器日志 */}
            <aside className="rc-lab-inspector">
              {!inspected ? (
                <p className="rc-muted">点击左侧任意迭代查看假设、代码补丁 Diff 与评测输出。</p>
              ) : (
                <>
                  <header>
                    <span className="rh-micro">
                      ITER #{inspected.iteration} · {DECISION_ZH[inspected.decision]} · {inspected.durationMs}ms
                    </span>
                    <h4>{inspected.hypothesis || "第 0 轮原始基线"}</h4>
                    {inspected.errorCode && <small className="rc-err">错误码：{inspected.errorCode}</small>}
                  </header>

                  <div className="rc-insp-block">
                    <span className="rh-micro">CODE DIFF</span>
                    {inspected.codeDiff ? (
                      <pre className="rc-code-diff">
                        {inspected.codeDiff.split("\n").map((line, idx) => (
                          <div
                            key={idx}
                            className={
                              line.startsWith("+") && !line.startsWith("+++")
                                ? "is-add"
                                : line.startsWith("-") && !line.startsWith("---")
                                  ? "is-del"
                                  : line.startsWith("@@")
                                    ? "is-hunk"
                                    : ""
                            }
                          >
                            {line}
                          </div>
                        ))}
                      </pre>
                    ) : (
                      <p className="rc-muted">本轮无代码变更（基线或模型未产出有效补丁）。</p>
                    )}
                  </div>

                  <div className="rc-insp-block">
                    <span className="rh-micro">STDOUT</span>
                    <pre className="rc-log-box">{inspected.stdout || "（空）"}</pre>
                  </div>

                  {inspected.stderr && (
                    <div className="rc-insp-block">
                      <span className="rh-micro">STDERR</span>
                      <pre className="rc-log-box is-err">{inspected.stderr}</pre>
                    </div>
                  )}
                </>
              )}
            </aside>
          </div>
        </div>
      )}
    </div>
  );
}
