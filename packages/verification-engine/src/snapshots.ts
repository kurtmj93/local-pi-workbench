import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { RestoreResult, SnapshotHandle, SnapshotStrategy } from "./types.js";

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  "dist",
  ".pi-workbench-previews",
  ".pytest_cache",
]);

const MAX_MANIFEST_FILE_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST_FILES = 2000;

async function runGit(
  cwd: string,
  args: string[],
  envExtra?: Record<string, string>,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      "git",
      ["-c", "core.autocrlf=false", "-c", "core.safecrlf=false", ...args],
      {
        cwd,
        env: { ...process.env, ...envExtra },
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      },
    );
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: String(e.stdout ?? "").trim(),
      stderr: String(e.stderr ?? e.message ?? "").trim(),
    };
  }
}

export async function isGitWorkspace(workspaceDir: string): Promise<boolean> {
  const res = await runGit(workspaceDir, ["rev-parse", "--is-inside-work-tree"]);
  return res.ok && res.stdout === "true";
}

function collectWorkspaceFiles(
  root: string,
  relPrefix = "",
  out: string[] = [],
): string[] {
  if (out.length >= MAX_MANIFEST_FILES) return out;
  const dir = relPrefix ? path.join(root, relPrefix) : root;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (out.length >= MAX_MANIFEST_FILES) break;
    if (SKIP_DIRS.has(entry.name)) continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      collectWorkspaceFiles(root, rel, out);
    } else if (entry.isFile()) {
      try {
        const st = statSync(path.join(root, rel));
        if (st.size <= MAX_MANIFEST_FILE_BYTES) {
          out.push(rel);
        }
      } catch {
        // Ignore transient unreadable file.
      }
    }
  }
  return out;
}

/**
 * Non-destructive Git snapshot strategy:
 * Uses a private temporary `GIT_INDEX_FILE` + `git write-tree` so tracked AND
 * untracked changes are snapshotted atomically without modifying the user's real
 * git index, commit history, or `git stash list`.
 */
export class GitTempIndexSnapshotStrategy implements SnapshotStrategy {
  readonly kind = "git" as const;

  async capture(workspaceDir: string): Promise<SnapshotHandle> {
    const id = `git-${randomUUID().slice(0, 8)}`;
    const scratchDir = path.join(tmpdir(), `pi-wb-snap-${id}`);
    mkdirSync(scratchDir, { recursive: true });
    const tempIndex = path.join(scratchDir, "index");

    const env = { GIT_INDEX_FILE: tempIndex };
    // Seed temp index from HEAD if present; otherwise empty index (brand-new repo).
    await runGit(workspaceDir, ["read-tree", "HEAD"], env);
    const addRes = await runGit(workspaceDir, ["add", "-A"], env);
    if (!addRes.ok) {
      rmSync(scratchDir, { recursive: true, force: true });
      throw new Error(`git snapshot add failed: ${addRes.stderr}`);
    }
    const treeRes = await runGit(workspaceDir, ["write-tree"], env);
    if (!treeRes.ok || !treeRes.stdout) {
      rmSync(scratchDir, { recursive: true, force: true });
      throw new Error(`git snapshot write-tree failed: ${treeRes.stderr}`);
    }
    const filesRes = await runGit(workspaceDir, ["ls-files", "-z"], env);
    const snapFiles = filesRes.ok
      ? filesRes.stdout.split("\0").filter(Boolean)
      : [];

    return {
      id,
      strategy: "git",
      createdAt: Date.now(),
      meta: {
        scratchDir,
        tempIndex,
        treeHash: treeRes.stdout,
        snapFiles,
      },
    };
  }

  async restore(workspaceDir: string, handle: SnapshotHandle): Promise<RestoreResult> {
    const treeHash = String(handle.meta.treeHash ?? "");
    const tempIndex = String(handle.meta.tempIndex ?? "");
    const snapFiles = new Set(
      Array.isArray(handle.meta.snapFiles) ? (handle.meta.snapFiles as string[]) : [],
    );
    if (!treeHash || !tempIndex) {
      throw new Error("Invalid git snapshot handle");
    }

    // List current working-tree files (tracked + untracked, excluding ignored) so we can
    // remove files that were newly created during the failed repair round.
    const currentFilesRes = await runGit(workspaceDir, [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
    ]);
    const currentFiles = currentFilesRes.ok
      ? currentFilesRes.stdout.split("\0").filter(Boolean)
      : [];

    let removedCount = 0;
    for (const rel of currentFiles) {
      if (!snapFiles.has(rel)) {
        const abs = path.join(workspaceDir, rel);
        try {
          if (existsSync(abs)) {
            unlinkSync(abs);
            removedCount += 1;
          }
        } catch {
          // Best-effort removal of newly created file.
        }
      }
    }

    // Restore all snapshotted files directly from the saved tree into the working tree
    // using the temporary index (leaving the user's real .git/index untouched!).
    const env = { GIT_INDEX_FILE: tempIndex };
    const rt = await runGit(workspaceDir, ["read-tree", treeHash], env);
    if (!rt.ok) {
      throw new Error(`git restore read-tree failed: ${rt.stderr}`);
    }
    const co = await runGit(workspaceDir, ["checkout-index", "-a", "-f"], env);
    if (!co.ok) {
      throw new Error(`git restore checkout-index failed: ${co.stderr}`);
    }

    return {
      restoredCount: snapFiles.size,
      removedCount,
      summary: `Restored ${snapFiles.size} file(s) from git tree ${treeHash.slice(0, 8)} (removed ${removedCount} new file(s))`,
    };
  }

