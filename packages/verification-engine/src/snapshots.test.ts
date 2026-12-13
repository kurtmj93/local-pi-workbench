import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  FileManifestSnapshotStrategy,
  GitTempIndexSnapshotStrategy,
} from "./snapshots.js";

test("FileManifestSnapshotStrategy restores modified/deleted files and removes newly added files", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "manifest-snap-test-"));
  try {
    writeFileSync(path.join(dir, "keep.py"), "v1\n", "utf8");
    writeFileSync(path.join(dir, "delete_me.py"), "orig\n", "utf8");

    const strat = new FileManifestSnapshotStrategy();
    const snap = await strat.capture(dir);

    // Mutate workspace during a bad repair round.
    writeFileSync(path.join(dir, "keep.py"), "broken v2\n", "utf8");
    unlinkSync(path.join(dir, "delete_me.py"));
    writeFileSync(path.join(dir, "junk_new.py"), "junk\n", "utf8");

    const restored = await strat.restore(dir, snap);
    assert.equal(restored.restoredCount, 2);
    assert.equal(restored.removedCount, 1);
    assert.equal(readFileSync(path.join(dir, "keep.py"), "utf8"), "v1\n");
    assert.equal(readFileSync(path.join(dir, "delete_me.py"), "utf8"), "orig\n");
    assert.equal(existsSync(path.join(dir, "junk_new.py")), false);

    await strat.cleanup(snap);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GitTempIndexSnapshotStrategy restores tracked & untracked files without touching git stash or commits", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "git-snap-test-"));
  try {
    execFileSync("git", ["init"], { cwd: dir, windowsHide: true });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, windowsHide: true });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, windowsHide: true });
    writeFileSync(path.join(dir, "tracked.ts"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "tracked.ts"], { cwd: dir, windowsHide: true });
    execFileSync("git", ["commit", "-m", "init"], { cwd: dir, windowsHide: true });

    // Uncommitted edit + untracked file before repair.
    writeFileSync(path.join(dir, "tracked.ts"), "export const x = 2;\n", "utf8");
    writeFileSync(path.join(dir, "untracked.ts"), "export const y = 10;\n", "utf8");

    const strat = new GitTempIndexSnapshotStrategy();
    const snap = await strat.capture(dir);

    // Bad repair round breaks tracked, deletes untracked, adds junk.
    writeFileSync(path.join(dir, "tracked.ts"), "SYNTAX ERROR !!!\n", "utf8");
    unlinkSync(path.join(dir, "untracked.ts"));
    writeFileSync(path.join(dir, "bad_new.ts"), "bad\n", "utf8");

    const restored = await strat.restore(dir, snap);
    assert.equal(restored.removedCount, 1);
    assert.equal(readFileSync(path.join(dir, "tracked.ts"), "utf8"), "export const x = 2;\n");
    assert.equal(readFileSync(path.join(dir, "untracked.ts"), "utf8"), "export const y = 10;\n");
    assert.equal(existsSync(path.join(dir, "bad_new.ts")), false);

    // Verify user's git stash list is untouched.
    const stash = execFileSync("git", ["stash", "list"], { cwd: dir, encoding: "utf8", windowsHide: true });
    assert.equal(stash.trim(), "");

    await strat.cleanup(snap);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
