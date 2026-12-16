import { randomUUID } from "node:crypto";
import path from "node:path";
import { Agent, type AgentEvent, type AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ImageContent, Message } from "@earendil-works/pi-ai";
import {
  analyzeMessages,
  buildCachedCompactionRequest,
  buildTelemetrySnapshot,
  buildWarmCompactionInstruction,
  captureCompactionPrompt,
  countStubCategories,
  loadStubCache,
  pruneOldToolResults,
  saveStubCache,
  supportsWireCachedCompaction,
  type CachedCompactionPrompt,
} from "@pi-workbench/context-pruner";
import type {
  ChatContentBlock,
  ChatImageAttachment,
  ChatMessage,
  ContextEventRecord,
  ContextTelemetrySnapshot,
  DaemonEvent,
  PendingApproval,
  PreviewArtifactDTO,
  ProviderProfile,
  ReplayCheckOutcome,
  SessionRecord,
  VerificationRunState,
} from "@pi-workbench/shared";
import {
  auditExplicitFileContracts,
  registerReplayChecks,
  replayOutcomesToFindings,
  runReplayChecks,
  runVerificationPipeline,
} from "@pi-workbench/verification-engine";
import { VerifierRegistry } from "@pi-workbench/verifiers";
import type { McpManager } from "./mcp-manager.js";
import { buildPiModelBinding } from "./model-factory.js";
import { loadProjectInstructions } from "./project-instructions.js";
import { discoverSkills, formatSkillsPromptSection } from "./skills.js";
import type { WorkbenchStorage } from "./storage.js";
import { createWorkbenchTools, createWorkspaceExec } from "./tools.js";

const MUTATING_TOOLS = new Set(["write", "edit", "edit_lines", "bash"]);
const MAX_TRANSIENT_RETRIES = 3;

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

