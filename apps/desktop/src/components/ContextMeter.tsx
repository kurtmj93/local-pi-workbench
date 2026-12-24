import { Activity } from "lucide-react";
import { useState } from "react";
import { useWorkbenchStore } from "../store/workbench-store";

function fmtK(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function ContextMeter() {
  const [open, setOpen] = useState(false);
  const { sessions, activeSessionId, settings, telemetry } = useWorkbenchStore();

  const session = sessions.find((s) => s.id === activeSessionId);
  if (!session) return null;

  const profile = settings?.profiles.find((p) => p.id === session.profileId);
  const ctxWindow = telemetry?.contextWindow ?? profile?.contextWindow ?? 163_840;
  const usedTokens = telemetry?.lastInputTokens || telemetry?.estimatedTokens || 0;
  const usedPct = Math.min(100, Math.round((usedTokens / Math.max(1, ctxWindow)) * 100));
  const kvRate = telemetry?.kvCacheHitRate;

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
        title="Context usage & KV cache hit rate"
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
      </button>

      {open && (
        <div className="absolute right-0 top-10 z-50 w-72 rounded-xl border border-zinc-700 bg-zinc-900 p-3 text-xs shadow-2xl">
          <div className="mb-2 font-semibold text-zinc-100">Session Telemetry</div>
          <div className="space-y-1.5 font-mono text-[11px] text-zinc-300">
            <div className="flex justify-between">
              <span className="text-zinc-400">Input tokens:</span>
              <span>{(telemetry?.lastInputTokens ?? 0).toLocaleString()}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-zinc-400">KV cache read:</span>
              <span className="text-emerald-300">
                {(telemetry?.lastCacheReadTokens ?? 0).toLocaleString()}
                {kvRate !== null && kvRate !== undefined ? ` (${kvRate}%)` : ""}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-zinc-400">Last output:</span>
              <span>{(telemetry?.lastOutputTokens ?? 0).toLocaleString()}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-zinc-400">Messages / chars:</span>
              <span>
                {telemetry?.messageCount ?? 0} / {fmtK(telemetry?.totalChars ?? 0)}
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
