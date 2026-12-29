import type { ChatMessage } from "@pi-workbench/shared";
import {
  AlertTriangle,
  ArrowDown,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  GitBranch,
  ListTodo,
  Loader2,
  Terminal,
  User,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  type ActiveToolStatus,
  useStreamingStore,
  useWorkbenchStore,
} from "../store/workbench-store";
import { MarkdownView } from "./MarkdownView";

function formatDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m ${String(rem).padStart(2, "0")}s`;
}

function formatTokShort(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.max(0, Math.round(n)));
}

const SubagentActivityCard = memo(function SubagentActivityCard({
  tool,
}: {
  tool: ActiveToolStatus;
}) {
  const [open, setOpen] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const progress = tool.progress;
  const startedAt = progress?.startedAt ?? tool.startedAt;

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const elapsedSec = Math.max(
    progress?.elapsedSec ?? 0,
    Math.floor((nowMs - startedAt) / 1000),
  );
  const phase = progress?.phase ?? "prefilling";
  const isQueued = phase === "queued";
  const taskText =
    typeof tool.args?.task === "string" && tool.args.task.trim()
      ? tool.args.task.trim()
      : JSON.stringify(tool.args).slice(0, 180);
  const focusPaths = Array.isArray(tool.args?.paths)
    ? tool.args.paths.filter((p): p is string => typeof p === "string").slice(0, 6)
    : [];
  const steps = progress?.steps ?? [];
  const cacheHitPct =
    progress?.inputTokens && progress.inputTokens > 0 && progress.cacheReadTokens
      ? Math.round((progress.cacheReadTokens / progress.inputTokens) * 100)
      : null;

  const phaseStyle = isQueued
    ? "border-amber-500/40 bg-amber-500/15 text-amber-200"
    : phase === "thinking"
      ? "border-purple-500/40 bg-purple-500/15 text-purple-200"
      : phase === "tool"
        ? "border-sky-500/40 bg-sky-500/15 text-sky-200"
        : phase === "writing"
          ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
          : "border-zinc-700 bg-zinc-800/80 text-zinc-200";

  const phaseLabel = isQueued
    ? progress?.queuePosition && progress?.queueTotal
      ? `Queued #${progress.queuePosition}/${progress.queueTotal}`
      : "Queued"
    : phase === "prefilling"
      ? "Prefilling"
      : phase === "thinking"
        ? "Thinking"
        : phase === "tool"
          ? "Inspecting"
          : "Writing";

  return (
    <div
      className={`rounded-xl border text-xs ${
        isQueued
          ? "border-amber-500/35 bg-amber-950/15"
          : "border-sky-500/35 bg-zinc-900/90"
      }`}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-zinc-800/40"
      >
        <div className="flex min-w-0 items-center gap-2">
          {open ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          )}
          {isQueued ? (
            <Clock className="h-3.5 w-3.5 shrink-0 text-amber-400" />
          ) : (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" />
          )}
          <span className="font-mono font-semibold text-zinc-100">inspect_subagent</span>
          <span className={`rounded-full border px-2 py-0.5 font-mono text-[10px] ${phaseStyle}`}>
            {phaseLabel}
          </span>
          {progress?.slotLimit !== undefined && (
            <span className="rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
              {progress.slotLimit === 1 ? "1-slot" : `${progress.slotLimit}-slot`}
            </span>
          )}
          {progress?.turn !== undefined && (
            <span className="font-mono text-[10px] text-zinc-400">
              Turn {progress.turn}
              {progress.maxTurns ? `/${progress.maxTurns}` : ""}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2 font-mono text-[10px] text-zinc-400">
          {progress?.inputTokens ? (
            <span>
              {formatTokShort(progress.inputTokens)} in
              {cacheHitPct !== null ? ` (${cacheHitPct}% cache)` : ""}
            </span>
          ) : null}
          <span className="text-zinc-300">{formatDuration(elapsedSec)}</span>
        </div>
      </button>

      <div className="border-t border-zinc-800/80 px-3 py-2">
        <div className="line-clamp-2 text-[11px] text-zinc-200">{taskText}</div>
        {focusPaths.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {focusPaths.map((p) => (
              <span
                key={p}
                className="rounded border border-zinc-800 bg-zinc-950 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400"
              >
                {p}
              </span>
            ))}
          </div>
        )}
        <div className="mt-1.5 font-mono text-[11px] text-sky-300/90">
          {progress?.statusText ?? "Starting read-only subagent…"}
        </div>

        {open && (steps.length > 0 || progress?.latestSnippet) && (
          <div className="mt-2 space-y-1.5 border-t border-zinc-800/80 pt-2">
            {steps.length > 0 && (
              <div className="max-h-36 space-y-1 overflow-y-auto pr-1">
                {steps.map((st) => (
                  <div
                    key={st.toolCallId}
                    className="flex items-center justify-between gap-2 font-mono text-[10px]"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      {st.status === "running" ? (
                        <Loader2 className="h-3 w-3 shrink-0 animate-spin text-sky-400" />
                      ) : st.status === "error" ? (
                        <X className="h-3 w-3 shrink-0 text-rose-400" />
                      ) : (
                        <Check className="h-3 w-3 shrink-0 text-emerald-400" />
                      )}
                      <span className="shrink-0 font-semibold text-zinc-300">{st.toolName}</span>
                      <span className="truncate text-zinc-400">{st.summary}</span>
                    </div>
                    {st.elapsedMs !== undefined && (
                      <span className="shrink-0 text-zinc-500">
                        {st.elapsedMs >= 1000
                          ? `${(st.elapsedMs / 1000).toFixed(1)}s`
                          : `${st.elapsedMs}ms`}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}
            {progress?.latestSnippet && (
              <div className="truncate rounded border border-zinc-800/90 bg-zinc-950/80 px-2 py-1 font-mono text-[10px] text-zinc-400">
                <span className="mr-1.5 text-zinc-500">
                  {phase === "thinking" ? "thought:" : "draft:"}
                </span>
                {progress.latestSnippet}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

const ThinkingBlock = memo(function ThinkingBlock({
  text,
  defaultOpen = false,
  isStreaming = false,
}: {
  text: string;
  defaultOpen?: boolean;
  isStreaming?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const preRef = useRef<HTMLPreElement>(null);
  const innerPinnedRef = useRef(true);

  useEffect(() => {
    if (!isStreaming || !open || !innerPinnedRef.current) return;
    const el = preRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [text, isStreaming, open]);

  if (!text.trim()) return null;
  return (
    <div className="mb-2 rounded-lg border border-purple-500/25 bg-purple-950/20 text-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-[11px] font-medium text-purple-300 hover:bg-purple-500/10"
      >
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <span>
          {isStreaming ? "Reasoning (live)" : "Reasoning"} ({text.length.toLocaleString()} chars)
        </span>
      </button>
      {open && (
        <pre
          ref={preRef}
          onWheel={(e) => {
            if (e.deltaY < 0) innerPinnedRef.current = false;
          }}
          onScroll={(e) => {
            const el = e.currentTarget;
            innerPinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
          }}
          className="max-h-72 overflow-auto whitespace-pre-wrap border-t border-purple-500/20 px-3 py-2 font-mono text-[11px] leading-relaxed text-purple-200/80"
        >
          {text}
        </pre>
      )}
    </div>
  );
});

const ToolResultRow = memo(function ToolResultRow({ msg }: { msg: ChatMessage }) {
  const [open, setOpen] = useState(Boolean(msg.isError));
  const text = msg.content
    .filter((b) => b.type === "text" && b.text)
    .map((b) => b.text)
    .join("\n");
  const images = msg.content.filter((b) => b.type === "image");

  return (
    <div
      className={`my-1 rounded-lg border text-xs ${
        msg.isError
          ? "border-rose-500/35 bg-rose-950/20"
          : "border-zinc-800 bg-zinc-900/60"
      }`}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between px-2.5 py-1.5 text-left"
      >
        <div className="flex items-center gap-1.5 font-mono text-[11px]">
          {open ? (
            <ChevronDown className="h-3 w-3 text-zinc-400" />
          ) : (
            <ChevronRight className="h-3 w-3 text-zinc-400" />
          )}
          <Terminal className="h-3 w-3 text-emerald-400" />
          <span className="font-semibold text-zinc-200">{msg.toolName ?? "tool"}</span>
          {msg.isError && (
            <span className="rounded bg-rose-500/20 px-1 text-[10px] text-rose-300">error</span>
          )}
        </div>
        <span className="font-mono text-[10px] text-zinc-500">
          {text.length.toLocaleString()} chars
          {images.length > 0 ? ` · ${images.length} img` : ""}
        </span>
      </button>
      {open && (
        <div className="border-t border-zinc-800/80 px-3 py-2">
          {text && (
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-[11px] text-zinc-300">
              {text}
            </pre>
          )}
          {images.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-2">
              {images.map((img, idx) => {
                const src =
                  img.url ??
                  (img.data ? `data:${img.mimeType ?? "image/png"};base64,${img.data}` : "");
                return src ? (
                  <img
                    key={idx}
                    src={src}
                    alt="Tool output"
                    className="max-h-48 rounded border border-zinc-700 object-contain"
                  />
                ) : null;
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

const MessageRow = memo(function MessageRow({
  msg,
  isRunning,
  onFork,
}: {
  msg: ChatMessage;
  isRunning: boolean;
  onFork: (msgId: string) => void;
}) {
  if (msg.role === "toolResult") {
    return <ToolResultRow msg={msg} />;
  }

  if (msg.role === "system") {
    const text = msg.content.map((b) => b.text ?? "").join("\n");
    return (
      <div className="rounded-lg border border-amber-500/30 bg-amber-950/20 px-3 py-2 text-xs text-amber-200">
        <div className="mb-1 font-mono text-[10px] font-bold uppercase tracking-wider text-amber-400">
          {msg.harnessTag === "compaction" ? "WARM COMPACTION CHECKPOINT" : "SYSTEM"}
        </div>
        <MarkdownView content={text} />
      </div>
    );
  }

  const isUser = msg.role === "user";
  const thinkingText = msg.content
    .filter((b) => b.type === "thinking" && b.thinking)
    .map((b) => b.thinking)
    .join("\n");
  const bodyText = msg.content
    .filter((b) => b.type === "text" && b.text)
    .map((b) => b.text)
    .join("\n");
  const toolCalls = msg.content.filter((b) => b.type === "toolCall");
  const images = msg.content.filter((b) => b.type === "image");

  return (
    <div
      className={`group rounded-xl border p-3.5 ${
        isUser
          ? "border-zinc-700/80 bg-zinc-800/60"
          : "border-zinc-800/90 bg-zinc-900/70"
      }`}
    >
      <div className="mb-1.5 flex items-center justify-between text-[11px] text-zinc-400">
        <div className="flex items-center gap-1.5 font-medium">
          {isUser ? (
            <User className="h-3.5 w-3.5 text-emerald-400" />
          ) : (
            <Bot className="h-3.5 w-3.5 text-emerald-400" />
          )}
          <span className="text-zinc-200">{isUser ? "User" : "Assistant"}</span>
        </div>
        <div className="flex items-center gap-2">
          {msg.usage && msg.usage.input + msg.usage.output > 0 && (
            <span className="font-mono text-[10px] text-zinc-500">
              in {(msg.usage.input + msg.usage.cacheRead).toLocaleString()}
              {msg.usage.cacheRead > 0 ? ` (cache ${msg.usage.cacheRead.toLocaleString()})` : ""}
              {" · "}out {msg.usage.output.toLocaleString()}
            </span>
          )}
          {!isUser && !isRunning && (
            <button
              type="button"
              onClick={() => onFork(msg.id)}
              className="hidden items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-zinc-400 hover:bg-zinc-800 hover:text-emerald-300 group-hover:flex"
              title="Branch a new session starting from this reply"
            >
              <GitBranch className="h-3 w-3" />
              Fork here
            </button>
          )}
        </div>
      </div>

      {thinkingText && <ThinkingBlock text={thinkingText} />}

      {bodyText && <MarkdownView content={bodyText} />}

      {images.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2">
          {images.map((img, i) => {
            const src =
              img.url ??
              (img.data ? `data:${img.mimeType ?? "image/png"};base64,${img.data}` : "");
            return src ? (
              <img
                key={i}
                src={src}
                alt="Attached preview"
                className="h-28 rounded-lg border border-zinc-700 object-cover"
              />
            ) : null;
          })}
        </div>
      )}

      {toolCalls.length > 0 && (
        <div className="mt-2 space-y-1">
          {toolCalls.map((tc, idx) => (
            <div
              key={tc.toolCallId ?? idx}
              className="flex items-center gap-2 rounded bg-zinc-950/90 px-2.5 py-1 font-mono text-[11px] text-zinc-300"
            >
              <Cpu className="h-3 w-3 shrink-0 text-emerald-400" />
              <span className="font-semibold text-emerald-300">{tc.toolName}</span>
              <span className="truncate text-zinc-400">
                {JSON.stringify(tc.args ?? {}).slice(0, 140)}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

/**
 * Isolated streaming subscriber so high-speed reasoning/text deltas ONLY re-render
 * this single active bubble instead of re-rendering every past message in ChatPane.
 */
function StreamingBubble({ onGrow }: { onGrow: () => void }) {
  const streaming = useStreamingStore((s) => s.streaming);

  useEffect(() => {
    if (streaming) onGrow();
  }, [streaming?.text.length, streaming?.thinking.length, onGrow]);

  if (!streaming) return null;
  return (
    <div className="rounded-xl border border-emerald-500/35 bg-zinc-900/90 p-3.5">
      <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-emerald-300">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        <span>Assistant (streaming…)</span>
      </div>
      {streaming.thinking && (
        <ThinkingBlock text={streaming.thinking} defaultOpen isStreaming />
      )}
      {streaming.text && <MarkdownView content={streaming.text} />}
    </div>
  );
}

export function ChatPane() {
  const activeSessionId = useWorkbenchStore((s) => s.activeSessionId);
  const messages = useWorkbenchStore((s) => s.messages);
  const hasStreaming = useStreamingStore((s) => s.streaming !== null);
  const activeTools = useWorkbenchStore((s) => s.activeTools);
  const pendingApprovals = useWorkbenchStore((s) => s.pendingApprovals);
  const todos = useWorkbenchStore((s) => s.todos);
  const isRunning = useWorkbenchStore((s) => s.isRunning);
  const statusText = useWorkbenchStore((s) => s.statusText);
  const respondApproval = useWorkbenchStore((s) => s.respondApproval);
  const forkSession = useWorkbenchStore((s) => s.forkSession);

  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const [showJumpBtn, setShowJumpBtn] = useState(false);

  const stickToBottom = useCallback(() => {
    if (!pinnedRef.current) return;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  // Re-pin to bottom when switching sessions
  useEffect(() => {
    pinnedRef.current = true;
    setShowJumpBtn(false);
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [activeSessionId]);

  useEffect(() => {
    stickToBottom();
  }, [messages.length, activeTools.length, pendingApprovals.length, stickToBottom]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distFromBottom <= 64;
    pinnedRef.current = nearBottom;
    setShowJumpBtn(!nearBottom);
  }, []);

  const handleWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    if (e.deltaY < 0) {
      pinnedRef.current = false;
      setShowJumpBtn(true);
    }
  }, []);

  const jumpToBottom = useCallback(() => {
    pinnedRef.current = true;
    setShowJumpBtn(false);
    const el = scrollRef.current;
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    }
  }, []);

  const handleFork = useCallback(
    (msgId: string) => {
      void forkSession(undefined, msgId);
    },
    [forkSession],
  );

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      {todos.length > 0 && (
        <div className="border-b border-zinc-800 bg-zinc-900/50 px-4 py-1.5">
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span className="flex items-center gap-1 font-semibold text-zinc-300">
              <ListTodo className="h-3.5 w-3.5 text-emerald-400" />
              Checklist ({todos.filter((t) => t.status === "completed").length}/{todos.length})
            </span>
            {todos.slice(0, 6).map((t) => (
              <span
                key={t.id}
                className={`rounded-full px-2 py-0.5 ${
                  t.status === "completed"
                    ? "bg-emerald-500/15 text-emerald-300 line-through"
                    : t.status === "in_progress"
                      ? "bg-emerald-500/20 text-emerald-200"
                      : t.status === "blocked"
                        ? "bg-rose-500/20 text-rose-300"
                        : "bg-zinc-800 text-zinc-400"
                }`}
              >
                {t.content.slice(0, 48)}
              </span>
            ))}
          </div>
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        className="flex-1 overflow-y-auto px-5 py-4"
      >
        <div className="mx-auto max-w-3xl space-y-3">
          {messages.length === 0 && !hasStreaming && (
            <div className="mt-16 rounded-2xl border border-zinc-800/80 bg-zinc-900/40 p-8 text-center">
              <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-emerald-500/15 text-2xl font-bold text-emerald-400">
                π
              </div>
              <h2 className="text-base font-semibold text-zinc-100">Local Pi Workbench</h2>
              <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-zinc-400">
                Lightweight Tauri agent workbench for local and cloud models with pure append-only
                KV history, AGENTS.md &amp; Skills loading, MCP servers, and an interactive Three.js
                3D/render dock. Paste or drop reference images directly into the composer.
              </p>
            </div>
          )}

          {messages.map((msg) => (
            <MessageRow key={msg.id} msg={msg} isRunning={isRunning} onFork={handleFork} />
          ))}

          <StreamingBubble onGrow={stickToBottom} />

          {activeTools.map((t) =>
            t.toolName === "inspect_subagent" ? (
              <SubagentActivityCard key={t.toolCallId} tool={t} />
            ) : (
              <div
                key={t.toolCallId}
                className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/80 px-3 py-2 font-mono text-xs text-zinc-300"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-400" />
                <span className="font-semibold text-amber-300">{t.toolName}</span>
                <span className="truncate text-zinc-400">
                  {JSON.stringify(t.args).slice(0, 140)}
                </span>
              </div>
            ),
          )}

          {pendingApprovals.map((app) => (
            <div
              key={app.id}
              className="rounded-xl border border-amber-500/50 bg-amber-950/30 p-3.5"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-300">
                    <AlertTriangle className="h-4 w-4" />
                    Approval Required: {app.toolName}
                  </div>
                  <div className="mt-1 break-all font-mono text-xs text-zinc-200">
                    {app.summary}
                  </div>
                </div>
                <div className="flex shrink-0 gap-1.5">
                  <button
                    type="button"
                    onClick={() => void respondApproval(app.id, true)}
                    className="flex items-center gap-1 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500"
                  >
                    <Check className="h-3.5 w-3.5" />
                    Allow
                  </button>
                  <button
                    type="button"
                    onClick={() => void respondApproval(app.id, false)}
                    className="flex items-center gap-1 rounded-md bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-500"
                  >
                    <X className="h-3.5 w-3.5" />
                    Deny
                  </button>
                </div>
              </div>
            </div>
          ))}

          {isRunning && statusText && !hasStreaming && activeTools.length === 0 && (
            <div className="flex items-center gap-2 text-xs text-zinc-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
              <span>{statusText}</span>
            </div>
          )}
        </div>
      </div>

      {showJumpBtn && (
        <button
          type="button"
          onClick={jumpToBottom}
          className="absolute bottom-4 right-6 z-20 flex items-center gap-1.5 rounded-full border border-emerald-500/50 bg-zinc-900/95 px-3 py-1.5 text-xs font-medium text-emerald-300 shadow-lg backdrop-blur transition hover:bg-emerald-950/90"
          title="Jump back to the bottom and resume auto-scroll"
        >
          <ArrowDown className={`h-3.5 w-3.5 ${isRunning ? "animate-bounce" : ""}`} />
          <span>{isRunning ? "Live stream" : "Jump to latest"}</span>
        </button>
      )}
    </div>
  );
}
