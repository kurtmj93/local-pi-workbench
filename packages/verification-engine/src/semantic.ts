import type { RegressionResultDTO, TodoItem } from "@pi-workbench/shared";
import type { AuditReport, SemanticReviewAugmentation } from "./types.js";

export const DEFAULT_SEMANTIC_VERIFIER_SYSTEM_PROMPT = `You are a strict read-only verifier reviewing the workspace deliverables. Do NOT modify, create, or delete any files.
Inspect the user's request, the modified/generated deliverables, and any preview renders or structured summaries provided.

Check specifically:
1. Completeness: every requested feature, deliverable file, edge case, or requirement in the user's prompt is actually implemented and saved on disk.
2. Correctness & Consistency: logic, schemas, types, dimensions, units, visual proportions, and cross-file references match the request and workspace specs.
3. No Stubs or Placeholders: no TODO/FIXME placeholders, half-wired code paths, or ignored errors.

If everything holds with no high-severity gaps, reply with the single word PASS and nothing else.
Otherwise reply with a concise numbered list of high-severity gaps, each naming the exact file/object/location and concrete fix.`;

export function parseVerifierVerdict(text: string): { passed: boolean | null; gaps: string } {
  const cleaned = (text || "").trim();
  if (!cleaned) return { passed: null, gaps: "" };
  const lines = cleaned
    .split(/\r?\n/)
    .map((ln) => ln.trim())
    .filter(Boolean);
  const first = lines[0] ?? "";
  if (/^(?:VERDICT:\s*)?PASS[.!]?$/i.test(first)) {
    const hasNumberedGap = lines.slice(1).some((ln) => /^\d+[.)]\s+\S/.test(ln));
    if (!hasNumberedGap) {
      return { passed: true, gaps: "" };
    }
  }
  return { passed: false, gaps: cleaned };
}

export function buildSemanticReviewSystemPrompt(augmentation?: SemanticReviewAugmentation): string {
  if (!augmentation?.rubricPrompt?.trim()) {
    return DEFAULT_SEMANTIC_VERIFIER_SYSTEM_PROMPT;
  }
  return `${DEFAULT_SEMANTIC_VERIFIER_SYSTEM_PROMPT}\n\n## Domain-Specific Review Rubric\n${augmentation.rubricPrompt.trim()}`;
}

export function buildSemanticReviewPrompt(params: {
  instruction: string;
  checkedFiles: string[];
  finalMessage: string;
  todos?: TodoItem[];
  augmentation?: SemanticReviewAugmentation;
}): string {
  const parts: string[] = [
    `## Original User Request\n${params.instruction.trim()}`,
    `## Deliverables / Files Audited\n${
      params.checkedFiles.length > 0
        ? params.checkedFiles.slice(0, 40).map((f) => `- ${f}`).join("\n")
        : "- (workspace files)"
    }`,
  ];
  if (params.augmentation?.structuredSummary?.trim()) {
    parts.push(`## Structured Audit / Scene Summary\n${params.augmentation.structuredSummary.trim()}`);
  }
  if (params.augmentation?.unopenedSources && params.augmentation.unopenedSources.length > 0) {
    parts.push(
      `## Additional Project Files to Cross-Check\n${params.augmentation.unopenedSources
        .slice(0, 30)
        .map((p) => `- ${p}`)
        .join("\n")}`,
    );
  }
  if (params.todos && params.todos.length > 0) {
    const marks: Record<TodoItem["status"], string> = {
      completed: "[x]",
      in_progress: "[~]",
      blocked: "[!]",
      pending: "[ ]",
    };
    parts.push(
      `## Worker Checklist\n${params.todos
        .map((t) => `- ${marks[t.status]} ${t.id}: ${t.content}`)
        .join("\n")}`,
    );
  }
  if (params.finalMessage.trim()) {
    parts.push(`## Worker Final Summary\n${params.finalMessage.trim().slice(0, 4000)}`);
  }
  parts.push(
    "Inspect the deliverables directly (and any attached preview images), then reply with PASS or a concise numbered list of high-severity gaps.",
  );
  return parts.join("\n\n");
}

export function buildSemanticFixPrompt(gaps: string): string {
  return (
    "A read-only semantic review of your deliverables found the following high-severity gap(s):\n\n" +
    `${gaps.trim()}\n\n` +
    "Verify each point directly against the workspace, fix only what is genuinely wrong or missing, re-verify your changes, and reply with a concise updated summary."
  );
}

/**
 * Builds the explicit rollback context injected into the next repair turn whenever
 * a previous repair attempt regressed deterministic checks and was reverted.
 */
export function buildRollbackContextPrompt(params: {
  round: number;
  restoredCount: number;
  removedCount: number;
  preReport: AuditReport;
  postReport: AuditReport;
  regression: RegressionResultDTO;
}): string {
  const { round, restoredCount, removedCount, preReport, postReport, regression } = params;
  const regressedCats = Object.entries(regression.worsenedCategories)
    .map(([cat, { before, after }]) => `${cat}: ${before} -> ${after}`)
    .join(", ");
  return (
    `Your previous repair attempt (round ${round}) was ROLLED BACK to the pre-repair snapshot ` +
    `(${restoredCount} file(s) restored, ${removedCount} new file(s) removed) because it worsened deterministic audit checks ` +
    `(${regression.reason}${regressedCats ? `; regressed categories: ${regressedCats}` : ""}; ` +
    `overall ${preReport.missingTargets.length}m/${preReport.errorCount()}e -> ${postReport.missingTargets.length}m/${postReport.errorCount()}e). ` +
    "Do NOT repeat that regression. Review the failed attempt's findings below, then fix the restored files cleanly.\n\n" +
    `Regression findings from the rolled-back attempt:\n${postReport.formatForAgent()}\n\n` +
    "Remaining issues on the restored files:\n"
  );
}

/**
 * Prompt for the 1-round targeted cleanup pass before rolling back semantic-review edits.
 */
export function buildSemanticCleanupPrompt(postSemanticReport: AuditReport): string {
  return (
    "Your semantic-verification fix introduced deterministic audit regression(s) below. " +
    "Keep your semantic improvements intact and fix ONLY these deterministic audit errors, " +
    "then re-verify the workspace and reply with a concise summary. " +
    "If these audit errors remain, your semantic-fix edits will be rolled back to the pre-verification snapshot.\n\n" +
    postSemanticReport.formatForAgent()
  );
}
