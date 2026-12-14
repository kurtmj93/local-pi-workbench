import type { ContextPruningPresetId } from "@pi-workbench/shared";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  Box,
  FileDiff,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { useState } from "react";
import { useWorkbenchStore, type DockTab } from "../store/workbench-store";
import { GlbViewport } from "./GlbViewport";
import { NumericInput } from "./NumericInput";

export function WorkbenchDock() {
  const {
    dockOpen,
    dockTab,
    setDockOpen,
    setDockTab,
    sessions,
    activeSessionId,
    verificationState,
    replayChecks,
    telemetry,
    contextEvents,
    changedFiles,
    refreshChangedFiles,
    updateSession,
    runReplayChecksNow,
    removeReplayCheck,
    clearReplayChecks,
  } = useWorkbenchStore();

  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null);

  if (!dockOpen) return null;

  const session = sessions.find((s) => s.id === activeSessionId);
  const report = verificationState?.latestReport ?? null;
  const previews = verificationState?.previews ?? [];
  const glbPreview = previews.find((p) => p.kind === "glb" && p.url);
  const imgPreviews = previews.filter((p) => p.kind === "image" && p.url);

  const tabs: Array<{ id: DockTab; label: string; icon: typeof ShieldCheck; badge?: number }> = [
    {
      id: "verification",
      label: "Verify",
      icon: ShieldCheck,
      badge: report?.errorCount,
    },
    {
      id: "previews",
      label: "3D / Views",
      icon: Box,
      badge: previews.length || undefined,
    },
    {
      id: "context",
      label: "Context",
      icon: Activity,
    },
    {
      id: "files",
      label: "Files",
      icon: FileDiff,
      badge: changedFiles.length || undefined,
    },
  ];

  return (
    <aside className="flex h-full w-[420px] shrink-0 flex-col border-l border-zinc-800 bg-zinc-900/80">
      <div className="flex items-center justify-between border-b border-zinc-800 px-2 py-1.5">
        <div className="flex gap-1">
          {tabs.map((t) => {
            const Icon = t.icon;
            const active = dockTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setDockTab(t.id)}
                className={`flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition ${
                  active
                    ? "bg-emerald-500/20 text-emerald-200"
                    : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{t.label}</span>
                {t.badge !== undefined && t.badge > 0 && (
                  <span className="rounded-full bg-zinc-800 px-1.5 text-[10px] font-mono text-zinc-200">
                    {t.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={() => setDockOpen(false)}
          className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
          title="Collapse workbench dock"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3 text-xs">
        {/* TAB 1: VERIFICATION FINDINGS, CONTRACT REPLAY & TIMELINE */}
        {dockTab === "verification" && (
          <div className="space-y-4">
            {/* Registered File-Backed Contract Replay Checks */}
            {(replayChecks.length > 0 || session?.verificationConfig.contractReplay !== false) && (
              <div className="rounded-xl border border-zinc-800 bg-zinc-950 p-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="font-semibold text-zinc-200">
                    Contract Replay Checks ({replayChecks.length})
                  </span>
                  {replayChecks.length > 0 && (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void runReplayChecksNow()}
                        className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[10px] text-emerald-300 hover:bg-zinc-800"
                        title="Re-read files on disk and replay all registered checks now"
                      >
                        <RefreshCw className="h-3 w-3" />
                        Replay All
                      </button>
                      <button
                        type="button"
                        onClick={() => void clearReplayChecks()}
                        className="rounded border border-zinc-800 p-1 text-zinc-500 hover:text-rose-400"
                        title="Clear all registered replay checks"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  )}
                </div>
                {replayChecks.length === 0 ? (
                  <div className="text-[11px] leading-relaxed text-zinc-500">
                    No file-backed checks registered yet. When the agent calls{" "}
                    <code className="text-zinc-300">check_contract</code> on saved{" "}
                    <code className="text-zinc-300">.json</code> /{" "}
                    <code className="text-zinc-300">.csv</code> /{" "}
                    <code className="text-zinc-300">.xlsx</code> outputs, passing checks register
                    here and replay automatically after edits.
                  </div>
                ) : (
                  <div className="max-h-64 space-y-1.5 overflow-y-auto">
                    {replayChecks.map((chk) => {
                      const badgeCls =
                        chk.status === "PASS"
                          ? "bg-emerald-500/20 text-emerald-300"
                          : chk.status === "SENSITIVE"
                            ? "bg-amber-500/20 text-amber-300"
                            : chk.status === "FAIL"
                              ? "bg-rose-500/20 text-rose-300"
                              : "bg-zinc-800 text-zinc-400";
                      return (
                        <div
                          key={chk.id}
                          className="rounded-lg border border-zinc-800/90 bg-zinc-900/70 p-2"
                        >
                          <div className="flex items-center gap-1.5">
                            <span className={`rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold ${badgeCls}`}>
                              {chk.status}
                            </span>
                            <span className="truncate font-mono text-[11px] font-semibold text-zinc-200">
                              {chk.id}
                            </span>
                            <span className="truncate text-[10px] text-zinc-500">
                              ({chk.source})
                            </span>
                            <button
                              type="button"
                              onClick={() => void removeReplayCheck(chk.id)}
                              className="ml-auto rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                              title="Remove check from replay registry"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </div>
                          <div className="mt-1 font-mono text-[10px] leading-snug text-zinc-400">
                            {chk.detail}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {!verificationState || verificationState.timeline.length === 0 ? (
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-4 text-zinc-400">
                No verification runs yet. Enable <strong>Deterministic Audit</strong> in the
                verification strip or click <strong>Run Audit</strong>.
              </div>
            ) : (
              <>
                {report && (
                  <div className="rounded-xl border border-zinc-800 bg-zinc-950 p-3">
                    <div className="mb-2 flex items-center justify-between">
                      <span className="font-semibold text-zinc-200">
                        Latest Audit ({report.pluginId})
                      </span>
                      <span className="font-mono text-[10px] text-zinc-400">
                        {report.durationMs}ms
                      </span>
                    </div>
                    <div className="mb-2 font-mono text-[11px] text-zinc-300">
                      {report.summaryLine}
                    </div>
                    {report.findings.length === 0 ? (
                      <div className="rounded bg-emerald-500/10 px-2.5 py-2 text-emerald-300">
                        All deterministic checks passed with 0 findings.
                      </div>
                    ) : (
                      <div className="max-h-72 space-y-1.5 overflow-y-auto">
                        {report.findings.map((f, idx) => (
                          <div
                            key={idx}
                            className={`rounded-lg border p-2 ${
                              f.severity === "error"
                                ? "border-rose-500/35 bg-rose-950/20"
                                : "border-amber-500/30 bg-amber-950/15"
                            }`}
                          >
                            <div className="flex items-center gap-1.5 font-mono text-[10px]">
                              {f.severity === "error" ? (
                                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                              ) : (
                                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                              )}
                              <span className="font-semibold text-zinc-200">{f.path}</span>
                              {f.location && <span className="text-zinc-400">({f.location})</span>}
                              {f.code && (
                                <span className="ml-auto rounded bg-zinc-800 px-1 text-zinc-300">
                                  {f.code}
                                </span>
                              )}
                            </div>
                            <div className="mt-1 text-[11px] leading-snug text-zinc-300">
                              {f.message}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Round-by-round timeline */}
                <div>
                  <div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                    Verification Timeline
                  </div>
                  <div className="space-y-2">
                    {verificationState.timeline.map((step) => (
                      <div
                        key={step.id}
                        className="rounded-lg border border-zinc-800 bg-zinc-950/80 p-2.5"
                      >
                        <div className="flex items-center justify-between">
                          <span className="flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase text-emerald-300">
                            {step.stage.includes("rollback") && (
                              <RotateCcw className="h-3 w-3 text-amber-400" />
                            )}
                            {step.stage.replace(/_/g, " ")}
                          </span>
                          <span className="font-mono text-[10px] text-zinc-500">
                            {step.durationMs}ms
                          </span>
                        </div>
                        <div className="mt-1 text-[11px] text-zinc-300">{step.summary}</div>
                        {step.gapsText && (
                          <pre className="mt-1.5 max-h-36 overflow-auto whitespace-pre-wrap rounded bg-zinc-900 p-2 font-mono text-[10px] text-amber-200">
                            {step.gapsText}
                          </pre>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {/* TAB 2: BLENDER PREVIEWS + THREE.JS GLB VIEWPORT */}
        {dockTab === "previews" && (
          <div className="space-y-3">
            {glbPreview?.url && <GlbViewport url={glbPreview.url} />}

            {imgPreviews.length > 0 ? (
              <div>
                <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                  Headless Multi-View Renders (fed to VLM with image aging)
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {imgPreviews.map((img) => (
                    <button
                      key={img.id}
                      type="button"
                      onClick={() => setLightboxUrl(img.url ?? null)}
                      className="group overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950 text-left hover:border-emerald-500/60"
                    >
                      <img
                        src={img.url}
                        alt={img.label}
                        className="aspect-square w-full object-cover transition group-hover:scale-[1.02]"
                      />
                      <div className="truncate px-2 py-1 text-[11px] text-zinc-300">
                        {img.label}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              !glbPreview && (
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-4 text-zinc-400">
                  No 3D renders or <code>.glb</code> previews yet. Select the{" "}
                  <strong>3D Blender (bpy)</strong> verifier plugin and run an audit on a{" "}
                  <code>.blend</code> / <code>bpy</code> workspace to populate multi-view PNGs
                  and the interactive Three.js viewport.
                </div>
              )
            )}
          </div>
        )}

        {/* TAB 3: FULL CONTEXT INSPECTOR + CUSTOM PRUNING KNOBS */}
        {dockTab === "context" && session && (
          <div className="space-y-4">
            <div className="rounded-xl border border-zinc-800 bg-zinc-950 p-3">
              <div className="mb-2 flex items-center justify-between">
                <span className="font-semibold text-zinc-200">
                  KV-Cache Pruning Parameters ({session.contextConfig.preset})
                </span>
              </div>
              <div className="mb-3 grid grid-cols-4 gap-1">
                {(
                  [
                    ["local-tight", "Local Tight", "40K · 12 thk"],
                    ["local-large", "Local Large", "60K · 16 thk"],
                    ["cloud", "Cloud", "100K · 12 thk"],
                    ["off", "Off", "No prune"],
                  ] as ReadonlyArray<[ContextPruningPresetId, string, string]>
                ).map(([id, title, sub]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() =>
                      void updateSession({ contextConfig: { preset: id } })
                    }
                    className={`flex flex-col items-center rounded border px-1 py-1 transition ${
                      session.contextConfig.preset === id
                        ? "border-emerald-500 bg-emerald-500/20 text-emerald-200"
                        : "border-zinc-700 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    <span className="text-[10px] font-medium leading-tight">{title}</span>
                    <span className="font-mono text-[9px] opacity-80">{sub}</span>
                  </button>
                ))}
              </div>
              <div className="space-y-2.5">
                <label className="flex items-center justify-between">
                  <span className="text-zinc-300">Batched Pruning Enabled</span>
                  <input
                    type="checkbox"
                    checked={session.contextConfig.enabled}
                    onChange={(e) =>
                      void updateSession({
                        contextConfig: { preset: "custom", enabled: e.target.checked },
                      })
                    }
                    className="accent-emerald-500"
                  />
                </label>

                <label className="flex items-center justify-between">
                  <span className="text-zinc-300">Warm Compaction (KV prefix reuse)</span>
                  <input
                    type="checkbox"
                    checked={session.contextConfig.warmCompact}
                    onChange={(e) =>
                      void updateSession({
                        contextConfig: { preset: "custom", warmCompact: e.target.checked },
                      })
                    }
                    className="accent-emerald-500"
                  />
                </label>

                <div>
                  <label className="flex items-center justify-between">
                    <span className="text-zinc-300">Batch Flush Threshold (chars)</span>
                    <NumericInput
                      min={5000}
                      max={500000}
                      value={session.contextConfig.batchChars}
                      onCommit={(batchChars) =>
                        void updateSession({
                          contextConfig: { preset: "custom", batchChars },
                        })
                      }
                      className="w-24 rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-right font-mono text-zinc-200"
                    />
                  </label>
                  <div className="mt-0.5 text-[10px] text-zinc-500">
                    When pruning fires: waits until this many eligible old chars accumulate so the KV cache stays warm between flushes.
                  </div>
                </div>

                <div>
                  <label className="flex items-center justify-between">
                    <span className="text-zinc-300">Auto-Compact Trigger (% of safe window)</span>
                    <NumericInput
                      min={50}
                      max={98}
                      value={Math.round((session.contextConfig.autoCompactRatio || 0.9) * 100)}
                      onCommit={(pct) =>
                        void updateSession({
                          contextConfig: { preset: "custom", autoCompactRatio: pct / 100 },
                        })
                      }
                      className="w-20 rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-right font-mono text-zinc-200"
                    />
                  </label>
                  <div className="mt-0.5 text-[10px] text-zinc-500">
                    Measured on the already-pruned context so pruning delays compaction instead of thrashing.
                  </div>
                </div>

                <label className="flex items-center justify-between">
                  <span className="text-zinc-300">Keep Recent Tool Outputs</span>
                  <NumericInput
                    min={1}
                    max={30}
                    value={session.contextConfig.keepRecent}
                    onCommit={(keepRecent) =>
                      void updateSession({
                        contextConfig: { preset: "custom", keepRecent },
                      })
                    }
                    className="w-20 rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-right font-mono text-zinc-200"
                  />
                </label>

                <label className="flex items-center justify-between">
                  <span className="text-zinc-300">Keep Recent Images / Max Age Tools</span>
                  <div className="flex gap-1">
                    <NumericInput
                      min={0}
                      max={20}
                      value={session.contextConfig.keepRecentImages}
                      onCommit={(keepRecentImages) =>
                        void updateSession({
                          contextConfig: { preset: "custom", keepRecentImages },
                        })
                      }
                      className="w-14 rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-right font-mono text-zinc-200"
                    />
                    <NumericInput
                      min={0}
                      max={100}
                      value={session.contextConfig.imageMaxAgeTools}
                      onCommit={(imageMaxAgeTools) =>
                        void updateSession({
                          contextConfig: { preset: "custom", imageMaxAgeTools },
                        })
                      }
                      className="w-14 rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-right font-mono text-zinc-200"
                    />
                  </div>
                </label>

                <label className="flex items-center justify-between">
                  <span className="text-zinc-300">Keep Recent Unsigned &lt;thinking&gt; (-1 off)</span>
                  <NumericInput
                    min={-1}
                    max={60}
                    value={session.contextConfig.keepRecentThinking}
                    onCommit={(keepRecentThinking) =>
                      void updateSession({
                        contextConfig: { preset: "custom", keepRecentThinking },
                      })
                    }
                    className="w-20 rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-right font-mono text-zinc-200"
                  />
                </label>

                <div>
                  <label className="flex items-center justify-between">
                    <span className="text-zinc-300">Preserve Vision-Turn &lt;thinking&gt;</span>
                    <input
                      type="checkbox"
                      checked={session.contextConfig.preserveVisionThinking !== false}
                      onChange={(e) =>
                        void updateSession({
                          contextConfig: {
                            preset: "custom",
                            preserveVisionThinking: e.target.checked,
                          },
                        })
                      }
                      className="accent-emerald-500"
                    />
                  </label>
                  <div className="mt-0.5 text-[10px] text-zinc-500">
                    Keeps unsigned &lt;thinking&gt; right after image reads or pasted screenshots so
                    visual details aren&apos;t lost once raw images age out.
                  </div>
                </div>
              </div>
              <p className="mt-2.5 text-[10px] leading-relaxed text-zinc-500">
                Provider safety enforced: only unsigned OpenAI-completions thinking blocks are
                pruned; signed Anthropic/Gemini thinking and thinking-only turns are never modified.
              </p>
            </div>

            {telemetry && (
              <div className="rounded-xl border border-zinc-800 bg-zinc-950 p-3 font-mono text-[11px]">
                <div className="mb-1.5 font-sans font-semibold text-zinc-200">
                  Last Provider Payload (#{telemetry.requestNumber})
                </div>
                <div className="space-y-1 text-zinc-300">
                  <div className="flex justify-between">
                    <span className="text-zinc-400">Messages / Assistants:</span>
                    <span>
                      {telemetry.messageCount} / {telemetry.assistantMessages}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-zinc-400">Total payload chars:</span>
                    <span>{telemetry.totalChars.toLocaleString()}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-zinc-400">Active &lt;thinking&gt; chars:</span>
                    <span className="text-purple-300">
                      {telemetry.activeThinkingChars.toLocaleString()}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-zinc-400">Tool-result chars:</span>
                    <span className="text-amber-300">
                      {telemetry.toolResultChars.toLocaleString()}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-zinc-400">Active images:</span>
                    <span>{telemetry.activeImageCount}</span>
                  </div>
                </div>
              </div>
            )}

            {contextEvents.length > 0 && (
              <div>
                <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                  Prune &amp; Compaction Log
                </div>
                <div className="space-y-1">
                  {[...contextEvents].reverse().map((ev) => (
                    <div
                      key={ev.id}
                      className="rounded border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-[11px]"
                    >
                      <div className="flex justify-between text-zinc-200">
                        <span>{ev.summary}</span>
                        <span className="font-mono text-[10px] text-zinc-500">
                          {new Date(ev.timestamp).toLocaleTimeString()}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* TAB 4: CHANGED FILES & DIFF */}
        {dockTab === "files" && (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold text-zinc-300">
                Working Tree Changes ({changedFiles.length})
              </span>
              <button
                type="button"
                onClick={() => void refreshChangedFiles()}
                className="flex items-center gap-1 rounded bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-300 hover:bg-zinc-700"
              >
                <RefreshCw className="h-3 w-3" />
                Refresh
              </button>
            </div>
            {changedFiles.length === 0 ? (
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-4 text-zinc-400">
                No git working-tree changes detected in this workspace.
              </div>
            ) : (
              <div className="space-y-1.5">
                {changedFiles.map((f) => {
                  const open = selectedDiffPath === f.path;
                  return (
                    <div key={f.path} className="rounded-lg border border-zinc-800 bg-zinc-950">
                      <button
                        type="button"
                        onClick={() => setSelectedDiffPath(open ? null : f.path)}
                        className="flex w-full items-center justify-between px-2.5 py-1.5 text-left font-mono text-[11px]"
                      >
                        <span className="truncate text-zinc-200">{f.path}</span>
                        <span
                          className={`ml-2 rounded px-1.5 py-0.5 text-[10px] uppercase ${
                            f.status === "added" || f.status === "untracked"
                              ? "bg-emerald-500/20 text-emerald-300"
                              : f.status === "deleted"
                                ? "bg-rose-500/20 text-rose-300"
                                : "bg-amber-500/20 text-amber-300"
                          }`}
                        >
                          {f.status}
                        </span>
                      </button>
                      {open && f.diff && (
                        <pre className="max-h-72 overflow-auto border-t border-zinc-800 p-2 font-mono text-[10px] text-zinc-300">
                          {f.diff}
                        </pre>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Image Lightbox */}
      {lightboxUrl && (
        <div
          onClick={() => setLightboxUrl(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-8"
        >
          <img
            src={lightboxUrl}
            alt="Full preview"
            className="max-h-full max-w-full rounded-xl border border-zinc-700 shadow-2xl"
          />
        </div>
      )}
    </aside>
  );
}
