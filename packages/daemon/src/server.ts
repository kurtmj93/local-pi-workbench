import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { CONTEXT_PRESETS, resolvePruningConfig } from "@pi-workbench/context-pruner";
import type {
  AppSettings,
  ChangedFileItem,
  ChatImageAttachment,
  ContextPruningConfig,
  DaemonEvent,
  PermissionMode,
  ProviderProfile,
  RpcRequest,
  RpcResponse,
  SessionDetailPayload,
  SessionRecord,
  ThinkingLevel,
  VerificationConfig,
} from "@pi-workbench/shared";
import { createDefaultVerifierRegistry, detectBlenderExecutable } from "@pi-workbench/verifiers";
import { WebSocketServer, type WebSocket } from "ws";
import { SessionController } from "./agent-session.js";
import { McpManager } from "./mcp-manager.js";
import { discoverModelsForProfile } from "./model-discovery.js";
import { WorkbenchStorage } from "./storage.js";
import { createSessionWorktree, removeSessionWorktree } from "./worktrees.js";

const execFileAsync = promisify(execFile);

const STATIC_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
};

export interface DaemonServerOptions {
  port: number;
  dataDir: string;
  token?: string;
}

async function listChangedFiles(workspaceDir: string): Promise<ChangedFileItem[]> {
  try {
    const { stdout } = await execFileAsync("git", ["status", "--porcelain"], {
      cwd: workspaceDir,
      windowsHide: true,
    });
    const items: ChangedFileItem[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const code = line.slice(0, 2);
      const rel = line.slice(3).trim();
      let status: ChangedFileItem["status"] = "modified";
      if (code === "??") status = "untracked";
      else if (code.includes("A")) status = "added";
      else if (code.includes("D")) status = "deleted";
      let diff: string | undefined;
      if (status !== "untracked") {
        try {
          const d = await execFileAsync("git", ["diff", "--", rel], {
            cwd: workspaceDir,
            maxBuffer: 2 * 1024 * 1024,
            windowsHide: true,
          });
          diff = d.stdout.slice(0, 24_000);
        } catch {
          // Ignore diff failure on binary files.
        }
      }
      items.push({ path: rel, status, diff });
    }
    return items;
  } catch {
    return [];
  }
}

export class WorkbenchDaemonServer {
  private readonly storage: WorkbenchStorage;
  private readonly verifiers = createDefaultVerifierRegistry();
  private readonly mcpManager = new McpManager();
  private readonly controllers = new Map<string, SessionController>();
  private readonly clients = new Set<WebSocket>();
  private readonly token: string;
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private boundPort = 0;

  constructor(private readonly opts: DaemonServerOptions) {
    this.storage = new WorkbenchStorage(opts.dataDir);
    this.token = opts.token ?? "";
  }

  getPort(): number {
    return this.boundPort;
  }

  private getController(sessionId: string): SessionController {
    let ctrl = this.controllers.get(sessionId);
    if (!ctrl) {
      ctrl = new SessionController({
        sessionId,
        storage: this.storage,
        verifiers: this.verifiers,
        mcpManager: this.mcpManager,
        emit: (ev) => this.broadcast(ev),
        previewBaseUrl: () => `http://127.0.0.1:${this.boundPort}`,
      });
      this.controllers.set(sessionId, ctrl);
    }
    return ctrl;
  }

  private broadcast(event: DaemonEvent): void {
    const payload = JSON.stringify({ event });
    for (const ws of this.clients) {
      if (ws.readyState === ws.OPEN) {
        ws.send(payload);
      }
    }
  }

