import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { AuditFinding, SwePluginOptions } from "@pi-workbench/shared";
import {
  createAuditReport,
  createAutoSnapshotStrategy,
  lexicographicRegressed,
  type AuditReport,
  type RestoreResult,
  type SemanticReviewAugmentation,
  type SnapshotHandle,
  type VerifierContext,
  type VerifierDetectionResult,
  type VerifierPlugin,
} from "@pi-workbench/verification-engine";

const TS_ERROR_RE = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/;
const GENERIC_LOC_RE = /^([^\s:][^:]*):(\d+)(?::(\d+))?:\s*(error|warning)(?:\[([^\]]+)\])?:\s*(.+)$/i;
const RUST_ERR_RE = /^error(?:\[([A-Z]\d+)\])?:\s*(.+)$/;
const RUST_ARROW_RE = /^\s*-->\s*(.+?):(\d+):(\d+)$/;
const PYTEST_FAIL_RE = /^FAILED\s+([^\s]+)(?:\s+-\s+(.+))?$/;

export function parseSweDiagnostics(
  category: "build" | "typecheck" | "lint" | "test",
  output: string,
  exitCode: number,
  maxFindings = 25,
): AuditFinding[] {
  const findings: AuditFinding[] = [];
  const lines = output.split(/\r?\n/);
  let pendingRustErr: { code?: string; message: string } | null = null;

  for (const rawLine of lines) {
    if (findings.length >= maxFindings) break;
    const line = rawLine.trim();
    if (!line) continue;

    const ts = TS_ERROR_RE.exec(line);
    if (ts) {
      findings.push({
        severity: ts[4] === "warning" ? "warning" : "error",
        category,
        path: ts[1],
        location: `line ${ts[2]}:${ts[3]}`,
        code: ts[5],
        message: ts[6].trim(),
      });
      continue;
    }

    const rustArrow = RUST_ARROW_RE.exec(rawLine);
    if (rustArrow && pendingRustErr) {
      findings.push({
        severity: "error",
        category,
        path: rustArrow[1],
        location: `line ${rustArrow[2]}:${rustArrow[3]}`,
        code: pendingRustErr.code,
        message: pendingRustErr.message,
      });
      pendingRustErr = null;
      continue;
    }
    const rustErr = RUST_ERR_RE.exec(line);
    if (rustErr && !line.startsWith("error: aborting due to")) {
      pendingRustErr = { code: rustErr[1], message: rustErr[2].trim() };
      continue;
    }

    const pytestFail = PYTEST_FAIL_RE.exec(line);
    if (pytestFail) {
      findings.push({
        severity: "error",
        category: "test",
        path: pytestFail[1].split("::")[0] ?? pytestFail[1],
        location: pytestFail[1],
        message: pytestFail[2]?.trim() || "Pytest test failure",
      });
      continue;
    }

    const gen = GENERIC_LOC_RE.exec(line);
    if (gen) {
      findings.push({
        severity: gen[4].toLowerCase() === "warning" ? "warning" : "error",
        category,
        path: gen[1],
        location: gen[3] ? `line ${gen[2]}:${gen[3]}` : `line ${gen[2]}`,
        code: gen[5],
        message: gen[6].trim(),
      });
    }
  }

  if (pendingRustErr && findings.length < maxFindings) {
    findings.push({
      severity: "error",
      category,
      path: ".",
      code: pendingRustErr.code,
      message: pendingRustErr.message,
    });
  }

  if (exitCode !== 0 && !findings.some((f) => f.severity === "error")) {
    const tail = lines
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-8)
      .join(" | ")
      .slice(0, 600);
    findings.push({
      severity: "error",
      category,
      path: ".",
      message: `${category} command exited with code ${exitCode}${tail ? `: ${tail}` : ""}`,
    });
  }

  return findings;
}

export function detectSweCommands(workspaceDir: string): {
  detected: boolean;
  confidence: number;
  summary: string;
  suggested: SwePluginOptions;
} {
  const suggested: SwePluginOptions = {};
  const detectedStacks: string[] = [];

  const pkgPath = path.join(workspaceDir, "package.json");
  if (existsSync(pkgPath)) {
    detectedStacks.push("Node/JS");
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
      };
      const scripts = pkg.scripts ?? {};
      const runner = existsSync(path.join(workspaceDir, "pnpm-lock.yaml"))
        ? "pnpm"
        : process.platform === "win32"
          ? "npm.cmd"
          : "npm";
      if (scripts.typecheck) suggested.typecheckCommand = `${runner} run typecheck`;
      else if (existsSync(path.join(workspaceDir, "tsconfig.json"))) {
        suggested.typecheckCommand = "npx tsc --noEmit";
      }
      if (scripts.lint) suggested.lintCommand = `${runner} run lint`;
      if (scripts.test && !scripts.test.includes("no test specified")) {
        suggested.testCommand = `${runner} test`;
      }
      if (scripts.build) suggested.buildCommand = `${runner} run build`;
    } catch {
      // Malformed package.json still counts as Node workspace.
    }
  }

  if (existsSync(path.join(workspaceDir, "Cargo.toml"))) {
    detectedStacks.push("Rust");
    if (!suggested.typecheckCommand) suggested.typecheckCommand = "cargo check";
    if (!suggested.testCommand) suggested.testCommand = "cargo test";
  }

  if (
    existsSync(path.join(workspaceDir, "pyproject.toml")) ||
    existsSync(path.join(workspaceDir, "pytest.ini")) ||
    existsSync(path.join(workspaceDir, "setup.py"))
  ) {
    detectedStacks.push("Python");
    if (!suggested.testCommand) suggested.testCommand = "pytest -q";
  }

  if (existsSync(path.join(workspaceDir, "go.mod"))) {
    detectedStacks.push("Go");
    if (!suggested.buildCommand) suggested.buildCommand = "go build ./...";
    if (!suggested.testCommand) suggested.testCommand = "go test ./...";
  }

  const detected = detectedStacks.length > 0;
  return {
    detected,
    confidence: detected ? 0.85 : 0,
    summary: detected ? `Detected ${detectedStacks.join(" + ")} project` : "No SWE project manifest found",
    suggested,
  };
}

