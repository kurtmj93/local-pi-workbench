import type { SemanticReviewMode, VerificationConfig } from "@pi-workbench/shared";
import { CheckCircle2, Play, RotateCcw, ShieldCheck, XCircle, Loader2 } from "lucide-react";
import { useWorkbenchStore } from "../store/workbench-store";
import { NumericInput } from "./NumericInput";

export function VerificationStrip() {
  const {
    sessions,
    activeSessionId,
    verificationState,
    detections,
    replayChecks,
    isRunning,
    updateSession,
    runVerificationNow,
    setDockTab,
  } = useWorkbenchStore();

  const session = sessions.find((s) => s.id === activeSessionId);
  if (!session) return null;

  const vc = session.verificationConfig;
  const topDetected = detections.find((d) => d.detected);
  const phase = verificationState?.phase ?? "idle";

  const patchVc = (patch: Partial<VerificationConfig>) => {
    void updateSession({ verificationConfig: patch });
  };

  const phaseBadge = () => {
    switch (phase) {
      case "auditing":
      case "capturing_previews":
      case "repairing":
      case "semantic_review":
      case "semantic_fixing":
      case "semantic_cleanup":
        return (
          <span className="flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
            <Loader2 className="h-3 w-3 animate-spin" />
            {phase.replace("_", " ")}
            {verificationState && verificationState.currentRound > 0
              ? ` (${verificationState.currentRound}/${verificationState.maxRounds})`
              : ""}
          </span>
        );
      case "rolled_back":
        return (
          <span className="flex items-center gap-1 rounded-full bg-amber-500/20 px-2 py-0.5 text-[11px] font-medium text-amber-300">
            <RotateCcw className="h-3 w-3" />
            Rolled back
          </span>
        );
      case "passed":
        return (
          <span className="flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
            <CheckCircle2 className="h-3 w-3" />
            Verified
          </span>
        );
      case "failed":
        return (
          <span className="flex items-center gap-1 rounded-full bg-rose-500/20 px-2 py-0.5 text-[11px] font-medium text-rose-300">
            <XCircle className="h-3 w-3" />
            {verificationState?.latestReport?.errorCount ?? 0} error(s)
          </span>
        );
      default:
        return null;
    }
  };

  return (
    <div className="border-t border-zinc-800 bg-zinc-900/90 px-4 py-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
        <div className="flex items-center gap-1.5 font-semibold text-zinc-200">
          <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
          <span>Verify</span>
          <select
            value={vc.pluginId}
            onChange={(e) =>
              patchVc({ pluginId: e.target.value as VerificationConfig["pluginId"] })
            }
            className="rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 text-[11px] text-zinc-200 outline-none focus:border-emerald-500"
          >
            <option value="auto">
              Auto{topDetected ? ` (${topDetected.label})` : ""}
            </option>
            <option value="swe">SWE (Build/Test)</option>
            <option value="blender">3D Blender (bpy)</option>
            <option value="custom">Custom Checks</option>
          </select>
        </div>

        {/* Toggle 1: Deterministic Audit */}
        <label className="flex cursor-pointer items-center gap-1.5 text-zinc-300">
          <input
            type="checkbox"
            checked={vc.deterministicAudit}
            onChange={(e) => patchVc({ deterministicAudit: e.target.checked })}
            className="accent-emerald-500"
          />
          <span>Deterministic Audit</span>
        </label>

        {/* Toggle 2: Auto-Repair (max rounds) */}
        <div
          className={`flex items-center gap-1.5 ${
            vc.deterministicAudit || replayChecks.length > 0 ? "text-zinc-300" : "opacity-45"
          }`}
        >
          <label className="flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              disabled={!vc.deterministicAudit && replayChecks.length === 0}
              checked={vc.autoRepair}
              onChange={(e) => patchVc({ autoRepair: e.target.checked })}
              className="accent-emerald-500"
            />
            <span>Auto-Repair</span>
          </label>
          {vc.autoRepair && (
            <NumericInput
              min={1}
              max={6}
              disabled={!vc.deterministicAudit && replayChecks.length === 0}
              value={vc.maxRepairRounds}
              onCommit={(maxRepairRounds) => patchVc({ maxRepairRounds })}
              className="w-11 rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 text-center font-mono text-[11px] text-zinc-200"
              title="Max repair rounds"
            />
          )}
        </div>

        {/* Toggle 3: Snapshot & Rollback */}
        <label
          className={`flex cursor-pointer items-center gap-1.5 ${
            vc.deterministicAudit || vc.semanticReview || replayChecks.length > 0
              ? "text-zinc-300"
              : "opacity-45"
          }`}
        >
          <input
            type="checkbox"
            disabled={!vc.deterministicAudit && !vc.semanticReview && replayChecks.length === 0}
            checked={vc.snapshotRollback}
            onChange={(e) => patchVc({ snapshotRollback: e.target.checked })}
            className="accent-emerald-500"
          />
          <span>Snapshot &amp; Rollback</span>
        </label>

        {/* Toggle 4: Contract Replay */}
        <label
          className="flex cursor-pointer items-center gap-1.5 text-zinc-300"
          title="Expose check_contract tool and automatically replay saved file-backed checks on every audit pass"
        >
          <input
            type="checkbox"
            checked={vc.contractReplay !== false}
            onChange={(e) => patchVc({ contractReplay: e.target.checked })}
            className="accent-emerald-500"
          />
          <span>Contract Replay</span>
          {replayChecks.length > 0 && (
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                setDockTab("verification");
              }}
              className={`rounded-full px-1.5 py-0.2 font-mono text-[10px] ${
                replayChecks.some((c) => c.status === "FAIL" || c.status === "UNKNOWN")
                  ? "bg-rose-500/20 text-rose-300"
                  : replayChecks.some((c) => c.status === "SENSITIVE")
                    ? "bg-amber-500/20 text-amber-300"
                    : "bg-emerald-500/20 text-emerald-300"
              }`}
              title="View registered file-backed replay checks"
            >
              {replayChecks.length}
            </button>
          )}
        </label>

        {/* Toggle 5: Semantic Self-Review (independently toggleable) */}
        <div className="flex items-center gap-1.5 text-zinc-300">
          <label
            className="flex cursor-pointer items-center gap-1.5"
            title="Run a read-only second-pass review against your prompt after the agent finishes (works with or without Deterministic Audit)"
          >
            <input
              type="checkbox"
              checked={vc.semanticReview}
              onChange={(e) => patchVc({ semanticReview: e.target.checked })}
              className="accent-emerald-500"
            />
            <span>Semantic Self-Review</span>
          </label>
          {vc.semanticReview && (
            <select
              value={vc.semanticReviewMode}
              onChange={(e) =>
                patchVc({ semanticReviewMode: e.target.value as SemanticReviewMode })
              }
              className="rounded border border-zinc-700 bg-zinc-950 px-1 py-0.5 text-[10px] text-zinc-300"
            >
              <option value="in_context">In-Context (KV Warm)</option>
              <option value="independent">Independent (Fresh)</option>
            </select>
          )}
        </div>

        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            onClick={() => setDockTab("verification")}
            className="hover:opacity-90"
          >
            {phaseBadge()}
          </button>
          <button
            type="button"
            disabled={isRunning}
            onClick={() => void runVerificationNow()}
            className="flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
            title="Run deterministic verification pipeline now"
          >
            <Play className="h-3 w-3 text-emerald-400" />
            Run Audit
          </button>
        </div>
      </div>
    </div>
  );
}
