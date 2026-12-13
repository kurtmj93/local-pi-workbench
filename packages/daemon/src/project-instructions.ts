import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const MAX_INSTRUCTION_FILE_CHARS = 24_000;
const MAX_TOTAL_INSTRUCTION_CHARS = 36_000;

export interface LoadedProjectInstructions {
  text: string;
  sources: string[];
}

function readCapped(filePath: string, limit: number): string | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, "utf8").trim();
    if (!raw) return null;
    if (raw.length <= limit) return raw;
    return (
      raw.slice(0, limit) +
      `\n\n[... truncated ${raw.length - limit} chars from ${path.basename(filePath)} ...]`
    );
  } catch {
    return null;
  }
}

/**
 * Auto-loads workspace and global instruction files (`AGENTS.md`, fallback `CLAUDE.md`)
 * so project rules and coding conventions are automatically injected into the system prompt.
 */
export function loadProjectInstructions(
  workspaceDir: string,
  globalDataDir?: string,
): LoadedProjectInstructions {
  const candidates: Array<{ label: string; filePath: string }> = [];

  if (globalDataDir) {
    const globalAgents = path.join(globalDataDir, "AGENTS.md");
    if (existsSync(globalAgents)) {
      candidates.push({ label: "Global AGENTS.md", filePath: globalAgents });
    }
  }

  // Prefer AGENTS.md; load CLAUDE.md if present and distinct from AGENTS.md.
  const wsAgents = path.join(workspaceDir, "AGENTS.md");
  const wsClaude = path.join(workspaceDir, "CLAUDE.md");
  if (existsSync(wsAgents)) {
    candidates.push({ label: "Workspace AGENTS.md", filePath: wsAgents });
  } else if (existsSync(wsClaude)) {
    candidates.push({ label: "Workspace CLAUDE.md", filePath: wsClaude });
  }

  const sections: string[] = [];
  const sources: string[] = [];
  let remaining = MAX_TOTAL_INSTRUCTION_CHARS;

  for (const cand of candidates) {
    if (remaining < 256) break;
    const body = readCapped(cand.filePath, Math.min(MAX_INSTRUCTION_FILE_CHARS, remaining));
    if (!body) continue;
    sections.push(`## ${cand.label} (${cand.filePath})\n${body}`);
    sources.push(cand.filePath);
    remaining -= body.length;
  }

  return {
    text:
      sections.length > 0
        ? `\n\n# Project Instructions (Auto-Loaded)\nFollow these project rules:\n\n${sections.join("\n\n")}`
        : "",
    sources,
  };
}
