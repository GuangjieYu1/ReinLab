/**
 * PRD 51 §3：Blender 生成脚本 AST 静态安全白名单检查。
 * 只开放 bpy/bmesh/math/mathutils/random/colorsys 等纯建模库与常规 Python 语法；
 * 拦截 subprocess/os/sys/urllib/socket/open/eval/exec/dunder 逃逸及 bpy 文件/脚本操作。
 */

import { execFile } from 'node:child_process';
import { ApiFailure } from '../../api/errors';

export const MAX_BLENDER_SCRIPT_BYTES = 256 * 1024;

const AST_VALIDATOR_PY = `
import ast, json, sys

ALLOWED_MODULES = {
    "bpy", "bmesh", "math", "mathutils", "random", "colorsys",
    "itertools", "functools", "collections", "typing", "dataclasses", "enum",
}

FORBIDDEN_BUILTINS = {
    "open", "eval", "exec", "compile", "__import__", "getattr", "setattr",
    "delattr", "globals", "locals", "vars", "breakpoint", "input", "memoryview",
}

FORBIDDEN_BPY_OPS_SUBMODULES = {
    "wm", "script", "preferences", "file", "render", "import_scene", "export_scene",
    "import_mesh", "export_mesh", "import_anim", "export_anim", "outliner",
    "image", "text", "sound", "movieclip", "sequencer", "clip", "cachefile",
}

FORBIDDEN_ATTRS = {
    "__subclasses__", "__bases__", "__mro__", "__globals__", "__builtins__",
    "__code__", "__closure__", "__dict__", "__class__", "__import__", "__loader__",
    "__spec__", "system", "popen", "spawn", "execv", "execve", "fork",
    "save_as_mainfile", "open_mainfile", "filepath", "pack_all",
    # 文件/脚本/网络逃逸（含 bpy.data.libraries/texts、image.load、Path.open 等）
    "load", "libraries", "texts", "movies", "sounds", "volumes",
    "read_text", "read_bytes", "write_text", "write_bytes",
    "unlink", "rmtree", "scandir", "chdir", "getcwd", "abspath", "relpath",
    "open_url", "urlopen", "environ", "getenv",
}

code = sys.stdin.read()
try:
    tree = ast.parse(code)
except SyntaxError as e:
    print(json.dumps({"ok": False, "error": f"Python 语法错误（第 {e.lineno} 行）：{e.msg}"}))
    sys.exit(0)

def full_attr(node):
    parts = []
    cur = node
    while isinstance(cur, ast.Attribute):
        parts.append(cur.attr)
        cur = cur.value
    if isinstance(cur, ast.Name):
        parts.append(cur.id)
    parts.reverse()
    return parts

for node in ast.walk(tree):
    if isinstance(node, ast.Import):
        for alias in node.names:
            root = alias.name.split(".")[0]
            if root not in ALLOWED_MODULES:
                print(json.dumps({"ok": False, "error": f"不允许导入模块「{alias.name}」（仅允许建模库：{', '.join(sorted(ALLOWED_MODULES))}）"}))
                sys.exit(0)
    elif isinstance(node, ast.ImportFrom):
        mod = (node.module or "").split(".")[0]
        if node.level > 0 or mod not in ALLOWED_MODULES:
            print(json.dumps({"ok": False, "error": f"不允许 from 导入模块「{node.module}」"}))
            sys.exit(0)
    elif isinstance(node, ast.Call):
        if isinstance(node.func, ast.Name) and node.func.id in FORBIDDEN_BUILTINS:
            print(json.dumps({"ok": False, "error": f"不允许调用危险内置函数「{node.func.id}」"}))
            sys.exit(0)
    elif isinstance(node, ast.Name):
        if node.id in FORBIDDEN_BUILTINS:
            print(json.dumps({"ok": False, "error": f"不允许引用危险内置标识「{node.id}」"}))
            sys.exit(0)
    elif isinstance(node, ast.Attribute):
        if node.attr in FORBIDDEN_ATTRS or (node.attr.startswith("__") and node.attr.endswith("__") and node.attr not in {"__name__"}):
            print(json.dumps({"ok": False, "error": f"不允许访问受限属性「{node.attr}」"}))
            sys.exit(0)
        parts = full_attr(node)
        if len(parts) >= 3 and parts[0] == "bpy" and parts[1] == "ops" and parts[2] in FORBIDDEN_BPY_OPS_SUBMODULES:
            print(json.dumps({"ok": False, "error": f"不允许直接调用 bpy.ops.{parts[2]}（由可信宿主驱动统一负责导入/保存/导出/渲染）"}))
            sys.exit(0)
        if len(parts) >= 2 and parts[0] == "bpy" and parts[1] in {"app", "path"}:
            print(json.dumps({"ok": False, "error": f"不允许访问 bpy.{parts[1]}"}))
            sys.exit(0)
        if len(parts) >= 3 and parts[0] == "bpy" and parts[1] == "data" and parts[2] in {"libraries", "texts", "movies", "sounds", "volumes"}:
            print(json.dumps({"ok": False, "error": f"不允许访问 bpy.data.{parts[2]}（文件/脚本资源由可信宿主管理）"}))
            sys.exit(0)
        if len(parts) >= 3 and parts[0] == "bpy" and parts[1] == "context" and parts[2] in {"preferences", "window_manager"}:
            print(json.dumps({"ok": False, "error": f"不允许访问 bpy.context.{parts[2]}"}))
            sys.exit(0)

print(json.dumps({"ok": True}))
`;

export async function validateBlenderScript(script: string): Promise<void> {
  if (typeof script !== 'string' || !script.trim()) {
    throw new ApiFailure('BLENDER_SCRIPT_EMPTY', 400, '建景脚本不能为空。');
  }
  const bytes = Buffer.byteLength(script, 'utf8');
  if (bytes > MAX_BLENDER_SCRIPT_BYTES) {
    throw new ApiFailure('BLENDER_SCRIPT_TOO_LARGE', 413, `建景脚本超过上限（${bytes} > ${MAX_BLENDER_SCRIPT_BYTES} 字节）。`);
  }
  if (script.includes('\0')) throw new ApiFailure('BLENDER_SCRIPT_FORBIDDEN', 422, '建景脚本不能包含 NUL 字节。');
  const { stdout } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const child = execFile(
      'python3',
      ['-c', AST_VALIDATOR_PY],
      {
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
        // 校验器只读 stdin，不需要宿主环境；和 Blender 一样从空表构造。
        env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' },
      },
      (err, out, errOut) => {
        if (err) reject(new ApiFailure('BLENDER_GUARD_FAILED', 503, `建景脚本安全校验器不可用：${(errOut || err.message).slice(0, 160)}`));
        else resolve({ stdout: out, stderr: errOut });
      },
    );
    child.stdin?.end(script, 'utf8');
  });
  let parsed: { ok: boolean; error?: string };
  try {
    parsed = JSON.parse(stdout.trim()) as { ok: boolean; error?: string };
  } catch {
    throw new ApiFailure('BLENDER_GUARD_FAILED', 500, '建景脚本安全校验失败。');
  }
  if (!parsed.ok) {
    throw new ApiFailure('BLENDER_SCRIPT_FORBIDDEN', 422, parsed.error || '建景脚本包含不允许的操作。');
  }
}
