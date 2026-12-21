/**
 * 研究自研实验室隔离执行器（55a §5）。
 *
 * 每轮评测都用一次性无网隔离 Docker 容器：
 *   docker run --rm --network=none --memory=512m --cpus=1 --pids-limit=64 \
 *     --cap-drop=ALL --security-opt=no-new-privileges:true --user 10001:10001 \
 *     -i --name <ephemeral> reinlab-account:local python3 -I -B -c <launcher>
 *
 * 不挂账号目录、不挂宿主目录、不给网络、不给 Docker socket、不传任何密钥；
 * 容器内由只读内联 Python 启动器校验白名单文件路径，写入私有 /tmp/lab-work，
 * 清空环境后执行唯一允许的 python3/node 命令，截断并限流输出。
 * 宿主取消时 kill docker CLI 并 `docker rm -f <name>`，不留孤儿容器。
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

export const LAB_IMAGE = "reinlab-account:local";
export const LAB_RUNNER_USER = "10001:10001";
export const LAB_MAX_FILES = 200;
export const LAB_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
export const LAB_MAX_STREAM_BYTES = 64 * 1024;
export const LAB_MAX_RAW_STREAM_BYTES = 4 * 1024 * 1024;

export type LabExecCommand =
  | ["python3", "-I", "-B", "eval.py"]
  | ["node", "eval.mjs"];

export type LabExecFile = { path: string; content: string };

export type LabExecInput = {
  files: LabExecFile[];
  evalCommand: LabExecCommand;
  timeoutSeconds: number;
  signal?: AbortSignal;
  containerName?: string;
};

export type LabExecResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  errorCode?: string | null;
};

export type LabExecRequest = {
  input: LabExecInput;
  stdin: string;
  containerName: string;
  dockerArgs: string[];
  dockerHost?: string;
  timeoutMs: number;
  signal?: AbortSignal;
};

export type LabExecRunner = (request: LabExecRequest) => Promise<LabExecResult>;

export class LabSandboxUnavailableError extends Error {
  readonly code = "LAB_SANDBOX_UNAVAILABLE";
  readonly status = 503;
  constructor(message = "实验室隔离容器不可用。") {
    super(message);
    this.name = "LabSandboxUnavailableError";
  }
}

export type LabSandboxProbe =
  | {
      available: true;
      code: "OK";
      dockerVersion: string;
      image: string;
      imageId: string;
      dockerHost: string | null;
    }
  | {
      available: false;
      code: "LAB_SANDBOX_UNAVAILABLE";
      image: string;
      dockerHost: string | null;
      message: string;
    };

export const LAB_EVAL_COMMANDS: readonly string[][] = Object.freeze([
  ["python3", "-I", "-B", "eval.py"],
  ["node", "eval.mjs"],
]);

function sameCommand(a: unknown, b: readonly string[]): boolean {
  return (
    Array.isArray(a) &&
    a.length === b.length &&
    a.every((entry, index) => entry === b[index])
  );
}

export function normalizeLabEvalCommand(raw: unknown): LabExecCommand | null {
  for (const candidate of LAB_EVAL_COMMANDS) {
    if (sameCommand(raw, candidate)) return [...candidate] as LabExecCommand;
  }
  return null;
}

export function isSafeLabRelativePath(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw) return false;
  if (raw.length > 240) return false;
  if (raw.includes("\u0000") || raw.includes("\\")) return false;
  if (raw.startsWith("/") || raw.endsWith("/") || raw.includes("//")) return false;
  if (/^[A-Za-z]:/.test(raw)) return false;
  const segments = raw.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") return false;
    const lower = segment.toLowerCase();
    if (
      lower === ".git" ||
      lower === ".ssh" ||
      lower === ".aws" ||
      lower === ".docker" ||
      lower === ".npmrc" ||
      lower === ".netrc" ||
      lower === ".git-credentials" ||
      lower === "id_rsa" ||
      lower === "id_ed25519" ||
      lower === ".env" ||
      lower.startsWith(".env.")
    )
      return false;
    if (segment.includes("\u0000")) return false;
  }
  return true;
}

export function validateLabFiles(files: unknown): LabExecFile[] {
  if (!Array.isArray(files)) throw new Error("LAB_FILES_INVALID");
  if (files.length > LAB_MAX_FILES) throw new Error("LAB_TOO_MANY_FILES");
  const seen = new Set<string>();
  const out: LabExecFile[] = [];
  let totalBytes = 0;
  for (const raw of files) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw new Error("LAB_FILE_INVALID");
    const entry = raw as { path?: unknown; content?: unknown };
    if (!isSafeLabRelativePath(entry.path)) throw new Error("LAB_PATH_FORBIDDEN");
    if (typeof entry.content !== "string") throw new Error("LAB_FILE_CONTENT_INVALID");
    const path = entry.path;
    if (seen.has(path)) throw new Error("LAB_DUPLICATE_PATH");
    seen.add(path);
    const bytes = Buffer.byteLength(entry.content, "utf8");
    if (bytes > LAB_MAX_TOTAL_BYTES) throw new Error("LAB_CONTENT_TOO_LARGE");
    totalBytes += bytes;
    if (totalBytes > LAB_MAX_TOTAL_BYTES) throw new Error("LAB_CONTENT_TOO_LARGE");
    out.push({ path, content: entry.content });
  }
  return out;
}

export function validateLabExecInput(input: LabExecInput): {
  files: LabExecFile[];
  evalCommand: LabExecCommand;
  timeoutSeconds: number;
} {
  if (!input || typeof input !== "object")
    throw new Error("LAB_EXEC_INPUT_INVALID");
  const files = validateLabFiles(input.files);
  const evalCommand = normalizeLabEvalCommand(input.evalCommand);
  if (!evalCommand) throw new Error("LAB_EVAL_COMMAND_FORBIDDEN");
  const timeoutSeconds = Number(input.timeoutSeconds);
  if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3600)
    throw new Error("LAB_TIMEOUT_INVALID");
  const target = evalCommand[0] === "python3" ? "eval.py" : "eval.mjs";
  if (!files.some((file) => file.path === target))
    throw new Error("LAB_EVAL_FILE_MISSING");
  return { files, evalCommand, timeoutSeconds };
}

/**
 * 容器内只读内联 Python 启动器。单段代码、不写任何辅助脚本进镜像；
 * 校验路径/落盘/清环境/限时执行/头尾截断由它独立完成。
 */
