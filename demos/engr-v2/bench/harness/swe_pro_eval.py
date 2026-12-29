#!/usr/bin/env python3
"""Official ScaleAI/SWE-bench_Pro (V2 & HARD-51) dataset fetcher and pristine-container verifier.
Follows Scale AI's locked V2 protocol:
- Agent never sees test_patch, gold patch, or verifier scripts.
- Grading always runs in a PRISTINE fresh container from ghcr.io/scaleapi/swe-bench_pro-v2:<instance_id>
  using official v2/tasks/<instance_id>/tests/{test.sh,run_script.sh,parser.py,config.json,test_patch.patch}.
- Always removes the grading container in finally; optionally removes the Docker image to protect host RAM/disk.
"""
import argparse
import ast
import json
import os
import re
import shutil
import subprocess
import tempfile
import urllib.request
from pathlib import Path

VERIFIER_FILES = [
    "test.sh",
    "run_script.sh",
    "parser.py",
    "config.json",
    "test_patch.patch",
]


def extract_patch_files(patch_text: str):
    files = []
    for m in re.finditer(r"^\+\+\+\s+b/(.+)$", patch_text or "", flags=re.MULTILINE):
        f = m.group(1).strip()
        if f and f != "/dev/null" and f not in files:
            files.append(f)
    return files


def parse_test_list(raw):
    if isinstance(raw, list):
        return [str(x) for x in raw]
    if isinstance(raw, str):
        try:
            v = json.loads(raw)
            if isinstance(v, list):
                return [str(x) for x in v]
        except Exception:
            pass
        try:
            v = ast.literal_eval(raw)
            if isinstance(v, list):
                return [str(x) for x in v]
        except Exception:
            pass
    return []


def build_agent_instruction(row: dict) -> str:
    parts = [str(row.get("problem_statement") or "").strip()]
    req = str(row.get("requirements") or "").strip()
    if req and req.lower() != "na":
        parts.append(f"## Requirements\n{req}")
    iface = str(row.get("interface") or "").strip()
    if iface and iface.lower() != "na":
        parts.append(f"## New / Modified Interfaces\n{iface}")
    return "\n\n".join(p for p in parts if p)


def cmd_fetch(args):
    from datasets import load_dataset

    manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    sub_cfg = manifest["subsets"].get(args.subset) or manifest["subsets"]["hard"]
    hf_config = sub_cfg.get("hfConfig", "hard")

    cache_dir = Path(args.cache_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)
    if hf_config == "default":
        ds = load_dataset("ScaleAI/SWE-bench_Pro", split="test", cache_dir=str(cache_dir))
    else:
        ds = load_dataset("ScaleAI/SWE-bench_Pro", hf_config, split="test", cache_dir=str(cache_dir))

    rows = [dict(r) for r in ds]
    # Round-robin across languages (python, go, js, ts) and repos for maximum blind multi-language diversity
    lang_order = ["python", "go", "js", "ts"]
    by_lang = {lg: [] for lg in lang_order}
    for r in sorted(rows, key=lambda x: (str(x.get("repo", "")), str(x.get("instance_id", "")))):
        lg = str(r.get("repo_language") or "python").lower()
        by_lang.setdefault(lg, []).append(r)

    # Interleave repos within each language bucket too
    for lg, items in list(by_lang.items()):
        by_repo = {}
        for it in items:
            by_repo.setdefault(it["repo"], []).append(it)
        repo_keys = sorted(by_repo.keys())
        mixed = []
        while any(by_repo.values()):
            for rk in repo_keys:
                if by_repo[rk]:
                    mixed.append(by_repo[rk].pop(0))
        by_lang[lg] = mixed

    selected = []
    while any(by_lang.values()):
        for lg in lang_order:
            if by_lang.get(lg):
                selected.append(by_lang[lg].pop(0))
        for lg in list(by_lang.keys()):
            if lg not in lang_order and by_lang[lg]:
                selected.append(by_lang[lg].pop(0))

    if args.limit and args.limit > 0:
        selected = selected[: args.limit]

    agent_tasks = []
    oracle_map = {}
    for r in selected:
        iid = r["instance_id"]
        f2p = parse_test_list(r.get("fail_to_pass"))
        p2p = parse_test_list(r.get("pass_to_pass"))
        agent_tasks.append({
            "instance_id": iid,
            "repo": r["repo"],
            "language": str(r.get("repo_language") or "").lower(),
            "base_commit": r["base_commit"],
            "problem_statement": build_agent_instruction(r)[:16000],
            "docker_image": r["docker_image"],
            "hard": bool(r.get("hard", hf_config == "hard")),
            "version": str(r.get("version") or "2.0.0"),
        })
        oracle_map[iid] = {
            "instance_id": iid,
            "repo": r["repo"],
            "language": str(r.get("repo_language") or "").lower(),
            "base_commit": r["base_commit"],
            "docker_image": r["docker_image"],
            "gold_files": extract_patch_files(r.get("patch", "")),
            "fail_to_pass": f2p,
            "pass_to_pass": p2p,
        }

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    agent_path = out_dir / f"swe_pro_{args.subset}_tasks.json"
    oracle_path = out_dir / f"swe_pro_{args.subset}_oracle.json"
    agent_path.write_text(json.dumps(agent_tasks, indent=2), encoding="utf-8")
    oracle_path.write_text(json.dumps(oracle_map, indent=2), encoding="utf-8")

    ds_fingerprint = getattr(ds, "_fingerprint", f"ScaleAI/SWE-bench_Pro:{hf_config}")
    print(json.dumps({
        "ok": True,
        "datasetRevision": f"ScaleAI/SWE-bench_Pro:{hf_config}:{ds_fingerprint}",
        "count": len(agent_tasks),
        "instanceIds": [t["instance_id"] for t in agent_tasks],
        "languages": sorted({t["language"] for t in agent_tasks}),
        "agentPath": str(agent_path),
        "oraclePath": str(oracle_path),
    }))


