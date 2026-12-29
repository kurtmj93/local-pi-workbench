import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { TodoItem } from "@pi-workbench/shared";
import { Type } from "typebox";

export interface ExecResult {
  exitCode: number;
  output: string;
  timedOut: boolean;
}

export type ExecFn = (
  command: string,
  opts?: { cwd?: string; timeoutMs?: number; signal?: AbortSignal },
) => Promise<ExecResult>;

const execFileAsync = promisify(execFile);

const IMAGE_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const MAX_INLINE_BASH_CHARS = 8_000;
const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const LOOP_BREAKER_THRESHOLD = 3;

export interface LineRangeEditResult {
  updated: string;
  oldCount: number;
  newCount: number;
  totalLines: number;
  preview: string;
}

/**
 * Ported from ple-harness `task-tools.ts`: replaces inclusive 1-based line range
 * [startLine, endLine] (pass endLine = startLine - 1 to insert before startLine).
 */
export function applyLineRangeEdit(
  original: string,
  startLine: number,
  endLine: number,
  newText: string,
): LineRangeEditResult {
  const hadTrailingNewline = original.endsWith("\n");
  const lines = original === "" ? [] : original.replace(/\r\n/g, "\n").split("\n");
  if (hadTrailingNewline && lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const totalLines = lines.length;
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) {
    throw new Error(`start_line and end_line must be integers (got ${startLine}, ${endLine}).`);
  }
  if (startLine < 1 || startLine > totalLines + 1) {
    throw new Error(`start_line ${startLine} is out of range (file has ${totalLines} lines).`);
  }
  // Treat start_line == totalLines + 1 and end_line == totalLines + 1 as pure EOF append
  // (equivalent to start_line = totalLines + 1, end_line = totalLines) while still rejecting
  // all other out-of-range end_line values.
  const isEofAppend = startLine === totalLines + 1 && endLine === totalLines + 1;
  const effectiveEnd = isEofAppend ? totalLines : endLine;
  if (effectiveEnd < startLine - 1 || effectiveEnd > totalLines) {
    throw new Error(
      `end_line ${endLine} is out of range for start_line ${startLine} (file has ${totalLines} lines).`,
    );
  }

  const normalizedNew = newText.replace(/\r\n/g, "\n");
  const replacementLines =
    normalizedNew === ""
      ? []
      : (normalizedNew.endsWith("\n") ? normalizedNew.slice(0, -1) : normalizedNew).split("\n");

  const oldCount = effectiveEnd - startLine + 1;
  const updatedLines = [
    ...lines.slice(0, startLine - 1),
    ...replacementLines,
    ...lines.slice(effectiveEnd),
  ];
  let updated = updatedLines.join("\n");
  if ((hadTrailingNewline || normalizedNew.endsWith("\n")) && updatedLines.length > 0) {
    updated += "\n";
  }

  const previewStart = Math.max(0, startLine - 3);
  const previewEnd = Math.min(updatedLines.length, startLine - 1 + replacementLines.length + 2);
  const preview = updatedLines
    .slice(previewStart, previewEnd)
    .map((ln, idx) => `${previewStart + idx + 1}: ${ln}`)
    .join("\n");

  return { updated, oldCount, newCount: replacementLines.length, totalLines: updatedLines.length, preview };
}

export function capBashOutput(raw: string, maxChars = MAX_INLINE_BASH_CHARS): string {
  if (raw.length <= maxChars) return raw;
  const head = Math.floor(maxChars * 0.6);
  const tail = Math.floor(maxChars * 0.4);
  const omitted = raw.length - head - tail;
  return (
    raw.slice(0, head) +
    `\n[... omitted ${omitted} chars of shell output to protect context window; redirect to a file and inspect with grep/read if needed ...]\n` +
    raw.slice(raw.length - tail)
  );
}

/**
 * Kills a spawned process tree cleanly on Windows (`taskkill /T /F`) and Unix.
 */
function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }
}

/**
 * Detects a real Windows Git Bash / MSYS2 bash.exe (explicitly avoiding WSL's
 * `System32\bash.exe`, which would jump into a separate Linux filesystem).
 */