function buildSystemPrompt(workspaceDir: string, globalDataDir: string): {
  prompt: string;
  instructionSources: string[];
} {
  const base = [
    `You are an autonomous local engineering assistant operating in workspace: ${workspaceDir}.`,
    "Inspect files before editing, make focused verified changes, and use `edit` or `edit_lines` instead of rewriting large files.",
    "Use `todo_write` on multi-step tasks so progress survives long runs and compactions.",
    "Use `check_contract` to lock in file-backed quantitative invariants, unit-checked formulas, ID-set parity, or schema/field checks on saved .json/.csv/.xlsx outputs — registered checks replay automatically after later edits.",
    "To keep KV cache warm, older tool outputs and older `<thinking>` blocks are pruned in batches; whenever you finish researching or finalize a design/contract, record load-bearing specs, constraints, and cross-file decisions concisely in your visible message, `todo_write`, `facts.md`, or `check_contract` rather than leaving them solely inside `<thinking>`.",
    "Use `inspect_subagent` when you need to read/search multiple large files or logs without crowding your main KV-cached context.",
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

export function toAgentMessages(history: ChatMessage[], profile: ProviderProfile, api: string): AgentMessage[] {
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
  private readonly verifiers: VerifierRegistry;
  private readonly mcpManager: McpManager;
  private readonly emit: (event: DaemonEvent) => void;
  private readonly previewBaseUrl: () => string;

  private agent: Agent | null = null;
  private activeAbort: AbortController | null = null;
  private running = false;
  private requestNumber = 0;
  private totalCompactions = 0;
  private lastPendingPruneChars = 0;
  private lastUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  private cachedCompactionPrompt: CachedCompactionPrompt | undefined;
  private inFlightCompactionPrompt: CachedCompactionPrompt | undefined;
  private latestTelemetry: ContextTelemetrySnapshot | null = null;
  private readonly touchedFiles = new Set<string>();
  private readonly pathByCallId = new Map<string, string>();
  private readonly stubCache: Map<string, string>;
  private readonly pendingApprovals = new Map<
    string,
    { approval: PendingApproval; resolve: (approved: boolean) => void }
  >();

  constructor(params: {
    sessionId: string;
    storage: WorkbenchStorage;
    verifiers: VerifierRegistry;
    mcpManager: McpManager;
    emit: (event: DaemonEvent) => void;
    previewBaseUrl: () => string;
  }) {
    this.sessionId = params.sessionId;
    this.storage = params.storage;
    this.verifiers = params.verifiers;
    this.mcpManager = params.mcpManager;
    this.emit = params.emit;
    this.previewBaseUrl = params.previewBaseUrl;
    this.stubCache = loadStubCache(this.storage.sessionStubCachePath(this.sessionId));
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
    this.activeAbort?.abort();
    this.agent?.abort();
    for (const [id, item] of this.pendingApprovals.entries()) {
      this.pendingApprovals.delete(id);
      item.resolve(false);
    }
  }

  clearStubCache(): void {
    this.stubCache.clear();
    saveStubCache(this.storage.sessionStubCachePath(this.sessionId), this.stubCache);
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

  handleCheckContract(checksJson: string): string {
    const { workspaceDir } = this.getSessionAndWorkspace();
    const existing = this.storage.loadReplayChecks(this.sessionId);
    const { registry, outputText } = registerReplayChecks({
      workspaceDir,
      existing,
      rawJson: checksJson,
    });
    this.storage.saveReplayChecks(this.sessionId, registry);
    this.emit({ type: "replay.updated", sessionId: this.sessionId, checks: registry });
    return outputText;
  }

  replayAllChecks(): ReplayCheckOutcome[] {
    const { workspaceDir } = this.getSessionAndWorkspace();
    const existing = this.storage.loadReplayChecks(this.sessionId);
    if (existing.length === 0) return [];
    const updated = runReplayChecks(
      workspaceDir,
      existing.map((c) => c.spec),
    );
    this.storage.saveReplayChecks(this.sessionId, updated);
    this.emit({ type: "replay.updated", sessionId: this.sessionId, checks: updated });
    return updated;
  }

  removeReplayCheck(checkId: string): ReplayCheckOutcome[] {
    const next = this.storage
      .loadReplayChecks(this.sessionId)
      .filter((c) => c.id !== checkId);
    this.storage.saveReplayChecks(this.sessionId, next);
    this.emit({ type: "replay.updated", sessionId: this.sessionId, checks: next });
    return next;
  }

  clearReplayChecks(): ReplayCheckOutcome[] {
    this.storage.saveReplayChecks(this.sessionId, []);
    this.emit({ type: "replay.updated", sessionId: this.sessionId, checks: [] });
    return [];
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

  private recordContextEvent(
    kind: ContextEventRecord["kind"],
    summary: string,
    details: Record<string, unknown>,
  ) {
    const ev: ContextEventRecord = {
      id: randomUUID(),
      kind,
      timestamp: Date.now(),
      summary,
      details,
    };
    this.storage.appendContextEvent(this.sessionId, ev);
    this.emit({ type: "context.event", sessionId: this.sessionId, event: ev });
  }

  private attachPreviewUrls(previews: PreviewArtifactDTO[]): PreviewArtifactDTO[] {
    const base = this.previewBaseUrl();
    const stamp = Date.now();
    return previews.map((p) => ({
      ...p,
      url: `${base}/previews/${encodeURIComponent(this.sessionId)}/${encodeURIComponent(path.basename(p.path))}?t=${stamp}`,
    }));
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
    const session = this.storage.getSession(this.sessionId);
    const contractReplayEnabled = session?.verificationConfig.contractReplay !== false;
    const builtin = createWorkbenchTools({
      workspaceDir,
      onFileTouched: (rel) => this.touchedFiles.add(rel),
      onTodosUpdated: (todos) => {
        this.storage.saveTodos(this.sessionId, todos);
        this.emit({ type: "todos.updated", sessionId: this.sessionId, todos });
      },
      ...(contractReplayEnabled
        ? {
            checkContract: async (checksJson: string) => this.handleCheckContract(checksJson),
          }
        : {}),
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
      transformContext: async (messages) => {
        const curSession = this.storage.getSession(this.sessionId) ?? session;
        const cfg = curSession.contextConfig;
        if (!cfg.enabled) {
          this.lastPendingPruneChars = 0;
          return messages;
        }
        const res = pruneOldToolResults(messages, this.stubCache, {
          keepRecent: cfg.keepRecent,
          minChars: cfg.minChars,
          batchChars: cfg.batchChars,
          keepRecentImages: cfg.keepRecentImages,
          imageMaxAgeTools: cfg.imageMaxAgeTools,
          imageWeightChars: cfg.imageWeightChars,
          keepRecentThinking: cfg.keepRecentThinking,
          minThinkingChars: cfg.minThinkingChars,
          preserveVisionThinking: cfg.preserveVisionThinking ?? true,
          pathByCallId: this.pathByCallId,
          protectedPaths: cfg.protectedPaths,
        });
        this.lastPendingPruneChars = res.pendingChars;
        if (res.newlyStubbed > 0) {
          saveStubCache(this.storage.sessionStubCachePath(this.sessionId), this.stubCache);
          const parts = [`-${Math.round(res.savedChars / 1000)}K chars`];
          if (res.prunedThinking > 0) parts.push(`${res.prunedThinking} thinking`);
          if (res.agedImages > 0) parts.push(`${res.agedImages} image(s)`);
          this.recordContextEvent(
            "context_prune",
            `Pruned ${res.newlyStubbed} item(s) (${parts.join(", ")})`,
            {
              newlyStubbed: res.newlyStubbed,
              savedChars: res.savedChars,
              prunedThinking: res.prunedThinking,
              savedThinkingChars: res.savedThinkingChars,
              agedImages: res.agedImages,
              totalStubbed: res.totalStubbed,
            },
          );
        }
        return res.changed ? res.messages : messages;
      },
      onPayload: async (payload, payloadModel) => {
        const curSession = this.storage.getSession(this.sessionId) ?? session;
        this.requestNumber += 1;
        const wireMsgs =
          payload &&
          typeof payload === "object" &&
          Array.isArray((payload as Record<string, unknown>).messages)
            ? ((payload as Record<string, unknown>).messages as unknown[])
            : [];
        const analysis = analyzeMessages(wireMsgs);
        const stubCounts = countStubCategories(this.stubCache);

        if (supportsWireCachedCompaction(payloadModel)) {
          this.inFlightCompactionPrompt = captureCompactionPrompt(
            payloadModel,
            payload,
            agent.state.messages as Array<{ role: string; timestamp?: number; toolCallId?: string }>,
          );
        }

        const snapshot = buildTelemetrySnapshot({
          requestNumber: this.requestNumber,
          contextWindow: payloadModel.contextWindow,
          analysis,
          lastInputTokens: this.lastUsage.input,
          lastOutputTokens: this.lastUsage.output,
          lastCacheReadTokens: this.lastUsage.cacheRead,
          lastCacheWriteTokens: this.lastUsage.cacheWrite,
          pendingPruneChars: this.lastPendingPruneChars,
          batchChars: curSession.contextConfig.batchChars,
          totalStubbed: stubCounts.total,
          totalPrunedThinking: stubCounts.thinking,
          totalAgedImages: stubCounts.images,
          totalCompactions: this.totalCompactions,
        });
        this.latestTelemetry = snapshot;
        this.storage.saveTelemetry(this.sessionId, snapshot);
        this.emit({ type: "context.telemetry", sessionId: this.sessionId, telemetry: snapshot });
        return undefined;
      },
      beforeToolCall: async (ctx, sig) => {
        const curSession = this.storage.getSession(this.sessionId) ?? session;
        const toolName = ctx.toolCall.name;
        const args = (ctx.args as Record<string, unknown>) ?? {};
        if (toolName === "read" && typeof args.path === "string") {
          this.pathByCallId.set(ctx.toolCall.id, args.path);
        }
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

  async maybeCompactIfNeeded(signal: AbortSignal): Promise<boolean> {
    if (!this.agent) return false;
    const { session, profile } = this.getSessionAndWorkspace();
    const cfg = session.contextConfig;
    const currentTokens = this.latestTelemetry?.estimatedTokens ?? 0;
    const hardLimit = Math.max(
      4096,
      profile.contextWindow - Math.max(16_384, Math.min(32_768, profile.maxTokens)),
    );
    const triggerAt = Math.floor(hardLimit * (cfg.autoCompactRatio || 0.9));
    if (currentTokens < triggerAt) return false;
    return this.runCompaction(signal, "auto");
  }

  async runCompaction(signal: AbortSignal, reason: "auto" | "manual" = "manual"): Promise<boolean> {
    const { agent, session, profile } = this.ensureAgent();
    const { models, model } = buildPiModelBinding(profile);
    const cfg = session.contextConfig;
    const instruction = buildWarmCompactionInstruction(cfg.enableTextCheckpoint);
    const maxTokens = Math.min(cfg.warmCompactMaxTokens || 16_384, model.maxTokens);

    let summaryText = "";
    let usedWarm = false;

    try {
      if (cfg.warmCompact && this.cachedCompactionPrompt && supportsWireCachedCompaction(model)) {
        const cachedReq = buildCachedCompactionRequest(
          this.cachedCompactionPrompt,
          model,
          agent.state.messages as Array<{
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
          const res = await fetch(`${model.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(profile.apiKey ? { Authorization: `Bearer ${profile.apiKey}` } : {}),
            },
            body: JSON.stringify({ ...cachedReq.payload, stream: false }),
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

      if (!summaryText) {
        usedWarm = cfg.warmCompact;
        const pruned = pruneOldToolResults(agent.state.messages, this.stubCache, {
          keepRecent: cfg.keepRecent,
          minChars: cfg.minChars,
          batchChars: cfg.batchChars,
          keepRecentImages: cfg.keepRecentImages,
          imageMaxAgeTools: cfg.imageMaxAgeTools,
          imageWeightChars: cfg.imageWeightChars,
          keepRecentThinking: cfg.keepRecentThinking,
          minThinkingChars: cfg.minThinkingChars,
          preserveVisionThinking: cfg.preserveVisionThinking ?? true,
          pathByCallId: this.pathByCallId,
          protectedPaths: cfg.protectedPaths,
        }).messages as Message[];
        const stream = models.streamSimple(
          model,
          {
            messages: [
              ...pruned.filter((m) => m.role !== "system"),
              {
                role: "user",
                content: [{ type: "text", text: instruction }],
                timestamp: Date.now(),
              },
            ],
          },
          { signal, maxTokens, cacheRetention: "short", sessionId: this.sessionId },
        );
        const resp = await stream.result();
        summaryText = resp.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
      }
    } catch {
      return false;
    }

    if (!summaryText) return false;

    this.totalCompactions += 1;
    this.cachedCompactionPrompt = undefined;
    this.clearStubCache();

    const tail = agent.state.messages.slice(-2);
    const checkpointMsg: AgentMessage = {
      role: "user",
      timestamp: Date.now(),
      content: [
        {
          type: "text",
          text: `[Compaction Checkpoint #${this.totalCompactions}]\n\n${summaryText}`,
        },
      ],
    };
    agent.state.messages = [checkpointMsg, ...tail];

    const uiMsg: ChatMessage = {
      id: randomUUID(),
      role: "system",
      timestamp: Date.now(),
      harnessTag: "compaction",
      content: [
        {
          type: "text",
          text: `Compacted context (${usedWarm ? "warm" : "cold"}, ${reason}):\n\n${summaryText}`,
        },
      ],
    };
    this.storage.appendMessage(this.sessionId, uiMsg);
    this.emit({ type: "chat.message", sessionId: this.sessionId, message: uiMsg });
    this.recordContextEvent(
      usedWarm ? "warm_compact" : "cold_compact",
      `${usedWarm ? "Warm" : "Cold"} compaction #${this.totalCompactions} (${summaryText.length} chars summary)`,
      { reason, summaryChars: summaryText.length },
    );
    return true;
  }

  private async runSingleAgentTurn(params: {
    prompt: string;
    images?: Array<{ mimeType: string; data: string; url?: string }>;
    harnessTag?: ChatMessage["harnessTag"];
    signal: AbortSignal;
  }): Promise<{ finalMessage: string; producedTokens: boolean; aborted: boolean }> {
    const { agent } = this.ensureAgent();
    await this.maybeCompactIfNeeded(params.signal);

    const userBlocks: ChatContentBlock[] = [{ type: "text", text: params.prompt }];
    const imageInputs: ImageContent[] = [];
    for (const img of params.images ?? []) {
      if (img.data) {
        imageInputs.push({ type: "image", data: img.data, mimeType: img.mimeType });
        userBlocks.push({
          type: "image",
          mimeType: img.mimeType,
          ...(img.url ? { url: img.url } : { data: img.data }),
        });
      }
    }

    const userMsg: ChatMessage = {
      id: randomUUID(),
      role: "user",
      timestamp: Date.now(),
      ...(params.harnessTag ? { harnessTag: params.harnessTag } : {}),
      content: userBlocks,
    };
    this.storage.appendMessage(this.sessionId, userMsg);
    this.emit({ type: "chat.message", sessionId: this.sessionId, message: userMsg });

    let currentMsgId = randomUUID();
    let finalText = "";
    let producedTokens = false;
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
          queueDelta("text", currentMsgId, ae.delta);
        } else if (ae.type === "thinking_delta") {
          queueDelta("thinking", currentMsgId, ae.delta);
        }
      } else if (event.type === "message_end") {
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
            if (realInput + this.lastUsage.output > 0) producedTokens = true;
            if (this.latestTelemetry) {
              const hitDenom =
                this.lastUsage.input + this.lastUsage.cacheWrite + this.lastUsage.cacheRead;
              this.latestTelemetry = {
                ...this.latestTelemetry,
                lastInputTokens: realInput,
                lastOutputTokens: this.lastUsage.output,
                lastCacheReadTokens: this.lastUsage.cacheRead,
                lastCacheWriteTokens: this.lastUsage.cacheWrite,
                kvCacheHitRate:
                  hitDenom > 0
                    ? Math.round((this.lastUsage.cacheRead / hitDenom) * 1000) / 10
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
          const textOnly = blocks
            .filter((b) => b.type === "text" && b.text)
            .map((b) => b.text)
            .join("\n")
            .trim();
          if (textOnly && msg.stopReason !== "error" && msg.stopReason !== "aborted") {
            finalText = textOnly;
          }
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
      }
    });

    try {
      await agent.prompt(params.prompt, imageInputs.length > 0 ? imageInputs : undefined);
      await agent.waitForIdle();

      // Exponential backoff retry on transient 429 / 503 / rate-limit / interrupted stream errors
      for (let attempt = 0; attempt < MAX_TRANSIENT_RETRIES && lastErrorMessage && !params.signal.aborted; attempt += 1) {
        const delayMs = parseTransientRetryDelayMs(lastErrorMessage, attempt);
        if (delayMs === null) break;
        this.emit({
          type: "session.state",
          sessionId: this.sessionId,
          isRunning: true,
          statusText: `Transient provider error — retrying in ${Math.round(delayMs / 1000)}s (attempt ${attempt + 1}/${MAX_TRANSIENT_RETRIES})…`,
        });
        await sleepAbortable(delayMs, params.signal);
        if (params.signal.aborted) break;
        lastErrorMessage = "";
        await agent.prompt("The previous model response was interrupted by a transient provider error. Continue from where you left off.");
        await agent.waitForIdle();
      }
    } finally {
      flushDelta();
      unsubscribe();
    }

    return {
      finalMessage: finalText,
      producedTokens,
      aborted: params.signal.aborted,
    };
  }

  private async runReadOnlySemanticReview(params: {
    mode: "in_context" | "independent";
    systemPrompt: string;
    prompt: string;
    images?: PreviewArtifactDTO[];
    signal: AbortSignal;
  }): Promise<{ rawText: string; aborted?: boolean }> {
    const { session, workspaceDir, profile } = this.getSessionAndWorkspace();
    const { models, model } = buildPiModelBinding(profile);
    const readOnlyTools = createWorkbenchTools({ workspaceDir, readOnly: true });

    let seedMessages: AgentMessage[] = [];
    if (params.mode === "in_context" && this.agent) {
      const cfg = session.contextConfig;
      seedMessages = pruneOldToolResults(this.agent.state.messages, this.stubCache, {
        keepRecent: cfg.keepRecent,
        minChars: cfg.minChars,
        batchChars: cfg.batchChars,
        keepRecentImages: cfg.keepRecentImages,
        imageMaxAgeTools: cfg.imageMaxAgeTools,
        imageWeightChars: cfg.imageWeightChars,
        keepRecentThinking: cfg.keepRecentThinking,
        minThinkingChars: cfg.minThinkingChars,
        preserveVisionThinking: cfg.preserveVisionThinking ?? true,
        pathByCallId: this.pathByCallId,
        protectedPaths: cfg.protectedPaths,
      }).messages;
    }

    const reviewer = new Agent({
      sessionId: `${this.sessionId}-verify`,
      initialState: {
        systemPrompt: params.systemPrompt,
        model,
        thinkingLevel: session.thinkingLevel === "off" ? "off" : session.thinkingLevel,
        tools: readOnlyTools,
        messages: seedMessages,
      },
      streamFn: (m, ctx, opts) => models.streamSimple(m, ctx, opts),
    });

    let lastText = "";
    const onAbort = () => reviewer.abort();
    params.signal.addEventListener("abort", onAbort, { once: true });
    const unsub = reviewer.subscribe((ev) => {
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
      const imgs: ImageContent[] = (params.images ?? [])
        .filter((i) => i.kind === "image" && i.dataBase64)
        .map((i) => ({ type: "image", data: i.dataBase64!, mimeType: i.mimeType }));
      await reviewer.prompt(params.prompt, imgs.length > 0 ? imgs : undefined);
      await reviewer.waitForIdle();
    } finally {
      unsub();
      params.signal.removeEventListener("abort", onAbort);
    }

    return { rawText: lastText, aborted: params.signal.aborted };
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
      const turn1 = await this.runSingleAgentTurn({
        prompt,
        images: attachments?.map((a) => ({ mimeType: a.mimeType, data: a.data })),
        signal: ac.signal,
      });
      if (turn1.aborted || ac.signal.aborted) return;

      const latestSession = this.storage.getSession(this.sessionId) ?? session;
      const vcfg = latestSession.verificationConfig;
      const hasReplayChecks =
        vcfg.contractReplay !== false && this.storage.loadReplayChecks(this.sessionId).length > 0;
      if (vcfg.deterministicAudit || vcfg.semanticReview || hasReplayChecks) {
        await this.executeVerification(prompt, turn1.finalMessage, ac.signal);
      }
    } finally {
      this.running = false;
      this.activeAbort = null;
      this.emit({ type: "session.state", sessionId: this.sessionId, isRunning: false });
    }
  }

  async runManualVerification(): Promise<VerificationRunState> {
    if (this.running) {
      throw new Error("Session is already running.");
    }
    this.running = true;
    const ac = new AbortController();
    this.activeAbort = ac;
    this.emit({
      type: "session.state",
      sessionId: this.sessionId,
      isRunning: true,
      statusText: "Running verification…",
    });
    try {
      const history = this.storage.loadMessages(this.sessionId);
      const lastUser = [...history].reverse().find((m) => m.role === "user" && !m.harnessTag);
      const lastAssistant = [...history].reverse().find((m) => m.role === "assistant");
      const instruction =
        lastUser?.content.find((b) => b.type === "text")?.text ??
        "Verify current workspace deliverables.";
      const finalMessage =
        lastAssistant?.content
          .filter((b) => b.type === "text" && b.text)
          .map((b) => b.text)
          .join("\n") ?? "";
      return await this.executeVerification(instruction, finalMessage, ac.signal, true);
    } finally {
      this.running = false;
      this.activeAbort = null;
      this.emit({ type: "session.state", sessionId: this.sessionId, isRunning: false });
    }
  }

  private async executeVerification(
    instruction: string,
    initialFinalMessage: string,
    signal: AbortSignal,
    forceAudit = false,
  ): Promise<VerificationRunState> {
    const { session, workspaceDir } = this.getSessionAndWorkspace();
    const settings = this.storage.getSettings();
    const vcfg = {
      ...session.verificationConfig,
      ...(forceAudit ? { deterministicAudit: true } : {}),
    };
    const { plugin, detections } = await this.verifiers.resolvePlugin(workspaceDir, vcfg.pluginId);
    const pluginConfig: Record<string, unknown> =
      plugin.id === "swe"
        ? { ...(vcfg.swe ?? {}) }
        : plugin.id === "blender"
          ? {
              ...(settings.blenderPath ? { blenderPath: settings.blenderPath } : {}),
              ...(vcfg.blender ?? {}),
            }
          : { ...(vcfg.custom ?? {}) };

    const detectedEntry = detections.find((d) => d.pluginId === plugin.id);

    const res = await runVerificationPipeline({
      config: vcfg,
      plugin,
      workspaceDir,
      sessionDir: this.storage.sessionDir(this.sessionId),
      previewDir: this.storage.sessionPreviewDir(this.sessionId),
      instruction,
      initialFinalMessage,
      touchedFiles: Array.from(this.touchedFiles),
      todos: this.storage.loadTodos(this.sessionId),
      exec: createWorkspaceExec(workspaceDir),
      pluginConfig,
      signal,
      continueWorker: async ({ prompt, tag, images }) => {
        const imgsWithUrls = images
          ? this.attachPreviewUrls(images)
              .filter((i) => i.kind === "image" && i.dataBase64)
              .map((i) => ({ mimeType: i.mimeType, data: i.dataBase64!, url: i.url }))
          : undefined;
        return this.runSingleAgentTurn({
          prompt,
          images: imgsWithUrls,
          harnessTag: tag,
          signal,
        });
      },
      runSemanticReview: async ({ mode, systemPrompt, prompt, images }) => {
        return this.runReadOnlySemanticReview({ mode, systemPrompt, prompt, images, signal });
      },
      extraAudit:
        vcfg.contractReplay !== false &&
        (vcfg.deterministicAudit || this.storage.loadReplayChecks(this.sessionId).length > 0)
          ? async (ctx) => {
              const findings = auditExplicitFileContracts(ctx.workspaceDir, ctx.instruction);
              const existing = this.storage.loadReplayChecks(this.sessionId);
              if (existing.length > 0) {
                const replayed = runReplayChecks(
                  ctx.workspaceDir,
                  existing.map((c) => c.spec),
                );
                this.storage.saveReplayChecks(this.sessionId, replayed);
                this.emit({ type: "replay.updated", sessionId: this.sessionId, checks: replayed });
                findings.push(...replayOutcomesToFindings(replayed));
              }
              return findings;
            }
          : undefined,
      onStateChange: (state) => {
        const enriched: VerificationRunState = {
          ...state,
          detectedPluginId: detectedEntry?.detected ? detectedEntry.pluginId : null,
          detectedSummary: detectedEntry?.summary,
          previews: this.attachPreviewUrls(state.previews).map(
            ({ dataBase64: _b, ...rest }) => rest,
          ),
        };
        this.storage.saveVerificationState(this.sessionId, enriched);
        this.emit({ type: "verification.state", sessionId: this.sessionId, state: enriched });
      },
    });

    const finalEnriched: VerificationRunState = {
      ...res.state,
      detectedPluginId: detectedEntry?.detected ? detectedEntry.pluginId : null,
      detectedSummary: detectedEntry?.summary,
      previews: this.attachPreviewUrls(res.state.previews).map(
        ({ dataBase64: _b, ...rest }) => rest,
      ),
    };
    this.storage.saveVerificationState(this.sessionId, finalEnriched);
    this.emit({ type: "verification.state", sessionId: this.sessionId, state: finalEnriched });
    return finalEnriched;
  }
}