export const LAB_PYTHON_LAUNCHER = String.raw`
import json, os, shutil, signal, subprocess, sys, threading, time

MAX_STDIN = 36 * 1024 * 1024
MAX_FILES = 200
MAX_TOTAL = 32 * 1024 * 1024
HEAD_LIMIT = 32 * 1024
TAIL_LIMIT = 32 * 1024
MAX_STREAM = 4 * 1024 * 1024
WORK = "/tmp/lab-work"
ALLOWED = {
    ("python3", "-I", "-B", "eval.py"): ("eval.py", "python3"),
    ("node", "eval.mjs"): ("eval.mjs", "node"),
}

def emit(result):
    sys.stdout.write(json.dumps(result, ensure_ascii=False))
    sys.stdout.flush()

def fail(code):
    emit({"exitCode": None, "stdout": "", "stderr": "", "timedOut": False,
          "durationMs": 0, "error": code})
    sys.exit(0)

def safe_path(raw):
    if not isinstance(raw, str) or not raw or len(raw) > 240:
        return None
    if "\x00" in raw or "\\" in raw:
        return None
    if raw.startswith("/") or raw.endswith("/") or "//" in raw:
        return None
    parts = raw.split("/")
    for part in parts:
        if not part or part in (".", ".."):
            return None
        lower = part.lower()
        if (lower in (".git", ".ssh", ".aws", ".docker", ".npmrc", ".netrc",
                      ".git-credentials", "id_rsa", "id_ed25519", ".env")
                or lower.startswith(".env.")):
            return None
    return raw

def kill_group(proc):
    if proc is None:
        return
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass

class Capture:
    def __init__(self):
        self.head = bytearray()
        self.tail = bytearray()
        self.total = 0
        self.exceeded = False

    def feed(self, chunk):
        if not chunk:
            return
        self.total += len(chunk)
        if self.total > MAX_STREAM:
            self.exceeded = True
        if len(self.head) < HEAD_LIMIT:
            take = min(len(chunk), HEAD_LIMIT - len(self.head))
            self.head.extend(chunk[:take])
            chunk = chunk[take:]
        if chunk:
            self.tail.extend(chunk)
            if len(self.tail) > TAIL_LIMIT:
                del self.tail[: len(self.tail) - TAIL_LIMIT]

    def text(self):
        if self.total <= HEAD_LIMIT:
            data = bytes(self.head)
        else:
            marker = b"\n...[truncated]...\n"
            head = bytes(self.head[:HEAD_LIMIT])
            tail = bytes(self.tail)
            room = HEAD_LIMIT - len(marker)
            data = head + marker + tail[-room:]
        return data.decode("utf-8", "replace")

def reader(pipe, cap, proc):
    try:
        while True:
            chunk = pipe.read(8192)
            if not chunk:
                break
            cap.feed(chunk)
            if cap.exceeded:
                kill_group(proc)
                break
    except Exception:
        pass
    finally:
        try:
            pipe.close()
        except Exception:
            pass

def main():
    raw = sys.stdin.buffer.read(MAX_STDIN + 1)
    if len(raw) > MAX_STDIN:
        fail("LAB_STDIN_TOO_LARGE")
    try:
        payload = json.loads(raw.decode("utf-8"))
    except Exception:
        fail("LAB_STDIN_INVALID")
    if not isinstance(payload, dict):
        fail("LAB_STDIN_INVALID")
    command = payload.get("evalCommand")
    if not isinstance(command, list) or not all(isinstance(x, str) for x in command):
        fail("LAB_EVAL_COMMAND_FORBIDDEN")
    key = tuple(command)
    if key not in ALLOWED:
        fail("LAB_EVAL_COMMAND_FORBIDDEN")
    eval_file, binary_name = ALLOWED[key]
    timeout_seconds = payload.get("timeoutSeconds")
    if (not isinstance(timeout_seconds, int) or isinstance(timeout_seconds, bool)
            or timeout_seconds < 1 or timeout_seconds > 3600):
        fail("LAB_TIMEOUT_INVALID")
    files = payload.get("files")
    if not isinstance(files, list) or len(files) > MAX_FILES:
        fail("LAB_FILES_INVALID")
    seen = set()
    total = 0
    cleaned = []
    has_eval = False
    for entry in files:
        if not isinstance(entry, dict):
            fail("LAB_FILE_INVALID")
        path = safe_path(entry.get("path"))
        content = entry.get("content")
        if path is None:
            fail("LAB_PATH_FORBIDDEN")
        if path in seen:
            fail("LAB_DUPLICATE_PATH")
        if not isinstance(content, str):
            fail("LAB_FILE_CONTENT_INVALID")
        seen.add(path)
        data = content.encode("utf-8")
        total += len(data)
        if total > MAX_TOTAL:
            fail("LAB_CONTENT_TOO_LARGE")
        if path == eval_file:
            has_eval = True
        cleaned.append((path, data))
    if not has_eval:
        fail("LAB_EVAL_FILE_MISSING")

    try:
        if os.path.lexists(WORK):
            fail("LAB_WORK_EXISTS")
        os.makedirs(WORK, mode=0o700, exist_ok=False)
        os.chmod(WORK, 0o700)
        real_work = os.path.realpath(WORK)
        for path, data in cleaned:
            target = os.path.join(WORK, *path.split("/"))
            parent = os.path.dirname(target)
            os.makedirs(parent, mode=0o700, exist_ok=True)
            real_parent = os.path.realpath(parent)
            if real_parent != real_work and not real_parent.startswith(real_work + os.sep):
                fail("LAB_PATH_FORBIDDEN")
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
            if hasattr(os, "O_NOFOLLOW"):
                flags |= os.O_NOFOLLOW
            fd = os.open(target, flags, 0o600)
            try:
                with os.fdopen(fd, "wb") as handle:
                    handle.write(data)
            except Exception:
                try:
                    os.close(fd)
                except Exception:
                    pass
                raise
        # 写入完成后再次拒绝任何符号链接/特殊文件。
        for root, dirs, names in os.walk(WORK, followlinks=False):
            for name in list(dirs) + list(names):
                item = os.path.join(root, name)
                if os.path.islink(item):
                    fail("LAB_PATH_FORBIDDEN")

        binary = shutil.which(binary_name) or ("/usr/bin/python3" if binary_name == "python3" else "/usr/local/bin/node")
        if not binary or not os.path.isfile(binary):
            fail("LAB_BINARY_MISSING")
        clean_env = {
            "PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            "LANG": "C.UTF-8",
            "LC_ALL": "C.UTF-8",
            "HOME": WORK,
            "TMPDIR": WORK,
            "PYTHONDONTWRITEBYTECODE": "1",
            "PYTHONIOENCODING": "utf-8",
            "PYTHONUNBUFFERED": "1",
            "NODE_OPTIONS": "--max-old-space-size=256",
        }
        started = time.monotonic()
        proc = subprocess.Popen(
            [binary] + command[1:],
            cwd=WORK,
            env=clean_env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            close_fds=True,
            start_new_session=True,
        )
        out_cap = Capture()
        err_cap = Capture()
        t1 = threading.Thread(target=reader, args=(proc.stdout, out_cap, proc), daemon=True)
        t2 = threading.Thread(target=reader, args=(proc.stderr, err_cap, proc), daemon=True)
        t1.start()
        t2.start()
        timed_out = False
        deadline = started + float(timeout_seconds)
        while True:
            if out_cap.exceeded or err_cap.exceeded:
                kill_group(proc)
                break
            if time.monotonic() >= deadline:
                timed_out = True
                kill_group(proc)
                break
            try:
                proc.wait(timeout=0.05)
                break
            except subprocess.TimeoutExpired:
                continue
        try:
            proc.wait(timeout=3)
        except Exception:
            kill_group(proc)
        t1.join(timeout=1)
        t2.join(timeout=1)
        duration_ms = int((time.monotonic() - started) * 1000)
        error = None
        if out_cap.exceeded or err_cap.exceeded:
            error = "OUTPUT_LIMIT"
        result = {
            "exitCode": proc.returncode if proc.returncode is not None else -1,
            "stdout": out_cap.text(),
            "stderr": err_cap.text(),
            "timedOut": timed_out,
            "durationMs": max(0, duration_ms),
        }
        if error:
            result["error"] = error
        emit(result)
    finally:
        shutil.rmtree(WORK, ignore_errors=True)

if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:
        fail("LAB_RUNNER_EXCEPTION")
`;