  async cleanup(handle: SnapshotHandle): Promise<void> {
    const scratchDir = typeof handle.meta.scratchDir === "string" ? handle.meta.scratchDir : "";
    if (scratchDir) {
      try {
        rmSync(scratchDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}

/**
 * File-manifest snapshot strategy for non-git workspaces (e.g. Blender asset folders):
 * Copies existing workspace files into a temp snapshot dir and removes newly added
 * files on rollback.
 */
export class FileManifestSnapshotStrategy implements SnapshotStrategy {
  readonly kind = "file-manifest" as const;

  async capture(
    workspaceDir: string,
    opts?: { includePaths?: string[] },
  ): Promise<SnapshotHandle> {
    const id = `manifest-${randomUUID().slice(0, 8)}`;
    const backupDir = path.join(tmpdir(), `pi-wb-snap-${id}`);
    mkdirSync(backupDir, { recursive: true });

    const relPaths =
      opts?.includePaths && opts.includePaths.length > 0
        ? Array.from(
            new Set(
              opts.includePaths.map((p) =>
                path.isAbsolute(p)
                  ? path.relative(workspaceDir, p).replace(/\\/g, "/")
                  : p.replace(/\\/g, "/"),
              ),
            ),
          ).filter((rel) => rel && !rel.startsWith(".."))
        : collectWorkspaceFiles(workspaceDir);

    const manifest: Record<string, string> = {};
    let idx = 0;
    for (const rel of relPaths) {
      const abs = path.join(workspaceDir, rel);
      try {
        const st = statSync(abs);
        if (!st.isFile() || st.size > MAX_MANIFEST_FILE_BYTES) continue;
        const slot = `f_${idx++}`;
        copyFileSync(abs, path.join(backupDir, slot));
        manifest[rel] = slot;
      } catch {
        // Skip unreadable/missing paths.
      }
    }
    writeFileSync(path.join(backupDir, "manifest.json"), JSON.stringify(manifest), "utf8");

    return {
      id,
      strategy: "file-manifest",
      createdAt: Date.now(),
      meta: {
        backupDir,
        scoped: Boolean(opts?.includePaths && opts.includePaths.length > 0),
        fileCount: Object.keys(manifest).length,
      },
    };
  }

  async restore(workspaceDir: string, handle: SnapshotHandle): Promise<RestoreResult> {
    const backupDir = String(handle.meta.backupDir ?? "");
    const scoped = Boolean(handle.meta.scoped);
    const manifestPath = path.join(backupDir, "manifest.json");
    if (!existsSync(manifestPath)) {
      return { restoredCount: 0, removedCount: 0, summary: "No snapshot manifest found" };
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, string>;

    let removedCount = 0;
    if (!scoped) {
      const current = collectWorkspaceFiles(workspaceDir);
      for (const rel of current) {
        if (!(rel in manifest)) {
          try {
            unlinkSync(path.join(workspaceDir, rel));
            removedCount += 1;
          } catch {
            // Best-effort cleanup.
          }
        }
      }
    }

    let restoredCount = 0;
    for (const [rel, slot] of Object.entries(manifest)) {
      const src = path.join(backupDir, slot);
      const dst = path.join(workspaceDir, rel);
      if (existsSync(src)) {
        mkdirSync(path.dirname(dst), { recursive: true });
        copyFileSync(src, dst);
        restoredCount += 1;
      }
    }

    return {
      restoredCount,
      removedCount,
      summary: `Restored ${restoredCount} file(s) from snapshot (removed ${removedCount} new file(s))`,
    };
  }

  async cleanup(handle: SnapshotHandle): Promise<void> {
    const backupDir = typeof handle.meta.backupDir === "string" ? handle.meta.backupDir : "";
    if (backupDir) {
      try {
        rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}

export async function createAutoSnapshotStrategy(workspaceDir: string): Promise<SnapshotStrategy> {
  if (await isGitWorkspace(workspaceDir)) {
    return new GitTempIndexSnapshotStrategy();
  }
  return new FileManifestSnapshotStrategy();
}
