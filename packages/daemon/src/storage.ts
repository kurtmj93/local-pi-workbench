import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  CONTEXT_PRESETS,
  defaultPresetForModel,
  resolvePruningConfig,
} from "@pi-workbench/context-pruner";
import type {
  AppSettings,
  ChatMessage,
  ContextEventRecord,
  ContextTelemetrySnapshot,
  ProviderProfile,
  ReplayCheckOutcome,
  SessionRecord,
  SessionSearchHit,
  TodoItem,
  VerificationConfig,
  VerificationRunState,
  WorkspaceRecord,
} from "@pi-workbench/shared";
import { createInitialVerificationState } from "@pi-workbench/verification-engine";
import { detectBlenderExecutable } from "@pi-workbench/verifiers";

export function defaultVerificationConfig(): VerificationConfig {
  return {
    deterministicAudit: false,
    pluginId: "auto",
    autoRepair: true,
    maxRepairRounds: 3,
    snapshotRollback: true,
    contractReplay: true,
    semanticReview: false,
    semanticReviewMode: "in_context",
    swe: {},
    blender: {
      renderPreviews: true,
      exportGlb: true,
      groundTolerance: 0.01,
      clashTolerance: 0.002,
      renderEngine: "BLENDER_WORKBENCH",
      resolution: 768,
    },
    custom: {
      checks: [],
    },
  };
}

export function defaultProfiles(): ProviderProfile[] {
  return [
    {
      id: "local-llamacpp",
      name: "Local llama.cpp (128K)",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:8080/v1",
      apiKey: "local",
      modelId: "local-model",
      contextWindow: 131_072,
      maxTokens: 16_384,
      supportsImages: true,
      supportsReasoning: true,
      defaultThinking: "medium",
      defaultContextPreset: "local-tight",
    },
    {
      id: "local-vllm",
      name: "Local vLLM / SGLang (160K)",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:8000/v1",
      apiKey: "local",
      modelId: "qwen3-coder",
      contextWindow: 163_840,
      maxTokens: 16_384,
      supportsImages: true,
      supportsReasoning: true,
      defaultThinking: "medium",
      defaultContextPreset: "local-large",
    },
    {
      id: "anthropic-claude",
      name: "Anthropic Claude",
      kind: "anthropic",
      baseUrl: "https://api.anthropic.com",
      apiKey: process.env.ANTHROPIC_API_KEY ?? "",
      modelId: "claude-sonnet-4-20250514",
      contextWindow: 200_000,
      maxTokens: 32_000,
      supportsImages: true,
      supportsReasoning: true,
      defaultThinking: "high",
      defaultContextPreset: "cloud",
    },
    {
      id: "openai-gpt",
      name: "OpenAI",
      kind: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: process.env.OPENAI_API_KEY ?? "",
      modelId: "gpt-4.1",
      contextWindow: 200_000,
      maxTokens: 32_768,
      supportsImages: true,
      supportsReasoning: true,
      defaultThinking: "medium",
      defaultContextPreset: "cloud",
    },
    {
      id: "google-gemini",
      name: "Google Gemini",
      kind: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: process.env.GEMINI_API_KEY ?? "",
      modelId: "gemini-2.5-pro",
      contextWindow: 1_000_000,
      maxTokens: 65_536,
      supportsImages: true,
      supportsReasoning: true,
      defaultThinking: "high",
      defaultContextPreset: "cloud",
    },
  ];
}

function readJson<T>(filePath: string, fallback: T): T {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8");
}