def download_official_verifier(base_url: str, instance_id: str, dest_dir: Path):
    dest_dir.mkdir(parents=True, exist_ok=True)
    for fname in VERIFIER_FILES:
        out_file = dest_dir / fname
        if out_file.exists() and out_file.stat().st_size > 0:
            continue
        url = f"{base_url.rstrip('/')}/{instance_id}/tests/{fname}"
        req = urllib.request.Request(url, headers={"User-Agent": "reinlab-engr-bench/1.1"})
        with urllib.request.urlopen(req, timeout=45) as resp:
            out_file.write_bytes(resp.read())
        if fname.endswith(".sh"):
            os.chmod(out_file, 0o755)


def cmd_evaluate(args):
    manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    base_url = manifest["verifierBaseUrl"]
    iid = args.instance_id
    image = args.image
    patch_file = Path(args.patch_file).resolve()
    work_dir = Path(args.work_dir).resolve()
    work_dir.mkdir(parents=True, exist_ok=True)

    verifier_dir = work_dir / "verifier_tests"
    logs_dir = work_dir / "verifier_logs"
    logs_dir.mkdir(parents=True, exist_ok=True)

    try:
        download_official_verifier(base_url, iid, verifier_dir)
    except Exception as e:
        print(json.dumps({
            "evaluated": False,
            "resolved": False,
            "patchApplied": False,
            "error": f"Failed to download official V2 verifier files: {e}",
        }))
        return

    cname = f"reinlab-swepro-eval-{re.sub(r'[^a-zA-Z0-9_.-]', '_', iid)[:32]}-{os.getpid()}"
    try:
        # Start a PRISTINE fresh container from the official image (never reuse agent container)
        start_proc = subprocess.run(
            ["docker", "run", "-d", "--platform", "linux/amd64", "--name", cname, image, "sleep", "3600"],
            capture_output=True, text=True, timeout=60,
        )
        if start_proc.returncode != 0:
            print(json.dumps({
                "evaluated": False,
                "resolved": False,
                "patchApplied": False,
                "error": f"Container start failed: {start_proc.stderr[-500:]}",
            }))
            return

        # Copy verifier tests into /tests and patch into /tmp/model.patch
        subprocess.run(["docker", "exec", cname, "mkdir", "-p", "/tests", "/logs/verifier"], capture_output=True, timeout=15)
        for fname in VERIFIER_FILES:
            subprocess.run(["docker", "cp", str(verifier_dir / fname), f"{cname}:/tests/{fname}"], capture_output=True, timeout=20, check=True)
        subprocess.run(["docker", "cp", str(patch_file), f"{cname}:/tmp/model.patch"], capture_output=True, timeout=20, check=True)

        # Apply model.patch cleanly inside /app or /testbed
        apply_cmd = (
            "cd /app 2>/dev/null || cd /testbed 2>/dev/null || exit 2; "
            "if [ -s /tmp/model.patch ]; then git apply --whitespace=nowarn /tmp/model.patch; else exit 3; fi"
        )
        app_proc = subprocess.run(
            ["docker", "exec", cname, "bash", "-lc", apply_cmd],
            capture_output=True, text=True, timeout=60,
        )
        if app_proc.returncode != 0:
            print(json.dumps({
                "evaluated": True,
                "resolved": False,
                "patchApplied": False,
                "error": (app_proc.stderr or app_proc.stdout)[-500:],
            }))
            return

        # Execute Scale AI's official V2 verifier script /tests/test.sh
        eval_proc = subprocess.run(
            ["docker", "exec", cname, "bash", "/tests/test.sh"],
            capture_output=True, text=True, timeout=args.timeout_sec,
        )
        (logs_dir / "test_sh_stdout.txt").write_text(eval_proc.stdout or "", encoding="utf-8")
        (logs_dir / "test_sh_stderr.txt").write_text(eval_proc.stderr or "", encoding="utf-8")

        # Extract official reward.txt and output.json
        for lf in ["reward.txt", "output.json", "run-script-stdout.txt", "run-script-stderr.txt"]:
            subprocess.run(["docker", "cp", f"{cname}:/logs/verifier/{lf}", str(logs_dir / lf)], capture_output=True, timeout=20)

        reward_path = logs_dir / "reward.txt"
        if not reward_path.exists():
            print(json.dumps({
                "evaluated": False,
                "resolved": False,
                "patchApplied": True,
                "error": f"Verifier did not produce reward.txt (exit={eval_proc.returncode}): {(eval_proc.stderr or eval_proc.stdout)[-500:]}",
            }))
            return

        reward_val = reward_path.read_text(encoding="utf-8").strip()
        resolved = reward_val == "1"

        # Parse fail_to_pass and pass_to_pass counts from output.json + config.json
        cfg = json.loads((verifier_dir / "config.json").read_text(encoding="utf-8"))
        f2p_set = set(parse_test_list(cfg.get("fail_to_pass")))
        p2p_set = set(parse_test_list(cfg.get("pass_to_pass")))
        passed_set = set()
        out_json = logs_dir / "output.json"
        if out_json.exists():
            try:
                parsed = json.loads(out_json.read_text(encoding="utf-8"))
                for t in parsed.get("tests", []):
                    if t.get("status") == "PASSED":
                        passed_set.add(t.get("name", ""))
            except Exception:
                pass

        print(json.dumps({
            "evaluated": True,
            "resolved": resolved,
            "patchApplied": True,
            "failToPass": {"passed": len(f2p_set & passed_set), "total": len(f2p_set)},
            "passToPass": {"passed": len(p2p_set & passed_set), "total": len(p2p_set)},
            "stdoutTail": (eval_proc.stdout or "")[-800:],
            "stderrTail": (eval_proc.stderr or "")[-600:],
        }))
    except subprocess.TimeoutExpired:
        print(json.dumps({
            "evaluated": False,
            "resolved": False,
            "patchApplied": True,
            "error": f"Official verifier timed out after {args.timeout_sec}s",
        }))
    finally:
        subprocess.run(["docker", "rm", "-f", cname], capture_output=True, timeout=20)
        if args.cleanup_image:
            subprocess.run(["docker", "rmi", "-f", image], capture_output=True, timeout=60)


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)

    f = sub.add_parser("fetch")
    f.add_argument("--subset", default="hard")
    f.add_argument("--limit", type=int, default=6)
    f.add_argument("--manifest", required=True)
    f.add_argument("--cache-dir", required=True)
    f.add_argument("--out-dir", required=True)

    e = sub.add_parser("evaluate")
    e.add_argument("--instance-id", required=True)
    e.add_argument("--image", required=True)
    e.add_argument("--patch-file", required=True)
    e.add_argument("--manifest", required=True)
    e.add_argument("--work-dir", required=True)
    e.add_argument("--timeout-sec", type=int, default=1800)
    e.add_argument("--cleanup-image", action="store_true")

    args = ap.parse_args()
    if args.cmd == "fetch":
        cmd_fetch(args)
    else:
        cmd_evaluate(args)


if __name__ == "__main__":
    main()
