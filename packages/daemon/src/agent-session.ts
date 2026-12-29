import { randomUUID } from "node:crypto";
import { Agent, type AgentEvent, type AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ImageContent, Message } from "@earendil-works/pi-ai";
import type {
  ChatContentBlock,
  ChatImageAttachment,
  ChatMessage,
  ContextTelemetrySnapshot,
  DaemonEvent,
  PendingApproval,
  ProviderProfile,
  SessionRecord,
  TodoItem,
} from "@pi-workbench/shared";
import type { McpManager } from "./mcp-manager.js";
import { buildPiModelBinding } from "./model-factory.js";
import { loadProjectInstructions } from "./project-instructions.js";
import { discoverSkills, formatSkillsPromptSection } from "./skills.js";
import type { WorkbenchStorage } from "./storage.js";
import {
  buildTextCheckpoint,
  type CheckpointContentBlock,
  type EvidenceRecord,
  type ProjectedEntry,
} from "./text-checkpoint.js";
import { createWorkbenchTools, describeHostShell } from "./tools.js";
import {
  buildCachedCompactionRequest,
  buildWarmCompactionInstruction,
  captureCompactionPrompt,
  supportsWireCachedCompaction,
  type CachedCompactionPrompt,
} from "./warm-compact.js";

const AUTO_COMPACT_RATIO = 0.9;
const WARM_COMPACT_MAX_TOKENS = 16_384;
const CHECKPOINT_KEEP_RECENT_TOKENS = 4_096;

export function autoCompactThreshold(contextWindow: number, maxTokens: number): number {
  const reservedOutput = Math.max(16_384, Math.min(32_768, maxTokens || 16_384));
  const safeBudget = Math.max(4_096, contextWindow - reservedOutput);
  return Math.floor(safeBudget * AUTO_COMPACT_RATIO);
}

function formatTodoChecklist(todos: TodoItem[]): string {
  if (todos.length === 0) return "";
  return todos
    .map((t) => {
      const box =
        t.status === "completed"
          ? "[x]"
          : t.status === "in_progress"
            ? "[~]"
            : t.status === "blocked"
              ? "[!]"
              : "[ ]";
      return `- ${box} ${t.content}`;
    })
    .join("\n");
}

const MUTATING_TOOLS = new Set(["write", "edit", "edit_lines", "bash"]);
const MAX_TRANSIENT_RETRIES = 3;

/** Origins known not to expose llama.cpp's `/slots` endpoint (e.g. Strata, vLLM, cloud). */
const slotsUnsupportedOrigins = new Set<string>();

export function isLocalEndpoint(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl);
    const h = u.hostname.toLowerCase();
    return (
      h === "localhost" ||
      h === "127.0.0.1" ||
      h === "::1" ||
      h === "[::1]" ||
      h.startsWith("10.") ||
      h.startsWith("192.168.") ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h)
    );
  } catch {
    return false;
  }
}

