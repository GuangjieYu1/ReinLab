import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { getuid } from "node:process";
import { mkdir, statfs, lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve, join } from "node:path";
import {
  defaultModelEnvironment,
  parseSupabaseStatus,
  readPrivateEnv,
  writePrivateEnv,
} from "./config";
import { localPaths } from "./paths";
import { quietCommand } from "./process";
import { startLocalSupabase } from "./supabase-start";
import { setTimeout as delay } from "node:timers/promises";
import { acquireStartupLock } from "./startup-lock";
import { startControlProcess, stopOwnedControl } from "./control-process";
import { bootstrapLocalDatabase, reconcileAfterBootstrap } from "../../services/control/src/db/bootstrap";

import { localArgs } from "./args";
import { prepareLan } from "./lan";
import { ensureNode22 } from "./runtime";

/** 镜像里那些「内容一变就要重建」的文件：Dockerfile 与它 COPY 进去的东西。 */
async function accountImageContentKey(): Promise<string> {
  const inputs = [
    "infra/account/Dockerfile",
    "services/control/src/kernel/dsh/shim.mjs",
    "plugins/reinlab-read-plugin/index.js",
    "plugins/reinlab-read-plugin/restrict.patch.yml",
    "plugins/reinlab-read-plugin/container.patch.yml",
    "plugins/reinlab-swarm-plugin/index.js",
    "plugins/reinlab-creative-plugin/index.js",
  ];
  const hash = createHash("sha256");
  for (const file of inputs) {
    hash.update(file);
    hash.update(await readFile(resolve(file)));
  }
  return hash.digest("hex").slice(0, 16);
}

// 固定跑在项目工具链的 Node 22 上：Electron 直接报错，PATH 上的 node 不作为依据。
const scriptPath = resolve("tooling/local/up.ts");
const nodeBin = await ensureNode22(scriptPath);
process.env.REINLAB_CONTROL_LOG_DIR ??= localPaths().state;
const paths = localPaths(),
  credentialRoot = join(homedir(), ".local/state/reinlab/account-credentials");
const cliEnvironment = {
  HOME: homedir(),
  PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
  DOCKER_HOST:
    process.env.DOCKER_HOST ??
    (process.platform === "darwin"
      ? `unix://${homedir()}/.colima/reinlab/docker.sock`
      : "unix:///var/run/docker.sock"),
  DOCKER_CONFIG: join(paths.state, "docker-client"),
  SUPABASE_TELEMETRY_DISABLED: "1",
  DO_NOT_TRACK: "1",
  // The local runner must never trigger an implicit dependency install.
  npm_config_verify_deps_before_run: "false",
};
const step = (code: string) => console.log(JSON.stringify({ code }));
let startupLock: Awaited<ReturnType<typeof acquireStartupLock>> | undefined;

