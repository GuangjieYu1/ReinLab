// ReinLab 创作台三助手的 DSH 工具插件。
//
// 工具清单由控制面下发（/kernel/creative/tools?role=），插件只负责：
// 1) 按角色注册工具；2) 把调用连名字原样转发到控制面 /kernel/tool；
// 3) 不做任何业务判断——提议、落库、看板都由控制面既有代码执行。
import { defineTool } from "@deepseek-ai/dsh-tools";
import { readFileSync } from "node:fs";

export const name = "reinlab-creative";
export const inject = ["tools"];

function required(config, key) {
  const value = config && config[key];
  if (typeof value !== "string" || value.trim() === "")
    throw new Error(`reinlab-creative-plugin: missing config ${key}`);
  return value;
}

async function readToken(config) {
  if (typeof config.token === "string" && config.token.trim() !== "") return config.token.trim();
  const { readFile } = await import("node:fs/promises");
  const token = (await readFile(required(config, "tokenFile"), "utf8")).trim();
  if (!token) throw new Error("reinlab-creative-plugin: empty run token");
  return token;
}

const text = (value) => [{ type: "text", text: JSON.stringify(value) }];
const output = {
  schema: { type: "object", additionalProperties: true },
  render: (_a, v) => (Array.isArray(v && v.blocks) ? v.blocks : text(v)),
};

export function apply(ctx, config) {
  const controlUrl = required(config, "controlUrl").replace(/\/+$/, "");
  const role =
    config.role === "companion"
      ? "companion"
      : config.role === "writer"
        ? "writer"
        : config.role === "director"
          ? "director"
          : "advisor";
  const call = async (tool, args) => {
    const token = await readToken(config);
    const idempotent = tool === "focus_canvas" || tool === "vault_browse" || tool === "read_world" || tool === "read_novel" || tool === "read_stage" || tool === "inspect_place_refs" || tool === "read_stage_space";
    let response;
    for (let attempt = 0; attempt < (idempotent ? 2 : 1); attempt += 1) {
      try {
        response = await fetch(`${controlUrl}/kernel/tool`, {
          method: "POST",
          // 显式关闭长连接，避免长任务间隙 Node undici 复用已被服务端回收的空闲连接导致 fetch failed
          headers: { "content-type": "application/json", "x-api-key": token, connection: "close" },
          body: JSON.stringify({ server: "creative", tool, args }),
          // 长工具（look / generate_map / fetch_map_source）在控制面那头自己限时；
          // 这里给足 30 分钟，避免插件先断。
          signal: AbortSignal.timeout(30 * 60_000),
        });
        break;
      } catch (error) {
        if (attempt === 0 && idempotent) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        throw error;
      }
    }
    const body = await response.json().catch(() => ({}));
    if (!response.ok) return { error: String(body.message ?? body.error ?? `工具返回 ${response.status}`) };
    return body.result ?? {};
  };

  const tools = (() => {
    if (typeof config.toolsFile === "string" && config.toolsFile.trim() !== "") {
      try {
        const parsed = JSON.parse(readFileSync(config.toolsFile, "utf8"));
        if (!Array.isArray(parsed) || parsed.length === 0) {
          console.error(JSON.stringify({ code: "CREATIVE_TOOLS_EMPTY_FILE", toolsFile: config.toolsFile }));
        }
        return parsed;
      } catch (error) {
        console.error(JSON.stringify({ code: "CREATIVE_TOOLS_LOAD_FAILED", toolsFile: config.toolsFile, message: String(error?.message ?? error).slice(0, 200) }));
        throw error;
      }
    }
    return [];
  })();
  if (!tools.length) console.error(JSON.stringify({ code: "CREATIVE_TOOLS_EMPTY", toolsFile: config.toolsFile ?? null }));
  for (const tool of tools) {
    try {
    ctx.tools.register(
      defineTool({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        output,
        ...(tool.timeoutMs ? { timeoutMs: tool.timeoutMs } : {}),
        async execute(args) {
          // 看板截图 / 实景参考图：控制面把图片一起回来，这里交附件服务换成图片块，模型直接看图。
          const payload = { ...(args ?? {}), ...(config.directImage && (tool.name === "look" || tool.name === "inspect_place_refs" || tool.name === "read_stage_space" || tool.name === "preview_shot_frames") ? { __directImage: true } : {}) };
          const result = await call(tool.name, payload);
          if (result.error) return { error: result.error };
          if (result.image && result.image.base64) {
            const attachments = ctx.get("attachments");
            if (attachments) {
              const ref = await attachments.saveImage({
                data: Buffer.from(result.image.base64, "base64"),
                mediaType: result.image.mime || "image/png",
                name: "board.png",
              });
              return { text: result.text, blocks: [{ type: "text", text: result.text }, { type: "image", attachment: ref }] };
            }
          }
          return result;
        },
      }),
    );
    } catch (error) {
      console.error(JSON.stringify({ code: "CREATIVE_TOOL_REGISTER_FAILED", tool: tool?.name ?? null, message: String(error?.message ?? error).slice(0, 300) }));
      throw error;
    }
  }

}