export function formatLocalYmd(timestampMs: number): string {
  const d = new Date(timestampMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function fmtTokK(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.max(0, Math.round(n)));
}

export interface LlamaSlotInfo {
  id?: number;
  is_processing?: boolean;
  n_prompt_tokens?: number;
  n_prompt_tokens_processed?: number;
  n_prompt_tokens_cache?: number;
  next_token?: Array<{ n_decoded?: number }>;
}

export function formatPrefillStatus(params: {
  modelId: string;
  expectedTokens: number;
  elapsedSec: number;
  slot?: LlamaSlotInfo | null;
}): string {
  const { modelId, expectedTokens, elapsedSec, slot } = params;
  const elapsed = elapsedSec > 0 ? ` · ${elapsedSec}s` : "";
  if (slot && slot.is_processing) {
    const decoded = slot.next_token?.[0]?.n_decoded ?? 0;
    const processed = slot.n_prompt_tokens_processed ?? 0;
    const cached = slot.n_prompt_tokens_cache ?? 0;
    if (decoded === 0 && processed > 0) {
      if (cached > 0) {
        return `Prefilling ${fmtTokK(processed)} new (${fmtTokK(cached)} cached)${elapsed}…`;
      }
      if (expectedTokens > processed) {
        const pct = Math.min(99, Math.round((processed / expectedTokens) * 100));
        return `Prefilling ${fmtTokK(processed)} / ~${fmtTokK(expectedTokens)} tokens (${pct}%)${elapsed}…`;
      }
      return `Prefilling ${fmtTokK(processed)} tokens${elapsed}…`;
    }
  }
  const tokHint = expectedTokens > 0 ? ` (~${fmtTokK(expectedTokens)} tokens)` : "";
  return `Waiting for ${modelId}${tokHint}${elapsed}…`;
}

export function applySessionDatePin(
  payload: unknown,
  profile: Pick<ProviderProfile, "kind" | "baseUrl">,
  sessionCreatedAt: number,
): Record<string, unknown> | undefined {
  if (
    profile.kind !== "openai-compatible" ||
    !isLocalEndpoint(profile.baseUrl) ||
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    return undefined;
  }
  const obj = payload as Record<string, unknown>;
  const existingCtk =
    obj.chat_template_kwargs &&
    typeof obj.chat_template_kwargs === "object" &&
    !Array.isArray(obj.chat_template_kwargs)
      ? (obj.chat_template_kwargs as Record<string, unknown>)
      : {};
  if (existingCtk.current_date !== undefined) return undefined;
  return {
    ...obj,
    chat_template_kwargs: {
      ...existingCtk,
      current_date: formatLocalYmd(sessionCreatedAt),
    },
  };
}

async function pollLlamaPrefillSlot(baseUrl: string): Promise<LlamaSlotInfo | null> {
  if (!isLocalEndpoint(baseUrl)) return null;
  let origin: string;
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    return null;
  }
  if (slotsUnsupportedOrigins.has(origin)) return null;

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 600);
  try {
    const res = await fetch(`${origin}/slots`, { signal: ac.signal });
    if (!res.ok) {
      if (res.status === 404 || res.status === 405 || res.status === 501) {
        slotsUnsupportedOrigins.add(origin);
      }
      return null;
    }
    const data = (await res.json()) as unknown;
    if (!Array.isArray(data)) {
      slotsUnsupportedOrigins.add(origin);
      return null;
    }
    const active = (data as LlamaSlotInfo[]).find(
      (s) => s && s.is_processing === true && (s.next_token?.[0]?.n_decoded ?? 0) === 0,
    );
    return active ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function parseTransientRetryDelayMs(errMsg: string, attempt: number): number | null {
  if (!errMsg) return null;
  const lower = errMsg.toLowerCase();
  const permanent = [
    "api_key_invalid",
    "invalid api key",
    "unauthorized",
    "401",
    "403",
    "400",
    "insufficient_quota",
    "billing",
  ];
  if (permanent.some((tok) => lower.includes(tok)) && !lower.includes("retry in")) {
    return null;
  }
  const transient = [
    "429",
    "503",
    "502",
    "504",
    "rate limit",
    "rate_limit",
    "resource_exhausted",
    "overloaded",
    "service unavailable",
    "econnreset",
    "etimedout",
    "fetch failed",
    "stream",
    "retry in",
  ];
  if (!transient.some((tok) => lower.includes(tok))) return null;
  const match = /retry in\s+(\d+(?:\.\d+)?)s/i.exec(lower);
  if (match) {
    return Math.min(60_000, Math.max(2_000, Math.round((Number(match[1]) + 2) * 1000)));
  }
  return Math.min(30_000, 3_000 * 2 ** attempt);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function measureWireMessages(messages: unknown[]): { messageCount: number; totalChars: number } {
  let totalChars = 0;
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    const obj = m as Record<string, unknown>;
    if (typeof obj.content === "string") {
      totalChars += obj.content.length;
    } else if (Array.isArray(obj.content)) {
      for (const b of obj.content) {
        if (!b || typeof b !== "object") continue;
        const blk = b as Record<string, unknown>;
        if (typeof blk.text === "string") totalChars += blk.text.length;
        else if (typeof blk.thinking === "string") totalChars += blk.thinking.length;
        else if (blk.type === "image" || blk.type === "image_url") totalChars += 4000;
      }
    }
    if (typeof obj.reasoning_content === "string") totalChars += obj.reasoning_content.length;
    else if (typeof obj.reasoning === "string") totalChars += obj.reasoning.length;
    else if (typeof obj.reasoning_text === "string") totalChars += obj.reasoning_text.length;
    if (Array.isArray(obj.tool_calls)) {
      totalChars += JSON.stringify(obj.tool_calls).length;
    }
  }
  return { messageCount: messages.length, totalChars };
}

function buildSystemPrompt(workspaceDir: string, globalDataDir: string): {
  prompt: string;
  instructionSources: string[];
} {
  const host = describeHostShell();
  const shellNote = host.isWindowsGitBash
    ? "Host OS: Windows with Git Bash (`bash` tool runs real GNU bash + coreutils like ls/find/head/tail/grep, and Windows executables like python/blender/node are on PATH; prefer forward slashes or relative paths)."
    : host.isWindowsCmd
      ? "Host OS: Windows (`bash` tool runs cmd.exe; use Windows/PowerShell commands rather than POSIX utilities)."
      : `Host OS: ${host.platform} (\`bash\` tool runs ${host.shellLabel}).`;

  const base = [
    `You are an autonomous local engineering assistant operating in workspace: ${workspaceDir}.`,
    shellNote,
    "Inspect files before editing, make focused verified changes, and use `edit` or `edit_lines` instead of rewriting large files.",
    "Use `todo_write` on multi-step tasks to track progress cleanly.",
    "Keep shell commands concise and inspect errors directly before retrying.",
    "When done, summarize what you changed, created, and verified with exact file paths.",
  ].join("\n");
  const loaded = loadProjectInstructions(workspaceDir, globalDataDir);
  const skills = discoverSkills(workspaceDir, globalDataDir);
  return {
    prompt: base + loaded.text + formatSkillsPromptSection(skills),
    instructionSources: loaded.sources,
  };
}

export function toChatBlocks(content: unknown): ChatContentBlock[] {
  if (typeof content === "string") {
    return content ? [{ type: "text", text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const blocks: ChatContentBlock[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const b = raw as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") {
      blocks.push({ type: "text", text: b.text });
    } else if (b.type === "thinking" && typeof b.thinking === "string") {
      blocks.push({
        type: "thinking",
        thinking: b.thinking,
        ...(typeof b.thinkingSignature === "string" && b.thinkingSignature.length > 0
          ? { thinkingSignature: b.thinkingSignature }
          : {}),
      });
    } else if (b.type === "image" && typeof b.data === "string") {
      blocks.push({
        type: "image",
        mimeType: typeof b.mimeType === "string" ? b.mimeType : "image/png",
        data: b.data,
      });
    } else if (b.type === "toolCall") {
      blocks.push({
        type: "toolCall",
        toolCallId: typeof b.id === "string" ? b.id : undefined,
        toolName: typeof b.name === "string" ? b.name : undefined,
        args: (b.arguments as Record<string, unknown>) ?? {},
      });
    }
  }
  return blocks;
}

function makeBridgeAssistant(
  profile: ProviderProfile,
  api: string,
  timestamp: number,
  text = "[Interrupted by user]",
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: api as AssistantMessage["api"],
    provider: profile.id,
    model: profile.modelId,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp,
  };
}

function isDroppedAssistant(msg: AgentMessage): boolean {
  if (msg.role !== "assistant") return false;
  const am = msg as AssistantMessage;
  if (am.stopReason === "error" || am.stopReason === "aborted") return true;
  if (!Array.isArray(am.content) || am.content.length === 0) return true;
  const hasToolCall = am.content.some((b) => b.type === "toolCall");
  const nonEmptyText = am.content
    .filter(
      (b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string",
    )
    .map((b) => b.text.trim())
    .filter(Boolean);
  if (!hasToolCall && nonEmptyText.length === 0) return true;
  if (
    !hasToolCall &&
    nonEmptyText.length > 0 &&
    nonEmptyText.every((t) => t.startsWith("[Model error:") || t === "[Stopped by user]")
  ) {
    return true;
  }
  return false;
}

/**
 * Repairs conversation history after a midstream abort (`Stop`) or provider error so
 * strict alternating-role templates (Mistral, Claude, Gemini) never reject the next turn
 * with HTTP 400:
 * - Drops errored/aborted/empty assistant turns (which pi-ai skips on the wire anyway)
 * - Closes any unanswered toolCalls before a new user turn
 * - Inserts a minimal `[Interrupted by user]` assistant bridge whenever a `user` turn
 *   would directly follow a `toolResult` or another `user` turn (preserving earlier KV prefix).
 */
export function sanitizeConversationTurns(
  messages: AgentMessage[],
  profile: ProviderProfile,
  api: string,
): { messages: AgentMessage[]; changed: boolean } {
  let changed = false;
  const out: AgentMessage[] = [];
  let pendingCalls: Array<{ id: string; name: string }> = [];
  const answeredIds = new Set<string>();

  for (const msg of messages) {
    if (msg.role === "assistant") {
      if (isDroppedAssistant(msg)) {
        changed = true;
        continue;
      }
      // If a previous assistant had unanswered toolCalls before another assistant, close them
      if (pendingCalls.length > 0) {
        for (const tc of pendingCalls) {
          if (!answeredIds.has(tc.id)) {
            changed = true;
            out.push({
              role: "toolResult",
              toolCallId: tc.id,
              toolName: tc.name,
              content: [{ type: "text", text: "Interrupted before completion." }],
              isError: true,
              timestamp: msg.timestamp ?? Date.now(),
            });
          }
        }
        pendingCalls = [];
        answeredIds.clear();
      }
      const am = msg as AssistantMessage;
      const calls: Array<{ id: string; name: string }> = [];
      if (Array.isArray(am.content)) {
        for (const b of am.content) {
          if (b.type === "toolCall" && typeof b.id === "string") {
            calls.push({ id: b.id, name: b.name });
          }
        }
      }
      pendingCalls = calls;
      answeredIds.clear();
      out.push(msg);
      continue;
    }

    if (msg.role === "toolResult") {
      if (pendingCalls.length === 0) {
        // Orphaned tool result with no active assistant toolCall
        changed = true;
        continue;
      }
      answeredIds.add(msg.toolCallId);
      out.push(msg);
      continue;
    }

    if (msg.role === "user") {
      // Close any unanswered tool calls first
      if (pendingCalls.length > 0) {
        for (const tc of pendingCalls) {
          if (!answeredIds.has(tc.id)) {
            changed = true;
            out.push({
              role: "toolResult",
              toolCallId: tc.id,
              toolName: tc.name,
              content: [{ type: "text", text: "Interrupted by user." }],
              isError: true,
              timestamp: msg.timestamp ?? Date.now(),
            });
          }
        }
        pendingCalls = [];
        answeredIds.clear();
      }
      const prev = out[out.length - 1];
      if (prev && (prev.role === "toolResult" || prev.role === "user")) {
        changed = true;
        const prevText =
          prev.role === "user" && Array.isArray(prev.content)
            ? prev.content
                .filter((b): b is { type: "text"; text: string } => b.type === "text")
                .map((b) => b.text)
                .join("")
            : "";
        const bridgeText = prevText.startsWith("[Compaction Checkpoint")
          ? "Understood — continuing from compaction checkpoint."
          : "[Interrupted by user]";
        out.push(makeBridgeAssistant(profile, api, msg.timestamp ?? Date.now(), bridgeText));
      }
      out.push(msg);
      continue;
    }

    out.push(msg);
  }

  return changed ? { messages: out, changed: true } : { messages, changed: false };
}

export function toAgentMessages(
  history: ChatMessage[],
  profile: ProviderProfile,
  api: string,
): AgentMessage[] {
  // If the session was previously compacted, resume from the latest compaction checkpoint
  // while keeping the full historical transcript visible in the UI.
  let startIndex = 0;
  let checkpointPrefix: AgentMessage | null = null;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const m = history[i];
    if (m.role === "system" && m.harnessTag === "compaction") {
      const text = m.content
        .filter((b) => b.type === "text" && b.text)
        .map((b) => b.text!)
        .join("\n")
        .trim();
      if (text) {
        checkpointPrefix = {
          role: "user",
          timestamp: m.timestamp,
          content: [{ type: "text", text }],
        };
        startIndex = i + 1;
        break;
      }
    }
  }

  const out: AgentMessage[] = checkpointPrefix ? [checkpointPrefix] : [];
  for (let i = startIndex; i < history.length; i += 1) {
    const m = history[i];
    if (m.role === "system") continue;
    if (m.role === "user") {
      out.push({
        role: "user",
        timestamp: m.timestamp,
        content: m.content
          .map((b) =>
            b.type === "image" && b.data
              ? { type: "image" as const, data: b.data, mimeType: b.mimeType ?? "image/png" }
              : { type: "text" as const, text: b.text ?? "" },
          )
          .filter((b) => b.type === "image" || b.text.length > 0),
      });
    } else if (m.role === "assistant") {
      const content = m.content
        .map((b) => {
          if (b.type === "thinking" && b.thinking) {
            const sig =
              b.thinkingSignature ??
              (api === "openai-completions" ? "reasoning_content" : undefined);
            return {
              type: "thinking" as const,
              thinking: b.thinking,
              ...(sig ? { thinkingSignature: sig } : {}),
            };
          }
          if (b.type === "toolCall" && b.toolCallId && b.toolName) {
            return {
              type: "toolCall" as const,
              id: b.toolCallId,
              name: b.toolName,
              arguments: b.args ?? {},
            };
          }
          return { type: "text" as const, text: b.text ?? "" };
        })
        .filter((b) => b.type !== "text" || b.text.length > 0);
      if (content.length === 0) continue;
      out.push({
        role: "assistant",
        content,
        api: api as AssistantMessage["api"],
        provider: profile.id,
        model: profile.modelId,
        usage: {
          input: m.usage?.input ?? 0,
          output: m.usage?.output ?? 0,
          cacheRead: m.usage?.cacheRead ?? 0,
          cacheWrite: m.usage?.cacheWrite ?? 0,
          totalTokens: (m.usage?.input ?? 0) + (m.usage?.output ?? 0),
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: m.timestamp,
      } as AssistantMessage);
    } else if (m.role === "toolResult" && m.toolCallId) {
      out.push({
        role: "toolResult",
        toolCallId: m.toolCallId,
        toolName: m.toolName ?? "tool",
        isError: Boolean(m.isError),
        timestamp: m.timestamp,
        content: m.content.map((b) =>
          b.type === "image" && b.data
            ? { type: "image" as const, data: b.data, mimeType: b.mimeType ?? "image/png" }
            : { type: "text" as const, text: b.text ?? "" },
        ),
      });
    }
  }
  return sanitizeConversationTurns(out, profile, api).messages;
}

export class SessionController {
  readonly sessionId: string;
  private readonly storage: WorkbenchStorage;
  private readonly mcpManager: McpManager;
  private readonly emit: (event: DaemonEvent) => void;

  private agent: Agent | null = null;
  private activeAbort: AbortController | null = null;
  private running = false;
  private compacting = false;
  private requestNumber = 0;
  private totalCompactions = 0;
  private lastUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  private latestTelemetry: ContextTelemetrySnapshot | null = null;
  private cachedCompactionPrompt: CachedCompactionPrompt | undefined;
  private inFlightCompactionPrompt: CachedCompactionPrompt | undefined;
  private lastLoopMessages: AgentMessage[] | null = null;
  private previousCheckpointEvidence: EvidenceRecord[] = [];
  private waitStatusTimer: ReturnType<typeof setInterval> | null = null;
  private readonly pendingApprovals = new Map<
    string,
    { approval: PendingApproval; resolve: (approved: boolean) => void }
  >();

  constructor(params: {
    sessionId: string;
    storage: WorkbenchStorage;
    mcpManager: McpManager;
    emit: (event: DaemonEvent) => void;
  }) {
    this.sessionId = params.sessionId;
    this.storage = params.storage;
    this.mcpManager = params.mcpManager;
    this.emit = params.emit;
    this.latestTelemetry = this.storage.loadTelemetry(this.sessionId);
    this.totalCompactions = this.latestTelemetry?.totalCompactions ?? 0;
  }

  isRunning(): boolean {
    return this.running;
  }

  getPendingApprovals(): PendingApproval[] {
    return Array.from(this.pendingApprovals.values()).map((v) => v.approval);
  }

  resolveApproval(approvalId: string, approved: boolean): boolean {
    const item = this.pendingApprovals.get(approvalId);
    if (!item) return false;
    this.pendingApprovals.delete(approvalId);
    item.resolve(approved);
    this.emit({
      type: "permission.resolved",
      approvalId,
      sessionId: this.sessionId,
      approved,
    });
    return true;
  }

  abort(): void {
    this.stopWaitStatus();
    this.activeAbort?.abort();
    this.agent?.abort();
    for (const [id, item] of this.pendingApprovals.entries()) {
      this.pendingApprovals.delete(id);
      item.resolve(false);
    }
  }

  private stopWaitStatus(): void {
    if (this.waitStatusTimer) {
      clearInterval(this.waitStatusTimer);
      this.waitStatusTimer = null;
    }
  }

  private startWaitStatus(profile: ProviderProfile, expectedTokens: number): void {
    this.stopWaitStatus();
    const startedAt = Date.now();
    let lastEmitted = formatPrefillStatus({
      modelId: profile.modelId,
      expectedTokens,
      elapsedSec: 0,
    });
    this.emit({
      type: "session.state",
      sessionId: this.sessionId,
      isRunning: true,
      statusText: lastEmitted,
    });

    let polling = false;
    this.waitStatusTimer = setInterval(() => {
      if (!this.running || polling) return;
      polling = true;
      void (async () => {
        try {
          const elapsedSec = Math.max(1, Math.floor((Date.now() - startedAt) / 1000));
          const slot =
            elapsedSec >= 2 ? await pollLlamaPrefillSlot(profile.baseUrl) : null;
          if (!this.running || !this.waitStatusTimer) return;
          const next = formatPrefillStatus({
            modelId: profile.modelId,
            expectedTokens,
            elapsedSec,
            slot,
          });
          if (next !== lastEmitted) {
            lastEmitted = next;
            this.emit({
              type: "session.state",
              sessionId: this.sessionId,
              isRunning: true,
              statusText: next,
            });
          }
        } finally {
          polling = false;
        }
      })();
    }, 1500);
  }

  refreshTools(): void {
    if (!this.agent) return;
    const { workspaceDir } = this.getSessionAndWorkspace();
    this.agent.state.tools = this.buildFullToolList(workspaceDir);
  }

  getProjectInstructionSources(): string[] {
    const { workspaceDir } = this.getSessionAndWorkspace();
    return loadProjectInstructions(workspaceDir, this.storage.dataDir).sources;
  }

  getDiscoveredSkills() {
    const { workspaceDir } = this.getSessionAndWorkspace();
    return discoverSkills(workspaceDir, this.storage.dataDir);
  }

  private getSessionAndWorkspace(): {
    session: SessionRecord;
    workspaceDir: string;
    profile: ProviderProfile;
  } {
    const session = this.storage.getSession(this.sessionId);
    if (!session) throw new Error(`Session not found: ${this.sessionId}`);
    const workspace = this.storage.getWorkspace(session.workspaceId);
    if (!workspace) throw new Error(`Workspace not found: ${session.workspaceId}`);
    const settings = this.storage.getSettings();
    const profile =
      settings.profiles.find((p) => p.id === session.profileId) ?? settings.profiles[0];
    const effectiveDir = session.worktreePath || workspace.path;
    return { session, workspaceDir: effectiveDir, profile };
  }

  private buildFullToolList(workspaceDir: string) {
    const builtin = createWorkbenchTools({
      workspaceDir,
      onTodosUpdated: (todos) => {
        this.storage.saveTodos(this.sessionId, todos);
        this.emit({ type: "todos.updated", sessionId: this.sessionId, todos });
      },
    });
    const mcpTools = this.mcpManager.buildAgentTools();
    return [...builtin, ...mcpTools];
  }

  private startCompactingStatus(mode: "warm" | "cold", reason: "auto" | "manual"): void {
    this.stopWaitStatus();
    const startedAt = Date.now();
    const prefix =
      mode === "warm"
        ? reason === "auto"
          ? "Compacting context (warm, ~90% window)"
          : "Compacting context (warm)"
        : "Compacting context";
    this.emit({
      type: "session.state",
      sessionId: this.sessionId,
      isRunning: true,
      statusText: `${prefix}…`,
    });
    this.waitStatusTimer = setInterval(() => {
      if (!this.compacting) return;
      const elapsedSec = Math.max(1, Math.floor((Date.now() - startedAt) / 1000));
      this.emit({
        type: "session.state",
        sessionId: this.sessionId,
        isRunning: true,
        statusText: `${prefix} · ${elapsedSec}s…`,
      });
    }, 1000);
  }

  private extractOriginalBrief(): string {
    const history = this.storage.loadMessages(this.sessionId);
    const firstUser = history.find((m) => m.role === "user");
    if (!firstUser) return "Continue the current workspace engineering task.";
    const text = firstUser.content
      .filter((b) => b.type === "text" && b.text)
      .map((b) => b.text!)
      .join("\n")
      .trim();
    return text || "Continue the current workspace engineering task.";
  }

  private buildProjectedEntries(messages: readonly AgentMessage[]): ProjectedEntry[] {
    return messages.map((m, idx) => {
      const msg = m as unknown as {
        role: string;
        content?: string | readonly CheckpointContentBlock[];
        toolCallId?: string;
        isError?: boolean;
      };
      return {
        sourceEntry: { id: `m${idx}` },
        messages: [
          {
            role: msg.role,
            content: msg.content,
            toolCallId: msg.toolCallId,
            isError: msg.isError,
          },
        ],
      };
    });
  }

  async runManualCompaction(): Promise<boolean> {
    if (this.running || this.compacting) {
      throw new Error("Wait for the current turn to finish before compacting manually.");
    }
    this.running = true;
    const ac = new AbortController();
    this.activeAbort = ac;
    try {
      const { agent } = this.ensureAgent();
      if (agent.state.messages.length < 2) return false;
      const compacted = await this.performCompaction(ac.signal, "manual", agent.state.messages);
      return compacted !== null;
    } finally {
      this.stopWaitStatus();
      this.running = false;
      this.activeAbort = null;
      this.emit({ type: "session.state", sessionId: this.sessionId, isRunning: false });
    }
  }

  private async performCompaction(
    signal: AbortSignal,
    reason: "auto" | "manual",
    liveMessages: AgentMessage[],
  ): Promise<AgentMessage[] | null> {
    if (this.compacting || liveMessages.length < 2) return null;
    this.compacting = true;
    const { session, workspaceDir, profile } = this.getSessionAndWorkspace();
    const { models, model } = buildPiModelBinding(profile);
    const instruction = buildWarmCompactionInstruction(true);
    const maxTokens = Math.min(WARM_COMPACT_MAX_TOKENS, model.maxTokens);

    const canWarm = Boolean(
      this.cachedCompactionPrompt && supportsWireCachedCompaction(model),
    );
    this.startCompactingStatus(canWarm ? "warm" : "cold", reason);

    let summaryText = "";
    let usedWarm = false;

    try {
      if (canWarm && this.cachedCompactionPrompt) {
        const cachedReq = buildCachedCompactionRequest(
          this.cachedCompactionPrompt,
          model,
          liveMessages as Array<{
            role: string;
            timestamp?: number;
            toolCallId?: string;
            content?: unknown;
          }>,
          instruction,
          maxTokens,
        );
        if (cachedReq) {
          usedWarm = true;
          const reqPayload =
            applySessionDatePin(cachedReq.payload, profile, session.createdAt) ??
            cachedReq.payload;
          const res = await fetch(`${model.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(profile.apiKey ? { Authorization: `Bearer ${profile.apiKey}` } : {}),
            },
            body: JSON.stringify({ ...reqPayload, stream: false }),
            signal,
          });
          if (res.ok) {
            const data = (await res.json()) as {
              choices?: Array<{ message?: { content?: string } }>;
            };
            summaryText = data.choices?.[0]?.message?.content?.trim() ?? "";
          }
        }
      }

      if (!summaryText && !signal.aborted) {
        usedWarm = false;
        this.startCompactingStatus("cold", reason);
        const nonSystem = (liveMessages as Message[]).filter((m) => m.role !== "system");
        const stream = models.streamSimple(
          model,
          {
            messages: [
              ...nonSystem,
              {
                role: "user",
                content: [{ type: "text", text: instruction }],
                timestamp: Date.now(),
              },
            ],
          },
          {
            signal,
            maxTokens,
            cacheRetention: "short",
            sessionId: this.sessionId,
            onPayload: (p) => applySessionDatePin(p, profile, session.createdAt),
          },
        );
        const resp = await stream.result();
        summaryText = resp.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
      }
    } catch {
      return null;
    } finally {
      this.stopWaitStatus();
      this.compacting = false;
    }

    if (!summaryText || signal.aborted) return null;

    this.totalCompactions += 1;
    const brief = this.extractOriginalBrief();
    const todoChecklist = formatTodoChecklist(this.storage.loadTodos(this.sessionId));
    const projected = this.buildProjectedEntries(liveMessages);
    const keepStartIdx = Math.max(0, projected.length - 8);
    const checkpoint = buildTextCheckpoint({
      entries: projected,
      firstKeptEntryId: projected[keepStartIdx]?.sourceEntry.id ?? "m0",
      workdir: workspaceDir,
      brief,
      deliverablePaths: [],
      summary: summaryText,
      keepRecentTokens: CHECKPOINT_KEEP_RECENT_TOKENS,
      previousEvidence: this.previousCheckpointEvidence,
      todoChecklist,
    });

    if (checkpoint) {
      this.previousCheckpointEvidence = checkpoint.evidence;
    }

    const checkpointBody =
      checkpoint?.text ??
      [
        "## Task requirements",
        brief,
        "",
        "## Work state",
        summaryText,
        ...(todoChecklist ? ["", "## Checklist", todoChecklist] : []),
      ].join("\n");

    const fullCheckpointText =
      `[Compaction Checkpoint #${this.totalCompactions} (${usedWarm ? "warm" : "cold"}, ${reason})]\n\n` +
      checkpointBody;

    this.cachedCompactionPrompt = undefined;
    this.inFlightCompactionPrompt = undefined;
    this.lastUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

    const checkpointMsg: AgentMessage = {
      role: "user",
      timestamp: Date.now(),
      content: [{ type: "text", text: fullCheckpointText }],
    };

    // Mutate live agent-loop message array in place so subsequent tool turns stay compacted.
    liveMessages.splice(0, liveMessages.length, checkpointMsg);
    if (this.agent && this.agent.state.messages !== liveMessages) {
      this.agent.state.messages = [checkpointMsg];
    }

    const uiMsg: ChatMessage = {
      id: randomUUID(),
      role: "system",
      timestamp: Date.now(),
      harnessTag: "compaction",
      content: [{ type: "text", text: fullCheckpointText }],
    };
    this.storage.appendMessage(this.sessionId, uiMsg);
    this.emit({ type: "chat.message", sessionId: this.sessionId, message: uiMsg });

    const nextEstimated = Math.ceil(fullCheckpointText.length / 3.8);
    const updatedTelemetry: ContextTelemetrySnapshot = {
      requestNumber: this.requestNumber,
      contextWindow: profile.contextWindow,
      lastInputTokens: nextEstimated,
      lastOutputTokens: 0,
      lastCacheReadTokens: 0,
      lastCacheWriteTokens: 0,
      estimatedTokens: nextEstimated,
      kvCacheHitRate: null,
      messageCount: 1,
      totalChars: fullCheckpointText.length,
      totalCompactions: this.totalCompactions,
      updatedAt: Date.now(),
    };
    this.latestTelemetry = updatedTelemetry;
    this.storage.saveTelemetry(this.sessionId, updatedTelemetry);
    this.emit({ type: "context.telemetry", sessionId: this.sessionId, telemetry: updatedTelemetry });

    return liveMessages;
  }

  private ensureAgent(): {
    agent: Agent;
    session: SessionRecord;
    workspaceDir: string;
    profile: ProviderProfile;
  } {
    const { session, workspaceDir, profile } = this.getSessionAndWorkspace();
    const { models, model, api } = buildPiModelBinding(profile);

    if (this.agent) {
      this.agent.state.model = model;
      this.agent.state.thinkingLevel = session.thinkingLevel === "off" ? "off" : session.thinkingLevel;
      this.agent.state.tools = this.buildFullToolList(workspaceDir);
      return { agent: this.agent, session, workspaceDir, profile };
    }

    const { prompt: sysPrompt } = buildSystemPrompt(workspaceDir, this.storage.dataDir);
    const tools = this.buildFullToolList(workspaceDir);
    const history = this.storage.loadMessages(this.sessionId);
    const initialMessages = toAgentMessages(history, profile, api);

    const agent = new Agent({
      sessionId: this.sessionId,
      initialState: {
        systemPrompt: sysPrompt,
        model,
        thinkingLevel: session.thinkingLevel === "off" ? "off" : session.thinkingLevel,
        tools,
        messages: initialMessages,
      },
      streamFn: (m, ctx, opts) => models.streamSimple(m, ctx, opts),
      transformContext: async (messages, sig) => {
        const { profile: curProfile } = this.getSessionAndWorkspace();
        const { api: curApi } = buildPiModelBinding(curProfile);
        const sanitized = sanitizeConversationTurns(messages, curProfile, curApi);
        if (sanitized.changed) {
          messages.splice(0, messages.length, ...sanitized.messages);
          if (this.agent && this.agent.state.messages !== messages) {
            this.agent.state.messages = [...messages];
          }
        }
        this.lastLoopMessages = messages;
        if (this.compacting || messages.length < 4) return messages;
        const realTokens =
          this.lastUsage.input +
          this.lastUsage.cacheRead +
          this.lastUsage.cacheWrite +
          this.lastUsage.output;
        const { totalChars } = measureWireMessages(messages);
        const currentTokens = Math.max(realTokens, Math.ceil(totalChars / 3.8));
        const triggerAt = autoCompactThreshold(curProfile.contextWindow, curProfile.maxTokens);
        if (currentTokens < triggerAt) return messages;
        const compacted = await this.performCompaction(
          sig ?? new AbortController().signal,
          "auto",
          messages,
        );
        return compacted ?? messages;
      },
      onPayload: async (payload, payloadModel) => {
        this.requestNumber += 1;
        const { session: curSession, profile: curProfile } = this.getSessionAndWorkspace();
        const finalPayload =
          applySessionDatePin(payload, curProfile, curSession.createdAt) ?? payload;
        const wireMsgs =
          finalPayload &&
          typeof finalPayload === "object" &&
          Array.isArray((finalPayload as Record<string, unknown>).messages)
            ? ((finalPayload as Record<string, unknown>).messages as unknown[])
            : [];
        const { messageCount, totalChars } = measureWireMessages(wireMsgs);
        const realInput =
          this.lastUsage.input + this.lastUsage.cacheRead + this.lastUsage.cacheWrite;
        const hitDenom = realInput;
        const estimatedTokens = Math.ceil(totalChars / 3.8);

        if (supportsWireCachedCompaction(payloadModel)) {
          this.inFlightCompactionPrompt = captureCompactionPrompt(
            payloadModel,
            finalPayload,
            (this.lastLoopMessages ?? agent.state.messages) as Array<{
              role: string;
              timestamp?: number;
              toolCallId?: string;
            }>,
          );
        }

        const snapshot: ContextTelemetrySnapshot = {
          requestNumber: this.requestNumber,
          contextWindow: payloadModel.contextWindow,
          lastInputTokens: realInput,
          lastOutputTokens: this.lastUsage.output,
          lastCacheReadTokens: this.lastUsage.cacheRead,
          lastCacheWriteTokens: this.lastUsage.cacheWrite,
          estimatedTokens,
          kvCacheHitRate:
            hitDenom > 0 ? Math.round((this.lastUsage.cacheRead / hitDenom) * 1000) / 10 : null,
          messageCount,
          totalChars,
          totalCompactions: this.totalCompactions,
          updatedAt: Date.now(),
        };
        this.latestTelemetry = snapshot;
        this.storage.saveTelemetry(this.sessionId, snapshot);
        this.emit({ type: "context.telemetry", sessionId: this.sessionId, telemetry: snapshot });

        const expectedTokens = Math.max(realInput + this.lastUsage.output, estimatedTokens);
        this.startWaitStatus(curProfile, expectedTokens);

        return finalPayload === payload ? undefined : finalPayload;
      },
      beforeToolCall: async (ctx, sig) => {
        const curSession = this.storage.getSession(this.sessionId) ?? session;
        const toolName = ctx.toolCall.name;
        const args = (ctx.args as Record<string, unknown>) ?? {};
        if (curSession.permissionMode !== "approve-writes-bash" || !MUTATING_TOOLS.has(toolName)) {
          return undefined;
        }
        const approvalId = randomUUID();
        const summary =
          toolName === "bash"
            ? `Run shell: ${String(args.command ?? "").slice(0, 140)}`
            : `${toolName} ${String(args.path ?? "")}`;
        const approval: PendingApproval = {
          id: approvalId,
          sessionId: this.sessionId,
          toolName,
          toolCallId: ctx.toolCall.id,
          summary,
          args,
          createdAt: Date.now(),
        };
        const approved = await new Promise<boolean>((resolve) => {
          const onAbort = () => {
            this.pendingApprovals.delete(approvalId);
            resolve(false);
          };
          sig?.addEventListener("abort", onAbort, { once: true });
          this.pendingApprovals.set(approvalId, {
            approval,
            resolve: (val) => {
              sig?.removeEventListener("abort", onAbort);
              resolve(val);
            },
          });
          this.emit({ type: "permission.request", approval });
        });
        if (!approved) {
          return { block: true, reason: "User denied permission for this tool call." };
        }
        return undefined;
      },
    });

    this.agent = agent;
    return { agent, session, workspaceDir, profile };
  }

  async sendMessage(prompt: string, attachments?: ChatImageAttachment[]): Promise<void> {
    if (this.running) {
      throw new Error("Session is already running a turn.");
    }
    this.running = true;
    const ac = new AbortController();
    this.activeAbort = ac;

    const { session } = this.getSessionAndWorkspace();
    if (session.title === "New Session" && prompt.trim()) {
      session.title = prompt.trim().slice(0, 64);
      this.storage.saveSession(session);
    }
    this.emit({
      type: "session.state",
      sessionId: this.sessionId,
      isRunning: true,
      statusText: "Running agent…",
    });

    try {
      const { agent } = this.ensureAgent();
      const userBlocks: ChatContentBlock[] = [{ type: "text", text: prompt }];
      const imageInputs: ImageContent[] = [];
      for (const img of attachments ?? []) {
        if (img.data) {
          imageInputs.push({ type: "image", data: img.data, mimeType: img.mimeType });
          userBlocks.push({ type: "image", mimeType: img.mimeType, data: img.data });
        }
      }

      const userMsg: ChatMessage = {
        id: randomUUID(),
        role: "user",
        timestamp: Date.now(),
        content: userBlocks,
      };
      this.storage.appendMessage(this.sessionId, userMsg);
      this.emit({ type: "chat.message", sessionId: this.sessionId, message: userMsg });

      let currentMsgId = randomUUID();
      let lastErrorMessage = "";

      // Coalesce high-frequency token deltas (e.g. 100+ tok/s local GPUs) into <=50Hz WS frames
      let pendingDeltaKind: "text" | "thinking" | null = null;
      let pendingDeltaMsgId = "";
      let pendingDeltaBuf = "";
      let deltaFlushTimer: ReturnType<typeof setTimeout> | null = null;

      const flushDelta = () => {
        if (deltaFlushTimer) {
          clearTimeout(deltaFlushTimer);
          deltaFlushTimer = null;
        }
        if (!pendingDeltaBuf || !pendingDeltaKind) return;
        const delta = pendingDeltaBuf;
        const deltaKind = pendingDeltaKind;
        const messageId = pendingDeltaMsgId;
        pendingDeltaBuf = "";
        pendingDeltaKind = null;
        this.emit({
          type: "chat.delta",
          sessionId: this.sessionId,
          messageId,
          deltaKind,
          delta,
        });
      };

      const queueDelta = (kind: "text" | "thinking", msgId: string, chunk: string) => {
        if (!chunk) return;
        if (pendingDeltaKind && (pendingDeltaKind !== kind || pendingDeltaMsgId !== msgId)) {
          flushDelta();
        }
        pendingDeltaKind = kind;
        pendingDeltaMsgId = msgId;
        pendingDeltaBuf += chunk;
        if (!deltaFlushTimer) {
          deltaFlushTimer = setTimeout(flushDelta, 20);
        }
      };

      const unsubscribe = agent.subscribe((event: AgentEvent) => {
        if (event.type === "message_start" && event.message.role === "assistant") {
          flushDelta();
          currentMsgId = randomUUID();
          lastErrorMessage = "";
        } else if (event.type === "message_update" && event.message.role === "assistant") {
          const ae = event.assistantMessageEvent;
          if (ae.type === "text_delta") {
            this.stopWaitStatus();
            queueDelta("text", currentMsgId, ae.delta);
          } else if (ae.type === "thinking_delta") {
            this.stopWaitStatus();
            queueDelta("thinking", currentMsgId, ae.delta);
          }
        } else if (event.type === "message_end") {
          this.stopWaitStatus();
          flushDelta();
          const msg = event.message;
          if (msg.role === "assistant") {
            const u = msg.usage;
            if (u) {
              this.lastUsage = {
                input: u.input ?? 0,
                output: u.output ?? 0,
                cacheRead: u.cacheRead ?? 0,
                cacheWrite: u.cacheWrite ?? 0,
              };
              const realInput =
                this.lastUsage.input + this.lastUsage.cacheRead + this.lastUsage.cacheWrite;
              if (realInput > 0 && this.inFlightCompactionPrompt) {
                this.cachedCompactionPrompt = {
                  ...this.inFlightCompactionPrompt,
                  inputTokens: realInput,
                };
              }
              if (this.latestTelemetry) {
                this.latestTelemetry = {
                  ...this.latestTelemetry,
                  lastInputTokens: realInput,
                  lastOutputTokens: this.lastUsage.output,
                  lastCacheReadTokens: this.lastUsage.cacheRead,
                  lastCacheWriteTokens: this.lastUsage.cacheWrite,
                  kvCacheHitRate:
                    realInput > 0
                      ? Math.round((this.lastUsage.cacheRead / realInput) * 1000) / 10
                      : null,
                  updatedAt: Date.now(),
                };
                this.storage.saveTelemetry(this.sessionId, this.latestTelemetry);
                this.emit({
                  type: "context.telemetry",
                  sessionId: this.sessionId,
                  telemetry: this.latestTelemetry,
                });
              }
            }
            const blocks = toChatBlocks(msg.content);
            if (msg.stopReason === "error" && msg.errorMessage) {
              lastErrorMessage = msg.errorMessage;
              blocks.push({ type: "text", text: `\n[Model error: ${msg.errorMessage}]` });
            } else if (msg.stopReason === "aborted" && blocks.length === 0) {
              blocks.push({ type: "text", text: "[Stopped by user]" });
            }
            const chatMsg: ChatMessage = {
              id: currentMsgId,
              role: "assistant",
              timestamp: Date.now(),
              content: blocks,
              usage: { ...this.lastUsage },
            };
            this.storage.appendMessage(this.sessionId, chatMsg);
            this.emit({ type: "chat.message", sessionId: this.sessionId, message: chatMsg });
          } else if (msg.role === "toolResult") {
            const chatMsg: ChatMessage = {
              id: randomUUID(),
              role: "toolResult",
              timestamp: Date.now(),
              toolCallId: msg.toolCallId,
              toolName: msg.toolName,
              isError: msg.isError,
              content: toChatBlocks(msg.content),
            };
            this.storage.appendMessage(this.sessionId, chatMsg);
            this.emit({ type: "chat.message", sessionId: this.sessionId, message: chatMsg });
          }
        } else if (event.type === "tool_execution_start") {
          this.stopWaitStatus();
          flushDelta();
          this.emit({
            type: "chat.tool_start",
            sessionId: this.sessionId,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            args: (event.args as Record<string, unknown>) ?? {},
          });
        } else if (event.type === "tool_execution_end") {
          const preview = toChatBlocks(event.result?.content)
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("\n")
            .slice(0, 400);
          this.emit({
            type: "chat.tool_end",
            sessionId: this.sessionId,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            isError: event.isError,
            outputPreview: preview,
          });
          this.emit({
            type: "session.state",
            sessionId: this.sessionId,
            isRunning: true,
            statusText: `Sending ${event.toolName} result to model…`,
          });
        }
      });

      try {
        await agent.prompt(prompt, imageInputs.length > 0 ? imageInputs : undefined);
        await agent.waitForIdle();

        for (
          let attempt = 0;
          attempt < MAX_TRANSIENT_RETRIES && lastErrorMessage && !ac.signal.aborted;
          attempt += 1
        ) {
          const delayMs = parseTransientRetryDelayMs(lastErrorMessage, attempt);
          if (delayMs === null) break;
          this.stopWaitStatus();
          this.emit({
            type: "session.state",
            sessionId: this.sessionId,
            isRunning: true,
            statusText: `Transient provider error — retrying in ${Math.round(delayMs / 1000)}s (attempt ${attempt + 1}/${MAX_TRANSIENT_RETRIES})…`,
          });
          await sleepAbortable(delayMs, ac.signal);
          if (ac.signal.aborted) break;
          lastErrorMessage = "";
          await agent.prompt(
            "The previous model response was interrupted by a transient provider error. Continue from where you left off.",
          );
          await agent.waitForIdle();
        }
      } finally {
        this.stopWaitStatus();
        flushDelta();
        unsubscribe();
      }
    } finally {
      this.stopWaitStatus();
      this.running = false;
      this.activeAbort = null;
      this.emit({ type: "session.state", sessionId: this.sessionId, isRunning: false });
    }
  }
}