try {
  const args = localArgs(process.argv.slice(2), process.env);
  const realModels = args.realModels;
  if (
    process.versions.node.split(".")[0] !== "22" &&
    process.versions.node.split(".")[0] !== "24"
  )
    throw Error("LOCAL_NODE_VERSION_UNSUPPORTED");
  if (!/^unix:\/\/\//.test(cliEnvironment.DOCKER_HOST))
    throw Error("LOCAL_DOCKER_SOCKET_REQUIRED");
  startupLock = await acquireStartupLock();
  await mkdir(cliEnvironment.DOCKER_CONFIG, { recursive: true, mode: 0o700 });
  const disk = await statfs(paths.root);
  if (disk.bavail * disk.bsize < 5 * 1024 ** 3)
    throw Error("LOCAL_DISK_SPACE_REQUIRED");
  await mkdir(credentialRoot, { recursive: true, mode: 0o700 });
  const credentialStat = await lstat(credentialRoot);
  if (
    (await realpath(credentialRoot)) !== credentialRoot ||
    !credentialStat.isDirectory() ||
    credentialStat.uid !== getuid?.() ||
    (credentialStat.mode & 0o777) !== 0o700
  )
    throw Error("LOCAL_CREDENTIAL_ROOT_UNSAFE");
  if (process.platform === "darwin" && !process.env.DOCKER_HOST) {
    step("LOCAL_DOCKER_PROFILE_STARTING");
    await quietCommand(
      "colima",
      [
        "start",
        "--profile",
        "reinlab",
        "--activate=false",
        "--cpus",
        "4",
        "--memory",
        "6",
        "--disk",
        "20",
        "--vm-type",
        "vz",
        "--mount",
        paths.root,
        // 账户卷与 DSH 会话目录都在实例状态目录下：不把整棵状态目录按可写挂进 VM，
        // 容器里的 /opt/reinlab-account 会变成 VM 上的空目录（bind 源看不见），
        // dsh 于是在容器里 mkdir 失败（EACCES），页面侧表现为整轮直接失败。
        // 这个目录已经包含 account-credentials，不能再单独挂它（colima 拒绝重叠挂载）。
        "--mount",
        paths.state + ":w",
        "--mount-type",
        "virtiofs",
        "--ssh-config=false",
      ],
      { env: cliEnvironment, timeoutMs: 300000 },
    );
  }
  step("LOCAL_SUPABASE_STARTING");
  // The CLI is invoked directly: routing it through pnpm would also run the
  // package manager's dependency check, whose failure tore the stack down.
  const supabaseBin = resolve("node_modules/.bin/supabase");
  await startLocalSupabase(async () => {
    await quietCommand(supabaseBin, ["start", "--workdir", "infra"], {
      env: cliEnvironment,
    });
  }, delay);
  const status = parseSupabaseStatus(
    await quietCommand(supabaseBin, ["status", "--workdir", "infra", "-o", "json"], {
      env: cliEnvironment,
      timeoutMs: 30000,
    }),
  );
  let saved: Record<string, string> = {};
  try {
    saved = await readPrivateEnv(paths.setup);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const passwords = {
    app: saved.APP_PASSWORD ?? randomBytes(32).toString("base64url"),
    provisioner:
      saved.PROVISIONER_PASSWORD ?? randomBytes(32).toString("base64url"),
  };
  step("LOCAL_BUSINESS_MIGRATIONS");
  const database = await bootstrapLocalDatabase(status, passwords);
  // 上一次运行留下的执行体已经不在了：起控制面之前先把残留补成真实终态，
  // 免得有人还看到「运行中」却怎么都推不动。
  {
    const swept = await reconcileAfterBootstrap(status.databaseUrl);
    if (swept.interruptedRuns || swept.expiredRequests)
      console.log(JSON.stringify({ code: "LOCAL_RECONCILED", ...swept }));
  }
  const signingKey =
    saved.INTERNAL_SIGNING_KEY ?? randomBytes(32).toString("base64url");
  await writePrivateEnv(paths.setup, {
    DATABASE_URL: status.databaseUrl,
    APP_PASSWORD: passwords.app,
    PROVISIONER_PASSWORD: passwords.provisioner,
    SUPABASE_ANON_KEY: status.anonKey,
    INTERNAL_SIGNING_KEY: signingKey,
  });
  // 只有新内核：本机不再构建、也不再升级账户镜像。
  // 容器模式：dsh 跑在每账户容器里。默认保持宿主，验证通过后再改默认。
  // 第 3 项起，正式工具执行默认在每账户容器里跑（PRD 3.2：不回退宿主模式）。
  // 仍可用 REINLAB_KERNEL_TRANSPORT=host 临时回到宿主，便于对照排查。
  let kernelTransport: "host" | "container" =
    process.env.REINLAB_KERNEL_TRANSPORT === "host" ? "host" : "container";
  const accountImage = "reinlab-account:local";
  if (kernelTransport === "container") {
    step("LOCAL_ACCOUNT_IMAGE_CHECKING");
    // 镜像里装的是插件与内核 shim：内容一变就必须重建，否则老账户会一直用旧插件
    // （第一轮验收就踩过：容器里一个探索工具都没有）。
    const contentKey = await accountImageContentKey();
    const currentKey = await quietCommand(
      "docker",
      ["image", "inspect", "-f", '{{index .Config.Labels "reinlab.content"}}', accountImage],
      { env: cliEnvironment, timeoutMs: 20000 },
    )
      .then((out) => out.trim())
      .catch(() => "");
    if (currentKey !== contentKey) {
      step("LOCAL_ACCOUNT_IMAGE_BUILDING");
      try {
        await quietCommand(
          "docker",
          [
            "build",
            "-f",
            "infra/account/Dockerfile",
            "--label",
            `reinlab.content=${contentKey}`,
            "-t",
            accountImage,
            ".",
          ],
          { env: cliEnvironment, timeoutMs: 900000 },
        );
      } catch (error) {
        // 本机拉不到基础镜像（公司代理/证书拦截）时不让整栈起不来：默认回宿主跑，
        // 只有显式要求 container 时才照实失败。
        if (process.env.REINLAB_KERNEL_TRANSPORT === "container") throw error;
        kernelTransport = "host";
        step("LOCAL_ACCOUNT_IMAGE_FALLBACK_HOST");
      }
    }
  }
  const image = "host";
  if (realModels) {
    const keyFile = join(homedir(), ".config/reinlab/local.env"),
      info = await lstat(keyFile),
      parent = await lstat(join(homedir(), ".config/reinlab"));
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.nlink !== 1 ||
      info.uid !== getuid?.() ||
      (info.mode & 0o777) !== 0o600 ||
      !parent.isDirectory() ||
      (parent.mode & 0o777) !== 0o700 ||
      (await realpath(keyFile)) !== keyFile
    )
      throw Error("LOCAL_MODEL_KEY_FILE_UNSAFE");
  }
  await writePrivateEnv(paths.runtime, {
    ...defaultModelEnvironment(),
    DATABASE_URL_APP: database.databaseApp,
    DATABASE_URL_PROVISIONER: database.databaseProvisioner,
    SUPABASE_URL: status.apiUrl,
    SUPABASE_ANON_KEY: status.anonKey,
    STORAGE_SERVICE_TOKEN: database.storageToken,
    STORAGE_BUCKET: "reinlab",
    PROVISIONER_DRIVER: "docker",
    REINLAB_DOCKER_CREDENTIAL_DIR: join(
      credentialRoot,
      paths.state.split("/").at(-1)!,
    ),
    DOCKER_HOST: cliEnvironment.DOCKER_HOST,
    ACCOUNT_IMAGE: accountImage,
    REINLAB_ACCOUNT_IMAGE: accountImage,
    REINLAB_CONTROL_URL: "http://host.docker.internal:3001/",
    PORT: "3001",
    INTERNAL_SIGNING_KEY: signingKey,
    REINLAB_REAL_MODELS_ENABLED: realModels ? "1" : "0",
    REINLAB_KERNEL_HOME: join(paths.state, "kernel"),
    // Local runs use the host transport; the account-image path stays the
    // 默认仍是宿主；容器模式用 REINLAB_KERNEL_TRANSPORT=container 打开，
    // 打开时要求账户镜像已就绪（见下方 ensureAccountImage）。
    REINLAB_KERNEL_TRANSPORT: kernelTransport,
    // 内核拉起的 dsh 子进程也用同一个 Node 22。
    SHIM_NODE: nodeBin,
    // 17 返工：走用户的 opencodego 网关（base/key 在 ~/.config/reinlab/local.env），
    // 型号 deepseek-v4.1-flash；群研与内核同款。
    REINLAB_KERNEL_MODEL: process.env.REINLAB_KERNEL_MODEL ?? "deepseek-v4.1-flash",
    REINLAB_SWARM_MODEL: process.env.REINLAB_SWARM_MODEL ?? "deepseek-v4.1-flash",
    REINLAB_KERNEL_MAX_TOKENS: "32768",
  });
  await stopOwnedControl(paths.process, resolve("tooling/local/control.ts"));
  step("LOCAL_CONTROL_STARTING");
  await startControlProcess({
    script: resolve("tooling/local/control.ts"),
    cwd: paths.root,
    env: {
      ...cliEnvironment,
      SHIM_NODE: nodeBin,
      REINLAB_CONTROL_LOG_DIR: paths.state,
      // 创作台迁移开关：从启动命令原样带给控制面（不写进配置文件）。
      ...(process.env.REINLAB_CREATIVE_RUNTIME ? { REINLAB_CREATIVE_RUNTIME: process.env.REINLAB_CREATIVE_RUNTIME } : {}),
    },
    recordFile: paths.process,
    node: nodeBin,
  });
  await stopOwnedControl(
    join(paths.state, "frontend.json"),
    resolve("tooling/local/live-frontend.ts"),
  );
  if (realModels)
    await startControlProcess({
      script: resolve("tooling/local/live-frontend.ts"),
      cwd: paths.root,
      env: { ...cliEnvironment },
      recordFile: join(paths.state, "frontend.json"),
      port: 5183,
      node: nodeBin,
    });
  // ENGR 工程台后端 (:4220) 与远端测试代理网关 (:4230)：随 local:up 一起拉起，无需手动开终端。
  let engrOrigin: string | undefined;
  await stopOwnedControl(join(paths.state, "engr-gateway.json"), resolve("tooling/local/engr-gateway.ts"));
  await stopOwnedControl(join(paths.state, "engr-api.json"), resolve("tooling/local/engr-api.ts"));
  try {
    await startControlProcess({
      script: resolve("tooling/local/engr-api.ts"),
      cwd: paths.root,
      env: { ...cliEnvironment },
      recordFile: join(paths.state, "engr-api.json"),
      port: 4220,
      node: nodeBin,
    });
    await startControlProcess({
      script: resolve("tooling/local/engr-gateway.ts"),
      cwd: paths.root,
      env: { ...cliEnvironment },
      recordFile: join(paths.state, "engr-gateway.json"),
      port: 4230,
      node: nodeBin,
    });
    engrOrigin = "http://127.0.0.1:4230";
  } catch {
    // 工程台为增强子服务；若端口被外部手动实例占用或未安装依赖，不阻塞主控制面启动。
  }
  // 手机/iPad 用的可信局域网入口：固定主机名 + 本机 CA 签的证书 + 同源反代构建后的前端。
  let lan:
    | { origin: string; fallback: string; ca: string; note: string; device: string }
    | undefined;
  if (args.lan) {
    await stopOwnedControl(
      join(paths.state, "lan-server.json"),
      resolve("tooling/local/lan-server.ts"),
    );
    step("LOCAL_LAN_PREPARING");
    const site = await prepareLan({
      root: paths.root,
      state: paths.state,
      node: nodeBin,
      ...(args.lanHost ? { host: args.lanHost } : {}),
      ...(args.lanPort ? { port: args.lanPort } : {}),
    });
    await startControlProcess({
      script: resolve("tooling/local/lan-server.ts"),
      cwd: paths.root,
      env: {
        ...cliEnvironment,
        REINLAB_LAN_HOST: site.host,
        REINLAB_LAN_PORT: String(site.port),
        REINLAB_LAN_ADDRESS: site.address,
        REINLAB_LAN_CERT: site.cert,
        REINLAB_LAN_KEY: site.key,
        REINLAB_LAN_CA: site.ca,
        REINLAB_LAN_DIST: site.dist,
        REINLAB_CONTROL_PORT: "3001",
      },
      recordFile: join(paths.state, "lan-server.json"),
      port: site.port,
      node: nodeBin,
    });
    lan = {
      origin: `https://${site.host}:${site.port}`,
      fallback: `https://${site.address}:${site.port}`,
      ca: site.ca,
      note: site.note,
      device: `手机/iPad 第一次用：把 ${site.ca} 传到设备上装好，再到「设置 → 通用 → 关于本机 → 证书信任设置」里打开对 ReinLab Local CA 的完全信任；然后用 https://${site.host}:${site.port} 打开。`,
    };
  }
  console.log(
    JSON.stringify({
      code: "LOCAL_STACK_READY",
      control: "http://127.0.0.1:3001",
      supabase: status.apiUrl,
      studio: "http://127.0.0.1:54323",
      image,
      appliedMigrations: database.applied.length,
      credentials: "本机受保护状态目录；未输出任何值",
      stateDirectory: paths.state,
      realModels,
      ...(realModels ? { frontend: "http://127.0.0.1:5183" } : {}),
      ...(engrOrigin ? { engr: engrOrigin } : {}),
      ...(lan ? { lan } : {}),
    }),
  );
} catch (error) {
  const message = (error as Error)?.message;
  const failureCode = (error as { code?: unknown })?.code;
  console.error(
    JSON.stringify({
      code:
        typeof message === "string" && /^LOCAL_[A-Z_]+$/.test(message)
          ? message
          : typeof failureCode === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(failureCode)
            ? failureCode
            : "LOCAL_UP_FAILED",
      message: "本地环境尚未就绪；不会用fixture替代。",
    }),
  );
  process.exitCode = 1;
} finally {
  await startupLock?.release();
}