let cachedWindowsBash: string | null | undefined;
export function detectWindowsBash(): string | null {
  if (process.platform !== "win32") return null;
  if (cachedWindowsBash !== undefined) return cachedWindowsBash;
  const candidates = [
    process.env.PI_WORKBENCH_BASH,
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe")
      : undefined,
    "C:\\msys64\\usr\\bin\\bash.exe",
  ];
  for (const cand of candidates) {
    if (cand && existsSync(cand)) {
      cachedWindowsBash = cand;
      return cand;
    }
  }
  cachedWindowsBash = null;
  return null;
}

export function describeHostShell(): {
  platform: NodeJS.Platform;
  shellLabel: string;
  isWindowsGitBash: boolean;
  isWindowsCmd: boolean;
} {
  if (process.platform !== "win32") {
    return {
      platform: process.platform,
      shellLabel: "bash",
      isWindowsGitBash: false,
      isWindowsCmd: false,
    };
  }
  const gitBash = detectWindowsBash();
  if (gitBash) {
    return {
      platform: "win32",
      shellLabel: `Git Bash (${gitBash})`,
      isWindowsGitBash: true,
      isWindowsCmd: false,
    };
  }
  return {
    platform: "win32",
    shellLabel: "cmd.exe",
    isWindowsGitBash: false,
    isWindowsCmd: true,
  };
}

export function createWorkspaceExec(defaultCwd: string): ExecFn {
  return (command, opts) => {
    const cwd = opts?.cwd ?? defaultCwd;
    const timeoutMs = Math.max(1_000, Math.min(600_000, opts?.timeoutMs ?? 120_000));
    const signal = opts?.signal;

    return new Promise<ExecResult>((resolve) => {
      if (signal?.aborted) {
        resolve({ exitCode: 130, output: "Aborted", timedOut: false });
        return;
      }
      const isWin = process.platform === "win32";
      const winBash = isWin ? detectWindowsBash() : null;
      const child = isWin
        ? winBash
          ? spawn(winBash, ["-c", command], {
              cwd,
              env: process.env,
              stdio: ["ignore", "pipe", "pipe"],
              windowsHide: true,
            })
          : spawn(command, {
              cwd,
              env: process.env,
              shell: true,
              stdio: ["ignore", "pipe", "pipe"],
              windowsHide: true,
            })
        : spawn("bash", ["-c", command], {
            cwd,
            env: process.env,
            stdio: ["ignore", "pipe", "pipe"],
            detached: true,
          });

      let out = "";
      let settled = false;
      let timedOut = false;
      const MAX_BUF = 256 * 1024;
      const append = (chunk: Buffer) => {
        if (out.length < MAX_BUF) {
          out += chunk.toString("utf8");
        }
      };

      const finish = (code: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve({ exitCode: timedOut ? 124 : code, output: out, timedOut });
      };

      const onAbort = () => {
        killProcessTree(child.pid);
        finish(130);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child.pid);
        finish(124);
      }, timeoutMs);

      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout?.on("data", append);
      child.stderr?.on("data", append);
      child.on("error", (err) => {
        out += `\n${err.message}`;
        finish(1);
      });
      child.on("close", (code) => finish(code ?? 0));
    });
  };
}

export async function checkWrittenSyntax(filePath: string, content: string): Promise<string | null> {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".json") {
    try {
      JSON.parse(content);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }
  if (ext === ".py") {
    const pyBin = process.platform === "win32" ? "python" : "python3";
    try {
      await execFileAsync(pyBin, ["-m", "py_compile", filePath], {
        timeout: 10_000,
        windowsHide: true,
      });
      return null;
    } catch (err: unknown) {
      const e = err as { stderr?: string; stdout?: string; message?: string };
      const msg = String(e.stderr || e.stdout || e.message || "py_compile failed")
        .trim()
        .replace(/\s+/g, " ");
      return msg.slice(0, 300);
    }
  }
  return null;
}

