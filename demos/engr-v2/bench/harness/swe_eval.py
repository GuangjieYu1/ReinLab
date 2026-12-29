#!/usr/bin/env python3
"""Official SWE-bench Verified dataset loader & Docker evaluation wrapper for ReinLab ENGR v1.1.
Keeps gold patches and test_patches strictly separated from agent-visible inputs."""
import argparse
import glob
import json
import os
import re
import subprocess
import sys
from pathlib import Path


def extract_patch_files(patch_text: str):
    files = []
    for m in re.finditer(r"^\+\+\+\s+b/(.+)$", patch_text or "", flags=re.MULTILINE):
        f = m.group(1).strip()
        if f and f != "/dev/null" and f not in files:
            files.append(f)
    return files


def cmd_fetch(args):
    from datasets import load_dataset

    cache_dir = Path(args.cache_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)
    ds = load_dataset("SWE-bench/SWE-bench_Verified", split="test", cache_dir=str(cache_dir))

    manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    subset = args.subset
    rows = [dict(r) for r in ds]
    by_id = {r["instance_id"]: r for r in rows}

    selected = []
    if subset == "smoke":
        ids = manifest["subsets"]["smoke"]["instanceIds"]
        selected = [by_id[i] for i in ids if i in by_id]
    elif subset == "curated":
        cfg = manifest["subsets"]["curated"]
        if cfg.get("instanceIds"):
            selected = [by_id[i] for i in cfg["instanceIds"] if i in by_id]
        else:
            target_repos = cfg["targetRepos"]
            used = set()
            for repo in target_repos:
                cands = [r for r in rows if r["repo"] == repo and r["instance_id"] not in used]
                def sort_key(r):
                    diff_files = extract_patch_files(r.get("patch", ""))
                    f2p = json.loads(r.get("FAIL_TO_PASS", "[]")) if isinstance(r.get("FAIL_TO_PASS"), str) else (r.get("FAIL_TO_PASS") or [])
                    p2p = json.loads(r.get("PASS_TO_PASS", "[]")) if isinstance(r.get("PASS_TO_PASS"), str) else (r.get("PASS_TO_PASS") or [])
                    diff_tag = str(r.get("difficulty", ""))
                    diff_rank = 0 if "1-4" in diff_tag else (1 if "15 min" in diff_tag else 2)
                    return (0 if len(f2p) > 0 else 1, 0 if len(p2p) > 0 else 1, diff_rank, 0 if len(diff_files) >= 2 else 1, r["instance_id"])
                cands.sort(key=sort_key)
                if cands:
                    selected.append(cands[0])
                    used.add(cands[0]["instance_id"])
    elif subset == "hard":
        # Strictly >4 hours first, then 1-4 hours (round-robin across repos so multi-repo diversity comes first)
        hard_rows = [r for r in rows if ">4" in str(r.get("difficulty", "")) or "1-4" in str(r.get("difficulty", ""))]
        gt4 = sorted([r for r in hard_rows if ">4" in str(r.get("difficulty", ""))], key=lambda r: r["instance_id"])
        h14 = sorted([r for r in hard_rows if "1-4" in str(r.get("difficulty", ""))], key=lambda r: r["instance_id"])
        # Interleave 1-4h tasks across repos so any --limit N covers maximum repository diversity
        by_repo = {}
        for r in h14:
            by_repo.setdefault(r["repo"], []).append(r)
        repo_order = sorted(by_repo.keys())
        interleaved = []
        while any(by_repo.values()):
            for repo in repo_order:
                if by_repo[repo]:
                    interleaved.append(by_repo[repo].pop(0))
        selected = gt4 + interleaved
    else:
        selected = sorted(rows, key=lambda r: r["instance_id"])

    if args.limit and args.limit > 0:
        selected = selected[: args.limit]

    # Split into agent-visible tasks and oracle-only metadata (never expose gold patch to agent!)
    agent_tasks = []
    oracle_map = {}
    for r in selected:
        f2p = json.loads(r.get("FAIL_TO_PASS", "[]")) if isinstance(r.get("FAIL_TO_PASS"), str) else (r.get("FAIL_TO_PASS") or [])
        p2p = json.loads(r.get("PASS_TO_PASS", "[]")) if isinstance(r.get("PASS_TO_PASS"), str) else (r.get("PASS_TO_PASS") or [])
        agent_tasks.append({
            "instance_id": r["instance_id"],
            "repo": r["repo"],
            "base_commit": r["base_commit"],
            "problem_statement": r["problem_statement"],
            "hints_text": r.get("hints_text", ""),
            "version": r.get("version", ""),
            "difficulty": r.get("difficulty", ""),
            "image": r.get("image", ""),
        })
        oracle_map[r["instance_id"]] = {
            "instance_id": r["instance_id"],
            "repo": r["repo"],
            "base_commit": r["base_commit"],
            "gold_files": extract_patch_files(r.get("patch", "")),
            "gold_patch": r.get("patch", ""),
            "fail_to_pass": f2p,
            "pass_to_pass": p2p,
        }

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    agent_path = out_dir / f"swe_verified_{subset}_tasks.json"
    oracle_path = out_dir / f"swe_verified_{subset}_oracle.json"
    agent_path.write_text(json.dumps(agent_tasks, indent=2), encoding="utf-8")
    oracle_path.write_text(json.dumps(oracle_map, indent=2), encoding="utf-8")

    ds_fingerprint = getattr(ds, "_fingerprint", "princeton-nlp-SWE-bench_Verified-test")
    print(json.dumps({
        "ok": True,
        "datasetRevision": str(ds_fingerprint),
        "count": len(agent_tasks),
        "instanceIds": [t["instance_id"] for t in agent_tasks],
        "agentPath": str(agent_path),
        "oraclePath": str(oracle_path),
    }))


