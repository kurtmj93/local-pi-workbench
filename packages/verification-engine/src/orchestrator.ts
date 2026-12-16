import { randomUUID } from "node:crypto";
import type {
  PreviewArtifactDTO,
  RegressionResultDTO,
  VerificationRoundRecord,
  VerificationRunState,
} from "@pi-workbench/shared";
import { countErrorsByCategory, createAuditReport, mergeAuditFindings } from "./report.js";
import {
  buildRollbackContextPrompt,
  buildSemanticCleanupPrompt,
  buildSemanticFixPrompt,
  buildSemanticReviewPrompt,
  buildSemanticReviewSystemPrompt,
  parseVerifierVerdict,
} from "./semantic.js";
import type {
  AuditReport,
  SnapshotHandle,
  VerificationPipelineOptions,
  VerificationPipelineResult,
  VerifierContext,
} from "./types.js";

export function createInitialVerificationState(): VerificationRunState {
  return {
    phase: "idle",
    activePluginId: null,
    detectedPluginId: null,
    currentRound: 0,
    maxRounds: 3,
    latestReport: null,
    previews: [],
    timeline: [],
  };
}

/**
 * Outer asymmetric verification pipeline:
 * 1. Pass 1 deterministic audit (+ optional visual previews)
 * 2. Bounded warm-cache repair loop with pre-round snapshots, regression detection,
 *    rollback, and explicit rollback feedback to the model (circuit-breaks after 2
 *    consecutive rollbacks)
 * 3. Optional read-only Semantic Self-Review (in-context warm cache OR independent
 *    fresh subagent) + 1 warm-cache fix turn + 1 cleanup round before rollback on
 *    regression.
 */
