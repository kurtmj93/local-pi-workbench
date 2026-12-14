import { create } from "zustand";
import type {
  AppSettings,
  ChangedFileItem,
  ChatImageAttachment,
  ChatMessage,
  ContextEventRecord,
  ContextPruningConfig,
  ContextTelemetrySnapshot,
  DaemonEvent,
  DiscoveredModel,
  McpServerStatus,
  PendingApproval,
  PermissionMode,
  ProviderProfile,
  ReplayCheckOutcome,
  SessionDetailPayload,
  SessionRecord,
  SessionSearchHit,
  SkillSummary,
  ThinkingLevel,
  TodoItem,
  VerificationConfig,
  VerificationRunState,
  VerifierDetectionInfo,
  WorkspaceRecord,
} from "@pi-workbench/shared";
import { daemonClient } from "../lib/daemon-client";

export type DockTab = "verification" | "previews" | "context" | "files";

export interface StreamingDraft {
  messageId: string;
  text: string;
  thinking: string;
}

/**
 * Isolated streaming store so 60fps reasoning/text deltas ONLY re-render
 * `StreamingBubble` and never trigger re-renders across App, Sidebar,
 * Composer, WorkbenchDock, or historical messages.
 */
export const useStreamingStore = create<{
  streaming: StreamingDraft | null;
  setStreaming: (next: StreamingDraft | null) => void;
}>((set) => ({
  streaming: null,
  setStreaming: (streaming) => set({ streaming }),
}));

export interface ActiveToolStatus {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  startedAt: number;
}

interface WorkbenchStore {
  connected: boolean;
  loading: boolean;
  error: string | null;

  settings: AppSettings | null;
  presets: Record<string, ContextPruningConfig>;
  plugins: Array<{ id: string; label: string; description: string }>;
  detectedBlenderPath: string | null;
  mcpStatuses: McpServerStatus[];
  projectInstructionSources: string[];
  skills: SkillSummary[];

  workspaces: WorkspaceRecord[];
  sessions: SessionRecord[];
  activeWorkspaceId: string | null;
  activeSessionId: string | null;
  searchResults: SessionSearchHit[];

  messages: ChatMessage[];
  activeTools: ActiveToolStatus[];
  statusText: string | null;
  isRunning: boolean;

  telemetry: ContextTelemetrySnapshot | null;
  contextEvents: ContextEventRecord[];
  verificationState: VerificationRunState | null;
  detections: VerifierDetectionInfo[];
  todos: TodoItem[];
  replayChecks: ReplayCheckOutcome[];
  pendingApprovals: PendingApproval[];
  changedFiles: ChangedFileItem[];

  dockOpen: boolean;
  dockTab: DockTab;
  settingsOpen: boolean;

  init: () => Promise<void>;
  selectWorkspace: (workspaceId: string) => Promise<void>;
  addWorkspace: (dirPath: string, name?: string) => Promise<void>;
  removeWorkspace: (workspaceId: string) => Promise<void>;
  createSession: (workspaceId?: string, opts?: { useWorktree?: boolean }) => Promise<void>;
  forkSession: (sessionId?: string, upToMessageId?: string) => Promise<void>;
  searchSessions: (query: string) => Promise<void>;
  selectSession: (sessionId: string) => Promise<void>;
  deleteSession: (sessionId: string) => Promise<void>;
  updateSession: (patch: {
    profileId?: string;
    thinkingLevel?: ThinkingLevel;
    permissionMode?: PermissionMode;
    contextConfig?: Partial<ContextPruningConfig>;
    verificationConfig?: Partial<VerificationConfig>;
  }) => Promise<void>;
  saveSettings: (settings: AppSettings) => Promise<void>;
  discoverModels: (
    profile: Pick<ProviderProfile, "kind" | "baseUrl" | "apiKey">,
  ) => Promise<DiscoveredModel[]>;
  reloadMcp: () => Promise<void>;
  sendPrompt: (text: string, images?: ChatImageAttachment[]) => Promise<void>;
  abortTurn: () => Promise<void>;
  compactNow: () => Promise<void>;
  clearStubCache: () => Promise<void>;
  runVerificationNow: () => Promise<void>;
  runReplayChecksNow: () => Promise<void>;
  removeReplayCheck: (checkId: string) => Promise<void>;
  clearReplayChecks: () => Promise<void>;
  respondApproval: (approvalId: string, approved: boolean) => Promise<void>;
  refreshChangedFiles: () => Promise<void>;
  setDockOpen: (open: boolean) => void;
  setDockTab: (tab: DockTab) => void;
  setSettingsOpen: (open: boolean) => void;
  handleDaemonEvent: (ev: DaemonEvent) => void;
}