export function buildLabDockerArgs(
  containerName: string,
  image = LAB_IMAGE,
): string[] {
  return [
    "run",
    "--rm",
    "--network=none",
    "--memory=512m",
    "--cpus=1",
    "--pids-limit=64",
    "--cap-drop=ALL",
    "--security-opt",
    "no-new-privileges:true",
    "--user",
    LAB_RUNNER_USER,
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,size=128m",
    "--name",
    containerName,
    "-i",
    image,
    "python3",
    "-I",
    "-B",
    "-c",
    LAB_PYTHON_LAUNCHER,
  ];
}

function dockerEnv(dockerHost?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const host = dockerHost ?? env.DOCKER_HOST;
  if (host) env.DOCKER_HOST = host;
  return env;
}

function spawnCapture(
  command: string,
  args: string[],
  options: {
    env: NodeJS.ProcessEnv;
    stdin?: string;
    timeoutMs: number;
    signal?: AbortSignal;
  },
): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: Buffer;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: NodeJS.ErrnoException;
}> {
  return new Promise((resolve) => {
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        env: options.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        code: null,
        signal: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        timedOut: false,
        aborted: false,
        spawnError: error as NodeJS.ErrnoException,
      });
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let aborted = Boolean(options.signal?.aborted);
    const finish = (
      code: number | null,
      sig: NodeJS.Signals | null,
      spawnError?: NodeJS.ErrnoException,
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        code,
        signal: sig,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err),
        timedOut,
        aborted,
        ...(spawnError ? { spawnError } : {}),
      });
    };
    const kill = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      const hard = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }, 1500);
      hard.unref?.();
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, Math.max(1, options.timeoutMs));
    timer.unref?.();
    child.on("error", (error) =>
      finish(null, null, error as NodeJS.ErrnoException),
    );
    child.stdout?.on("data", (chunk: Buffer) => {
      if (outBytes >= 1024 * 1024) return;
      const slice = chunk.subarray(0, 1024 * 1024 - outBytes);
      out.push(Buffer.from(slice));
      outBytes += slice.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (errBytes >= 1024 * 1024) return;
      const slice = chunk.subarray(0, 1024 * 1024 - errBytes);
      err.push(Buffer.from(slice));
      errBytes += slice.length;
    });
    child.on("close", (code, sig) => finish(code, sig));
    if (child.stdin) {
      child.stdin.on("error", () => undefined);
      if (options.stdin !== undefined) child.stdin.end(options.stdin, "utf8");
      else child.stdin.end();
    }
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function looksLikeDockerUnavailable(text: string): boolean {
  return /cannot connect to the docker daemon|is the docker daemon running|error during connect|no such image|unable to find image|pull access denied|docker: command not found/i.test(
    text,
  );
}

