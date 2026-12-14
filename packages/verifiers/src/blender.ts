import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AuditFinding,
  BlenderPluginOptions,
  PreviewArtifactDTO,
} from "@pi-workbench/shared";
import {
  createAuditReport,
  FileManifestSnapshotStrategy,
  lexicographicRegressed,
  type AuditReport,
  type RestoreResult,
  type SemanticReviewAugmentation,
  type SnapshotHandle,
  type VerifierContext,
  type VerifierDetectionResult,
  type VerifierPlugin,
} from "@pi-workbench/verification-engine";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_SCRIPT = path.join(HERE, "blender-scripts", "audit_bpy.py");
const RENDER_SCRIPT = path.join(HERE, "blender-scripts", "render_previews.py");

function quoteShell(arg: string): string {
  if (process.platform === "win32") {
    return `"${arg.replace(/"/g, '\\"')}"`;
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function detectBlenderExecutable(preferred?: string): string | null {
  if (preferred && existsSync(preferred)) return preferred;
  const envPath = process.env.BLENDER_PATH;
  if (envPath && existsSync(envPath)) return envPath;

  if (process.platform === "win32") {
    const base = "C:\\Program Files\\Blender Foundation";
    if (existsSync(base)) {
      try {
        const versions = readdirSync(base).sort().reverse();
        for (const v of versions) {
          const exe = path.join(base, v, "blender.exe");
          if (existsSync(exe)) return exe;
        }
      } catch {
        // Ignore inaccessible dirs.
      }
    }
  } else if (process.platform === "darwin") {
    const macExe = "/Applications/Blender.app/Contents/MacOS/Blender";
    if (existsSync(macExe)) return macExe;
  } else {
    for (const p of ["/usr/bin/blender", "/usr/local/bin/blender", "/snap/bin/blender"]) {
      if (existsSync(p)) return p;
    }
  }
  return null;
}

function scanBlenderFiles(workspaceDir: string): {
  blendFiles: string[];
  bpyScripts: string[];
} {
  const blendFiles: string[] = [];
  const bpyScripts: string[] = [];
  const skip = new Set([".git", "node_modules", "target", "__pycache__", ".pi-workbench-previews"]);

  const walk = (dir: string, depth: number) => {
    if (depth > 3) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (skip.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (ext === ".blend") {
          blendFiles.push(full);
        } else if (ext === ".py") {
          try {
            const head = readFileSync(full, "utf8").slice(0, 4000);
            if (/\b(?:import\s+bpy|from\s+bpy\b)/.test(head)) {
              bpyScripts.push(full);
            }
          } catch {
            // Skip unreadable file.
          }
        }
      }
    }
  };
  walk(workspaceDir, 0);

  // Sort newest modified first
  const byMtime = (a: string, b: string) => {
    try {
      return statSync(b).mtimeMs - statSync(a).mtimeMs;
    } catch {
      return 0;
    }
  };
  blendFiles.sort(byMtime);
  bpyScripts.sort(byMtime);
  return { blendFiles, bpyScripts };
}

export interface ParsedBpyAuditPayload {
  findings: AuditFinding[];
  metrics: Record<string, number>;
  sceneSummary: Record<string, unknown>;
}

export function parseBpyAuditStdout(stdout: string): ParsedBpyAuditPayload | null {
  const marker = "BPY_AUDIT_JSON:";
  const idx = stdout.lastIndexOf(marker);
  if (idx < 0) return null;
  const line = stdout.slice(idx + marker.length).split(/\r?\n/, 1)[0]?.trim();
  if (!line) return null;
  try {
    const parsed = JSON.parse(line) as Partial<ParsedBpyAuditPayload>;
    return {
      findings: Array.isArray(parsed.findings) ? parsed.findings : [],
      metrics: parsed.metrics && typeof parsed.metrics === "object" ? parsed.metrics : {},
      sceneSummary:
        parsed.sceneSummary && typeof parsed.sceneSummary === "object" ? parsed.sceneSummary : {},
    };
  } catch {
    return null;
  }
}

export function parseBpyPreviewsStdout(stdout: string): PreviewArtifactDTO[] {
  const marker = "BPY_PREVIEWS_JSON:";
  const idx = stdout.lastIndexOf(marker);
  if (idx < 0) return [];
  const line = stdout.slice(idx + marker.length).split(/\r?\n/, 1)[0]?.trim();
  if (!line) return [];
  try {
    const parsed = JSON.parse(line) as PreviewArtifactDTO[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export class BlenderVerifierPlugin implements VerifierPlugin {
  readonly id = "blender";
  readonly label = "3D Blender (bpy)";
  readonly description =
    "Headless bpy smoke-exec, deterministic bmesh/BVH geometry/clash/UV/camera audit, multi-view PNG renders & .glb viewport export.";

  private lastSceneSummary: Record<string, unknown> | null = null;
  private lastAuditedBlend: string | null = null;
  private readonly snapshotStrategy = new FileManifestSnapshotStrategy();

  async detect(workspaceDir: string): Promise<VerifierDetectionResult> {
    const { blendFiles, bpyScripts } = scanBlenderFiles(workspaceDir);
    const blenderExe = detectBlenderExecutable();
    const detected = blendFiles.length > 0 || bpyScripts.length > 0;
    const summaryParts: string[] = [];
    if (bpyScripts.length > 0) summaryParts.push(`${bpyScripts.length} bpy script(s)`);
    if (blendFiles.length > 0) summaryParts.push(`${blendFiles.length} .blend file(s)`);
    if (!blenderExe) summaryParts.push("Blender executable not yet configured");

    return {
      detected,
      confidence: detected ? 0.92 : 0,
      summary: summaryParts.join(" · ") || "No .blend or bpy scripts found",
      suggestedConfig: {
        ...(blenderExe ? { blenderPath: blenderExe } : {}),
        ...(bpyScripts[0] ? { entryScript: path.relative(workspaceDir, bpyScripts[0]) } : {}),
        ...(blendFiles[0] ? { blendFile: path.relative(workspaceDir, blendFiles[0]) } : {}),
        renderPreviews: true,
        exportGlb: true,
      },
    };
  }

  async snapshot(ctx: VerifierContext): Promise<SnapshotHandle> {
    return this.snapshotStrategy.capture(ctx.workspaceDir);
  }

  async restore(ctx: VerifierContext, handle: SnapshotHandle): Promise<RestoreResult> {
    return this.snapshotStrategy.restore(ctx.workspaceDir, handle);
  }

  async cleanupSnapshot(_ctx: VerifierContext, handle: SnapshotHandle): Promise<void> {
    await this.snapshotStrategy.cleanup(handle);
  }

  async audit(ctx: VerifierContext): Promise<AuditReport> {
    const t0 = Date.now();
    this.lastSceneSummary = null;
    this.lastAuditedBlend = null;

    const cfg = (ctx.pluginConfig ?? {}) as BlenderPluginOptions;
    const { blendFiles, bpyScripts } = scanBlenderFiles(ctx.workspaceDir);
    const findings: AuditFinding[] = [];
    const checkedFiles: string[] = [];
    const metrics: Record<string, number> = {};
    const timeoutMs = Math.max(20, cfg.timeoutSec ?? 120) * 1000;

    // Prefer scripts/.blend files touched in this session over unrelated older repo assets
    const touchedAbs = ctx.touchedFiles
      .map((p) => (path.isAbsolute(p) ? path.resolve(p) : path.resolve(ctx.workspaceDir, p)))
      .filter((p) => existsSync(p));
    const touchedBpy = touchedAbs.find((p) => {
      if (path.extname(p).toLowerCase() !== ".py") return false;
      try {
        return /\b(?:import\s+bpy|from\s+bpy\b)/.test(readFileSync(p, "utf8").slice(0, 4000));
      } catch {
        return false;
      }
    });
    const touchedBlend = touchedAbs.find((p) => path.extname(p).toLowerCase() === ".blend");

    const entryScript = cfg.entryScript
      ? path.resolve(ctx.workspaceDir, cfg.entryScript)
      : touchedBpy ?? bpyScripts[0];
    let targetBlend = cfg.blendFile
      ? path.resolve(ctx.workspaceDir, cfg.blendFile)
      : touchedBlend ?? blendFiles[0];

    // 1. Python syntax check on bpy script(s)
    const pyBin = process.platform === "win32" ? "python" : "python3";
    for (const script of entryScript ? [entryScript] : bpyScripts.slice(0, 4)) {
      if (!existsSync(script)) continue;
      checkedFiles.push(path.relative(ctx.workspaceDir, script));
      const syn = await ctx.exec(`${pyBin} -m py_compile ${quoteShell(script)}`, {
        cwd: ctx.workspaceDir,
        timeoutMs: 15_000,
        signal: ctx.signal,
      });
      if (syn.exitCode !== 0) {
        findings.push({
          severity: "error",
          category: "bpy_syntax",
          path: path.relative(ctx.workspaceDir, script),
          code: "PY_SYNTAX",
          message: syn.output.trim().slice(0, 400) || `py_compile exited with ${syn.exitCode}`,
        });
      }
    }

    const blenderExe = detectBlenderExecutable(cfg.blenderPath) ?? cfg.blenderPath?.trim() ?? "blender";

    // 2. Headless Blender smoke-exec on entry bpy script (if syntax is clean).
    // Skip re-executing when a fresher .blend already exists (e.g. agent already ran a
    // multi-frame render pipeline script) or when the script requires CLI args/full Cycles renders.
    const hasSyntaxError = findings.some((f) => f.category === "bpy_syntax");
    let shouldSmokeExec = Boolean(entryScript && existsSync(entryScript) && !hasSyntaxError);
    if (shouldSmokeExec && entryScript && !cfg.entryScript && targetBlend && existsSync(targetBlend)) {
      try {
        const scriptMtime = statSync(entryScript).mtimeMs;
        const blendMtime = statSync(targetBlend).mtimeMs;
        const scriptSrc = readFileSync(entryScript, "utf8");
        const isCliRenderPipeline =
          /\bargparse\b/.test(scriptSrc) && /\bbpy\.ops\.render\.render\s*\(/.test(scriptSrc);
        if (blendMtime >= scriptMtime || isCliRenderPipeline) {
          shouldSmokeExec = false;
        }
      } catch {
        // Fall through to smoke-exec if stat/read fails.
      }
    }
    if (shouldSmokeExec && entryScript) {
      const cmd = `${quoteShell(blenderExe)} --background --factory-startup --python-exit-code 1 --python ${quoteShell(entryScript)}`;
      const run = await ctx.exec(cmd, {
        cwd: ctx.workspaceDir,
        timeoutMs,
        signal: ctx.signal,
      });
      if (run.timedOut) {
        findings.push({
          severity: "error",
          category: "bpy_exec",
          path: path.relative(ctx.workspaceDir, entryScript),
          code: "BPY_TIMEOUT",
          message: `Headless Blender execution timed out after ${Math.round(timeoutMs / 1000)}s.`,
        });
      } else if (run.exitCode !== 0 || /Traceback \(most recent call last\):/.test(run.output)) {
        const tbIdx = run.output.lastIndexOf("Traceback (most recent call last):");
        const snippet = (tbIdx >= 0 ? run.output.slice(tbIdx) : run.output.slice(-800)).trim();
        findings.push({
          severity: "error",
          category: "bpy_exec",
          path: path.relative(ctx.workspaceDir, entryScript),
          code: "BPY_EXEC_ERROR",
          message: snippet.slice(0, 700) || `Blender exited with code ${run.exitCode}`,
        });
      } else {
        // Re-scan for freshly saved .blend output
        const refreshed = scanBlenderFiles(ctx.workspaceDir).blendFiles;
        if (!targetBlend && refreshed[0]) targetBlend = refreshed[0];
      }
    }

    // 3. Deterministic bpy geometry audit on target .blend
    if (targetBlend && existsSync(targetBlend) && !findings.some((f) => f.severity === "error")) {
      checkedFiles.push(path.relative(ctx.workspaceDir, targetBlend));
      this.lastAuditedBlend = targetBlend;
      const groundTol = cfg.groundTolerance ?? 0.01;
      const clashTol = cfg.clashTolerance ?? 0.002;
      const auditCmd =
        `${quoteShell(blenderExe)} --background ${quoteShell(targetBlend)} --python-exit-code 1 ` +
        `--python ${quoteShell(AUDIT_SCRIPT)} -- --json --ground-tol ${groundTol} --clash-tol ${clashTol}`;
      const auditRes = await ctx.exec(auditCmd, {
        cwd: ctx.workspaceDir,
        timeoutMs,
        signal: ctx.signal,
      });
      const parsed = parseBpyAuditStdout(auditRes.output);
      if (parsed) {
        findings.push(...parsed.findings);
        Object.assign(metrics, parsed.metrics);
        this.lastSceneSummary = parsed.sceneSummary;
      } else if (auditRes.exitCode !== 0) {
        findings.push({
          severity: "error",
          category: "bpy_audit",
          path: path.relative(ctx.workspaceDir, targetBlend),
          code: "BPY_AUDIT_FAILED",
          message: `Blender geometry audit failed (exit ${auditRes.exitCode}): ${auditRes.output.slice(-500).trim()}`,
        });
      }
    } else if (!entryScript && !targetBlend) {
      findings.push({
        severity: "warning",
        category: "bpy_setup",
        path: ".",
        message: "No .blend file or bpy Python script found in workspace yet.",
      });
    }

    return createAuditReport({
      pluginId: this.id,
      checkedFiles: Array.from(new Set(checkedFiles)),
      findings,
      metrics,
      durationMs: Date.now() - t0,
    });
  }

  regressed(before: AuditReport, after: AuditReport) {
    const countCat = (r: AuditReport, cats: string[]) =>
      r.findings.filter((f) => f.severity === "error" && cats.includes(f.category)).length;
    return lexicographicRegressed(before, after, [
      { label: "bpy syntax/exec errors", score: (r) => countCat(r, ["bpy_syntax", "bpy_exec"]) },
      { label: "missing outputs", score: (r) => r.missingTargets.length },
      { label: "critical geometry errors", score: (r) => countCat(r, ["bpy_geometry", "bpy_transform", "bpy_uv"]) },
      { label: "BVH clashes", score: (r) => r.metrics.bvhClashes ?? 0 },
      { label: "total errors", score: (r) => r.errorCount() },
    ]);
  }

  async capturePreviews(ctx: VerifierContext): Promise<PreviewArtifactDTO[]> {
    const cfg = (ctx.pluginConfig ?? {}) as BlenderPluginOptions;
    if (cfg.renderPreviews === false && cfg.exportGlb === false) return [];
    const targetBlend =
      this.lastAuditedBlend ??
      (cfg.blendFile ? path.resolve(ctx.workspaceDir, cfg.blendFile) : scanBlenderFiles(ctx.workspaceDir).blendFiles[0]);
    if (!targetBlend || !existsSync(targetBlend)) return [];

    const blenderExe = detectBlenderExecutable(cfg.blenderPath) ?? cfg.blenderPath?.trim() ?? "blender";
    mkdirSync(ctx.previewDir, { recursive: true });
    const engine = cfg.renderEngine ?? "BLENDER_WORKBENCH";
    const res = cfg.resolution ?? 768;
    const glbFlag = cfg.exportGlb === false ? "" : " --export-glb";
    const cmd =
      `${quoteShell(blenderExe)} --background ${quoteShell(targetBlend)} --python-exit-code 1 ` +
      `--python ${quoteShell(RENDER_SCRIPT)} -- --out-dir ${quoteShell(ctx.previewDir)} --engine ${engine} --res ${res}${glbFlag}`;

    const run = await ctx.exec(cmd, {
      cwd: ctx.workspaceDir,
      timeoutMs: Math.max(30, cfg.timeoutSec ?? 120) * 1000,
      signal: ctx.signal,
    });
    const raw = parseBpyPreviewsStdout(run.output);
    return raw.map((item) => {
      if (item.kind === "image" && existsSync(item.path)) {
        return {
          ...item,
          dataBase64: readFileSync(item.path).toString("base64"),
        };
      }
      return item;
    });
  }

  async semanticReviewContext(): Promise<SemanticReviewAugmentation> {
    return {
      rubricPrompt:
        "Inspect the multi-view headless renders and scene bounding-box summary carefully. Check: (1) overall silhouette, proportions, and part alignment match the user request; (2) no floating, disconnected, or interpenetrating components; (3) clean surface shading, readable materials, and proper ground contact at Z=0; (4) camera framing shows the whole subject clearly.",
      structuredSummary: this.lastSceneSummary
        ? JSON.stringify(this.lastSceneSummary, null, 2).slice(0, 6000)
        : undefined,
    };
  }
}