  async start(): Promise<{ port: number }> {
    const server = http.createServer((req, res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.boundPort || 1}`);
      if (url.pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, port: this.boundPort }));
        return;
      }

      const match = /^\/previews\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (match) {
        const sessionId = decodeURIComponent(match[1]);
        const fileName = path.basename(decodeURIComponent(match[2]));
        const previewDir = this.storage.sessionPreviewDir(sessionId);
        const full = path.join(previewDir, fileName);
        if (!full.startsWith(previewDir) || !existsSync(full)) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const ext = path.extname(fileName).toLowerCase();
        res.writeHead(200, {
          "Content-Type": STATIC_MIMES[ext] ?? "application/octet-stream",
          "Cache-Control": "no-store",
        });
        res.end(readFileSync(full));
        return;
      }

      res.writeHead(404);
      res.end("Not found");
    });

    const wss = new WebSocketServer({ server, path: "/ws" });
    wss.on("connection", (ws, req) => {
      if (this.token) {
        const url = new URL(req.url ?? "/ws", "http://127.0.0.1");
        if (url.searchParams.get("token") !== this.token) {
          ws.close(1008, "Unauthorized");
          return;
        }
      }
      this.clients.add(ws);
      ws.on("close", () => this.clients.delete(ws));
      ws.on("message", async (raw) => {
        let reqMsg: RpcRequest;
        try {
          reqMsg = JSON.parse(raw.toString("utf8")) as RpcRequest;
        } catch {
          return;
        }
        const response = await this.handleRpc(reqMsg);
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify(response));
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.opts.port, "127.0.0.1", () => {
        const addr = server.address();
        this.boundPort = typeof addr === "object" && addr ? addr.port : this.opts.port;
        resolve();
      });
    });

    this.httpServer = server;
    this.wss = wss;
    return { port: this.boundPort };
  }

  async stop(): Promise<void> {
    for (const ctrl of this.controllers.values()) ctrl.abort();
    await this.mcpManager.closeAll();
    for (const ws of this.clients) ws.close();
    this.wss?.close();
    await new Promise<void>((resolve) => {
      if (!this.httpServer) return resolve();
      this.httpServer.close(() => resolve());
    });
  }

  async handleRpc(req: RpcRequest): Promise<RpcResponse> {
    const p = req.params ?? {};
    try {
      switch (req.method) {
        case "app.bootstrap": {
          const settings = this.storage.getSettings();
          const workspaces = this.storage.listWorkspaces();
          const sessions = this.storage.listSessions().map((s) => ({
            ...s,
            isRunning: this.controllers.get(s.id)?.isRunning() ?? false,
          }));
          const mcpStatuses = await this.mcpManager.syncServers(
            settings.mcpServers,
            workspaces[0]?.path,
          );
          return {
            id: req.id,
            result: {
              settings,
              workspaces,
              sessions,
              presets: CONTEXT_PRESETS,
              detectedBlenderPath: detectBlenderExecutable(),
              mcpStatuses,
              plugins: this.verifiers.list().map((pl) => ({
                id: pl.id,
                label: pl.label,
                description: pl.description,
              })),
            },
          };
        }

        case "settings.save": {
          const saved = this.storage.saveSettings(p.settings as AppSettings);
          // Sync existing non-custom sessions whose profile defaultContextPreset changed
          const profileById = new Map(saved.profiles.map((pr) => [pr.id, pr]));
          const sessions = this.storage.listSessions().map((sess) => {
            const prof = profileById.get(sess.profileId);
            if (
              prof &&
              prof.defaultContextPreset &&
              prof.defaultContextPreset !== "custom" &&
              sess.contextConfig.preset !== "custom" &&
              sess.contextConfig.preset !== prof.defaultContextPreset
            ) {
              const nextPreset = prof.defaultContextPreset;
              const updated: SessionRecord = {
                ...sess,
                contextConfig: resolvePruningConfig({
                  ...CONTEXT_PRESETS[nextPreset],
                  preset: nextPreset,
                }),
              };
              return this.storage.saveSession(updated);
            }
            return sess;
          });
          const ws = typeof p.workspaceId === "string" ? this.storage.getWorkspace(p.workspaceId) : undefined;
          const mcpStatuses = await this.mcpManager.syncServers(saved.mcpServers, ws?.path);
          for (const ctrl of this.controllers.values()) ctrl.refreshTools();
          return {
            id: req.id,
            result: {
              settings: saved,
              mcpStatuses,
              sessions: sessions.map((s) => ({
                ...s,
                isRunning: this.controllers.get(s.id)?.isRunning() ?? false,
              })),
            },
          };
        }

        case "models.discover": {
          const profile = p.profile as Pick<ProviderProfile, "kind" | "baseUrl" | "apiKey">;
          const models = await discoverModelsForProfile(profile);
          return { id: req.id, result: { models } };
        }

        case "mcp.status": {
          return { id: req.id, result: { mcpStatuses: this.mcpManager.getStatuses() } };
        }

        case "mcp.reload": {
          const settings = this.storage.getSettings();
          const ws = typeof p.workspaceId === "string" ? this.storage.getWorkspace(p.workspaceId) : undefined;
          const mcpStatuses = await this.mcpManager.syncServers(settings.mcpServers, ws?.path);
          for (const ctrl of this.controllers.values()) ctrl.refreshTools();
          return { id: req.id, result: { mcpStatuses } };
        }

        case "workspaces.add": {
          const ws = this.storage.addWorkspace(
            String(p.path ?? ""),
            typeof p.name === "string" ? p.name : undefined,
          );
          const detections = await this.verifiers.detectAll(ws.path);
          const settings = this.storage.getSettings();
          const mcpStatuses = await this.mcpManager.syncServers(settings.mcpServers, ws.path);
          return { id: req.id, result: { workspace: ws, detections, mcpStatuses } };
        }

        case "workspaces.remove": {
          this.storage.removeWorkspace(String(p.workspaceId ?? ""));
          return { id: req.id, result: { ok: true } };
        }

        case "workspaces.detectVerifiers": {
          const ws = this.storage.getWorkspace(String(p.workspaceId ?? ""));
          if (!ws) throw new Error("Workspace not found");
          const detections = await this.verifiers.detectAll(ws.path);
          return { id: req.id, result: { detections } };
        }

        case "workspaces.changedFiles": {
          const ws = this.storage.getWorkspace(String(p.workspaceId ?? ""));
          if (!ws) throw new Error("Workspace not found");
          const sess =
            typeof p.sessionId === "string" ? this.storage.getSession(p.sessionId) : undefined;
          const dir = sess?.worktreePath || ws.path;
          const files = await listChangedFiles(dir);
          return { id: req.id, result: { files } };
        }

        case "sessions.create": {
          const workspaceId = String(p.workspaceId ?? "");
          const ws = this.storage.getWorkspace(workspaceId);
          if (!ws) throw new Error("Workspace not found");
          const id = randomUUID();
          let worktreePath: string | undefined;
          let worktreeBranch: string | undefined;
          if (p.useWorktree === true) {
            const wt = await createSessionWorktree({
              repoDir: ws.path,
              dataDir: this.storage.dataDir,
              sessionId: id,
            });
            worktreePath = wt.worktreePath;
            worktreeBranch = wt.branch;
          }
          const session = this.storage.createSession(workspaceId, {
            id,
            title:
              typeof p.title === "string"
                ? p.title
                : worktreeBranch
                  ? `Worktree (${worktreeBranch})`
                  : undefined,
            profileId: typeof p.profileId === "string" ? p.profileId : undefined,
            worktreePath,
            worktreeBranch,
          });
          return { id: req.id, result: { session } };
        }

        case "sessions.fork": {
          const sourceId = String(p.sessionId ?? "");
          const forked = this.storage.forkSession(sourceId, {
            upToMessageId: typeof p.upToMessageId === "string" ? p.upToMessageId : undefined,
            title: typeof p.title === "string" ? p.title : undefined,
          });
          return { id: req.id, result: { session: forked } };
        }

        case "sessions.search": {
          const query = String(p.query ?? "");
          const workspaceId =
            typeof p.workspaceId === "string" && p.workspaceId ? p.workspaceId : undefined;
          const hits = this.storage.searchSessions(query, workspaceId);
          return { id: req.id, result: { hits } };
        }

        case "sessions.get": {
          const sessionId = String(p.sessionId ?? "");
          const session = this.storage.getSession(sessionId);
          if (!session) throw new Error(`Session not found: ${sessionId}`);
          const ws = this.storage.getWorkspace(session.workspaceId);
          const ctrl = this.getController(sessionId);
          const effectiveDir = session.worktreePath || ws?.path;
          const detections = effectiveDir ? await this.verifiers.detectAll(effectiveDir) : [];
          const settings = this.storage.getSettings();
          const mcpStatuses = await this.mcpManager.syncServers(settings.mcpServers, effectiveDir);
          ctrl.refreshTools();
          const payload: SessionDetailPayload = {
            session: { ...session, isRunning: ctrl.isRunning() },
            messages: this.storage.loadMessages(sessionId),
            telemetry: this.storage.loadTelemetry(sessionId),
            contextEvents: this.storage.loadContextEvents(sessionId),
            verificationState: this.storage.loadVerificationState(sessionId),
            detections,
            todos: this.storage.loadTodos(sessionId),
            pendingApprovals: ctrl.getPendingApprovals(),
            projectInstructionSources: ctrl.getProjectInstructionSources(),
            skills: ctrl.getDiscoveredSkills(),
            mcpStatuses,
            replayChecks: this.storage.loadReplayChecks(sessionId),
          };
          return { id: req.id, result: payload };
        }

        case "sessions.update": {
          const sessionId = String(p.sessionId ?? "");
          const session = this.storage.getSession(sessionId);
          if (!session) throw new Error(`Session not found: ${sessionId}`);
          const prevProfileId = session.profileId;
          if (typeof p.title === "string") session.title = p.title;
          if (typeof p.profileId === "string") session.profileId = p.profileId;
          if (typeof p.thinkingLevel === "string") {
            session.thinkingLevel = p.thinkingLevel as ThinkingLevel;
          }
          if (typeof p.permissionMode === "string") {
            session.permissionMode = p.permissionMode as PermissionMode;
          }
          if (p.contextConfig && typeof p.contextConfig === "object") {
            const patch = p.contextConfig as Partial<ContextPruningConfig>;
            const nextPreset = patch.preset;
            if (
              nextPreset &&
              nextPreset !== "custom" &&
              nextPreset !== session.contextConfig.preset
            ) {
              // Switching to a named preset resets knobs cleanly to that preset's defaults
              session.contextConfig = resolvePruningConfig({
                ...CONTEXT_PRESETS[nextPreset],
                preset: nextPreset,
              });
            } else {
              session.contextConfig = resolvePruningConfig(patch);
            }
          } else if (
            typeof p.profileId === "string" &&
            p.profileId !== prevProfileId &&
            session.contextConfig.preset !== "custom"
          ) {
            const settings = this.storage.getSettings();
            const prof = settings.profiles.find((pr) => pr.id === p.profileId);
            if (prof && prof.defaultContextPreset && prof.defaultContextPreset !== "custom") {
              session.contextConfig = resolvePruningConfig({
                ...CONTEXT_PRESETS[prof.defaultContextPreset],
                preset: prof.defaultContextPreset,
              });
            }
          }
          if (p.verificationConfig && typeof p.verificationConfig === "object") {
            session.verificationConfig = {
              ...session.verificationConfig,
              ...(p.verificationConfig as Partial<VerificationConfig>),
            };
          }
          const saved = this.storage.saveSession(session);
          this.controllers.get(sessionId)?.refreshTools();
          return { id: req.id, result: { session: saved } };
        }

        case "sessions.delete": {
          const sessionId = String(p.sessionId ?? "");
          const existing = this.storage.getSession(sessionId);
          this.controllers.get(sessionId)?.abort();
          this.controllers.delete(sessionId);
          if (existing?.worktreePath) {
            const ws = this.storage.getWorkspace(existing.workspaceId);
            await removeSessionWorktree({
              repoDir: ws?.path,
              worktreePath: existing.worktreePath,
              branch: existing.worktreeBranch,
            });
          }
          this.storage.deleteSession(sessionId);
          return { id: req.id, result: { ok: true } };
        }

        case "chat.send": {
          const sessionId = String(p.sessionId ?? "");
          const text = String(p.text ?? "").trim();
          const images = Array.isArray(p.images) ? (p.images as ChatImageAttachment[]) : undefined;
          if (!text && (!images || images.length === 0)) throw new Error("Empty prompt");
          const ctrl = this.getController(sessionId);
          void ctrl.sendMessage(text || "Inspect the attached image(s).", images).catch((err) => {
            this.broadcast({
              type: "session.state",
              sessionId,
              isRunning: false,
              statusText: err instanceof Error ? err.message : String(err),
            });
          });
          return { id: req.id, result: { started: true } };
        }

        case "chat.abort": {
          const sessionId = String(p.sessionId ?? "");
          this.controllers.get(sessionId)?.abort();
          return { id: req.id, result: { ok: true } };
        }

        case "context.compactNow": {
          const sessionId = String(p.sessionId ?? "");
          const ctrl = this.getController(sessionId);
          const ok = await ctrl.runCompaction(new AbortController().signal, "manual");
          return { id: req.id, result: { ok } };
        }

        case "context.clearStubCache": {
          const sessionId = String(p.sessionId ?? "");
          this.getController(sessionId).clearStubCache();
          return { id: req.id, result: { ok: true } };
        }

        case "verification.runNow": {
          const sessionId = String(p.sessionId ?? "");
          const ctrl = this.getController(sessionId);
          void ctrl.runManualVerification().catch(() => undefined);
          return { id: req.id, result: { started: true } };
        }

        case "replay.run": {
          const sessionId = String(p.sessionId ?? "");
          const checks = this.getController(sessionId).replayAllChecks();
          return { id: req.id, result: { checks } };
        }

        case "replay.remove": {
          const sessionId = String(p.sessionId ?? "");
          const checkId = String(p.checkId ?? "");
          const checks = this.getController(sessionId).removeReplayCheck(checkId);
          return { id: req.id, result: { checks } };
        }

        case "replay.clear": {
          const sessionId = String(p.sessionId ?? "");
          const checks = this.getController(sessionId).clearReplayChecks();
          return { id: req.id, result: { checks } };
        }

        case "permission.respond": {
          const sessionId = String(p.sessionId ?? "");
          const approvalId = String(p.approvalId ?? "");
          const approved = Boolean(p.approved);
          const ok = this.getController(sessionId).resolveApproval(approvalId, approved);
          return { id: req.id, result: { ok } };
        }

        default:
          return {
            id: req.id,
            error: { code: "METHOD_NOT_FOUND", message: `Unknown method: ${req.method}` },
          };
      }
    } catch (err) {
      return {
        id: req.id,
        error: {
          code: "INTERNAL_ERROR",
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }
}