export class WorkbenchStorage {
  readonly dataDir: string;
  private readonly settingsPath: string;
  private readonly workspacesPath: string;
  private readonly sessionsRoot: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.settingsPath = path.join(dataDir, "settings.json");
    this.workspacesPath = path.join(dataDir, "workspaces.json");
    this.sessionsRoot = path.join(dataDir, "sessions");
    mkdirSync(this.sessionsRoot, { recursive: true });
  }

  getSettings(): AppSettings {
    const profiles = defaultProfiles();
    const fallback: AppSettings = {
      profiles,
      activeProfileId: profiles[0].id,
      blenderPath: detectBlenderExecutable() ?? "",
      defaultPermissionMode: "auto-approve",
      mcpServers: [],
    };
    const loaded = readJson<Partial<AppSettings>>(this.settingsPath, fallback);
    return {
      profiles: Array.isArray(loaded.profiles) && loaded.profiles.length > 0 ? loaded.profiles : profiles,
      activeProfileId: loaded.activeProfileId ?? profiles[0].id,
      blenderPath: loaded.blenderPath ?? fallback.blenderPath,
      defaultPermissionMode: loaded.defaultPermissionMode ?? "auto-approve",
      mcpServers: Array.isArray(loaded.mcpServers) ? loaded.mcpServers : [],
    };
  }

  saveSettings(settings: AppSettings): AppSettings {
    writeJson(this.settingsPath, settings);
    return settings;
  }

  listWorkspaces(): WorkspaceRecord[] {
    return readJson<WorkspaceRecord[]>(this.workspacesPath, []).sort(
      (a, b) => b.lastOpenedAt - a.lastOpenedAt,
    );
  }

  getWorkspace(id: string): WorkspaceRecord | undefined {
    return this.listWorkspaces().find((w) => w.id === id);
  }

  addWorkspace(dirPath: string, name?: string): WorkspaceRecord {
    const resolved = path.resolve(dirPath);
    const list = this.listWorkspaces();
    const existing = list.find((w) => w.path.toLowerCase() === resolved.toLowerCase());
    if (existing) {
      existing.lastOpenedAt = Date.now();
      writeJson(this.workspacesPath, list);
      return existing;
    }
    const now = Date.now();
    const rec: WorkspaceRecord = {
      id: randomUUID(),
      name: name?.trim() || path.basename(resolved) || resolved,
      path: resolved,
      createdAt: now,
      lastOpenedAt: now,
    };
    list.unshift(rec);
    writeJson(this.workspacesPath, list);
    return rec;
  }

  removeWorkspace(id: string): void {
    const list = this.listWorkspaces().filter((w) => w.id !== id);
    writeJson(this.workspacesPath, list);
  }

  sessionDir(sessionId: string): string {
    const dir = path.join(this.sessionsRoot, sessionId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  sessionPreviewDir(sessionId: string): string {
    const dir = path.join(this.sessionDir(sessionId), "previews");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  sessionStubCachePath(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), "stub-cache.json");
  }

  listSessions(workspaceId?: string): SessionRecord[] {
    const indexPath = path.join(this.sessionsRoot, "index.json");
    const all = readJson<SessionRecord[]>(indexPath, []);
    const filtered = workspaceId ? all.filter((s) => s.workspaceId === workspaceId) : all;
    return filtered.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getSession(sessionId: string): SessionRecord | undefined {
    return this.listSessions().find((s) => s.id === sessionId);
  }

  createSession(
    workspaceId: string,
    opts?: {
      id?: string;
      title?: string;
      profileId?: string;
      worktreePath?: string;
      worktreeBranch?: string;
      forkedFromSessionId?: string;
    },
  ): SessionRecord {
    const settings = this.getSettings();
    const profile =
      settings.profiles.find((p) => p.id === (opts?.profileId ?? settings.activeProfileId)) ??
      settings.profiles[0];
    const preset = profile.defaultContextPreset ?? defaultPresetForModel(profile.kind, profile.contextWindow);
    const contextConfig = resolvePruningConfig({
      ...CONTEXT_PRESETS[preset === "custom" ? "local-tight" : preset],
      preset,
    });
    const workspace = this.getWorkspace(workspaceId);
    const verificationConfig: VerificationConfig = {
      ...defaultVerificationConfig(),
      ...(workspace?.defaultVerification ?? {}),
      blender: {
        ...defaultVerificationConfig().blender,
        ...(settings.blenderPath ? { blenderPath: settings.blenderPath } : {}),
        ...(workspace?.defaultVerification?.blender ?? {}),
      },
    };
    const now = Date.now();
    const session: SessionRecord = {
      id: opts?.id ?? randomUUID(),
      workspaceId,
      title: opts?.title?.trim() || "New Session",
      profileId: profile.id,
      thinkingLevel: profile.defaultThinking,
      permissionMode: settings.defaultPermissionMode,
      contextConfig,
      verificationConfig,
      ...(opts?.worktreePath ? { worktreePath: opts.worktreePath } : {}),
      ...(opts?.worktreeBranch ? { worktreeBranch: opts.worktreeBranch } : {}),
      ...(opts?.forkedFromSessionId ? { forkedFromSessionId: opts.forkedFromSessionId } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.saveSession(session);
    this.sessionDir(session.id);
    return session;
  }

  forkSession(
    sourceSessionId: string,
    opts?: { upToMessageId?: string; title?: string },
  ): SessionRecord {
    const source = this.getSession(sourceSessionId);
    if (!source) throw new Error(`Session not found: ${sourceSessionId}`);
    const now = Date.now();
    const forked: SessionRecord = {
      ...structuredClone(source),
      id: randomUUID(),
      title: opts?.title?.trim() || `${source.title} (branch)`,
      forkedFromSessionId: source.id,
      // Do not share another session's worktree directory on fork
      worktreePath: undefined,
      worktreeBranch: undefined,
      createdAt: now,
      updatedAt: now,
      isRunning: false,
    };
    this.saveSession(forked);
    const destDir = this.sessionDir(forked.id);

    const srcMsgs = this.loadMessages(sourceSessionId);
    let kept = srcMsgs;
    if (opts?.upToMessageId) {
      const idx = srcMsgs.findIndex((m) => m.id === opts.upToMessageId);
      if (idx >= 0) kept = srcMsgs.slice(0, idx + 1);
    }
    if (kept.length > 0) {
      writeFileSync(
        path.join(destDir, "messages.jsonl"),
        kept.map((m) => JSON.stringify(m)).join("\n") + "\n",
        "utf8",
      );
    }

    const srcStub = this.sessionStubCachePath(sourceSessionId);
    if (existsSync(srcStub)) {
      try {
        copyFileSync(srcStub, this.sessionStubCachePath(forked.id));
      } catch {
        // Non-fatal.
      }
    }
    const srcTodos = this.loadTodos(sourceSessionId);
    if (srcTodos.length > 0) {
      this.saveTodos(forked.id, srcTodos);
    }
    const srcReplay = this.loadReplayChecks(sourceSessionId);
    if (srcReplay.length > 0) {
      this.saveReplayChecks(forked.id, srcReplay);
    }
    return forked;
  }

  searchSessions(query: string, workspaceId?: string, limit = 30): SessionSearchHit[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const sessions = this.listSessions(workspaceId);
    const hits: SessionSearchHit[] = [];

    for (const sess of sessions) {
      if (hits.length >= limit) break;
      if (sess.title.toLowerCase().includes(q)) {
        hits.push({
          sessionId: sess.id,
          workspaceId: sess.workspaceId,
          title: sess.title,
          snippet: sess.title,
          matchedIn: "title",
          timestamp: sess.updatedAt,
        });
        continue;
      }
      const msgs = this.loadMessages(sess.id);
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        const m = msgs[i];
        const text = m.content
          .filter((b) => b.type === "text" && b.text)
          .map((b) => b.text!)
          .join(" ");
        const pos = text.toLowerCase().indexOf(q);
        if (pos >= 0) {
          const start = Math.max(0, pos - 40);
          const end = Math.min(text.length, pos + q.length + 80);
          const snippet =
            (start > 0 ? "…" : "") +
            text.slice(start, end).replace(/\s+/g, " ").trim() +
            (end < text.length ? "…" : "");
          hits.push({
            sessionId: sess.id,
            workspaceId: sess.workspaceId,
            title: sess.title,
            snippet,
            matchedIn: "message",
            timestamp: m.timestamp || sess.updatedAt,
          });
          break;
        }
      }
    }
    return hits;
  }

  saveSession(session: SessionRecord): SessionRecord {
    const indexPath = path.join(this.sessionsRoot, "index.json");
    const all = readJson<SessionRecord[]>(indexPath, []);
    const idx = all.findIndex((s) => s.id === session.id);
    session.updatedAt = Date.now();
    if (idx >= 0) all[idx] = session;
    else all.unshift(session);
    writeJson(indexPath, all);
    return session;
  }

  deleteSession(sessionId: string): void {
    const indexPath = path.join(this.sessionsRoot, "index.json");
    const all = readJson<SessionRecord[]>(indexPath, []).filter((s) => s.id !== sessionId);
    writeJson(indexPath, all);
    try {
      rmSync(path.join(this.sessionsRoot, sessionId), { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }

  loadMessages(sessionId: string): ChatMessage[] {
    const file = path.join(this.sessionDir(sessionId), "messages.jsonl");
    if (!existsSync(file)) return [];
    const lines = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
    const out: ChatMessage[] = [];
    for (const line of lines) {
      try {
        out.push(JSON.parse(line) as ChatMessage);
      } catch {
        // Ignore corrupt line.
      }
    }
    return out;
  }

  appendMessage(sessionId: string, msg: ChatMessage): void {
    const file = path.join(this.sessionDir(sessionId), "messages.jsonl");
    appendFileSync(file, JSON.stringify(msg) + "\n", "utf8");
  }

  loadTodos(sessionId: string): TodoItem[] {
    return readJson<TodoItem[]>(path.join(this.sessionDir(sessionId), "todos.json"), []);
  }

  saveTodos(sessionId: string, todos: TodoItem[]): void {
    writeJson(path.join(this.sessionDir(sessionId), "todos.json"), todos);
  }

  loadReplayChecks(sessionId: string): ReplayCheckOutcome[] {
    return readJson<ReplayCheckOutcome[]>(
      path.join(this.sessionDir(sessionId), "replay-checks.json"),
      [],
    );
  }

  saveReplayChecks(sessionId: string, checks: ReplayCheckOutcome[]): void {
    writeJson(path.join(this.sessionDir(sessionId), "replay-checks.json"), checks);
  }

  loadTelemetry(sessionId: string): ContextTelemetrySnapshot | null {
    return readJson<ContextTelemetrySnapshot | null>(
      path.join(this.sessionDir(sessionId), "telemetry.json"),
      null,
    );
  }

  saveTelemetry(sessionId: string, snapshot: ContextTelemetrySnapshot): void {
    writeJson(path.join(this.sessionDir(sessionId), "telemetry.json"), snapshot);
  }

  loadContextEvents(sessionId: string): ContextEventRecord[] {
    return readJson<ContextEventRecord[]>(
      path.join(this.sessionDir(sessionId), "context-events.json"),
      [],
    );
  }

  appendContextEvent(sessionId: string, event: ContextEventRecord): void {
    const list = this.loadContextEvents(sessionId);
    list.push(event);
    writeJson(path.join(this.sessionDir(sessionId), "context-events.json"), list.slice(-100));
  }

  loadVerificationState(sessionId: string): VerificationRunState {
    return readJson<VerificationRunState>(
      path.join(this.sessionDir(sessionId), "verification.json"),
      createInitialVerificationState(),
    );
  }

  saveVerificationState(sessionId: string, state: VerificationRunState): void {
    // Strip inline base64 images when persisting verification.json to keep disk light
    const compact: VerificationRunState = {
      ...state,
      previews: state.previews.map(({ dataBase64: _b64, ...rest }) => rest),
    };
    writeJson(path.join(this.sessionDir(sessionId), "verification.json"), compact);
  }
}
