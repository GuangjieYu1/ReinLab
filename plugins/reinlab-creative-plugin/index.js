// ReinLab 创作台三助手的 DSH 工具插件。
//
// 工具清单由控制面下发（/kernel/creative/tools?role=），插件只负责：
// 1) 按角色注册工具；2) 把调用连名字原样转发到控制面 /kernel/tool；
// 3) 不做任何业务判断——提议、落库、看板都由控制面既有代码执行。
import { defineTool } from "@deepseek-ai/dsh-tools";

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
const output = { schema: { type: "object", additionalProperties: true }, render: (_a, v) => text(v) };

export function apply(ctx, config) {
  const controlUrl = required(config, "controlUrl").replace(/\/+$/, "");
  const role = config.role === "writer" ? "writer" : config.role === "director" ? "director" : "advisor";
  const call = async (tool, args) => {
    const token = await readToken(config);
    const response = await fetch(`${controlUrl}/kernel/tool`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": token },
      body: JSON.stringify({ server: "creative", tool, args }),
      // 长工具（look / generate_map / fetch_map_source）在控制面那头自己限时；
      // 这里给足 30 分钟，避免插件先断。
      signal: AbortSignal.timeout(30 * 60_000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) return { error: String(body.message ?? body.error ?? `工具返回 ${response.status}`) };
    return body.result ?? {};
  };

  return (async () => {
    const token = await readToken(config);
    const response = await fetch(`${controlUrl}/kernel/creative/tools?role=${role}`, {
      headers: { "x-api-key": token },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      console.error(JSON.stringify({ code: "CREATIVE_TOOLS_UNAVAILABLE", status: response.status }));
      return;
    }
    const { tools = [] } = await response.json();
    for (const tool of tools) {
      ctx.tools.register(
        defineTool({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          output,
          ...(tool.timeoutMs ? { timeoutMs: tool.timeoutMs } : {}),
          async execute(args) {
            const result = await call(tool.name, args ?? {});
            return result.error ? { error: result.error } : result;
          },
        }),
      );
    }
  })();
}