export function normalizeTodos(raw: unknown): TodoItem[] {
  if (!Array.isArray(raw)) return [];
  const valid = new Set<TodoItem["status"]>(["pending", "in_progress", "completed", "blocked"]);
  const out: TodoItem[] = [];
  for (let i = 0; i < raw.length && out.length < 40; i += 1) {
    const r = raw[i] as Record<string, unknown> | null;
    if (!r || typeof r !== "object") continue;
    const content = typeof r.content === "string" ? r.content.trim().slice(0, 300) : "";
    if (!content) continue;
    const id = typeof r.id === "string" && r.id.trim() ? r.id.trim().slice(0, 32) : `t${out.length + 1}`;
    const st = typeof r.status === "string" ? r.status.trim().toLowerCase() : "pending";
    const status = valid.has(st as TodoItem["status"]) ? (st as TodoItem["status"]) : "pending";
    out.push({ id, content, status });
  }
  return out;
}

function resolveInsideWorkspace(workspaceDir: string, inputPath: string): string {
  return path.isAbsolute(inputPath)
    ? path.normalize(inputPath)
    : path.resolve(workspaceDir, inputPath);
}

function simpleGrep(
  root: string,
  pattern: string,
  opts: { ignoreCase?: boolean; glob?: string; maxMatches: number },
): string {
  const re = new RegExp(pattern, opts.ignoreCase ? "i" : "");
  const skip = new Set([".git", "node_modules", "target", "__pycache__", "dist"]);
  const extFilter = opts.glob?.startsWith("*.") ? opts.glob.slice(1).toLowerCase() : null;
  const hits: string[] = [];

  const scanFile = (filePath: string) => {
    if (hits.length >= opts.maxMatches) return;
    if (extFilter && !filePath.toLowerCase().endsWith(extFilter)) return;
    try {
      const st = statSync(filePath);
      if (st.size > 1_000_000) return;
      const text = readFileSync(filePath, "utf8");
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length && hits.length < opts.maxMatches; i += 1) {
        if (re.test(lines[i])) {
          const rel = path.relative(root, filePath).replace(/\\/g, "/") || path.basename(filePath);
          hits.push(`${rel}:${i + 1}: ${lines[i].slice(0, 240)}`);
        }
      }
    } catch {
      // Ignore unreadable/binary files.
    }
  };

  const walk = (dir: string) => {
    if (hits.length >= opts.maxMatches) return;
    let st;
    try {
      st = statSync(dir);
    } catch {
      return;
    }
    if (st.isFile()) {
      scanFile(dir);
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (hits.length >= opts.maxMatches) break;
      if (skip.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) scanFile(full);
    }
  };

  walk(root);
  return hits.length > 0 ? hits.join("\n") : "(no matches)";
}

export interface WorkbenchToolsOptions {
  workspaceDir: string;
  readOnly?: boolean;
  onFileTouched?: (filePath: string) => void;
  onTodosUpdated?: (todos: TodoItem[]) => void;
  /** Detected or configured backend KV slot count (used to guide subagent parallelism). */
  subagentSlotLimit?: number;
  inspectSubagent?: (
    toolCallId: string,
    task: string,
    paths?: string[],
    signal?: AbortSignal,
  ) => Promise<string>;
}

