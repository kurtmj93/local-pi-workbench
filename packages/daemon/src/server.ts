import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import type {
  AppSettings,
  ChangedFileItem,
  ChatImageAttachment,
  DaemonEvent,
  PermissionMode,
  ProviderProfile,
  RpcRequest,
  RpcResponse,
  SessionDetailPayload,
  ThinkingLevel,
  WorkspaceMediaItem,
} from "@pi-workbench/shared";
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

const MEDIA_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "build",
  "__pycache__",
  ".venv",
  "venv",
  ".next",
]);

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

function scanWorkspaceMedia(
  rootDir: string,
  baseUrl: string,
  workspaceId: string,
  sessionId?: string,
  maxItems = 60,
): WorkspaceMediaItem[] {
  const found: WorkspaceMediaItem[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 5 || found.length >= 200) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!MEDIA_SKIP_DIRS.has(entry.name)) {
          walk(path.join(dir, entry.name), depth + 1);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!(ext in STATIC_MIMES)) continue;
      const full = path.join(dir, entry.name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.size === 0 || st.size > 150 * 1024 * 1024) continue;
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      const kind: "glb" | "image" = ext === ".glb" || ext === ".gltf" ? "glb" : "image";
      const qs = new URLSearchParams({
        workspaceId,
        ...(sessionId ? { sessionId } : {}),
        path: rel,
        t: String(Math.floor(st.mtimeMs)),
      });
      found.push({
        path: rel,
        name: entry.name,
        kind,
        url: `${baseUrl}/media?${qs.toString()}`,
        mtimeMs: st.mtimeMs,
        size: st.size,
      });
    }
  };
  walk(rootDir, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, maxItems);
}

export class WorkbenchDaemonServer {
  private readonly storage: WorkbenchStorage;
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

  private resolveEffectiveDir(workspaceId: string, sessionId?: string): string | null {
    const ws = this.storage.getWorkspace(workspaceId);
    if (!ws) return null;
    const sess = sessionId ? this.storage.getSession(sessionId) : undefined;
    return sess?.worktreePath || ws.path;
  }

  private getController(sessionId: string): SessionController {
    let ctrl = this.controllers.get(sessionId);
    if (!ctrl) {
      ctrl = new SessionController({
        sessionId,
        storage: this.storage,
        mcpManager: this.mcpManager,
        emit: (ev) => this.broadcast(ev),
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

      if (url.pathname === "/media") {
        const workspaceId = url.searchParams.get("workspaceId") ?? "";
        const sessionId = url.searchParams.get("sessionId") ?? undefined;
        const relPath = url.searchParams.get("path") ?? "";
        const rootDir = this.resolveEffectiveDir(workspaceId, sessionId);
        if (!rootDir || !relPath) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const resolvedRoot = path.resolve(rootDir);
        const full = path.resolve(resolvedRoot, relPath);
        const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
        if (!full.toLowerCase().startsWith(prefix.toLowerCase()) || !existsSync(full)) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const ext = path.extname(full).toLowerCase();
        const mime = STATIC_MIMES[ext];
        if (!mime) {
          res.writeHead(403);
          res.end("Unsupported media type");
          return;
        }
        res.writeHead(200, {
          "Content-Type": mime,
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
              mcpStatuses,
            },
          };
        }

        case "settings.save": {
          const saved = this.storage.saveSettings(p.settings as AppSettings);
          const ws =
            typeof p.workspaceId === "string"
              ? this.storage.getWorkspace(p.workspaceId)
              : undefined;
          const mcpStatuses = await this.mcpManager.syncServers(saved.mcpServers, ws?.path);
          for (const ctrl of this.controllers.values()) ctrl.refreshTools();
          return {
            id: req.id,
            result: {
              settings: saved,
              mcpStatuses,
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
          const ws =
            typeof p.workspaceId === "string"
              ? this.storage.getWorkspace(p.workspaceId)
              : undefined;
          const mcpStatuses = await this.mcpManager.syncServers(settings.mcpServers, ws?.path);
          for (const ctrl of this.controllers.values()) ctrl.refreshTools();
          return { id: req.id, result: { mcpStatuses } };
        }

        case "workspaces.add": {
          const ws = this.storage.addWorkspace(
            String(p.path ?? ""),
            typeof p.name === "string" ? p.name : undefined,
          );
          const settings = this.storage.getSettings();
          const mcpStatuses = await this.mcpManager.syncServers(settings.mcpServers, ws.path);
          return { id: req.id, result: { workspace: ws, mcpStatuses } };
        }

        case "workspaces.remove": {
          this.storage.removeWorkspace(String(p.workspaceId ?? ""));
          return { id: req.id, result: { ok: true } };
        }

        case "workspaces.changedFiles": {
          const workspaceId = String(p.workspaceId ?? "");
          const sessionId = typeof p.sessionId === "string" ? p.sessionId : undefined;
          const dir = this.resolveEffectiveDir(workspaceId, sessionId);
          if (!dir) throw new Error("Workspace not found");
          const files = await listChangedFiles(dir);
          return { id: req.id, result: { files } };
        }

        case "workspaces.media": {
          const workspaceId = String(p.workspaceId ?? "");
          const sessionId = typeof p.sessionId === "string" ? p.sessionId : undefined;
          const dir = this.resolveEffectiveDir(workspaceId, sessionId);
          if (!dir) throw new Error("Workspace not found");
          const baseUrl = `http://127.0.0.1:${this.boundPort}`;
          const media = scanWorkspaceMedia(dir, baseUrl, workspaceId, sessionId);
          return { id: req.id, result: { media } };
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
          const settings = this.storage.getSettings();
          const mcpStatuses = await this.mcpManager.syncServers(settings.mcpServers, effectiveDir);
          ctrl.refreshTools();
          const payload: SessionDetailPayload = {
            session: { ...session, isRunning: ctrl.isRunning() },
            messages: this.storage.loadMessages(sessionId),
            telemetry: this.storage.loadTelemetry(sessionId),
            todos: this.storage.loadTodos(sessionId),
            pendingApprovals: ctrl.getPendingApprovals(),
            projectInstructionSources: ctrl.getProjectInstructionSources(),
            skills: ctrl.getDiscoveredSkills(),
            mcpStatuses,
          };
          return { id: req.id, result: payload };
        }

        case "sessions.update": {
          const sessionId = String(p.sessionId ?? "");
          const session = this.storage.getSession(sessionId);
          if (!session) throw new Error(`Session not found: ${sessionId}`);
          if (typeof p.title === "string") session.title = p.title;
          if (typeof p.profileId === "string") session.profileId = p.profileId;
          if (typeof p.thinkingLevel === "string") {
            session.thinkingLevel = p.thinkingLevel as ThinkingLevel;
          }
          if (typeof p.permissionMode === "string") {
            session.permissionMode = p.permissionMode as PermissionMode;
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
          const ok = await ctrl.runManualCompaction();
          return { id: req.id, result: { ok } };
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
