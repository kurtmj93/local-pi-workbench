import { randomUUID } from "node:crypto";
import { Agent, type AgentEvent, type AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import type {
  ChatContentBlock,
  ChatImageAttachment,
  ChatMessage,
  ContextTelemetrySnapshot,
  DaemonEvent,
  PendingApproval,
  ProviderProfile,
  SessionRecord,
} from "@pi-workbench/shared";
import type { McpManager } from "./mcp-manager.js";
import { buildPiModelBinding } from "./model-factory.js";
import { loadProjectInstructions } from "./project-instructions.js";
import { discoverSkills, formatSkillsPromptSection } from "./skills.js";
import type { WorkbenchStorage } from "./storage.js";
import { createWorkbenchTools, describeHostShell } from "./tools.js";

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
    "Use `inspect_subagent` when you need to read/search multiple large files or logs without crowding your main context.",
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

export function toAgentMessages(
  history: ChatMessage[],
  profile: ProviderProfile,
  api: string,
): AgentMessage[] {
  const out: AgentMessage[] = [];
  for (const m of history) {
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
  return out;
}

export class SessionController {
  readonly sessionId: string;
  private readonly storage: WorkbenchStorage;
  private readonly mcpManager: McpManager;
  private readonly emit: (event: DaemonEvent) => void;

  private agent: Agent | null = null;
  private activeAbort: AbortController | null = null;
  private running = false;
  private requestNumber = 0;
  private lastUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  private latestTelemetry: ContextTelemetrySnapshot | null = null;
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

  private async runInspectSubagent(
    task: string,
    paths?: string[],
    signal?: AbortSignal,
  ): Promise<string> {
    const { session, workspaceDir, profile } = this.getSessionAndWorkspace();
    const { models, model } = buildPiModelBinding(profile);
    const readOnlyTools = createWorkbenchTools({ workspaceDir, readOnly: true });

    const subPrompt =
      `Read-only inspection task (workspace: ${workspaceDir}):\n${task.trim()}` +
      (paths && paths.length > 0
        ? `\n\nFocus paths:\n${paths.slice(0, 20).map((p) => `- ${p}`).join("\n")}`
        : "") +
      `\n\nReturn a concise, exact summary with source file paths and line numbers. Do not modify files.`;

    const sub = new Agent({
      sessionId: `${this.sessionId}-sub-${randomUUID().slice(0, 6)}`,
      initialState: {
        systemPrompt: `You are a read-only inspection subagent in ${workspaceDir}. Use read, grep, and read-only bash to extract exact facts cleanly.`,
        model,
        thinkingLevel: session.thinkingLevel === "off" ? "off" : "medium",
        tools: readOnlyTools,
      },
      streamFn: (m, ctx, opts) => models.streamSimple(m, ctx, opts),
    });

    let lastText = "";
    const onAbort = () => sub.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const unsub = sub.subscribe((ev) => {
      if (ev.type === "message_end" && ev.message.role === "assistant") {
        const text = toChatBlocks(ev.message.content)
          .filter((b) => b.type === "text" && b.text)
          .map((b) => b.text)
          .join("\n")
          .trim();
        if (text && ev.message.stopReason === "stop") lastText = text;
      }
    });

    try {
      await sub.prompt(subPrompt);
      await sub.waitForIdle();
    } finally {
      unsub();
      signal?.removeEventListener("abort", onAbort);
    }
    return lastText || "(subagent returned no text)";
  }

  private buildFullToolList(workspaceDir: string) {
    const builtin = createWorkbenchTools({
      workspaceDir,
      onTodosUpdated: (todos) => {
        this.storage.saveTodos(this.sessionId, todos);
        this.emit({ type: "todos.updated", sessionId: this.sessionId, todos });
      },
      inspectSubagent: (task, paths, signal) => this.runInspectSubagent(task, paths, signal),
    });
    const mcpTools = this.mcpManager.buildAgentTools();
    return [...builtin, ...mcpTools];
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
      onPayload: async (payload, payloadModel) => {
        this.requestNumber += 1;
        const { session: curSession, profile: curProfile } = this.getSessionAndWorkspace();
        const wireMsgs =
          payload &&
          typeof payload === "object" &&
          Array.isArray((payload as Record<string, unknown>).messages)
            ? ((payload as Record<string, unknown>).messages as unknown[])
            : [];
        const { messageCount, totalChars } = measureWireMessages(wireMsgs);
        const realInput =
          this.lastUsage.input + this.lastUsage.cacheRead + this.lastUsage.cacheWrite;
        const hitDenom = realInput;
        const estimatedTokens = Math.ceil(totalChars / 3.8);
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
          updatedAt: Date.now(),
        };
        this.latestTelemetry = snapshot;
        this.storage.saveTelemetry(this.sessionId, snapshot);
        this.emit({ type: "context.telemetry", sessionId: this.sessionId, telemetry: snapshot });

        const expectedTokens = Math.max(realInput + this.lastUsage.output, estimatedTokens);
        this.startWaitStatus(curProfile, expectedTokens);

        // Pin `current_date` to the session's start date on local OpenAI-compatible servers
        // so templates like Muse Glimmer's `strftime_now('%Y-%m-%d')` don't bust KV cache at midnight.
        return applySessionDatePin(payload, curProfile, curSession.createdAt);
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