export function createWorkbenchTools(opts: WorkbenchToolsOptions): AgentTool<any>[] {
  const exec = createWorkspaceExec(opts.workspaceDir);
  let lastBashKey = "";
  let repeatBashCount = 0;

  const markWrite = (resolved: string) => {
    lastBashKey = "";
    repeatBashCount = 0;
    opts.onFileTouched?.(path.relative(opts.workspaceDir, resolved).replace(/\\/g, "/"));
  };

  const readTool: AgentTool<any> = {
    name: "read",
    label: "Read File",
    description:
      "Read a text file (optionally with 1-based offset and limit) or an image file (.png, .jpg, .webp, .gif) inside the workspace.",
    parameters: Type.Object({
      path: Type.String({ description: "File path relative to workspace or absolute." }),
      offset: Type.Optional(Type.Integer({ description: "1-based starting line number." })),
      limit: Type.Optional(Type.Integer({ description: "Maximum number of lines to return." })),
    }),
    execute: async (_id, params: { path: string; offset?: number; limit?: number }) => {
      const resolved = resolveInsideWorkspace(opts.workspaceDir, params.path);
      if (!existsSync(resolved)) {
        throw new Error(`File not found: ${resolved}`);
      }
      const st = statSync(resolved);
      if (st.isDirectory()) {
        const list = readdirSync(resolved).slice(0, 100).join("\n");
        return {
          content: [{ type: "text", text: `Directory listing of ${resolved}:\n${list}` }],
          details: { path: resolved },
        };
      }
      const ext = path.extname(resolved).toLowerCase();
      const mime = IMAGE_MIMES[ext];
      if (mime) {
        if (st.size > MAX_IMAGE_BYTES) {
          throw new Error(`Image ${resolved} is ${(st.size / 1e6).toFixed(1)} MB (limit 10 MB).`);
        }
        const b64 = readFileSync(resolved).toString("base64");
        return {
          content: [
            { type: "text", text: `Read image ${params.path} (${st.size} bytes)` },
            { type: "image", data: b64, mimeType: mime },
          ],
          details: { path: resolved },
        };
      }
      if (st.size > MAX_READ_BYTES) {
        throw new Error(
          `File ${resolved} is ${(st.size / 1e6).toFixed(1)} MB; use grep or bash head/tail to inspect sections.`,
        );
      }
      const raw = readFileSync(resolved, "utf8");
      const lines = raw.replace(/\r\n/g, "\n").split("\n");
      const start = Math.max(1, params.offset ?? 1);
      const maxLines = Math.max(1, Math.min(800, params.limit ?? 300));
      const slice = lines.slice(start - 1, start - 1 + maxLines);
      const numbered = slice.map((ln, idx) => `${start + idx}: ${ln}`).join("\n");
      const header = `File ${params.path} (lines ${start}-${start + slice.length - 1} of ${lines.length}):\n`;
      return {
        content: [{ type: "text", text: header + numbered }],
        details: { path: resolved },
      };
    },
  };

  const grepTool: AgentTool<any> = {
    name: "grep",
    label: "Grep",
    description: "Search for a regex pattern across files in the workspace.",
    parameters: Type.Object({
      pattern: Type.String({ description: "Regex pattern to search for." }),
      path: Type.Optional(Type.String({ description: "Subpath to search (defaults to workspace)." })),
      glob: Type.Optional(Type.String({ description: "Optional extension glob e.g. '*.ts' or '*.py'." })),
      ignore_case: Type.Optional(Type.Boolean({ description: "Case-insensitive search." })),
      max_matches: Type.Optional(Type.Integer({ description: "Max matching lines (default 50)." })),
    }),
    execute: async (
      _id,
      params: { pattern: string; path?: string; glob?: string; ignore_case?: boolean; max_matches?: number },
    ) => {
      const target = params.path ? resolveInsideWorkspace(opts.workspaceDir, params.path) : opts.workspaceDir;
      const out = simpleGrep(target, params.pattern, {
        ignoreCase: params.ignore_case,
        glob: params.glob,
        maxMatches: Math.max(1, Math.min(100, params.max_matches ?? 50)),
      });
      return {
        content: [{ type: "text", text: out.slice(0, 4000) }],
        details: { path: target },
      };
    },
  };

  const hostShell = describeHostShell();
  const bashDescription = hostShell.isWindowsGitBash
    ? "Execute a Git Bash command on Windows (`bash -c`). Standard POSIX utilities (ls, find, grep, head, tail, sed, awk, pipes, &&) and Windows tools on PATH (python, blender, node, git) are available. Output is head/tail-capped."
    : hostShell.isWindowsCmd
      ? "Execute a Windows cmd.exe shell command in the workspace (Git Bash not detected; use Windows/PowerShell syntax). Output is head/tail-capped."
      : "Execute a bash command in the workspace (`bash -c`). Output is head/tail-capped.";

  const bashTool: AgentTool<any> = {
    name: "bash",
    label: "Shell",
    description: bashDescription,
    parameters: Type.Object({
      command: Type.String({ description: "Shell command to execute." }),
      cwd: Type.Optional(Type.String({ description: "Optional working directory relative to workspace." })),
      timeout: Type.Optional(Type.Integer({ description: "Timeout in seconds (default 120, max 600)." })),
    }),
    execute: async (_id, params: { command: string; cwd?: string; timeout?: number }, signal) => {
      const cwd = params.cwd ? resolveInsideWorkspace(opts.workspaceDir, params.cwd) : opts.workspaceDir;
      const timeoutMs = Math.max(5, Math.min(600, params.timeout ?? 120)) * 1000;
      const res = await exec(params.command, { cwd, timeoutMs, signal });
      let text = capBashOutput(res.output || "(no output)");

      const bashKey = `${cwd}\0${params.command.trim()}`;
      if (bashKey === lastBashKey) repeatBashCount += 1;
      else {
        lastBashKey = bashKey;
        repeatBashCount = 1;
      }
      if (repeatBashCount >= LOOP_BREAKER_THRESHOLD) {
        text += `\n[loop: identical command repeated ${repeatBashCount}x with no file edits; change approach or inspect the error]`;
      }
      if (res.timedOut) {
        text += `\n[command timed out after ${Math.round(timeoutMs / 1000)}s]`;
      }
      return {
        content: [{ type: "text", text: `Exit code: ${res.exitCode}\n${text}` }],
        details: { exitCode: res.exitCode, timedOut: res.timedOut },
      };
    },
  };

  if (opts.readOnly) {
    return [readTool, grepTool, bashTool];
  }

  const writeTool: AgentTool<any> = {
    name: "write",
    label: "Write File",
    description: "Create or overwrite a file in the workspace. Automatically checks .py and .json syntax.",
    parameters: Type.Object({
      path: Type.String({ description: "File path relative to workspace or absolute." }),
      content: Type.String({ description: "Full file content." }),
    }),
    execute: async (_id, params: { path: string; content: string }) => {
      const resolved = resolveInsideWorkspace(opts.workspaceDir, params.path);
      mkdirSync(path.dirname(resolved), { recursive: true });
      writeFileSync(resolved, params.content, "utf8");
      markWrite(resolved);
      const synErr = await checkWrittenSyntax(resolved, params.content);
      let msg = `Wrote ${params.content.length} chars to ${params.path}.`;
      if (synErr) {
        msg += `\n[syntax error in ${params.path}: ${synErr} — fix before running]`;
      }
      return { content: [{ type: "text", text: msg }], details: { path: resolved } };
    },
  };

  const editTool: AgentTool<any> = {
    name: "edit",
    label: "Edit File",
    description: "Replace an exact string in an existing file. Automatically checks .py and .json syntax.",
    parameters: Type.Object({
      path: Type.String({ description: "File path relative to workspace or absolute." }),
      old_text: Type.String({ description: "Exact existing text to replace." }),
      new_text: Type.String({ description: "Replacement text." }),
    }),
    execute: async (_id, params: { path: string; old_text: string; new_text: string }) => {
      const resolved = resolveInsideWorkspace(opts.workspaceDir, params.path);
      const orig = readFileSync(resolved, "utf8");
      const count = orig.split(params.old_text).length - 1;
      if (count === 0) throw new Error(`old_text not found in ${params.path}`);
      if (count > 1) throw new Error(`old_text matched ${count} times in ${params.path}; include more context or use edit_lines.`);
      const updated = orig.replace(params.old_text, params.new_text);
      writeFileSync(resolved, updated, "utf8");
      markWrite(resolved);
      const synErr = await checkWrittenSyntax(resolved, updated);
      let msg = `Updated ${params.path}.`;
      if (synErr) {
        msg += `\n[syntax error in ${params.path}: ${synErr} — fix before running]`;
      }
      return { content: [{ type: "text", text: msg }], details: { path: resolved } };
    },
  };

  const editLinesTool: AgentTool<any> = {
    name: "edit_lines",
    label: "Edit Lines",
    description:
      "Replace an inclusive 1-based line range [start_line, end_line] without exact-string matching. Pass end_line = start_line - 1 to insert before start_line, or start_line = totalLines + 1 (with end_line = totalLines or totalLines + 1) to append at EOF.",
    parameters: Type.Object({
      path: Type.String({ description: "File path relative to workspace or absolute." }),
      start_line: Type.Integer({ description: "1-based start line (inclusive)." }),
      end_line: Type.Integer({ description: "1-based end line (inclusive), or start_line - 1 to insert." }),
      new_text: Type.String({ description: "Replacement text." }),
    }),
    execute: async (
      _id,
      params: { path: string; start_line: number; end_line: number; new_text: string },
    ) => {
      const resolved = resolveInsideWorkspace(opts.workspaceDir, params.path);
      const orig = readFileSync(resolved, "utf8");
      const edited = applyLineRangeEdit(orig, params.start_line, params.end_line, params.new_text);
      writeFileSync(resolved, edited.updated, "utf8");
      markWrite(resolved);
      const synErr = await checkWrittenSyntax(resolved, edited.updated);
      let text =
        `Replaced lines ${params.start_line}-${params.end_line} (${edited.oldCount} -> ${edited.newCount} lines; total ${edited.totalLines}) in ${params.path}:\n` +
        edited.preview;
      if (synErr) {
        text += `\n[syntax error in ${params.path}: ${synErr} — fix before running]`;
      }
      return { content: [{ type: "text", text }], details: { path: resolved } };
    },
  };

  const todoTool: AgentTool<any> = {
    name: "todo_write",
    label: "Todo Checklist",
    description: "Create or update the live task checklist so requirements stay tracked across long sessions and compactions.",
    parameters: Type.Object({
      items: Type.Array(
        Type.Object({
          id: Type.String(),
          content: Type.String(),
          status: Type.Union([
            Type.Literal("pending"),
            Type.Literal("in_progress"),
            Type.Literal("completed"),
            Type.Literal("blocked"),
          ]),
        }),
      ),
    }),
    execute: async (_id, params: { items: TodoItem[] }) => {
      const items = normalizeTodos(params.items);
      opts.onTodosUpdated?.(items);
      const done = items.filter((t) => t.status === "completed").length;
      return {
        content: [{ type: "text", text: `Checklist updated (${done}/${items.length} done).` }],
        details: { total: items.length, completed: done },
      };
    },
  };

  const tools: AgentTool<any>[] = [
    readTool,
    writeTool,
    editTool,
    editLinesTool,
    grepTool,
    bashTool,
    todoTool,
  ];

  if (opts.inspectSubagent) {
    const runSubagent = opts.inspectSubagent;
    const slotLimit = Math.max(1, Math.floor(opts.subagentSlotLimit ?? 1));
    const slotHint =
      slotLimit <= 1
        ? "IMPORTANT: The active backend has 1 KV slot — invoke at most ONE `inspect_subagent` call per turn (sequentially), and prefer direct `read`/`grep` for 1-3 small files. Any extra parallel calls in the same turn are queued sequentially to avoid KV-cache thrashing."
        : `The active backend has ${slotLimit} parallel KV slots — you may invoke up to ${slotLimit} \`inspect_subagent\` calls in parallel for independent codebase areas (additional calls wait in queue).`;
    tools.push({
      name: "inspect_subagent",
      label: "Inspect Subagent",
      description:
        `Launch a fresh read-only subagent to inspect large files, logs, or multiple codebase areas and return a compact source-cited summary without crowding your main context. ${slotHint}`,
      parameters: Type.Object({
        task: Type.String({
          description: "Specific read-only extraction or codebase inspection question.",
        }),
        paths: Type.Optional(
          Type.Array(Type.String(), {
            description: "Optional file or directory paths for the subagent to focus on.",
          }),
        ),
      }),
      execute: async (toolCallId, params: { task: string; paths?: string[] }, signal) => {
        const reply = await runSubagent(toolCallId, params.task, params.paths, signal);
        const capped =
          reply.length > 8_000
            ? `${reply.slice(0, 8_000)}\n[subagent output truncated at 8000 chars]`
            : reply;
        return {
          content: [{ type: "text", text: capped || "(subagent returned no output)" }],
          details: { subagent: true, slotLimit },
        };
      },
    });
  }

  return tools;
}
