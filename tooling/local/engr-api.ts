import { spawn } from "node:child_process";
import { resolve } from "node:path";
import process from "node:process";

const PORT = Number(process.env.ENGR_V2_PORT || 4220);
const GATEWAY_PORT = Number(process.env.ENGR_GATEWAY_PORT || 4230);
const GATEWAY_URL = process.env.ENGR_GATEWAY_URL || `http://127.0.0.1:${GATEWAY_PORT}`;
const script = resolve("demos/engr-v2/server.mjs");
const child = spawn(process.execPath, [script], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    ENGR_V2_PORT: String(PORT),
    ENGR_GATEWAY_PORT: String(GATEWAY_PORT),
    ENGR_GATEWAY_URL: GATEWAY_URL,
  },
  stdio: "inherit",
});

const marker = process.argv.indexOf("--instance");
const instance = marker >= 0 ? process.argv[marker + 1] : "";

async function waitReady() {
  for (let i = 0; i < 60; i += 1) {
    if (child.exitCode !== null) process.exit(child.exitCode || 1);
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/health`, {
        signal: AbortSignal.timeout(1500),
      });
      if (r.ok) {
        if (
          process.connected &&
          process.send &&
          marker >= 0 &&
          /^[a-f0-9-]{36}$/.test(instance)
        ) {
          process.send({
            type: "reinlab.control.ready",
            instance,
            pid: process.pid,
            port: PORT,
          });
        }
        return;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  child.kill("SIGTERM");
  process.exit(1);
}

void waitReady();

child.on("exit", (code) => {
  process.exit(code ?? 0);
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    child.kill(sig);
  });
}
