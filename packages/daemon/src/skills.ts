import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { SkillSummary } from "@pi-workbench/shared";

function parseSkillFrontmatter(raw: string): { name?: string; description?: string } {
  const text = raw.replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return {};
  const end = lines.findIndex((ln, i) => i > 0 && ln.trim() === "---");
  if (end < 0) return {};

  const out: { name?: string; description?: string } = {};
  const fm = lines.slice(1, end);
  for (let i = 0; i < fm.length; i += 1) {
    const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(fm[i]);
    if (!m) continue;
    const key = m[1].toLowerCase();
    let val = m[2].trim();
    if (val === ">" || val === "|") {
      const folded: string[] = [];
      while (i + 1 < fm.length && /^\s+\S/.test(fm[i + 1])) {
        i += 1;
        folded.push(fm[i].trim());
      }
      val = folded.join(" ").trim();
    } else if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key === "name" && val) out.name = val;
    else if (key === "description" && val) out.description = val;
  }
  return out;
}

function scanSkillRoot(rootDir: string, source: "workspace" | "global"): SkillSummary[] {
  if (!existsSync(rootDir)) return [];
  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: SkillSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillPath = path.join(rootDir, entry.name, "SKILL.md");
    if (!existsSync(skillPath)) continue;
    try {
      const raw = readFileSync(skillPath, "utf8").slice(0, 8192);
      const fm = parseSkillFrontmatter(raw);
      const name = fm.name?.trim() || entry.name;
      const description =
        fm.description?.trim() ||
        `Workspace skill in ${entry.name}/SKILL.md`;
      found.push({
        name,
        description: description.slice(0, 320),
        filePath: skillPath,
        source,
      });
    } catch {
      // Skip unreadable skill files.
    }
  }
  return found;
}

/**
 * Discovers standard Agent Skills (`SKILL.md` with YAML frontmatter) from global
 * and workspace skill folders. Workspace skills override global skills on name collision.
 */
export function discoverSkills(
  workspaceDir: string,
  globalDataDir?: string,
): SkillSummary[] {
  const byName = new Map<string, SkillSummary>();

  const globalRoots = [
    ...(globalDataDir ? [path.join(globalDataDir, "skills")] : []),
    path.join(homedir(), ".agents", "skills"),
    path.join(homedir(), ".pi", "skills"),
  ];
  for (const root of globalRoots) {
    for (const sk of scanSkillRoot(root, "global")) {
      byName.set(sk.name, sk);
    }
  }

  const workspaceRoots = [
    path.join(workspaceDir, ".agents", "skills"),
    path.join(workspaceDir, ".pi", "skills"),
    path.join(workspaceDir, ".claude", "skills"),
  ];
  for (const root of workspaceRoots) {
    for (const sk of scanSkillRoot(root, "workspace")) {
      byName.set(sk.name, sk);
    }
  }

  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Progressive-disclosure prompt section: injects only compact skill names,
 * one-line descriptions, and exact `SKILL.md` paths so idle KV cache stays tiny
 * and the agent reads `SKILL.md` + `references/` only when relevant.
 */
export function formatSkillsPromptSection(skills: readonly SkillSummary[]): string {
  if (skills.length === 0) return "";
  const lines = [
    "",
    "",
    "# Available Agent Skills (Progressive Disclosure)",
    "When a skill below is relevant to the user's request, call `read` on its `SKILL.md` path first before taking action so you follow its exact workflow, references, and scripts:",
  ];
  for (const sk of skills) {
    lines.push(`- **${sk.name}** (\`${sk.filePath}\`): ${sk.description}`);
  }
  return lines.join("\n");
}
