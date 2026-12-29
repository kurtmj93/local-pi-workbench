import { create } from "zustand";
import type {
  AppSettings,
  ChangedFileItem,
  ChatImageAttachment,
  ChatMessage,
  ContextTelemetrySnapshot,
  DaemonEvent,
  DiscoveredModel,
  McpServerStatus,
  PendingApproval,
  PermissionMode,
  ProviderProfile,
  SessionDetailPayload,
  SessionRecord,
  SessionSearchHit,
  SkillSummary,
  ThinkingLevel,
  TodoItem,
  ToolProgressSnapshot,
  WorkspaceMediaItem,
  WorkspaceRecord,
} from "@pi-workbench/shared";
import { daemonClient } from "../lib/daemon-client";

export type DockTab = "previews" | "files";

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
  progress?: ToolProgressSnapshot;
}

interface WorkbenchStore {
  connected: boolean;
  loading: boolean;
  error: string | null;

  settings: AppSettings | null;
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
  todos: TodoItem[];
  pendingApprovals: PendingApproval[];
  changedFiles: ChangedFileItem[];
  mediaFiles: WorkspaceMediaItem[];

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
  }) => Promise<void>;
  saveSettings: (settings: AppSettings) => Promise<void>;
  discoverModels: (
    profile: Pick<ProviderProfile, "kind" | "baseUrl" | "apiKey">,
  ) => Promise<DiscoveredModel[]>;
  reloadMcp: () => Promise<void>;
  sendPrompt: (text: string, images?: ChatImageAttachment[]) => Promise<void>;
  abortTurn: () => Promise<void>;
  compactNow: () => Promise<void>;
  respondApproval: (approvalId: string, approved: boolean) => Promise<void>;
  refreshChangedFiles: () => Promise<void>;
  refreshMedia: () => Promise<void>;
  setDockOpen: (open: boolean) => void;
  setDockTab: (tab: DockTab) => void;
  setSettingsOpen: (open: boolean) => void;
  handleDaemonEvent: (ev: DaemonEvent) => void;
}

let eventsBound = false;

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
  todos: [],
  pendingApprovals: [],
  changedFiles: [],
  mediaFiles: [],

  dockOpen: true,
  dockTab: "previews",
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
        mcpStatuses: McpServerStatus[];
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
        mcpStatuses: boot.mcpStatuses ?? [],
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
    void get().refreshMedia();
  },

  async addWorkspace(dirPath, name) {
    const res = await daemonClient.call<{
      workspace: WorkspaceRecord;
      mcpStatuses?: McpServerStatus[];
    }>("workspaces.add", { path: dirPath, name });
    const workspaces = [
      res.workspace,
      ...get().workspaces.filter((w) => w.id !== res.workspace.id),
    ];
    set({
      workspaces,
      activeWorkspaceId: res.workspace.id,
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
      else
        set({
          activeWorkspaceId: null,
          activeSessionId: null,
          messages: [],
          mediaFiles: [],
          changedFiles: [],
        });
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
      todos: detail.todos,
      pendingApprovals: detail.pendingApprovals,
      projectInstructionSources: detail.projectInstructionSources ?? [],
      skills: detail.skills ?? [],
      mcpStatuses: detail.mcpStatuses ?? get().mcpStatuses,
      sessions: get().sessions.map((s) => (s.id === detail.session.id ? detail.session : s)),
    });
    void get().refreshChangedFiles();
    void get().refreshMedia();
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
        });
    }
  },

  async updateSession(patch) {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    const res = await daemonClient.call<{ session: SessionRecord }>("sessions.update", {
      sessionId,
      ...patch,
    });
    set({
      sessions: get().sessions.map((s) => (s.id === res.session.id ? res.session : s)),
    });
  },

  async saveSettings(settings) {
    const res = await daemonClient.call<{
      settings: AppSettings;
      mcpStatuses?: McpServerStatus[];
    }>("settings.save", {
      settings,
      workspaceId: get().activeWorkspaceId ?? undefined,
    });
    set({
      settings: res.settings,
      ...(res.mcpStatuses ? { mcpStatuses: res.mcpStatuses } : {}),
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
    set({ error: null });
    try {
      await daemonClient.call("context.compactNow", { sessionId });
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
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

  async refreshMedia() {
    const workspaceId = get().activeWorkspaceId;
    if (!workspaceId) return;
    try {
      const res = await daemonClient.call<{ media: WorkspaceMediaItem[] }>(
        "workspaces.media",
        { workspaceId, sessionId: get().activeSessionId ?? undefined },
      );
      set({ mediaFiles: res.media });
    } catch {
      // Ignore scan failures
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
        if (!ev.isRunning) {
          void get().refreshChangedFiles();
          void get().refreshMedia();
        }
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
        const existing = get().activeTools.find((t) => t.toolCallId === ev.toolCallId);
        if (existing) {
          set({
            activeTools: get().activeTools.map((t) =>
              t.toolCallId === ev.toolCallId
                ? { ...t, toolName: ev.toolName, args: ev.args }
                : t,
            ),
          });
        } else {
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
        }
        break;
      }
      case "chat.tool_progress": {
        const cur = get().activeTools;
        const found = cur.some((t) => t.toolCallId === ev.toolCallId);
        set({
          activeTools: found
            ? cur.map((t) =>
                t.toolCallId === ev.toolCallId ? { ...t, progress: ev.progress } : t,
              )
            : [
                ...cur,
                {
                  toolCallId: ev.toolCallId,
                  toolName: ev.toolName,
                  args: {},
                  startedAt: ev.progress.startedAt,
                  progress: ev.progress,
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
      case "todos.updated": {
        set({ todos: ev.todos });
        break;
      }
    }
  },
}));
