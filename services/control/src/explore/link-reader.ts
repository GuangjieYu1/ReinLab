/**
 * 探索台链接读取适配层。
 *
 * 只读社媒检索与动态链接深读核心已迁入 sensing/links（共用感知层）。
 * 这里保留探索台原有导出名、类型与签名；Chrome/CDP 状态探测只留在探索台。
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { listSites } from "../creative/browser";

const execFileAsync = promisify(execFile);

export {
  assertPublicHttpUrl,
  assertPublicUrl,
  detectPlatform,
  readExploreLink,
  searchSocialPosts,
  type ReadLinkImage,
  type ReadLinkResult,
  type SocialSearchHit,
  type SocialSearchResult,
} from "../sensing/links";

export type LinkReaderStatus = {
  opencli: { installed: boolean; bin: string | null; version: string | null; bridgeConnected: boolean; hint?: string };
  chromeCdp: { available: boolean; endpoint: string | null; hint?: string };
  galleryDl: { installed: boolean; bin: string | null };
  ytDlp: { installed: boolean; bin: string | null };
  localProfileSites: string[];
};

function extraBinDirs(): string[] {
  const dirs = [
    dirname(process.execPath),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(homedir(), ".local/bin"),
    join(homedir(), ".local/share/reinlab/toolchains/node-v22.23.3-darwin-arm64/bin"),
  ];
  const envPath = (process.env.PATH ?? "").split(":").filter(Boolean);
  return [...new Set([...dirs, ...envPath])];
}

function findBinary(name: string): string | null {
  for (const dir of extraBinDirs()) {
    const full = join(dir, name);
    if (existsSync(full)) return full;
  }
  return null;
}

function execEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PATH: extraBinDirs().join(":") };
}

/**
 * 探测 ReinLab 专用无弹窗 Chrome CDP 地址（显式 URL → 9223 专用端口 → 9222；
 * 默认不触碰日常 Chrome DevToolsActivePort，避免 Chrome 136+ 反复弹远程调试确认框）。
 */
export async function discoverChromeCdpEndpoint(): Promise<string | null> {
  const envUrl = (process.env.REINLAB_CHROME_CDP_URL ?? "").trim();
  if (envUrl) return envUrl;

  const preferredPort = Number(process.env.REINLAB_CHROME_CDP_PORT ?? 9223);
  const candidatePorts = [
    ...(Number.isFinite(preferredPort) && preferredPort > 0 ? [preferredPort] : [9223]),
    9222,
  ].filter((port, idx, arr) => arr.indexOf(port) === idx);

  for (const port of candidatePorts) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(800) });
      if (r.ok) {
        const j = (await r.json()) as { webSocketDebuggerUrl?: string };
        if (j.webSocketDebuggerUrl) return `http://127.0.0.1:${port}`;
      }
    } catch {
      // port not listening
    }
  }

  if (process.env.REINLAB_CHROME_ALLOW_DEFAULT_PROFILE !== "1") return null;

  const activePortFiles = [
    join(homedir(), "Library/Application Support/Google/Chrome/DevToolsActivePort"),
    join(homedir(), "Library/Application Support/Google/Chrome Canary/DevToolsActivePort"),
    join(homedir(), "Library/Application Support/Chromium/DevToolsActivePort"),
    join(homedir(), ".config/google-chrome/DevToolsActivePort"),
  ];
  for (const f of activePortFiles) {
    if (!existsSync(f)) continue;
    try {
      const lines = (await readFile(f, "utf8")).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const port = Number(lines[0]);
      const wsPath = lines[1];
      if (Number.isFinite(port) && port > 0 && wsPath?.startsWith("/")) {
        const probe = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(700) }).catch(() => null);
        if (probe?.ok) return `http://127.0.0.1:${port}`;
        return `ws://127.0.0.1:${port}${wsPath}`;
      }
    } catch {
      // ignore stale file
    }
  }
  return null;
}

/** 查询当前宿主机的多平台读取通道健康度（用于设置页/探活提示）。 */
export async function detectLinkReaderStatus(): Promise<LinkReaderStatus> {
  const opencliBin = findBinary("opencli");
  const galleryBin = findBinary("gallery-dl");
  const ytDlpBin = findBinary("yt-dlp");
  const [cdp, sites, opencliInfo] = await Promise.all([
    discoverChromeCdpEndpoint(),
    listSites({}).catch(() => ({ sites: [] })),
    (async () => {
      if (!opencliBin) return { version: null as string | null, bridgeConnected: false, hint: "未安装 @jackwener/opencli" };
      try {
        const { stdout } = await execFileAsync(opencliBin, ["doctor"], {
          timeout: 6_000,
          env: execEnv(),
          maxBuffer: 512 * 1024,
        });
        const parsed = JSON.parse(stdout) as {
          data?: { cliVersion?: string; extensionConnected?: boolean; connectivity?: { ok?: boolean } };
        };
        const connected = Boolean(parsed?.data?.extensionConnected || parsed?.data?.connectivity?.ok);
        return {
          version: parsed?.data?.cliVersion ?? null,
          bridgeConnected: connected,
          hint: connected
            ? undefined
            : "已在 Chrome 装好 OpenCLI Browser Bridge 扩展后即可免风控读取小红书/B站/Ins",
        };
      } catch {
        return {
          version: null,
          bridgeConnected: false,
          hint: "需在 Chrome 加载 OpenCLI Browser Bridge 扩展以启用桥接",
        };
      }
    })(),
  ]);

  return {
    opencli: {
      installed: Boolean(opencliBin),
      bin: opencliBin,
      version: opencliInfo.version,
      bridgeConnected: opencliInfo.bridgeConnected,
      ...(opencliInfo.hint ? { hint: opencliInfo.hint } : {}),
    },
    chromeCdp: {
      available: Boolean(cdp),
      endpoint: cdp,
      ...(!cdp ? { hint: "运行 pnpm chrome:cdp 启动 ReinLab 专用 9223 无弹窗 Chrome 窗口并登录一次即可直连" } : {}),
    },
    galleryDl: { installed: Boolean(galleryBin), bin: galleryBin },
    ytDlp: { installed: Boolean(ytDlpBin), bin: ytDlpBin },
    localProfileSites: sites.sites.map((s) => s.domain).slice(0, 20),
  };
}
