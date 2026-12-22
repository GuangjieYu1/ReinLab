import { access, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanStorage, measurePathBytes, registerCleanableFile } from "./storage";

const createdDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "reinlab-storage-test-")));
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (createdDirs.length) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const exists = async (p: string) => {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
};

describe("storage 扫描与安全清理", () => {
  it("measurePathBytes 使用 lstat 不跟随符号链接且准确累加真实文件大小", async () => {
    const home = await makeTempHome();
    const targetDir = join(home, "scan");
    const outsideFile = join(home, "outside.bin");
    await mkdir(targetDir, { recursive: true });
    await writeFile(join(targetDir, "a.txt"), Buffer.alloc(1024, 65));
    await writeFile(outsideFile, Buffer.alloc(8192, 66));
    await symlink(outsideFile, join(targetDir, "link-out.bin"));

    const measured = await measurePathBytes(targetDir);
    expect(measured).toBe(1024);
  });

  it("cleanStorage 仅删除已结束任务的登记临时文件，跳过活动任务、软链与 junk 目录", async () => {
    const home = await makeTempHome();
    const stateDir = join(home, "state");
    const accountId = "11111111-1111-4111-8111-111111111111";
    const doneTaskId = "22222222-2222-4222-8222-222222222222";
    const activeTaskId = "33333333-3333-4333-8333-333333333333";

    const deps = {
      home,
      stateRoot: stateDir,
      env: { REINLAB_KERNEL_HOME: join(stateDir, "kernel") },
      tasks: async () => ({
        active: [activeTaskId],
        completed: [doneTaskId],
      }),
    };

    const tempAccountDir = join(stateDir, "temp", accountId);
    const junkDir = join(stateDir, "kernel", "swarm-data", "junk");
    await mkdir(tempAccountDir, { recursive: true });
    await mkdir(junkDir, { recursive: true });

    const doneFile = join(tempAccountDir, "done-artifact.tmp");
    const activeFile = join(tempAccountDir, "active-artifact.tmp");
    const junkFile = join(junkDir, "keep-me.json");
    const symlinkTarget = join(tempAccountDir, "link-to-junk.tmp");

    await writeFile(doneFile, "done-temp-bytes");
    await writeFile(activeFile, "active-temp-bytes");
    await writeFile(junkFile, '{"keep":true}');
    await symlink(junkFile, symlinkTarget);

    await registerCleanableFile({ kind: "completed_temp", accountId, taskId: doneTaskId, relativePath: "done-artifact.tmp", options: deps });
    await registerCleanableFile({ kind: "completed_temp", accountId, taskId: activeTaskId, relativePath: "active-artifact.tmp", options: deps });
    await registerCleanableFile({ kind: "completed_temp", accountId, taskId: doneTaskId, relativePath: "link-to-junk.tmp", options: deps });

    const result = await cleanStorage(accountId, "completed_temp", deps);
    expect(result.files).toBe(1);
    expect(result.bytes).toBe(Buffer.byteLength("done-temp-bytes"));
    expect(result.skipped).toBeGreaterThanOrEqual(2);

    expect(await exists(doneFile)).toBe(false);
    expect(await exists(activeFile)).toBe(true);
    expect(await exists(junkFile)).toBe(true);
    expect(await exists(symlinkTarget)).toBe(true);
  });
});
