#!/usr/bin/env python3
"""Official ByteDance-Seed/Multi-SWE-bench dataset fetcher and real Docker/language test evaluator."""
import argparse
import json
import re
import shutil
import subprocess
import urllib.request
from pathlib import Path


def extract_patch_files(patch_text: str):
    files = []
    for m in re.finditer(r"^\+\+\+\s+b/(.+)$", patch_text or "", flags=re.MULTILINE):
        f = m.group(1).strip()
        if f and f != "/dev/null" and f not in files:
            files.append(f)
    return files


def discover_hf_files(lang: str):
    url = f"https://huggingface.co/api/datasets/ByteDance-Seed/Multi-SWE-bench/tree/main/{lang}"
    req = urllib.request.Request(url, headers={"User-Agent": "reinlab-engr-bench/1.1"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        items = json.loads(resp.read().decode("utf-8"))
    return [it["path"] for it in items if isinstance(it, dict) and str(it.get("path", "")).endswith(".jsonl")]


def download_jsonl(hf_base: str, rel_path: str, cache_dir: Path):
    local = cache_dir / rel_path.replace("/", "__")
    if local.exists() and local.stat().st_size > 100:
        return local
    local.parent.mkdir(parents=True, exist_ok=True)
    url = f"{hf_base}/{rel_path}"
    req = urllib.request.Request(url, headers={"User-Agent": "reinlab-engr-bench/1.1"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        local.write_bytes(resp.read())
    return local


def parse_instance(row: dict, lang: str):
    org = row.get("org") or ""
    repo_short = row.get("repo") or ""
    if "/" in repo_short and not org:
        org, repo_short = repo_short.split("/", 1)
    full_repo = f"{org}/{repo_short}" if org else repo_short
    number = row.get("number") or row.get("pr_number") or 0
    instance_id = row.get("instance_id") or f"{org}__{repo_short}-{number}"
    base = row.get("base") or {}
    base_commit = row.get("base_commit") or (base.get("sha") if isinstance(base, dict) else "") or ""

    # Compose official issue text from resolved_issues or title+body
    issues = row.get("resolved_issues") or []
    parts = []
    if row.get("title"):
        parts.append(f"# {row['title']}")
    if row.get("body"):
        parts.append(str(row["body"]))
    for iss in issues[:2]:
        if isinstance(iss, dict):
            if iss.get("title"):
                parts.append(f"## Issue: {iss['title']}")
            if iss.get("body"):
                parts.append(str(iss["body"]))
    problem_statement = "\n\n".join(parts).strip() or f"Fix issue #{number} in {full_repo}"

    fix_patch = row.get("fix_patch") or row.get("patch") or ""
    test_patch = row.get("test_patch") or ""
    gold_files = extract_patch_files(fix_patch)

    return {
        "agent": {
            "instance_id": instance_id,
            "language": lang,
            "org": org,
            "repo_short": repo_short,
            "repo": full_repo,
            "number": number,
            "base_commit": base_commit,
            "problem_statement": problem_statement[:12000],
        },
        "oracle": {
            "instance_id": instance_id,
            "language": lang,
            "repo": full_repo,
            "base_commit": base_commit,
            "gold_files": gold_files,
            "fix_patch": fix_patch,
            "test_patch": test_patch,
        },
    }


def cmd_fetch(args):
    manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    hf_base = manifest["hfBaseUrl"]
    cache_dir = Path(args.cache_dir) / "multi-swe"
    cache_dir.mkdir(parents=True, exist_ok=True)

    agent_tasks = []
    oracle_map = {}
    used_sources = []

    langs = ["ts", "go"]
    per_lang = max(1, (args.limit + len(langs) - 1) // len(langs))

    for lang in langs:
        try:
            files = discover_hf_files(lang)
        except Exception:
            files = []
        # Prefer well-known multi-repo diversity (round-robin across repos so one repo never dominates)
        preferred = [
            f for f in files
            if any(k in f.lower() for k in ["darkreader", "vuejs__core", "cli__cli", "go-zero", "zod", "axios", "gin"])
        ] + [f for f in files if not any(k in f.lower() for k in ["darkreader", "vuejs__core", "cli__cli", "go-zero", "zod", "axios", "gin"])]
        per_repo_cap = max(1, (per_lang + 1) // 2)
        picked_for_lang = 0
        for rel in preferred:
            if picked_for_lang >= per_lang:
                break
            try:
                local = download_jsonl(hf_base, rel, cache_dir)
            except Exception:
                continue
            rows = []
            for line in local.read_text(encoding="utf-8", errors="ignore").splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    rows.append(json.loads(line))
                except Exception:
                    continue
            # Prefer instances with valid base_commit, non-empty fix_patch, >=2 production files (or >=1) & test_patch
            parsed = [parse_instance(r, lang) for r in rows]
            valid = [
                p for p in parsed
                if p["agent"]["base_commit"]
                and len(p["oracle"]["gold_files"]) >= 1
                and p["oracle"]["test_patch"]
            ]
            valid.sort(key=lambda p: (0 if len(p["oracle"]["gold_files"]) >= 2 else 1, p["agent"]["instance_id"]))
            picked_from_repo = 0
            for p in valid:
                if picked_for_lang >= per_lang or picked_from_repo >= per_repo_cap:
                    break
                iid = p["agent"]["instance_id"]
                if iid in oracle_map:
                    continue
                agent_tasks.append(p["agent"])
                oracle_map[iid] = p["oracle"]
                picked_for_lang += 1
                picked_from_repo += 1
            if picked_from_repo > 0 and rel not in used_sources:
                used_sources.append(rel)

    if args.limit and args.limit > 0:
        agent_tasks = agent_tasks[: args.limit]
        keep_ids = {t["instance_id"] for t in agent_tasks}
        oracle_map = {k: v for k, v in oracle_map.items() if k in keep_ids}

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    agent_path = out_dir / f"multi_swe_{args.subset}_tasks.json"
    oracle_path = out_dir / f"multi_swe_{args.subset}_oracle.json"
    agent_path.write_text(json.dumps(agent_tasks, indent=2), encoding="utf-8")
    oracle_path.write_text(json.dumps(oracle_map, indent=2), encoding="utf-8")

    print(json.dumps({
        "ok": True,
        "datasetRevision": f"ByteDance-Seed/Multi-SWE-bench:{','.join(used_sources[:4])}",
        "count": len(agent_tasks),
        "instanceIds": [t["instance_id"] for t in agent_tasks],
        "languages": sorted({t["language"] for t in agent_tasks}),
        "agentPath": str(agent_path),
        "oraclePath": str(oracle_path),
    }))


def cmd_eval_patch(args):
    """Apply fix_patch + official test_patch on an isolated worktree and run real language tests."""
    wt = Path(args.worktree).resolve()
    fix_patch = Path(args.fix_patch).read_text(encoding="utf-8") if args.fix_patch else ""
    test_patch = Path(args.test_patch).read_text(encoding="utf-8") if args.test_patch else ""

    def apply_patch(content: str, label: str):
        if not content.strip():
            return True, ""
        p = subprocess.run(["git", "apply", "--whitespace=nowarn", "-"], input=content, cwd=str(wt), text=True, capture_output=True)
        return p.returncode == 0, (p.stderr or p.stdout)[-400:]

    ok_fix, err_fix = apply_patch(fix_patch, "fix")
    if not ok_fix:
        print(json.dumps({"evaluated": True, "resolved": False, "patchApplied": False, "error": f"fix_patch apply failed: {err_fix}"}))
        return

    ok_test, err_test = apply_patch(test_patch, "test")
    if not ok_test:
        print(json.dumps({"evaluated": False, "resolved": False, "patchApplied": True, "error": f"test_patch apply failed: {err_test}"}))
        return

    test_files = extract_patch_files(test_patch)
    lang = args.language

    if lang == "go":
        pkgs = sorted({f"./{Path(tf).parent.as_posix()}" for tf in test_files if tf.endswith(".go")})
        if not pkgs:
            pkgs = ["./..."]
        go_bin = shutil.which("go")
        if go_bin:
            cmd = [go_bin, "test", "-count=1", *pkgs]
            proc = subprocess.run(cmd, cwd=str(wt), capture_output=True, text=True, timeout=args.timeout_sec)
        else:
            cmd = ["docker", "run", "--rm", "-v", f"{wt}:/repo", "-w", "/repo", "golang:1.22", "go", "test", "-count=1", *pkgs]
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=args.timeout_sec)
            if proc.returncode != 0 and ("Unable to find image" in proc.stderr or "Cannot connect" in proc.stderr):
                print(json.dumps({"evaluated": False, "resolved": False, "patchApplied": True, "error": proc.stderr[-500:]}))
                return
        print(json.dumps({
            "evaluated": True,
            "resolved": proc.returncode == 0,
            "patchApplied": True,
            "testCmd": "go test -count=1 " + " ".join(pkgs),
            "stdoutTail": proc.stdout[-800:],
            "stderrTail": proc.stderr[-800:],
        }))
        return

    if lang == "ts":
        # Auto-detect nearest jest.config.{js,ts,cjs,mjs} for target test files (e.g., DarkReader nested jest configs)
        jest_cfg = ""
        if test_files:
            cur = (wt / test_files[0]).parent
            while True:
                for cand in ("jest.config.js", "jest.config.ts", "jest.config.cjs", "jest.config.mjs"):
                    if (cur / cand).exists():
                        jest_cfg = (cur / cand).relative_to(wt).as_posix()
                        break
                if jest_cfg or cur == wt or cur.parent == cur:
                    break
                cur = cur.parent
        target_arg = " ".join(test_files[:4])
        jest_cmd = f"npx jest --config={jest_cfg} {target_arg}" if jest_cfg else f"npx jest {target_arg}"
        node_dir = str(Path(shutil.which("node")).parent) if shutil.which("node") else "/usr/local/bin"
        shell_cmd = (
            f"export PATH=\"{node_dir}:/opt/homebrew/bin:/usr/local/bin:$PATH\"; "
            "if [ ! -d node_modules ]; then "
            "  if [ -f pnpm-lock.yaml ]; then pnpm install --ignore-scripts --no-frozen-lockfile || npm install --ignore-scripts --no-audit --no-fund; "
            "  elif [ -f yarn.lock ]; then yarn install --ignore-scripts || npm install --ignore-scripts --no-audit --no-fund; "
            "  else npm install --ignore-scripts --no-audit --no-fund; fi; "
            "fi && "
            f"(if [ -x node_modules/.bin/vitest ]; then ./node_modules/.bin/vitest run {target_arg}; "
            f"elif [ -x node_modules/.bin/jest ]; then {jest_cmd}; "
            f"else npx vitest run {target_arg} 2>/dev/null || {jest_cmd}; fi)"
        )
        if shutil.which("node") and (wt / "node_modules").exists():
            proc = subprocess.run(["bash", "-lc", shell_cmd], cwd=str(wt), capture_output=True, text=True, timeout=args.timeout_sec)
        else:
            cmd = ["docker", "run", "--rm", "-v", f"{wt}:/repo", "-w", "/repo", "node:22-bookworm-slim", "bash", "-lc", shell_cmd]
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=args.timeout_sec)
        print(json.dumps({
            "evaluated": True,
            "resolved": proc.returncode == 0,
            "patchApplied": True,
            "testCmd": jest_cmd,
            "stdoutTail": proc.stdout[-800:],
            "stderrTail": proc.stderr[-800:],
        }))
        return

    print(json.dumps({"evaluated": False, "resolved": False, "patchApplied": True, "error": f"Unsupported language: {lang}"}))


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)

    f = sub.add_parser("fetch")
    f.add_argument("--subset", default="smoke")
    f.add_argument("--limit", type=int, default=2)
    f.add_argument("--manifest", required=True)
    f.add_argument("--cache-dir", required=True)
    f.add_argument("--out-dir", required=True)

    e = sub.add_parser("eval-patch")
    e.add_argument("--worktree", required=True)
    e.add_argument("--language", required=True)
    e.add_argument("--fix-patch", required=True)
    e.add_argument("--test-patch", required=True)
    e.add_argument("--timeout-sec", type=int, default=600)

    args = ap.parse_args()
    if args.cmd == "fetch":
        cmd_fetch(args)
    else:
        cmd_eval_patch(args)


if __name__ == "__main__":
    main()
