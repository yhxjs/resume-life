import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupStaleRestoreDirectories, inspectRestoreStaging, RESTORE_DIRECTORY_PREFIX } from "../backup-staging-storage";

const systemTemp = path.resolve(os.tmpdir());
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(systemTemp, "backup-cleanup-test-"));
  vi.spyOn(os, "tmpdir").mockReturnValue(root);
});

function restoreDirectory(pid: number | null, ageMs: number): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), RESTORE_DIRECTORY_PREFIX));
  if (pid !== null) {
    fs.writeFileSync(path.join(directory, ".owner"), JSON.stringify({ pid, createdAt: Date.now() - ageMs }));
  }
  fs.writeFileSync(path.join(directory, "staging.db"), "synthetic private data");
  const modifiedAt = new Date(Date.now() - ageMs);
  fs.utimesSync(directory, modifiedAt, modifiedAt);
  return directory;
}

afterEach(() => {
  vi.restoreAllMocks();
  if (path.dirname(root) !== systemTemp || !path.basename(root).startsWith("backup-cleanup-test-")) {
    throw new Error("Unsafe test cleanup path");
  }
  fs.rmSync(root, { recursive: true, force: true });
});

it("只清扫过期且所属进程已退出的明文暂存目录", () => {
  const oldDead = restoreDirectory(999_999_999, 48 * 60 * 60 * 1000);
  const oldLive = restoreDirectory(process.pid, 48 * 60 * 60 * 1000);
  const recentDead = restoreDirectory(999_999_999, 60 * 60 * 1000);
  const unknownOwner = restoreDirectory(null, 48 * 60 * 60 * 1000);

  cleanupStaleRestoreDirectories();

  expect(fs.existsSync(oldDead)).toBe(false);
  expect(fs.existsSync(oldLive)).toBe(true);
  expect(fs.existsSync(recentDead)).toBe(true);
  expect(fs.existsSync(unknownOwner)).toBe(true);
});

it("并发清理先行回收同一目录时不输出清理失败", () => {
  const stale = restoreDirectory(999_999_999, 48 * 60 * 60 * 1000);
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementationOnce((source, destination) => {
    cleanupStaleRestoreDirectories();
    rename(source, destination);
  });

  cleanupStaleRestoreDirectories();

  expect(fs.existsSync(stale)).toBe(false);
  expect(fs.readdirSync(root)).toEqual([]);
  expect(warn).not.toHaveBeenCalled();
});

it("无法重命名暂存目录和根目录消失时分别报告故障", () => {
  const stale = restoreDirectory(999_999_999, 48 * 60 * 60 * 1000);
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  });
  cleanupStaleRestoreDirectories();
  expect(fs.existsSync(stale)).toBe(true);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('"operation":"cleanupStaleRestoreDirectory"'));

  warn.mockClear();
  vi.mocked(os.tmpdir).mockReturnValue(path.join(root, "missing"));
  cleanupStaleRestoreDirectories();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('"operation":"inspectRestoreRoot"'));
});

it("旧版隔离目录部分清理时保留归属，文件解除占用后立即继续", () => {
  const stale = restoreDirectory(999_999_999, 48 * 60 * 60 * 1000);
  const legacy = path.join(root, RESTORE_DIRECTORY_PREFIX + "stale-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
  fs.renameSync(stale, legacy);
  const remove = fs.rmSync;
  const busy = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
    if (path.basename(String(target)) === "staging.db") throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return remove(target, options);
  });
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  cleanupStaleRestoreDirectories();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('"operation":"cleanupStaleRestoreDirectory"'));
  const [claim] = fs.readdirSync(root);
  if (!claim) throw new Error("Missing cleanup claim after busy file");
  expect(claim).toContain("restore-claim-");
  expect(fs.readdirSync(path.join(root, claim)).sort()).toEqual([".owner", "staging.db"]);
  expect(inspectRestoreStaging().count).toBe(1);
  fs.utimesSync(path.join(root, claim), new Date(), new Date());

  busy.mockRestore();
  cleanupStaleRestoreDirectories();
  expect(fs.readdirSync(root)).toEqual([]);
});

it("移除归属后中断只清理同一身份的空目录", () => {
  const stale = restoreDirectory(999_999_999, 48 * 60 * 60 * 1000);
  const staleOther = restoreDirectory(null, 48 * 60 * 60 * 1000);
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(fs, "rmdirSync").mockImplementationOnce(() => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); });
  cleanupStaleRestoreDirectories();
  expect(fs.existsSync(stale)).toBe(false);
  expect(warn).toHaveBeenCalledTimes(1);
  const [claim] = fs.readdirSync(root).filter(name => name.includes("-claim-"));
  if (!claim) throw new Error("Missing cleanup claim after interrupted rmdir");
  const claimed = path.join(root, claim);
  expect(fs.readdirSync(claimed)).toEqual([]);
  fs.writeFileSync(path.join(claimed, "unknown"), "preserve");
  cleanupStaleRestoreDirectories();
  expect(fs.readdirSync(claimed)).toEqual(["unknown"]);
  fs.unlinkSync(path.join(claimed, "unknown"));

  cleanupStaleRestoreDirectories();
  expect(fs.readdirSync(root)).toEqual([path.basename(staleOther)]);
});