def ensure_eval_images_pulled(instance_ids, cache_dir: str):
    """Pre-pull official x86_64 SWE-bench images with --platform linux/amd64 so Apple Silicon Docker Desktop runs them seamlessly."""
    try:
        from datasets import load_dataset
        ds = load_dataset("SWE-bench/SWE-bench_Verified", split="test", cache_dir=cache_dir)
        by_id = {r["instance_id"]: r.get("image", "") for r in ds}
        for iid in instance_ids:
            img = by_id.get(iid)
            if not img:
                continue
            chk = subprocess.run(["docker", "image", "inspect", img], capture_output=True)
            if chk.returncode != 0:
                plat = "linux/amd64" if "x86_64" in img else "linux/arm64"
                subprocess.run(["docker", "pull", "--platform", plat, img], capture_output=True, timeout=180)
    except Exception:
        pass


def cmd_evaluate(args):
    run_id = args.run_id
    pred_path = Path(args.predictions).resolve()
    work_dir = Path(args.work_dir).resolve()
    work_dir.mkdir(parents=True, exist_ok=True)
    instance_ids = [s.strip() for s in args.instance_ids.split(",") if s.strip()]

    ensure_eval_images_pulled(instance_ids, str(work_dir.parents[2] / "datasets"))

    cmd = [
        sys.executable, "-m", "swebench.harness.run_evaluation",
        "--dataset_name", "SWE-bench/SWE-bench_Verified",
        "--split", "test",
        "--predictions_path", str(pred_path),
        "--max_workers", str(args.max_workers),
        "--timeout", str(args.timeout_sec),
        "--run_id", run_id,
        "--report_dir", str(work_dir),
        "--instance_ids", *instance_ids,
    ]
    env = dict(os.environ)
    env["DOCKER_DEFAULT_PLATFORM"] = "linux/amd64"
    total_timeout = max(args.timeout_sec, args.timeout_sec * max(1, (len(instance_ids) + max(1, args.max_workers) - 1) // max(1, args.max_workers))) + 300
    proc = subprocess.run(cmd, cwd=str(work_dir), env=env, capture_output=True, text=True, timeout=total_timeout)

    # Locate official swebench summary report JSON and per-instance eval reports
    summary_files = sorted(glob.glob(str(work_dir / f"*.{run_id}.json")))
    summary_data = {}
    if summary_files:
        try:
            summary_data = json.loads(Path(summary_files[-1]).read_text(encoding="utf-8"))
        except Exception:
            summary_data = {}

    per_instance = {}
    for iid in instance_ids:
        rep_candidates = glob.glob(str(work_dir / "logs" / "run_evaluation" / run_id / "*" / iid / "report.json"))
        if rep_candidates:
            try:
                rep = json.loads(Path(rep_candidates[-1]).read_text(encoding="utf-8"))
                entry = rep.get(iid, rep)
                tests_status = entry.get("tests_status", {})
                f2p = tests_status.get("FAIL_TO_PASS", {})
                p2p = tests_status.get("PASS_TO_PASS", {})
                per_instance[iid] = {
                    "evaluated": True,
                    "resolved": bool(entry.get("resolved", False)),
                    "patchApplied": bool(entry.get("patch_successfully_applied", False)),
                    "failToPass": {
                        "passed": len(f2p.get("success", [])),
                        "total": len(f2p.get("success", [])) + len(f2p.get("failure", [])),
                    },
                    "passToPass": {
                        "passed": len(p2p.get("success", [])),
                        "total": len(p2p.get("success", [])) + len(p2p.get("failure", [])),
                    },
                }
                continue
            except Exception:
                pass
        resolved_ids = set(summary_data.get("resolved_ids", []))
        unresolved_ids = set(summary_data.get("unresolved_ids", []))
        if iid in resolved_ids or iid in unresolved_ids:
            per_instance[iid] = {
                "evaluated": True,
                "resolved": iid in resolved_ids,
                "patchApplied": True,
                "failToPass": {"passed": 0, "total": 0},
                "passToPass": {"passed": 0, "total": 0},
            }
        else:
            per_instance[iid] = {
                "evaluated": False,
                "resolved": False,
                "patchApplied": False,
                "error": (proc.stderr or proc.stdout)[-800:],
            }

    print(json.dumps({
        "ok": proc.returncode == 0,
        "returncode": proc.returncode,
        "summary": summary_data,
        "perInstance": per_instance,
        "stdoutTail": proc.stdout[-1200:],
        "stderrTail": proc.stderr[-1200:],
    }))


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)

    f = sub.add_parser("fetch")
    f.add_argument("--subset", default="smoke")
    f.add_argument("--limit", type=int, default=2)
    f.add_argument("--manifest", required=True)
    f.add_argument("--cache-dir", required=True)
    f.add_argument("--out-dir", required=True)

    e = sub.add_parser("evaluate")
    e.add_argument("--predictions", required=True)
    e.add_argument("--instance-ids", required=True)
    e.add_argument("--run-id", required=True)
    e.add_argument("--work-dir", required=True)
    e.add_argument("--max-workers", type=int, default=1)
    e.add_argument("--namespace", default="")
    e.add_argument("--timeout-sec", type=int, default=1800)

    args = ap.parse_args()
    if args.cmd == "fetch":
        cmd_fetch(args)
    else:
        cmd_evaluate(args)


if __name__ == "__main__":
    main()
