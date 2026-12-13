import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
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

export async function createSessionWorktree(params: {
  repoDir: string;
  dataDir: string;
  sessionId: string;
}): Promise<{ worktreePath: string; branch: string }> {
  const inside = await runGit(params.repoDir, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout !== "true") {
    throw new Error("Workspace is not a Git repository; worktree isolation requires Git.");
  }
  const hasHead = await runGit(params.repoDir, ["rev-parse", "--verify", "HEAD"]);
  if (!hasHead.ok) {
    throw new Error("Git repository has no commits yet; make an initial commit before using worktrees.");
  }

  const shortId = params.sessionId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8);
  const branch = `pi-wb/${shortId}`;
  const worktreesRoot = path.join(params.dataDir, "worktrees");
  mkdirSync(worktreesRoot, { recursive: true });
  const worktreePath = path.join(worktreesRoot, shortId);

  const res = await runGit(params.repoDir, ["worktree", "add", "-b", branch, worktreePath, "HEAD"]);
  if (!res.ok) {
    throw new Error(`Failed to create git worktree: ${res.stderr}`);
  }
  return { worktreePath, branch };
}

export async function removeSessionWorktree(params: {
  repoDir?: string;
  worktreePath?: string;
  branch?: string;
}): Promise<void> {
  if (!params.worktreePath) return;
  if (params.repoDir && existsSync(params.repoDir)) {
    await runGit(params.repoDir, ["worktree", "remove", "--force", params.worktreePath]);
    if (params.branch) {
      await runGit(params.repoDir, ["branch", "-D", params.branch]);
    }
  }
  try {
    if (existsSync(params.worktreePath)) {
      rmSync(params.worktreePath, { recursive: true, force: true });
    }
  } catch {
    // Best-effort cleanup.
  }
}
