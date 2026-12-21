/**
 * deps-config CLI：给 shell 脚本（openmaic-up.sh / chrome-cdp.sh）读取同一份解析结果。
 *
 * 用法：
 *   node --import tsx services/control/src/infra/deps-cli.ts path <id>
 *   node --import tsx services/control/src/infra/deps-cli.ts port <id>
 *   node --import tsx services/control/src/infra/deps-cli.ts json <id>
 *   node --import tsx services/control/src/infra/deps-cli.ts openmaic-sup
 *   node --import tsx services/control/src/infra/deps-cli.ts openmaic-pg-bin
 *   node --import tsx services/control/src/infra/deps-cli.ts chrome-bin
 */
import type { DepId } from "@reinlab/contracts";
import {
  DEP_IDS,
  defaultOpenmaicStateDir,
  isDepId,
  resolveChromeBin,
  resolveDependency,
  resolvePg16Bin,
} from "./deps-config";

const [command, rawId, ...rest] = process.argv.slice(2);

const fail = (message: string): never => {
  process.stderr.write(`${message}\n`);
  process.exit(1);
};

async function main() {
  if (command === "openmaic-sup") {
    process.stdout.write(`${defaultOpenmaicStateDir()}\n`);
    return;
  }
  if (command === "openmaic-pg-bin") {
    const bin = resolvePg16Bin();
    if (!bin) return fail("PG16_BIN_NOT_FOUND");
    process.stdout.write(`${bin}\n`);
    return;
  }
  if (command === "chrome-bin") {
    const bin = await resolveChromeBin();
    if (!bin || !bin.exists) return fail("CHROME_BIN_NOT_FOUND");
    process.stdout.write(`${bin.path}\n`);
    return;
  }
  if (!isDepId(rawId)) return fail(`USAGE: expected one of ${DEP_IDS.join(", ")}`);
  const id = rawId as DepId;
  if (command === "path") {
    const resolved = await resolveDependency(id);
    if (!resolved.path) return fail(`DEP_PATH_UNRESOLVED:${id}`);
    process.stdout.write(`${resolved.path}\n`);
    return;
  }
  if (command === "port") {
    const resolved = await resolveDependency(id);
    if (resolved.port === null) return fail(`DEP_PORT_UNSUPPORTED:${id}`);
    process.stdout.write(`${resolved.port}\n`);
    return;
  }
  if (command === "json") {
    const resolved = await resolveDependency(id);
    process.stdout.write(`${JSON.stringify(resolved)}\n`);
    return;
  }
  void rest;
  return fail("USAGE: path|port|json|openmaic-sup|openmaic-pg-bin|chrome-bin");
}

main().catch((error) => {
  fail(String((error as Error)?.message ?? error));
});
