import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type {
  AuditFinding,
  CustomCheckRule,
  CustomPluginOptions,
  PreviewArtifactDTO,
} from "@pi-workbench/shared";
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

function loadWorkspaceCustomConfig(workspaceDir: string): CustomPluginOptions | null {
  const cfgPath = path.join(workspaceDir, ".pi", "verifier.json");
  if (!existsSync(cfgPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as Partial<CustomPluginOptions>;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      checks: Array.isArray(parsed.checks) ? parsed.checks : [],
      previewGlob: typeof parsed.previewGlob === "string" ? parsed.previewGlob : undefined,
      rubricPrompt: typeof parsed.rubricPrompt === "string" ? parsed.rubricPrompt : undefined,
    };
  } catch {
    return null;
  }
}

function resolveOptions(ctx: VerifierContext): CustomPluginOptions {
  const fileCfg = loadWorkspaceCustomConfig(ctx.workspaceDir);
  const uiCfg = (ctx.pluginConfig ?? {}) as Partial<CustomPluginOptions>;
  return {
    checks:
      Array.isArray(uiCfg.checks) && uiCfg.checks.length > 0
        ? uiCfg.checks
        : fileCfg?.checks ?? [],
    previewGlob: uiCfg.previewGlob ?? fileCfg?.previewGlob,
    rubricPrompt: uiCfg.rubricPrompt ?? fileCfg?.rubricPrompt,
  };
}

function parseJsonFindings(stdout: string, rule: CustomCheckRule): AuditFinding[] | null {
  try {
    const parsed = JSON.parse(stdout.trim()) as unknown;
    if (!Array.isArray(parsed)) return null;
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map((item) => ({
        severity:
          item.severity === "warning" || item.severity === "info" || item.severity === "error"
            ? item.severity
            : rule.severity,
        category: typeof item.category === "string" ? item.category : rule.id,
        path: typeof item.path === "string" ? item.path : ".",
        location: typeof item.location === "string" ? item.location : undefined,
        code: typeof item.code === "string" ? item.code : undefined,
        message: typeof item.message === "string" ? item.message : JSON.stringify(item),
      }));
  } catch {
    return null;
  }
}

export class CustomVerifierPlugin implements VerifierPlugin {
  readonly id = "custom";
  readonly label = "Custom Checks";
  readonly description = "Runs user-defined shell/script checks from .pi/verifier.json or GUI settings + custom rubric.";

  async detect(workspaceDir: string): Promise<VerifierDetectionResult> {
    const cfg = loadWorkspaceCustomConfig(workspaceDir);
    if (!cfg) {
      return {
        detected: false,
        confidence: 0,
        summary: "Configure checks in GUI or .pi/verifier.json",
      };
    }
    return {
      detected: true,
      confidence: 0.95,
      summary: `Found .pi/verifier.json (${cfg.checks.length} check(s))`,
      suggestedConfig: cfg as unknown as Record<string, unknown>,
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
    const opts = resolveOptions(ctx);
    const findings: AuditFinding[] = [];
    const metrics: Record<string, number> = { checksRun: 0, checksFailed: 0 };

    for (const rule of opts.checks) {
      if (!rule.command?.trim() || ctx.signal.aborted) continue;
      metrics.checksRun += 1;
      const timeoutMs = Math.max(5, rule.timeoutSec ?? 120) * 1000;
      const res = await ctx.exec(rule.command, {
        cwd: ctx.workspaceDir,
        timeoutMs,
        signal: ctx.signal,
      });

      if (res.timedOut) {
        metrics.checksFailed += 1;
        findings.push({
          severity: rule.severity,
          category: rule.id || rule.name,
          path: ".",
          message: `Check "${rule.name}" timed out after ${Math.round(timeoutMs / 1000)}s`,
        });
        continue;
      }

      if (rule.jsonFindings) {
        const parsed = parseJsonFindings(res.output, rule);
        if (parsed) {
          findings.push(...parsed);
          if (parsed.some((f) => f.severity === "error")) metrics.checksFailed += 1;
          continue;
        }
      }

      if (res.exitCode !== 0) {
        metrics.checksFailed += 1;
        const tail = res.output
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(-8)
          .join(" | ")
          .slice(0, 600);
        findings.push({
          severity: rule.severity,
          category: rule.id || rule.name,
          path: ".",
          message: `Check "${rule.name}" failed (exit ${res.exitCode})${tail ? `: ${tail}` : ""}`,
        });
      }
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
    return lexicographicRegressed(before, after, [
      { label: "missing targets", score: (r) => r.missingTargets.length },
      { label: "errors", score: (r) => r.errorCount() },
      { label: "warnings", score: (r) => r.warningCount() },
    ]);
  }

  async capturePreviews(ctx: VerifierContext): Promise<PreviewArtifactDTO[]> {
    const opts = resolveOptions(ctx);
    if (!opts.previewGlob) return [];
    const extRe = /\.(png|jpg|jpeg|webp|glb)$/i;
    const dir = path.resolve(ctx.workspaceDir, path.dirname(opts.previewGlob));
    if (!existsSync(dir)) return [];
    const results: PreviewArtifactDTO[] = [];
    for (const name of readdirSync(dir).slice(0, 12)) {
      if (!extRe.test(name)) continue;
      const full = path.join(dir, name);
      const ext = path.extname(name).toLowerCase();
      if (ext === ".glb") {
        results.push({
          id: name,
          label: name,
          path: full,
          kind: "glb",
          mimeType: "model/gltf-binary",
        });
      } else {
        const mimeType =
          ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
        results.push({
          id: name,
          label: name,
          path: full,
          kind: "image",
          mimeType,
          dataBase64: readFileSync(full).toString("base64"),
        });
      }
    }
    return results;
  }

  async semanticReviewContext(ctx: VerifierContext): Promise<SemanticReviewAugmentation> {
    const opts = resolveOptions(ctx);
    return {
      rubricPrompt: opts.rubricPrompt,
    };
  }
}