let eventsBound = false;

// Frame-coalesced streaming delta buffer so fast local models (100+ tok/s)
// never trigger more than 1 React state update per animation frame.
let pendingDeltaRaf: number | null = null;
let pendingDeltaSessionId: string | null = null;
let pendingDeltaMsgId: string | null = null;
let pendingTextDelta = "";
let pendingThinkingDelta = "";

function clearPendingDeltas() {
  if (pendingDeltaRaf !== null) {
    cancelAnimationFrame(pendingDeltaRaf);
    pendingDeltaRaf = null;
  }
  pendingDeltaSessionId = null;
  pendingDeltaMsgId = null;
  pendingTextDelta = "";
  pendingThinkingDelta = "";
}

export const useWorkbenchStore = create<WorkbenchStore>((set, get) => ({
  connected: false,
  loading: true,
  error: null,

  settings: null,
  presets: {},
  plugins: [],
  detectedBlenderPath: null,
  mcpStatuses: [],
  projectInstructionSources: [],
  skills: [],

  workspaces: [],
  sessions: [],
  activeWorkspaceId: null,
  activeSessionId: null,
  searchResults: [],

  messages: [],
  activeTools: [],
  statusText: null,
  isRunning: false,

  telemetry: null,
  contextEvents: [],
  verificationState: null,
  detections: [],
  todos: [],
  replayChecks: [],
  pendingApprovals: [],
  changedFiles: [],

  dockOpen: true,
  dockTab: "verification",
  settingsOpen: false,

  async init() {
    if (!eventsBound) {
      eventsBound = true;
      daemonClient.onStatus((connected) => set({ connected }));
      daemonClient.onEvent((ev) => get().handleDaemonEvent(ev));
    }
    set({ loading: true, error: null });
    try {
      await daemonClient.connect();
      const boot = await daemonClient.call<{
        settings: AppSettings;
        workspaces: WorkspaceRecord[];
        sessions: SessionRecord[];
        presets: Record<string, ContextPruningConfig>;
        detectedBlenderPath: string | null;
        mcpStatuses: McpServerStatus[];
        plugins: Array<{ id: string; label: string; description: string }>;
      }>("app.bootstrap");

      const firstWs = boot.workspaces[0] ?? null;
      const firstSess = firstWs
        ? boot.sessions.find((s) => s.workspaceId === firstWs.id) ?? boot.sessions[0] ?? null
        : boot.sessions[0] ?? null;

      set({
        connected: true,
        loading: false,
        settings: boot.settings,
        workspaces: boot.workspaces,
        sessions: boot.sessions,
        presets: boot.presets,
        detectedBlenderPath: boot.detectedBlenderPath,
        mcpStatuses: boot.mcpStatuses ?? [],
        plugins: boot.plugins,
        activeWorkspaceId: firstWs?.id ?? null,
      });

      if (firstSess) {
        await get().selectSession(firstSess.id);
      }
    } catch (err) {
      set({
        loading: false,
        connected: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },

  async selectWorkspace(workspaceId) {
    set({ activeWorkspaceId: workspaceId });
    const existing = get().sessions.find((s) => s.workspaceId === workspaceId);
    if (existing) {
      await get().selectSession(existing.id);
    } else {
      await get().createSession(workspaceId);
    }
    void get().refreshChangedFiles();
  },

  async addWorkspace(dirPath, name) {
    const res = await daemonClient.call<{
      workspace: WorkspaceRecord;
      detections: VerifierDetectionInfo[];
      mcpStatuses?: McpServerStatus[];
    }>("workspaces.add", { path: dirPath, name });
    const workspaces = [
      res.workspace,
      ...get().workspaces.filter((w) => w.id !== res.workspace.id),
    ];
    set({
      workspaces,
      activeWorkspaceId: res.workspace.id,
      detections: res.detections,
      ...(res.mcpStatuses ? { mcpStatuses: res.mcpStatuses } : {}),
    });
    const existing = get().sessions.find((s) => s.workspaceId === res.workspace.id);
    if (existing) {
      await get().selectSession(existing.id);
    } else {
      await get().createSession(res.workspace.id);
    }
  },

  async removeWorkspace(workspaceId) {
    await daemonClient.call("workspaces.remove", { workspaceId });
    const workspaces = get().workspaces.filter((w) => w.id !== workspaceId);
    set({ workspaces });
    if (get().activeWorkspaceId === workspaceId) {
      const next = workspaces[0];
      if (next) await get().selectWorkspace(next.id);
      else set({ activeWorkspaceId: null, activeSessionId: null, messages: [] });
    }
  },

  async createSession(workspaceId, opts) {
    const wsId = workspaceId ?? get().activeWorkspaceId;
    if (!wsId) return;
    set({ error: null });
    try {
      const res = await daemonClient.call<{ session: SessionRecord }>("sessions.create", {
        workspaceId: wsId,
        ...(opts?.useWorktree ? { useWorktree: true } : {}),
      });
      set({ sessions: [res.session, ...get().sessions] });
      await get().selectSession(res.session.id);
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  async forkSession(sessionId, upToMessageId) {
    const srcId = sessionId ?? get().activeSessionId;
    if (!srcId) return;
    const res = await daemonClient.call<{ session: SessionRecord }>("sessions.fork", {
      sessionId: srcId,
      ...(upToMessageId ? { upToMessageId } : {}),
    });
    set({ sessions: [res.session, ...get().sessions] });
    await get().selectSession(res.session.id);
  },

  async searchSessions(query) {
    if (!query.trim()) {
      set({ searchResults: [] });
      return;
    }
    const res = await daemonClient.call<{ hits: SessionSearchHit[] }>("sessions.search", {
      query,
    });
    set({ searchResults: res.hits });
  },

  async selectSession(sessionId) {
    clearPendingDeltas();
    useStreamingStore.getState().setStreaming(null);
    const detail = await daemonClient.call<SessionDetailPayload>("sessions.get", { sessionId });
    set({
      activeSessionId: detail.session.id,
      activeWorkspaceId: detail.session.workspaceId,
      messages: detail.messages,
      activeTools: [],
      isRunning: Boolean(detail.session.isRunning),
      telemetry: detail.telemetry,
      contextEvents: detail.contextEvents,
      verificationState: detail.verificationState,
      detections: detail.detections,
      todos: detail.todos,
      replayChecks: detail.replayChecks ?? [],
      pendingApprovals: detail.pendingApprovals,
      projectInstructionSources: detail.projectInstructionSources ?? [],
      skills: detail.skills ?? [],
      mcpStatuses: detail.mcpStatuses ?? get().mcpStatuses,
      sessions: get().sessions.map((s) => (s.id === detail.session.id ? detail.session : s)),
    });
    void get().refreshChangedFiles();
  },

  async deleteSession(sessionId) {
    await daemonClient.call("sessions.delete", { sessionId });
    const sessions = get().sessions.filter((s) => s.id !== sessionId);
    set({ sessions });
    if (get().activeSessionId === sessionId) {
      const next = sessions.find((s) => s.workspaceId === get().activeWorkspaceId) ?? sessions[0];
      if (next) await get().selectSession(next.id);
      else
        set({
          activeSessionId: null,
          messages: [],
          telemetry: null,
          verificationState: null,
          replayChecks: [],
        });
    }
  },

  async updateSession(patch) {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    const current = get().sessions.find((s) => s.id === sessionId);
    if (!current) return;
    const mergedParams: Record<string, unknown> = { sessionId, ...patch };
    if (patch.contextConfig) {
      const nextPreset = patch.contextConfig.preset;
      if (
        nextPreset &&
        nextPreset !== "custom" &&
        nextPreset !== current.contextConfig.preset
      ) {
        const presetDefaults = get().presets[nextPreset];
        mergedParams.contextConfig = presetDefaults
          ? { ...presetDefaults, preset: nextPreset }
          : { preset: nextPreset };
      } else {
        mergedParams.contextConfig = { ...current.contextConfig, ...patch.contextConfig };
      }
    }
    if (patch.verificationConfig) {
      mergedParams.verificationConfig = {
        ...current.verificationConfig,
        ...patch.verificationConfig,
      };
    }
    const res = await daemonClient.call<{ session: SessionRecord }>("sessions.update", mergedParams);
    set({
      sessions: get().sessions.map((s) => (s.id === res.session.id ? res.session : s)),
    });
  },

  async saveSettings(settings) {
    const res = await daemonClient.call<{
      settings: AppSettings;
      mcpStatuses?: McpServerStatus[];
      sessions?: SessionRecord[];
    }>("settings.save", {
      settings,
      workspaceId: get().activeWorkspaceId ?? undefined,
    });
    set({
      settings: res.settings,
      ...(res.mcpStatuses ? { mcpStatuses: res.mcpStatuses } : {}),
      ...(res.sessions ? { sessions: res.sessions } : {}),
    });
  },

  async discoverModels(profile) {
    const res = await daemonClient.call<{ models: DiscoveredModel[] }>("models.discover", {
      profile,
    });
    return res.models;
  },

  async reloadMcp() {
    const res = await daemonClient.call<{ mcpStatuses: McpServerStatus[] }>("mcp.reload", {
      workspaceId: get().activeWorkspaceId ?? undefined,
    });
    set({ mcpStatuses: res.mcpStatuses });
  },

  async sendPrompt(text, images) {
    const sessionId = get().activeSessionId;
    if (!sessionId || (!text.trim() && (!images || images.length === 0))) return;
    set({ error: null });
    await daemonClient.call("chat.send", {
      sessionId,
      text,
      ...(images && images.length > 0 ? { images } : {}),
    });
  },

  async abortTurn() {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    await daemonClient.call("chat.abort", { sessionId });
  },

  async compactNow() {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    await daemonClient.call("context.compactNow", { sessionId });
  },

  async clearStubCache() {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    await daemonClient.call("context.clearStubCache", { sessionId });
  },

  async runVerificationNow() {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    set({ dockOpen: true, dockTab: "verification" });
    await daemonClient.call("verification.runNow", { sessionId });
  },

  async runReplayChecksNow() {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    const res = await daemonClient.call<{ checks: ReplayCheckOutcome[] }>("replay.run", {
      sessionId,
    });
    set({ replayChecks: res.checks });
  },

  async removeReplayCheck(checkId) {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    const res = await daemonClient.call<{ checks: ReplayCheckOutcome[] }>("replay.remove", {
      sessionId,
      checkId,
    });
    set({ replayChecks: res.checks });
  },

  async clearReplayChecks() {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    const res = await daemonClient.call<{ checks: ReplayCheckOutcome[] }>("replay.clear", {
      sessionId,
    });
    set({ replayChecks: res.checks });
  },

  async respondApproval(approvalId, approved) {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    await daemonClient.call("permission.respond", { sessionId, approvalId, approved });
  },

  async refreshChangedFiles() {
    const workspaceId = get().activeWorkspaceId;
    if (!workspaceId) return;
    try {
      const res = await daemonClient.call<{ files: ChangedFileItem[] }>(
        "workspaces.changedFiles",
        { workspaceId, sessionId: get().activeSessionId ?? undefined },
      );
      set({ changedFiles: res.files });
    } catch {
      // Ignore if not a git repo
    }
  },

  setDockOpen: (dockOpen) => set({ dockOpen }),
  setDockTab: (dockTab) => set({ dockTab, dockOpen: true }),
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),

  handleDaemonEvent(ev) {
    const activeId = get().activeSessionId;

    if (ev.type === "session.state") {
      set({
        sessions: get().sessions.map((s) =>
          s.id === ev.sessionId ? { ...s, isRunning: ev.isRunning } : s,
        ),
      });
      if (ev.sessionId === activeId) {
        if (!ev.isRunning) {
          clearPendingDeltas();
          useStreamingStore.getState().setStreaming(null);
        }
        set({
          isRunning: ev.isRunning,
          statusText: ev.statusText ?? null,
          ...(ev.isRunning ? {} : { activeTools: [] }),
        });
        if (!ev.isRunning) void get().refreshChangedFiles();
      }
      return;
    }

    if (ev.type === "permission.request") {
      if (ev.approval.sessionId === activeId) {
        set({ pendingApprovals: [...get().pendingApprovals, ev.approval] });
      }
      return;
    }

    if (ev.type === "permission.resolved") {
      set({
        pendingApprovals: get().pendingApprovals.filter((a) => a.id !== ev.approvalId),
      });
      return;
    }

    if (ev.sessionId !== activeId) return;

    switch (ev.type) {
      case "chat.delta": {
        if (pendingDeltaMsgId && pendingDeltaMsgId !== ev.messageId) {
          // Flush previous message's buffered deltas before starting a new messageId
          const prevId = pendingDeltaMsgId;
          const prevText = pendingTextDelta;
          const prevThink = pendingThinkingDelta;
          clearPendingDeltas();
          const cur = useStreamingStore.getState().streaming;
          useStreamingStore.getState().setStreaming(
            !cur || cur.messageId !== prevId
              ? { messageId: prevId, text: prevText, thinking: prevThink }
              : {
                  ...cur,
                  text: cur.text + prevText,
                  thinking: cur.thinking + prevThink,
                },
          );
        }
        pendingDeltaSessionId = ev.sessionId;
        pendingDeltaMsgId = ev.messageId;
        if (ev.deltaKind === "text") pendingTextDelta += ev.delta;
        else pendingThinkingDelta += ev.delta;

        if (pendingDeltaRaf === null) {
          pendingDeltaRaf = requestAnimationFrame(() => {
            pendingDeltaRaf = null;
            if (pendingDeltaSessionId !== get().activeSessionId || !pendingDeltaMsgId) {
              clearPendingDeltas();
              return;
            }
            const msgId = pendingDeltaMsgId;
            const addText = pendingTextDelta;
            const addThink = pendingThinkingDelta;
            pendingTextDelta = "";
            pendingThinkingDelta = "";
            if (!addText && !addThink) return;
            const cur = useStreamingStore.getState().streaming;
            if (!cur || cur.messageId !== msgId) {
              useStreamingStore.getState().setStreaming({
                messageId: msgId,
                text: addText,
                thinking: addThink,
              });
            } else {
              useStreamingStore.getState().setStreaming({
                ...cur,
                text: addText ? cur.text + addText : cur.text,
                thinking: addThink ? cur.thinking + addThink : cur.thinking,
              });
            }
          });
        }
        break;
      }
      case "chat.message": {
        const curStream = useStreamingStore.getState().streaming;
        if (
          pendingDeltaMsgId === ev.message.id ||
          curStream?.messageId === ev.message.id ||
          ev.message.role === "assistant"
        ) {
          clearPendingDeltas();
          useStreamingStore.getState().setStreaming(null);
        }
        const msgs = get().messages;
        const already = msgs.some((m) => m.id === ev.message.id);
        set({
          messages: already ? msgs : [...msgs, ev.message],
        });
        break;
      }
      case "chat.tool_start": {
        set({
          activeTools: [
            ...get().activeTools,
            {
              toolCallId: ev.toolCallId,
              toolName: ev.toolName,
              args: ev.args,
              startedAt: Date.now(),
            },
          ],
        });
        break;
      }
      case "chat.tool_end": {
        set({
          activeTools: get().activeTools.filter((t) => t.toolCallId !== ev.toolCallId),
        });
        break;
      }
      case "context.telemetry": {
        set({ telemetry: ev.telemetry });
        break;
      }
      case "context.event": {
        set({ contextEvents: [...get().contextEvents, ev.event].slice(-100) });
        break;
      }
      case "verification.state": {
        const hadPreviews = (get().verificationState?.previews.length ?? 0) > 0;
        const hasNewPreviews = ev.state.previews.length > 0;
        set({
          verificationState: ev.state,
          ...(!hadPreviews && hasNewPreviews ? { dockOpen: true, dockTab: "previews" } : {}),
        });
        break;
      }
      case "todos.updated": {
        set({ todos: ev.todos });
        break;
      }
      case "replay.updated": {
        set({ replayChecks: ev.checks });
        break;
      }
    }
  },
}));