/**
 * 探测 Docker 与 `reinlab-account:local` 镜像是否可用。
 * 不可用时返回明确 `LAB_SANDBOX_UNAVAILABLE`。
 */
export async function probeLabSandbox(
  options: { dockerHost?: string; image?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<LabSandboxProbe> {
  const image = options.image ?? LAB_IMAGE;
  const dockerHost = options.dockerHost ?? process.env.DOCKER_HOST ?? null;
  const env = dockerEnv(options.dockerHost);
  const timeoutMs = Math.max(1000, options.timeoutMs ?? 8_000);
  const version = await spawnCapture(
    "docker",
    ["version", "--format", "{{.Server.Version}}"],
    { env, timeoutMs, ...(options.signal ? { signal: options.signal } : {}) },
  );
  if (version.spawnError) {
    return {
      available: false,
      code: "LAB_SANDBOX_UNAVAILABLE",
      image,
      dockerHost,
      message: `Docker 不可用：${version.spawnError.message}`,
    };
  }
  if (version.timedOut || version.aborted || version.code !== 0) {
    const detail = version.stderr.toString("utf8").trim().slice(0, 200);
    return {
      available: false,
      code: "LAB_SANDBOX_UNAVAILABLE",
      image,
      dockerHost,
      message: `Docker 不可用${detail ? `：${detail}` : "（守护进程无响应）"}`,
    };
  }
  const dockerVersion = version.stdout.toString("utf8").trim();
  const inspect = await spawnCapture(
    "docker",
    ["image", "inspect", image, "--format", "{{.Id}}"],
    { env, timeoutMs, ...(options.signal ? { signal: options.signal } : {}) },
  );
  if (inspect.spawnError || inspect.timedOut || inspect.aborted || inspect.code !== 0) {
    const detail = inspect.stderr.toString("utf8").trim().slice(0, 200);
    return {
      available: false,
      code: "LAB_SANDBOX_UNAVAILABLE",
      image,
      dockerHost,
      message: `隔离镜像 ${image} 不可用${detail ? `：${detail}` : ""}`,
    };
  }
  return {
    available: true,
    code: "OK",
    dockerVersion,
    image,
    imageId: inspect.stdout.toString("utf8").trim(),
    dockerHost,
  };
}

async function removeContainerBestEffort(
  containerName: string,
  dockerHost?: string,
): Promise<void> {
  await spawnCapture("docker", ["rm", "-f", containerName], {
    env: dockerEnv(dockerHost),
    timeoutMs: 8000,
  }).catch(() => undefined);
}

/** 清理指定实验室前缀遗留的临时容器（重领恢复时调用）。 */
export async function cleanupLabContainers(
  prefix: string,
  options: { dockerHost?: string } = {},
): Promise<void> {
  if (!prefix || !/^[A-Za-z0-9_.-]+$/.test(prefix)) return;
  const env = dockerEnv(options.dockerHost);
  const listed = await spawnCapture(
    "docker",
    ["ps", "-aq", "--filter", `name=${prefix}`],
    { env, timeoutMs: 8000 },
  ).catch(() => null);
  if (!listed || listed.code !== 0) return;
  const ids = listed.stdout
    .toString("utf8")
    .split(/\s+/)
    .map((entry) => entry.trim())
    .filter((entry) => /^[0-9a-f]{12,64}$/.test(entry));
  for (const id of ids.slice(0, 16)) {
    await spawnCapture("docker", ["rm", "-f", id], { env, timeoutMs: 8000 }).catch(
      () => undefined,
    );
  }
}

/** 默认 Docker 隔离执行器（一次性无网容器 + 取消时 rm -f）。 */
export const dockerLabExecRunner: LabExecRunner = async (request) => {
  const { containerName, dockerArgs, dockerHost, stdin, signal } = request;
  const started = Date.now();
  let removedOnAbort = false;
  const onAbort = () => {
    if (removedOnAbort) return;
    removedOnAbort = true;
    void removeContainerBestEffort(containerName, dockerHost);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    const result = await spawnCapture("docker", dockerArgs, {
      env: dockerEnv(dockerHost),
      stdin,
      timeoutMs: request.timeoutMs,
      ...(signal ? { signal } : {}),
    });
    const stderrText = result.stderr.toString("utf8");
    if (result.spawnError) {
      if ((result.spawnError as NodeJS.ErrnoException).code === "ENOENT")
        throw new LabSandboxUnavailableError("实验室隔离容器不可用：找不到 docker 命令。");
      throw new LabSandboxUnavailableError(
        `实验室隔离容器不可用：${result.spawnError.message}`,
      );
    }
    if (looksLikeDockerUnavailable(stderrText) || looksLikeDockerUnavailable(result.stdout.toString("utf8"))) {
      throw new LabSandboxUnavailableError(
        `实验室隔离容器不可用：${stderrText.trim().slice(0, 200) || "Docker 镜像缺失"}`,
      );
    }
    if (result.aborted || signal?.aborted) {
      void removeContainerBestEffort(containerName, dockerHost);
      return {
        exitCode: null,
        stdout: "",
        stderr: stderrText.slice(0, LAB_MAX_STREAM_BYTES),
        timedOut: false,
        durationMs: Math.max(0, Date.now() - started),
        errorCode: "LAB_CANCELLED",
      };
    }
    if (result.timedOut) {
      void removeContainerBestEffort(containerName, dockerHost);
      return {
        exitCode: null,
        stdout: "",
        stderr: stderrText.slice(0, LAB_MAX_STREAM_BYTES),
        timedOut: true,
        durationMs: Math.max(0, Date.now() - started),
        errorCode: "LAB_TIMEOUT",
      };
    }
    const rawOut = result.stdout.toString("utf8").trim();
    let parsed: Record<string, unknown> | null = null;
    if (rawOut) {
      try {
        const candidate = JSON.parse(rawOut);
        if (candidate && typeof candidate === "object" && !Array.isArray(candidate))
          parsed = candidate as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }
    if (!parsed) {
      return {
        exitCode: result.code,
        stdout: "",
        stderr: (stderrText || rawOut).slice(0, LAB_MAX_STREAM_BYTES),
        timedOut: false,
        durationMs: Math.max(0, Date.now() - started),
        errorCode: "LAB_EXEC_FAILED",
      };
    }
    const exitCode =
      parsed.exitCode === null || parsed.exitCode === undefined
        ? result.code
        : Number(parsed.exitCode);
    return {
      exitCode: Number.isFinite(exitCode) ? exitCode : null,
      stdout: typeof parsed.stdout === "string" ? parsed.stdout : "",
      stderr: typeof parsed.stderr === "string" ? parsed.stderr : "",
      timedOut: parsed.timedOut === true,
      durationMs:
        typeof parsed.durationMs === "number" && Number.isFinite(parsed.durationMs)
          ? Math.max(0, Math.round(parsed.durationMs))
          : Math.max(0, Date.now() - started),
      errorCode:
        typeof parsed.error === "string" && parsed.error
          ? parsed.error
          : null,
    };
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
};

export type RunLabExecOptions = {
  execRunner?: LabExecRunner;
  dockerHost?: string;
  image?: string;
  signal?: AbortSignal;
  containerName?: string;
  /** 自定义 runner 可跳过镜像探测；默认 Docker 执行前会探测一次。 */
  skipProbe?: boolean;
};

/**
 * 在隔离沙箱中执行一轮评测。校验失败抛普通 Error（调用方按轮次错误记录）；
 * Docker/镜像不可用抛 LabSandboxUnavailableError(code=LAB_SANDBOX_UNAVAILABLE)。
 */
export async function runLabExec(
  input: LabExecInput,
  options: RunLabExecOptions = {},
): Promise<LabExecResult> {
  const { files, evalCommand, timeoutSeconds } = validateLabExecInput(input);
  const signal = input.signal ?? options.signal;
  if (signal?.aborted) {
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      durationMs: 0,
      errorCode: "LAB_CANCELLED",
    };
  }
  const containerName =
    input.containerName ??
    options.containerName ??
    `reinlab-lab-${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{1,63}$/.test(containerName))
    throw new Error("LAB_CONTAINER_NAME_INVALID");
  const stdin = JSON.stringify({
    files: files.map((file) => ({ path: file.path, content: file.content })),
    evalCommand,
    timeoutSeconds,
  });
  const dockerArgs = buildLabDockerArgs(containerName, options.image ?? LAB_IMAGE);
  const timeoutMs = (timeoutSeconds + 15) * 1000;
  if (options.execRunner) {
    return options.execRunner({
      input: { ...input, files, evalCommand, timeoutSeconds, ...(signal ? { signal } : {}) },
      stdin,
      containerName,
      dockerArgs,
      ...(options.dockerHost ? { dockerHost: options.dockerHost } : {}),
      timeoutMs,
      ...(signal ? { signal } : {}),
    });
  }
  if (!options.skipProbe) {
    const probe = await probeLabSandbox({
      ...(options.dockerHost ? { dockerHost: options.dockerHost } : {}),
      ...(options.image ? { image: options.image } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!probe.available)
      throw new LabSandboxUnavailableError(probe.message);
  }
  return dockerLabExecRunner({
    input: { ...input, files, evalCommand, timeoutSeconds, ...(signal ? { signal } : {}) },
    stdin,
    containerName,
    dockerArgs,
    ...(options.dockerHost ? { dockerHost: options.dockerHost } : {}),
    timeoutMs,
    ...(signal ? { signal } : {}),
  });
}

export function labSandboxErrorMessage(error: unknown): string {
  return messageOf(error);
}
