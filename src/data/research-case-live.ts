// 研究案卷工作台 live API 客户端（55a §6）。
// 统一复用 research-live.ts 的 request / requestBinary / sessionGeneration，
// 写操作均携带 CSRF + Idempotency-Key，二进制下载自动释放 ObjectURL。
import type { Research } from "../../packages/contracts/src/index";
import { request, requestBinary, sessionGeneration } from "./research-live";

type Req = typeof request;
type ReqBin = typeof requestBinary;

export type ResearchCaseClient = ReturnType<typeof createResearchCaseClient>;

function qs(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

function parseFilename(headers: Headers, fallback: string): string {
  const disp = headers.get("content-disposition") ?? "";
  const star = disp.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^["']|["']$/g, ""));
    } catch {
      /* ignore malformed filename* */
    }
  }
  const plain = disp.match(/filename\s*=\s*"?([^";]+)"?/i);
  if (plain) return plain[1].trim();
  return fallback;
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function createResearchCaseClient(
  ports: { request: Req; requestBinary: ReqBin } = { request, requestBinary },
) {
  const enc = encodeURIComponent;
  const R = "/v1/research";
  const C = (dossierId: string) => `${R}/cases/${enc(dossierId)}`;
  const L = (dossierId: string, labRunId: string) => `${C(dossierId)}/lab-runs/${enc(labRunId)}`;

  return {
    generation: sessionGeneration,

    listCases(params?: { cursor?: string; limit?: number }): Promise<Research.Page<Research.Row>> {
      return ports.request("GET", `${R}/cases${qs(params ?? {})}`);
    },

    getCase(dossierId: string): Promise<Research.Detail> {
      return ports.request("GET", C(dossierId));
    },

    listSkills(): Promise<{ items: Research.Skill[] }> {
      return ports.request("GET", `${R}/skills`);
    },

    getSkill(slug: string): Promise<Research.Skill> {
      return ports.request("GET", `${R}/skills/${enc(slug)}`);
    },

    createSkill(template: Research.Template, idempotencyKey?: string): Promise<Research.Skill> {
      return ports.request("POST", `${R}/skills`, template, idempotencyKey);
    },

    updateSkill(
      slug: string,
      body: Omit<Research.Template, "slug"> & { revision: number },
      idempotencyKey?: string,
    ): Promise<Research.Skill> {
      return ports.request("PUT", `${R}/skills/${enc(slug)}`, body, idempotencyKey);
    },

    deleteSkill(slug: string, revision: number, idempotencyKey?: string): Promise<{ deleted: true }> {
      return ports.request("DELETE", `${R}/skills/${enc(slug)}`, { revision }, idempotencyKey);
    },

    interview(dossierId: string, turn: Research.Turn, idempotencyKey?: string): Promise<Research.Interview> {
      return ports.request("POST", `${C(dossierId)}/interview`, turn, idempotencyKey);
    },

    launchFromBlueprint(
      dossierId: string,
      launch: Research.Launch,
      idempotencyKey?: string,
    ): Promise<Research.Started> {
      return ports.request("POST", `${C(dossierId)}/launch-from-blueprint`, launch, idempotencyKey);
    },

    supplement(
      dossierId: string,
      body: { version: number; gapId: string },
      idempotencyKey?: string,
    ): Promise<Research.Started> {
      return ports.request("POST", `${C(dossierId)}/supplement`, body, idempotencyKey);
    },

    listMasters(
      dossierId: string,
      params?: { cursor?: string; limit?: number },
    ): Promise<Research.Page<Research.Head>> {
      return ports.request("GET", `${C(dossierId)}/masters${qs(params ?? {})}`);
    },

    getMaster(
      dossierId: string,
      version: number | "active" = "active",
    ): Promise<{ master: Research.Master | null; previousMarkdown: string | null; previousCitations: Research.Citation[] }> {
      return ports.request("GET", `${C(dossierId)}/masters/${version}`);
    },

    compileMaster(dossierId: string, idempotencyKey?: string): Promise<{ compileSeq: string }> {
      return ports.request("POST", `${C(dossierId)}/compile`, {}, idempotencyKey);
    },

    restoreMaster(
      dossierId: string,
      version: number,
      expectedActive: number,
      idempotencyKey?: string,
    ): Promise<Research.Reading> {
      return ports.request("POST", `${C(dossierId)}/masters/${version}/restore`, { expectedActive }, idempotencyKey);
    },

    async exportMaster(
      dossierId: string,
      version: number,
      format: "md" | "docx" | "bundle",
      fallbackName?: string,
    ): Promise<{ blob: Blob; filename: string }> {
      const { blob, headers } = await ports.requestBinary(
        "GET",
        `${C(dossierId)}/masters/${version}/export${qs({ format })}`,
      );
      const ext = format === "bundle" ? "zip" : format;
      const filename = parseFilename(headers, fallbackName ?? `master-v${version}.${ext}`);
      return { blob, filename };
    },

    queryVault(dossierId: string, query?: Research.VaultQuery): Promise<Research.Page<Research.Entry>> {
      return ports.request("GET", `${C(dossierId)}/vault${qs(query ?? {})}`);
    },

    async downloadJunk(
      dossierId: string,
      runId: string,
      junkId: string,
      fallbackName?: string,
    ): Promise<{ blob: Blob; filename: string }> {
      const { blob, headers } = await ports.requestBinary(
        "GET",
        `${C(dossierId)}/vault/junk/${enc(runId)}/${enc(junkId)}`,
      );
      const filename = parseFilename(headers, fallbackName ?? `junk-${junkId.slice(0, 8)}.bin`);
      return { blob, filename };
    },

    createLabRun(dossierId: string, input: Research.LabInput, idempotencyKey?: string): Promise<Research.Lab> {
      return ports.request("POST", `${C(dossierId)}/lab-runs`, input, idempotencyKey);
    },

    listLabRuns(
      dossierId: string,
      params?: { cursor?: string; limit?: number },
    ): Promise<Research.Page<Research.Lab>> {
      return ports.request("GET", `${C(dossierId)}/lab-runs${qs(params ?? {})}`);
    },

    getLabRun(dossierId: string, labRunId: string): Promise<Research.Lab> {
      return ports.request("GET", L(dossierId, labRunId));
    },

    listLabIterations(dossierId: string, labRunId: string, after = -1): Promise<{ items: Research.Iteration[] }> {
      return ports.request("GET", `${L(dossierId, labRunId)}/iterations${qs({ after })}`);
    },

    cancelLabRun(dossierId: string, labRunId: string, idempotencyKey?: string): Promise<Research.Lab> {
      return ports.request("POST", `${L(dossierId, labRunId)}/cancel`, {}, idempotencyKey);
    },

    fuseLabRun(
      dossierId: string,
      labRunId: string,
      idempotencyKey?: string,
    ): Promise<{ labRunId: string; fuseRequested: true }> {
      return ports.request("POST", `${L(dossierId, labRunId)}/fuse`, {}, idempotencyKey);
    },
  };
}

export const liveResearchCaseClient = createResearchCaseClient();