export async function runVerificationPipeline(
  options: VerificationPipelineOptions,
): Promise<VerificationPipelineResult> {
  const { config, plugin, signal } = options;
  const maxRounds = config.autoRepair ? Math.max(0, Math.floor(config.maxRepairRounds)) : 0;

  let currentFinalMessage = options.initialFinalMessage;
  const state: VerificationRunState = {
    phase: "idle",
    activePluginId: plugin.id,
    detectedPluginId: plugin.id,
    currentRound: 0,
    maxRounds,
    latestReport: null,
    previews: [],
    timeline: [],
    startedAt: Date.now(),
  };

  const emit = () => {
    options.onStateChange?.({
      ...state,
      timeline: [...state.timeline],
      previews: [...state.previews],
    });
  };

  const runDomainAudit = Boolean(config.deterministicAudit);
  const runExtraAudit = Boolean(options.extraAudit);
  const runSemantic = Boolean(config.semanticReview && options.runSemanticReview);

  if (!runDomainAudit && !runExtraAudit && !runSemantic) {
    state.finishedAt = Date.now();
    emit();
    return { finalMessage: currentFinalMessage, state, latestReport: null };
  }

  const makeCtx = (): VerifierContext => ({
    workspaceDir: options.workspaceDir,
    sessionDir: options.sessionDir,
    previewDir: options.previewDir,
    instruction: options.instruction,
    finalMessage: currentFinalMessage,
    touchedFiles: options.touchedFiles,
    exec: options.exec,
    pluginConfig: options.pluginConfig ?? {},
    signal,
  });

  const runCombinedAudit = async (): Promise<AuditReport> => {
    const ctx = makeCtx();
    const base = runDomainAudit
      ? await plugin.audit(ctx)
      : createAuditReport({
          pluginId: runExtraAudit ? "contract-replay" : "semantic-only",
          checkedFiles: options.touchedFiles,
        });
    if (!options.extraAudit || signal.aborted) return base;
    const extraFindings = await options.extraAudit(ctx, base);
    return mergeAuditFindings(base, extraFindings);
  };

  const checkRegressed = (before: AuditReport, after: AuditReport): RegressionResultDTO => {
    const preCats = countErrorsByCategory(before);
    const postCats = countErrorsByCategory(after);
    const preReplay = (preCats.contract_replay ?? 0) + (preCats.explicit_contract ?? 0);
    const postReplay = (postCats.contract_replay ?? 0) + (postCats.explicit_contract ?? 0);
    if (postReplay > preReplay) {
      const preKeys = new Set(
        before.findings
          .filter((f) => f.severity === "error")
          .map((f) => `${f.category}|${f.path}|${f.location ?? ""}|${f.message}`),
      );
      const newErrors = after.findings.filter(
        (f) =>
          f.severity === "error" &&
          (f.category === "contract_replay" || f.category === "explicit_contract") &&
          !preKeys.has(`${f.category}|${f.path}|${f.location ?? ""}|${f.message}`),
      );
      return {
        regressed: true,
        reason: `contract replay errors worsened (${preReplay} -> ${postReplay})`,
        worsenedCategories: { contract_replay: { before: preReplay, after: postReplay } },
        newErrors,
      };
    }
    return plugin.regressed(before, after);
  };

  const refreshPreviews = async (report: AuditReport): Promise<PreviewArtifactDTO[]> => {
    if (!runDomainAudit || !plugin.capturePreviews || signal.aborted) return state.previews;
    state.phase = "capturing_previews";
    emit();
    try {
      const previews = await plugin.capturePreviews(makeCtx(), report);
      state.previews = previews;
      emit();
      return previews;
    } catch {
      return state.previews;
    }
  };

  // --- Stage 1: Pass 1 Deterministic / Contract Replay Audit ---
  let report: AuditReport;
  if (runDomainAudit || runExtraAudit) {
    state.phase = "auditing";
    emit();
    const auditT0 = Date.now();
    report = await runCombinedAudit();
    state.latestReport = report.toDTO();
    state.timeline.push({
      id: randomUUID(),
      stage: "pass1_audit",
      round: 0,
      timestamp: Date.now(),
      durationMs: Date.now() - auditT0,
      summary: report.summaryLine(),
      report: report.toDTO(),
    });
    emit();
  } else {
    report = createAuditReport({
      pluginId: "semantic-only",
      checkedFiles: options.touchedFiles,
    });
  }

  if (signal.aborted) {
    state.phase = "cancelled";
    state.finishedAt = Date.now();
    emit();
    return { finalMessage: currentFinalMessage, state, latestReport: report };
  }

  let latestPreviews = await refreshPreviews(report);

  // --- Stage 2: Bounded Auto-Repair Loop with Snapshot & Regression Rollback ---
  let consecutiveRollbacks = 0;
  let rollbackContext = "";

  for (let round = 1; round <= maxRounds; round += 1) {
    if (!report.hasErrors || signal.aborted) break;
    state.currentRound = round;
    state.phase = "repairing";
    emit();

    const preReport = report;
    const preFinalMessage = currentFinalMessage;
    let snap: SnapshotHandle | null = null;
    if (config.snapshotRollback) {
      snap = await plugin.snapshot(makeCtx(), preReport);
    }

    const roundT0 = Date.now();
    try {
      const repairPrompt = `${rollbackContext}${preReport.formatForAgent()}`;
      rollbackContext = "";

      const imagePreviews = latestPreviews.filter((p) => p.kind === "image" && p.dataBase64);
      const turnRes = await options.continueWorker({
        prompt: repairPrompt,
        tag: "repair",
        round,
        ...(imagePreviews.length > 0 ? { images: imagePreviews } : {}),
      });
      if (turnRes.aborted || signal.aborted) {
        state.phase = "cancelled";
        state.finishedAt = Date.now();
        emit();
        return { finalMessage: currentFinalMessage, state, latestReport: report };
      }
      if (turnRes.finalMessage.trim()) {
        currentFinalMessage = turnRes.finalMessage.trim();
      }
      if (!turnRes.producedTokens) {
        break;
      }

      state.phase = "auditing";
      emit();
      const postReport = await runCombinedAudit();
      const regression = checkRegressed(preReport, postReport);

      if (config.snapshotRollback && snap && regression.regressed) {
        const restored = await plugin.restore(makeCtx(), snap);
        currentFinalMessage = preFinalMessage;
        consecutiveRollbacks += 1;
        state.phase = "rolled_back";
        state.latestReport = preReport.toDTO();
        state.timeline.push({
          id: randomUUID(),
          stage: "repair_rollback",
          round,
          timestamp: Date.now(),
          durationMs: Date.now() - roundT0,
          summary: `Round ${round} regressed (${regression.reason}); ${restored.summary}`,
          report: postReport.toDTO(),
          regression,
          restoredCount: restored.restoredCount,
        });
        emit();

        if (consecutiveRollbacks >= 2 || round >= maxRounds) {
          break;
        }
        rollbackContext = buildRollbackContextPrompt({
          round,
          restoredCount: restored.restoredCount,
          removedCount: restored.removedCount,
          preReport,
          postReport,
          regression,
        });
        continue;
      }

      consecutiveRollbacks = 0;
      report = postReport;
      state.latestReport = report.toDTO();
      state.timeline.push({
        id: randomUUID(),
        stage: "repair_round",
        round,
        timestamp: Date.now(),
        durationMs: Date.now() - roundT0,
        summary: `Repair round ${round}: ${report.summaryLine()}`,
        report: report.toDTO(),
      });
      emit();

      latestPreviews = await refreshPreviews(report);
    } finally {
      if (snap) {
        await plugin.cleanupSnapshot(makeCtx(), snap);
      }
    }
  }

  // --- Stage 3: Optional Semantic Self-Review + 1-Round Cleanup Before Rollback ---
  if (
    !report.hasErrors &&
    config.semanticReview &&
    options.runSemanticReview &&
    !signal.aborted
  ) {
    state.phase = "semantic_review";
    emit();
    const semT0 = Date.now();
    const augmentation = plugin.semanticReviewContext
      ? await plugin.semanticReviewContext(makeCtx(), report)
      : undefined;
    const reviewSys = buildSemanticReviewSystemPrompt(augmentation);
    const reviewPrompt = buildSemanticReviewPrompt({
      instruction: options.instruction,
      checkedFiles: report.checkedFiles,
      finalMessage: currentFinalMessage,
      todos: options.todos,
      augmentation,
    });
    const reviewImages = latestPreviews.filter((p) => p.kind === "image" && p.dataBase64);
    const reviewRes = await options.runSemanticReview({
      mode: config.semanticReviewMode,
      systemPrompt: reviewSys,
      prompt: reviewPrompt,
      ...(reviewImages.length > 0 ? { images: reviewImages } : {}),
    });

    if (reviewRes.aborted || signal.aborted) {
      state.phase = "cancelled";
      state.finishedAt = Date.now();
      emit();
      return { finalMessage: currentFinalMessage, state, latestReport: report };
    }

    const { passed, gaps } = parseVerifierVerdict(reviewRes.rawText);
    const verdict: VerificationRoundRecord["verdict"] =
      passed === null ? "incomplete" : passed ? "pass" : "gaps";
    state.timeline.push({
      id: randomUUID(),
      stage: "semantic_review",
      round: state.currentRound,
      timestamp: Date.now(),
      durationMs: Date.now() - semT0,
      summary:
        verdict === "pass"
          ? `Semantic review (${config.semanticReviewMode}): PASS`
          : verdict === "gaps"
            ? `Semantic review (${config.semanticReviewMode}) found gaps`
            : `Semantic review (${config.semanticReviewMode}) returned no verdict`,
      verdict,
      ...(gaps ? { gapsText: gaps } : {}),
    });
    emit();

    if (passed === false && gaps && !signal.aborted) {
      let semSnap: SnapshotHandle | null = null;
      if (config.snapshotRollback) {
        semSnap = await plugin.snapshot(makeCtx(), report);
      }
      const preSemMessage = currentFinalMessage;
      const fixT0 = Date.now();

      try {
        state.phase = "semantic_fixing";
        emit();
        const fixTurn = await options.continueWorker({
          prompt: buildSemanticFixPrompt(gaps),
          tag: "semantic_fix",
          round: state.currentRound + 1,
          ...(reviewImages.length > 0 ? { images: reviewImages } : {}),
        });
        if (fixTurn.aborted || signal.aborted) {
          state.phase = "cancelled";
          state.finishedAt = Date.now();
          emit();
          return { finalMessage: currentFinalMessage, state, latestReport: report };
        }
        if (fixTurn.finalMessage.trim()) {
          currentFinalMessage = fixTurn.finalMessage.trim();
        }

        state.phase = "auditing";
        emit();
        let postSem = await runCombinedAudit();
        let semReg = checkRegressed(report, postSem);

        // Allow 1 targeted cleanup round before rolling back semantic improvements!
        if (config.snapshotRollback && semSnap && semReg.regressed && !signal.aborted) {
          const cleanupT0 = Date.now();
          state.phase = "semantic_cleanup";
          emit();
          const cleanupTurn = await options.continueWorker({
            prompt: buildSemanticCleanupPrompt(postSem),
            tag: "semantic_cleanup",
            round: state.currentRound + 1,
          });
          if (!cleanupTurn.aborted && !signal.aborted) {
            if (cleanupTurn.finalMessage.trim()) {
              currentFinalMessage = cleanupTurn.finalMessage.trim();
            }
            postSem = await runCombinedAudit();
            semReg = checkRegressed(report, postSem);
            state.timeline.push({
              id: randomUUID(),
              stage: "semantic_cleanup",
              round: state.currentRound + 1,
              timestamp: Date.now(),
              durationMs: Date.now() - cleanupT0,
              summary: `Semantic cleanup pass: ${postSem.summaryLine()}`,
              report: postSem.toDTO(),
            });
            emit();
          }
        }

        if (config.snapshotRollback && semSnap && semReg.regressed) {
          const restored = await plugin.restore(makeCtx(), semSnap);
          currentFinalMessage = preSemMessage;
          state.phase = "rolled_back";
          state.latestReport = report.toDTO();
          state.timeline.push({
            id: randomUUID(),
            stage: "semantic_rollback",
            round: state.currentRound + 1,
            timestamp: Date.now(),
            durationMs: Date.now() - fixT0,
            summary: `Semantic fix still regressed (${semReg.reason}); ${restored.summary}`,
            report: postSem.toDTO(),
            regression: semReg,
            restoredCount: restored.restoredCount,
          });
          emit();
        } else {
          report = postSem;
          state.latestReport = report.toDTO();
          state.timeline.push({
            id: randomUUID(),
            stage: "semantic_fix",
            round: state.currentRound + 1,
            timestamp: Date.now(),
            durationMs: Date.now() - fixT0,
            summary: `Semantic fix accepted: ${report.summaryLine()}`,
            report: report.toDTO(),
          });
          emit();
          await refreshPreviews(report);
        }
      } finally {
        if (semSnap) {
          await plugin.cleanupSnapshot(makeCtx(), semSnap);
        }
      }
    }
  }

  state.phase = report.hasErrors ? "failed" : "passed";
  state.finishedAt = Date.now();
  emit();

  return {
    finalMessage: currentFinalMessage,
    state,
    latestReport: report,
  };
}
