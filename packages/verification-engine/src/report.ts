import type {
  AuditFinding,
  AuditReportDTO,
  RegressionResultDTO,
} from "@pi-workbench/shared";
import type { AuditReport } from "./types.js";

export function formatFindingLine(f: AuditFinding): string {
  const loc = f.location ? ` (${f.location})` : "";
  const code = f.code ? ` [${f.code}]` : "";
  return `- [${f.severity.toUpperCase()}]${code} ${f.path}${loc}: ${f.message}`;
}

export function createAuditReport(params: {
  pluginId: string;
  checkedFiles?: string[];
  missingTargets?: string[];
  findings?: AuditFinding[];
  metrics?: Record<string, number>;
  durationMs?: number;
}): AuditReport {
  const checkedFiles = [...(params.checkedFiles ?? [])];
  const missingTargets = [...(params.missingTargets ?? [])];
  const findings = [...(params.findings ?? [])];
  const metrics = { ...(params.metrics ?? {}) };
  const durationMs = Math.max(0, Math.round(params.durationMs ?? 0));

  const errorCount = () => findings.filter((f) => f.severity === "error").length;
  const warningCount = () => findings.filter((f) => f.severity === "warning").length;
  const hasErrors = missingTargets.length > 0 || errorCount() > 0;

  const summaryLine = () =>
    `[${params.pluginId}] checked=${checkedFiles.length} missing=${missingTargets.length} errors=${errorCount()} warnings=${warningCount()} (${durationMs}ms)`;

  const formatForAgent = (maxFindings = 30) => {
    const lines: string[] = [
      `Automated deterministic audit (${params.pluginId}) found issues:`,
      "",
    ];
    if (missingTargets.length > 0) {
      lines.push("Missing or empty required targets:");
      for (const p of missingTargets) lines.push(`- ${p}`);
      lines.push("");
    }
    const errors = findings.filter((f) => f.severity === "error");
    if (errors.length > 0) {
      lines.push("Errors:");
      for (const f of errors.slice(0, maxFindings)) {
        lines.push(formatFindingLine(f));
      }
      if (errors.length > maxFindings) {
        lines.push(`... and ${errors.length - maxFindings} more error(s).`);
      }
      lines.push("");
    }
    const warnings = findings.filter((f) => f.severity === "warning");
    if (warnings.length > 0 && errors.length === 0) {
      lines.push("Warnings:");
      for (const f of warnings.slice(0, 10)) lines.push(formatFindingLine(f));
      lines.push("");
    }
    lines.push(
      "Fix ONLY the reported issues cleanly, re-verify the workspace, and reply with a concise summary of what you fixed.",
    );
    return lines.join("\n");
  };

  const toDTO = (): AuditReportDTO => ({
    pluginId: params.pluginId,
    checkedFiles,
    missingTargets,
    findings,
    metrics,
    durationMs,
    hasErrors,
    errorCount: errorCount(),
    warningCount: warningCount(),
    summaryLine: summaryLine(),
  });

  return {
    pluginId: params.pluginId,
    checkedFiles,
    missingTargets,
    findings,
    metrics,
    durationMs,
    hasErrors,
    errorCount,
    warningCount,
    summaryLine,
    formatForAgent,
    toDTO,
  };
}

export function mergeAuditFindings(
  base: AuditReport,
  extraFindings: AuditFinding[],
  extraCheckedFiles: string[] = [],
): AuditReport {
  if (extraFindings.length === 0 && extraCheckedFiles.length === 0) {
    return base;
  }
  const checkedSet = new Set(base.checkedFiles);
  for (const f of extraCheckedFiles) checkedSet.add(f);
  return createAuditReport({
    pluginId: base.pluginId,
    checkedFiles: Array.from(checkedSet),
    missingTargets: base.missingTargets,
    findings: [...base.findings, ...extraFindings],
    metrics: {
      ...base.metrics,
      replayErrors: extraFindings.filter(
        (f) => f.severity === "error" && (f.category === "contract_replay" || f.category === "explicit_contract"),
      ).length,
    },
    durationMs: base.durationMs,
  });
}

export function countErrorsByCategory(report: AuditReport): Record<string, number> {
  const counts: Record<string, number> = {};
  if (report.missingTargets.length > 0) {
    counts.missing = report.missingTargets.length;
  }
  for (const f of report.findings) {
    if (f.severity === "error") {
      counts[f.category] = (counts[f.category] ?? 0) + 1;
    }
  }
  return counts;
}

/**
 * Compares two AuditReports using an ordered list of severity-weighted rankers
 * (lexicographic comparison, mirroring ple-harness's `repair_regressed`).
 */
export function lexicographicRegressed(
  before: AuditReport,
  after: AuditReport,
  rankers: ReadonlyArray<{ label: string; score: (r: AuditReport) => number }>,
): RegressionResultDTO {
  const preCats = countErrorsByCategory(before);
  const postCats = countErrorsByCategory(after);
  const worsenedCategories: Record<string, { before: number; after: number }> = {};
  for (const cat of new Set([...Object.keys(preCats), ...Object.keys(postCats)])) {
    const preVal = preCats[cat] ?? 0;
    const postVal = postCats[cat] ?? 0;
    if (postVal > preVal) {
      worsenedCategories[cat] = { before: preVal, after: postVal };
    }
  }

  const preFindingKeys = new Set(
    before.findings
      .filter((f) => f.severity === "error")
      .map((f) => `${f.category}|${f.path}|${f.location ?? ""}|${f.message}`),
  );
  const newErrors = after.findings.filter(
    (f) =>
      f.severity === "error" &&
      !preFindingKeys.has(`${f.category}|${f.path}|${f.location ?? ""}|${f.message}`),
  );

  for (const ranker of rankers) {
    const preScore = ranker.score(before);
    const postScore = ranker.score(after);
    if (postScore > preScore) {
      return {
        regressed: true,
        reason: `${ranker.label} worsened (${preScore} -> ${postScore})`,
        worsenedCategories,
        newErrors,
      };
    }
    if (postScore < preScore) {
      return {
        regressed: false,
        reason: `${ranker.label} improved (${preScore} -> ${postScore})`,
        worsenedCategories,
        newErrors: [],
      };
    }
  }

  return {
    regressed: false,
    reason: "No regression detected",
    worsenedCategories,
    newErrors: [],
  };
}