export class SweVerifierPlugin implements VerifierPlugin {
  readonly id = "swe";
  readonly label = "Software Engineering";
  readonly description = "Runs build, typecheck, lint, and unit tests with Git temp-index snapshot/rollback.";

  async detect(workspaceDir: string): Promise<VerifierDetectionResult> {
    const res = detectSweCommands(workspaceDir);
    return {
      detected: res.detected,
      confidence: res.confidence,
      summary: res.summary,
      suggestedConfig: res.suggested as Record<string, unknown>,
    };
  }

  async snapshot(ctx: VerifierContext): Promise<SnapshotHandle> {
    const strategy = await createAutoSnapshotStrategy(ctx.workspaceDir);
    return strategy.capture(ctx.workspaceDir);
  }

  async restore(ctx: VerifierContext, handle: SnapshotHandle): Promise<RestoreResult> {
    const strategy = await createAutoSnapshotStrategy(ctx.workspaceDir);
    return strategy.restore(ctx.workspaceDir, handle);
  }

  async cleanupSnapshot(ctx: VerifierContext, handle: SnapshotHandle): Promise<void> {
    const strategy = await createAutoSnapshotStrategy(ctx.workspaceDir);
    await strategy.cleanup(handle);
  }

  async audit(ctx: VerifierContext): Promise<AuditReport> {
    const t0 = Date.now();
    const auto = detectSweCommands(ctx.workspaceDir).suggested;
    const cfg = ctx.pluginConfig as SwePluginOptions;

    const stages: Array<{ category: "build" | "typecheck" | "lint" | "test"; cmd?: string }> = [
      { category: "build", cmd: cfg.buildCommand ?? auto.buildCommand },
      { category: "typecheck", cmd: cfg.typecheckCommand ?? auto.typecheckCommand },
      { category: "lint", cmd: cfg.lintCommand ?? auto.lintCommand },
      { category: "test", cmd: cfg.testCommand ?? auto.testCommand },
    ];

    const timeoutMs = Math.max(15, cfg.timeoutSec ?? 180) * 1000;
    const findings: AuditFinding[] = [];
    const metrics: Record<string, number> = {
      buildErrors: 0,
      typecheckErrors: 0,
      lintErrors: 0,
      testErrors: 0,
    };

    for (const stage of stages) {
      if (!stage.cmd?.trim() || ctx.signal.aborted) continue;
      const res = await ctx.exec(stage.cmd, {
        cwd: ctx.workspaceDir,
        timeoutMs,
        signal: ctx.signal,
      });
      if (res.timedOut) {
        findings.push({
          severity: "error",
          category: stage.category,
          path: ".",
          message: `${stage.category} command timed out after ${Math.round(timeoutMs / 1000)}s: ${stage.cmd}`,
        });
        metrics[`${stage.category}Errors`] += 1;
        continue;
      }
      const parsed = parseSweDiagnostics(stage.category, res.output, res.exitCode);
      findings.push(...parsed);
      metrics[`${stage.category}Errors`] += parsed.filter((f) => f.severity === "error").length;
    }

    return createAuditReport({
      pluginId: this.id,
      checkedFiles: ctx.touchedFiles,
      findings,
      metrics,
      durationMs: Date.now() - t0,
    });
  }

  regressed(before: AuditReport, after: AuditReport) {
    const byCat = (r: AuditReport, cat: string) =>
      r.findings.filter((f) => f.severity === "error" && f.category === cat).length;
    return lexicographicRegressed(before, after, [
      { label: "build errors", score: (r) => byCat(r, "build") },
      { label: "typecheck errors", score: (r) => byCat(r, "typecheck") },
      { label: "test failures", score: (r) => byCat(r, "test") },
      { label: "lint errors", score: (r) => byCat(r, "lint") },
      { label: "total errors", score: (r) => r.errorCount() },
    ]);
  }

  async semanticReviewContext(): Promise<SemanticReviewAugmentation> {
    return {
      rubricPrompt:
        "Verify every requested behavior, API contract, error path, and edge case in the user request is cleanly implemented and covered by tests. Flag dead code, swallowed exceptions, or stubbed handlers.",
    };
  }
}
