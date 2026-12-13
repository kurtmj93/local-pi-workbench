import type { ContextPruningPresetId } from "@pi-workbench/shared";
import { Activity, Layers, RefreshCw, Scissors, Sparkles } from "lucide-react";
import { useState } from "react";
import { useWorkbenchStore } from "../store/workbench-store";

function fmtK(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function ContextMeter() {
  const [open, setOpen] = useState(false);
  const {
    sessions,
    activeSessionId,
    telemetry,
    contextEvents,
    presets,
    updateSession,
    compactNow,
    clearStubCache,
    setDockTab,
  } = useWorkbenchStore();

  const session = sessions.find((s) => s.id === activeSessionId);
  if (!session) return null;

  const ctxWindow = telemetry?.contextWindow ?? 131_072;
  const usedTokens = telemetry?.lastInputTokens || telemetry?.estimatedTokens || 0;
  const usedPct = Math.min(100, Math.round((usedTokens / Math.max(1, ctxWindow)) * 100));
  const kvRate = telemetry?.kvCacheHitRate;
  const pendingPrune = telemetry?.pendingPruneChars ?? 0;
  const batchChars = session.contextConfig.batchChars || 40_000;
  const prunePct = Math.min(100, Math.round((pendingPrune / Math.max(1, batchChars)) * 100));

  const tone =
    usedPct >= 85
      ? "text-rose-400 border-rose-500/40 bg-rose-500/10"
      : usedPct >= 65
        ? "text-amber-300 border-amber-500/40 bg-amber-500/10"
        : "text-emerald-300 border-zinc-700 bg-zinc-900";

  const applyPreset = async (presetId: ContextPruningPresetId) => {
    const presetCfg = presets[presetId];
    if (presetCfg) {
      await updateSession({ contextConfig: { ...presetCfg, preset: presetId } });
    } else {
      await updateSession({ contextConfig: { preset: presetId } });
    }
  };

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`flex items-center gap-2 rounded-lg border px-2.5 py-1 text-xs transition hover:brightness-110 ${tone}`}
        title="Live Context & KV-Cache Telemetry"
      >
        <Activity className="h-3.5 w-3.5" />
        <span className="font-mono font-semibold">
          {fmtK(usedTokens)} / {fmtK(ctxWindow)} ({usedPct}%)
        </span>
        {kvRate !== null && kvRate !== undefined && (
          <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
            KV {kvRate}%
          </span>
        )}
        {session.contextConfig.enabled && (
          <span className="hidden font-mono text-[10px] text-zinc-400 sm:inline">
            Prune {prunePct}%
          </span>
        )}
      </button>

      {open && (
        <div className="absolute right-0 top-10 z-50 w-96 rounded-xl border border-zinc-700 bg-zinc-900 p-3.5 shadow-2xl">
          <div className="mb-2.5 flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-100">
              <Layers className="h-3.5 w-3.5 text-emerald-400" />
              Live Context &amp; KV-Cache Meter
            </div>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setDockTab("context");
              }}
              className="text-[11px] text-emerald-400 hover:underline"
            >
              Open Full Inspector
            </button>
          </div>

          {/* Preset selector */}
          <div className="mb-3">
            <div className="mb-1 flex items-center justify-between text-[10px] font-medium uppercase tracking-wider text-zinc-400">
              <span>Pruning Policy Preset</span>
              <span className="font-mono normal-case text-zinc-500">
                {session.contextConfig.enabled
                  ? `Flushes @ ${fmtK(batchChars)} chars`
                  : "Pruning disabled"}
              </span>
            </div>
            <div className="grid grid-cols-4 gap-1">
              {(
                [
                  ["local-tight", "Local Tight", "Flush @ 40K"],
                  ["local-large", "Local Large", "Flush @ 60K"],
                  ["cloud", "Cloud", "Flush @ 100K"],
                  ["off", "Off", "No prune"],
                ] as const
              ).map(([id, title, sub]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => void applyPreset(id)}
                  className={`flex flex-col items-center rounded border px-1.5 py-1 transition ${
                    session.contextConfig.preset === id
                      ? "border-emerald-500 bg-emerald-500/20 text-emerald-200"
                      : "border-zinc-700 bg-zinc-950 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <span className="text-[11px] font-medium leading-tight">{title}</span>
                  <span className="font-mono text-[9px] opacity-80">{sub}</span>
                </button>
              ))}
            </div>
            <div className="mt-1.5 rounded bg-zinc-950/90 px-2 py-1.5 text-[10px] leading-snug text-zinc-400">
              {session.contextConfig.enabled ? (
                <>
                  Waits until{" "}
                  <span className="font-mono text-zinc-200">
                    {fmtK(session.contextConfig.batchChars)} chars
                  </span>{" "}
                  of old items accumulate, then stubs in one KV-safe batch. Keeps last{" "}
                  <span className="font-mono text-zinc-200">
                    {session.contextConfig.keepRecent}
                  </span>{" "}
                  tools,{" "}
                  <span className="font-mono text-zinc-200">
                    {session.contextConfig.keepRecentImages}
                  </span>{" "}
                  imgs (≤{session.contextConfig.imageMaxAgeTools} calls),{" "}
                  <span className="font-mono text-zinc-200">
                    {session.contextConfig.keepRecentThinking < 0
                      ? "all"
                      : session.contextConfig.keepRecentThinking}
                  </span>{" "}
                  unsigned thinking
                  {session.contextConfig.keepRecentThinking >= 0 &&
                    session.contextConfig.preserveVisionThinking !== false &&
                    " (+ vision)"}
                  .{" "}
                  {session.contextConfig.warmCompact ? "Warm" : "Cold"}-compacts @{" "}
                  <span className="font-mono text-zinc-200">
                    {Math.round((session.contextConfig.autoCompactRatio || 0.9) * 100)}%
                  </span>
                  .
                </>
              ) : (
                <>
                  Batched pruning is off. {session.contextConfig.warmCompact ? "Warm" : "Cold"}{" "}
                  compaction still runs at{" "}
                  <span className="font-mono text-zinc-200">
                    {Math.round((session.contextConfig.autoCompactRatio || 0.9) * 100)}%
                  </span>{" "}
                  of safe context budget.
                </>
              )}
            </div>
          </div>

          {/* Telemetry grid */}
          <div className="mb-3 grid grid-cols-2 gap-2 text-xs">
            <div className="rounded-lg bg-zinc-950 p-2">
              <div className="text-[10px] text-zinc-400">Active &lt;thinking&gt;</div>
              <div className="font-mono font-semibold text-purple-300">
                {fmtK(telemetry?.activeThinkingChars ?? 0)} chars
              </div>
            </div>
            <div className="rounded-lg bg-zinc-950 p-2">
              <div className="text-[10px] text-zinc-400">Tool-Result Chars</div>
              <div className="font-mono font-semibold text-amber-300">
                {fmtK(telemetry?.toolResultChars ?? 0)} chars
              </div>
            </div>
            <div className="rounded-lg bg-zinc-950 p-2">
              <div className="text-[10px] text-zinc-400">KV Cache Hit Rate</div>
              <div className="font-mono font-semibold text-emerald-300">
                {kvRate !== null && kvRate !== undefined ? `${kvRate}%` : "—"}
              </div>
            </div>
            <div className="rounded-lg bg-zinc-950 p-2">
              <div className="text-[10px] text-zinc-400">Active Images / Stubs</div>
              <div className="font-mono font-semibold text-emerald-300">
                {telemetry?.activeImageCount ?? 0} img · {telemetry?.totalStubbed ?? 0} stubbed
              </div>
            </div>
          </div>

          {/* Batch Prune Progress */}
          <div className="mb-3 rounded-lg bg-zinc-950 p-2 text-xs">
            <div className="mb-1 flex justify-between text-[11px]">
              <span className="text-zinc-400">Next KV-safe batch flush</span>
              <span className="font-mono text-zinc-200">
                {fmtK(pendingPrune)} / {fmtK(batchChars)} chars
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
              <div
                className="h-full bg-emerald-500 transition-all"
                style={{ width: `${prunePct}%` }}
              />
            </div>
            <div className="mt-1 flex justify-between text-[10px] text-zinc-500">
              <span>Pruned thinking: {telemetry?.totalPrunedThinking ?? 0}</span>
              <span>Aged images: {telemetry?.totalAgedImages ?? 0}</span>
              <span>Compactions: {telemetry?.totalCompactions ?? 0}</span>
            </div>
          </div>

          {/* Quick Actions */}
          <div className="mb-2.5 flex gap-2">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                void compactNow();
              }}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700"
            >
              <Sparkles className="h-3.5 w-3.5 text-amber-400" />
              Warm Compact Now
            </button>
            <button
              type="button"
              onClick={() => void clearStubCache()}
              className="flex items-center justify-center gap-1 rounded-md border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-400 hover:text-zinc-200"
              title="Clear persisted stub-cache.json for this session"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Reset Stubs
            </button>
          </div>

          {/* Recent Events */}
          {contextEvents.length > 0 && (
            <div className="border-t border-zinc-800 pt-2">
              <div className="mb-1 flex items-center gap-1 text-[10px] font-medium uppercase tracking-wider text-zinc-400">
                <Scissors className="h-3 w-3" />
                Recent Context Events
              </div>
              <div className="max-h-28 space-y-1 overflow-y-auto text-[11px]">
                {[...contextEvents]
                  .reverse()
                  .slice(0, 6)
                  .map((ev) => (
                    <div
                      key={ev.id}
                      className="flex items-center justify-between rounded bg-zinc-950 px-2 py-1 text-zinc-300"
                    >
                      <span className="truncate">{ev.summary}</span>
                      <span className="ml-2 shrink-0 font-mono text-[10px] text-zinc-500">
                        {new Date(ev.timestamp).toLocaleTimeString([], {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                    </div>
                  ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
