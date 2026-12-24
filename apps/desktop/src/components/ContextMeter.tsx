import { Activity, Sparkles } from "lucide-react";
import { useMemo, useState } from "react";
import { useWorkbenchStore } from "../store/workbench-store";

function fmtK(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function ContextMeter() {
  const [open, setOpen] = useState(false);
  const { sessions, activeSessionId, settings, telemetry, messages, isRunning, compactNow } =
    useWorkbenchStore();

  const sessionStats = useMemo(() => {
    let totalInput = 0;
    let totalCacheRead = 0;
    let totalOutput = 0;
    let turns = 0;
    for (const m of messages) {
      if (m.role !== "assistant" || !m.usage) continue;
      const turnInput =
        (m.usage.input ?? 0) + (m.usage.cacheRead ?? 0) + (m.usage.cacheWrite ?? 0);
      if (turnInput <= 0 && (m.usage.output ?? 0) <= 0) continue;
      turns += 1;
      totalInput += turnInput;
      totalCacheRead += m.usage.cacheRead ?? 0;
      totalOutput += m.usage.output ?? 0;
    }
    const kvRate =
      totalInput > 0 ? Math.round((totalCacheRead / totalInput) * 1000) / 10 : null;
    return {
      turns,
      totalInput,
      totalCacheRead,
      totalUncached: Math.max(0, totalInput - totalCacheRead),
      totalOutput,
      kvRate,
    };
  }, [messages]);

  const session = sessions.find((s) => s.id === activeSessionId);
  if (!session) return null;

  const profile = settings?.profiles.find((p) => p.id === session.profileId);
  const ctxWindow = telemetry?.contextWindow ?? profile?.contextWindow ?? 163_840;
  const usedTokens = telemetry?.lastInputTokens || telemetry?.estimatedTokens || 0;
  const usedPct = Math.min(100, Math.round((usedTokens / Math.max(1, ctxWindow)) * 100));
  const kvRate = sessionStats.kvRate;
  const compactions = telemetry?.totalCompactions ?? 0;

  const tone =
    usedPct >= 85
      ? "text-rose-400 border-rose-500/40 bg-rose-500/10"
      : usedPct >= 65
        ? "text-amber-300 border-amber-500/40 bg-amber-500/10"
        : "text-emerald-300 border-zinc-700 bg-zinc-900";

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`flex items-center gap-2 rounded-lg border px-2.5 py-1 text-xs transition hover:brightness-110 ${tone}`}
        title="Current context usage & cumulative session KV cache hit rate"
      >
        <Activity className="h-3.5 w-3.5" />
        <span className="font-mono font-semibold">
          {fmtK(usedTokens)} / {fmtK(ctxWindow)} ({usedPct}%)
        </span>
        {kvRate !== null && (
          <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
            KV {kvRate}%
          </span>
        )}
      </button>

      {open && (
        <div className="absolute right-0 top-10 z-50 w-76 rounded-xl border border-zinc-700 bg-zinc-900 p-3 text-xs shadow-2xl">
          <div className="mb-2 font-semibold text-zinc-100">Session Telemetry</div>
          <div className="space-y-1.5 font-mono text-[11px] text-zinc-300">
            <div className="flex justify-between">
              <span className="text-zinc-400">Current context:</span>
              <span>
                {usedTokens.toLocaleString()} / {ctxWindow.toLocaleString()}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-zinc-400">Session KV hit:</span>
              <span className="text-emerald-300">
                {kvRate !== null ? `${kvRate}%` : "—"} ({fmtK(sessionStats.totalCacheRead)} /{" "}
                {fmtK(sessionStats.totalInput)})
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-zinc-400">Uncached prefill:</span>
              <span>{fmtK(sessionStats.totalUncached)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-zinc-400">Total output:</span>
              <span>{fmtK(sessionStats.totalOutput)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-zinc-400">Turns / compactions:</span>
              <span>
                {sessionStats.turns} / {compactions}
              </span>
            </div>
          </div>

          <div className="mt-3 border-t border-zinc-800 pt-2.5">
            <button
              type="button"
              disabled={isRunning || messages.length < 2}
              onClick={() => {
                setOpen(false);
                void compactNow();
              }}
              className="flex w-full items-center justify-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
              title="Summarize on the live KV-cached prefix and build a deterministic text checkpoint"
            >
              <Sparkles className="h-3.5 w-3.5 text-amber-400" />
              Warm Compact Now
            </button>
            <div className="mt-1.5 text-center text-[10px] text-zinc-500">
              Auto warm-compacts + text checkpoint at 90% of safe window
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
