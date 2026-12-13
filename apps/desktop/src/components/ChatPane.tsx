import type { ChatMessage } from "@pi-workbench/shared";
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  GitBranch,
  ListTodo,
  Loader2,
  Terminal,
  User,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useWorkbenchStore } from "../store/workbench-store";
import { MarkdownView } from "./MarkdownView";

function ThinkingBlock({ text, defaultOpen = false }: { text: string; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  if (!text.trim()) return null;
  return (
    <div className="mb-2 rounded-lg border border-purple-500/25 bg-purple-950/20 text-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-[11px] font-medium text-purple-300 hover:bg-purple-500/10"
      >
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <span>Reasoning ({text.length.toLocaleString()} chars)</span>
      </button>
      {open && (
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap border-t border-purple-500/20 px-3 py-2 font-mono text-[11px] leading-relaxed text-purple-200/80">
          {text}
        </pre>
      )}
    </div>
  );
}

function ToolResultRow({ msg }: { msg: ChatMessage }) {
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
}

const HARNESS_BADGES: Record<NonNullable<ChatMessage["harnessTag"]>, string> = {
  repair: "AUTO-REPAIR",
  rollback_notice: "ROLLBACK",
  semantic_review: "SEMANTIC REVIEW",
  semantic_fix: "SEMANTIC FIX",
  semantic_cleanup: "CLEANUP PASS",
  compaction: "COMPACTION",
};

export function ChatPane() {
  const {
    messages,
    streaming,
    activeTools,
    pendingApprovals,
    todos,
    isRunning,
    statusText,
    respondApproval,
    forkSession,
  } = useWorkbenchStore();

  const bottomRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [
    messages.length,
    streaming?.text.length,
    streaming?.thinking.length,
    activeTools.length,
    pendingApprovals.length,
  ]);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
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

      <div className="flex-1 overflow-y-auto px-5 py-4">
        <div className="mx-auto max-w-3xl space-y-3">
          {messages.length === 0 && !streaming && (
            <div className="mt-16 rounded-2xl border border-zinc-800/80 bg-zinc-900/40 p-8 text-center">
              <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-emerald-500/15 text-2xl font-bold text-emerald-400">
                π
              </div>
              <h2 className="text-base font-semibold text-zinc-100">Local Pi Workbench</h2>
              <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-zinc-400">
                KV-cache-preserving context pruning + toggleable asymmetric verification for
                Software Engineering and 3D Blender (bpy). Paste or drop reference images directly
                into the composer, or configure MCP servers (Playwright, Chrome DevTools) in
                Settings.
              </p>
            </div>
          )}

          {messages.map((msg) => {
            if (msg.role === "toolResult") {
              return <ToolResultRow key={msg.id} msg={msg} />;
            }

            if (msg.role === "system") {
              const text = msg.content.map((b) => b.text ?? "").join("\n");
              return (
                <div
                  key={msg.id}
                  className="rounded-lg border border-amber-500/30 bg-amber-950/20 px-3 py-2 text-xs text-amber-200"
                >
                  <div className="mb-1 font-mono text-[10px] font-bold uppercase tracking-wider text-amber-400">
                    {msg.harnessTag ? HARNESS_BADGES[msg.harnessTag] : "SYSTEM"}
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
                key={msg.id}
                className={`group rounded-xl border p-3.5 ${
                  isUser
                    ? msg.harnessTag
                      ? "border-emerald-500/30 bg-emerald-950/20"
                      : "border-zinc-700/80 bg-zinc-800/60"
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
                    {msg.harnessTag && (
                      <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                        {HARNESS_BADGES[msg.harnessTag]}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {msg.usage && msg.usage.input + msg.usage.output > 0 && (
                      <span className="font-mono text-[10px] text-zinc-500">
                        in {(msg.usage.input + msg.usage.cacheRead).toLocaleString()}
                        {msg.usage.cacheRead > 0
                          ? ` (cache ${msg.usage.cacheRead.toLocaleString()})`
                          : ""}
                        {" · "}out {msg.usage.output.toLocaleString()}
                      </span>
                    )}
                    {!isUser && !isRunning && (
                      <button
                        type="button"
                        onClick={() => void forkSession(undefined, msg.id)}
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
          })}

          {streaming && (
            <div className="rounded-xl border border-emerald-500/35 bg-zinc-900/90 p-3.5">
              <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-emerald-300">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Assistant (streaming…)</span>
              </div>
              {streaming.thinking && <ThinkingBlock text={streaming.thinking} defaultOpen />}
              {streaming.text && <MarkdownView content={streaming.text} />}
            </div>
          )}

          {activeTools.map((t) => (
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
          ))}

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

          {isRunning && statusText && !streaming && activeTools.length === 0 && (
            <div className="flex items-center gap-2 text-xs text-zinc-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
              <span>{statusText}</span>
            </div>
          )}

          <div ref={bottomRef} />
        </div>
      </div>
    </div>
  );
}
