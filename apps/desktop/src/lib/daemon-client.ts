import type { DaemonEvent, RpcResponse } from "@pi-workbench/shared";

interface DaemonConnection {
  port: number;
  token: string;
}

type EventListener = (event: DaemonEvent) => void;
type StatusListener = (connected: boolean) => void;

async function resolveConnection(): Promise<DaemonConnection> {
  const win = window as unknown as { __TAURI_INTERNALS__?: unknown };
  if (win.__TAURI_INTERNALS__) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      return await invoke<DaemonConnection>("get_daemon_connection");
    } catch {
      // Fallback to default dev daemon port
    }
  }
  const envPort = Number(import.meta.env.VITE_DAEMON_PORT ?? "41920");
  return {
    port: Number.isFinite(envPort) && envPort > 0 ? envPort : 41920,
    token: String(import.meta.env.VITE_DAEMON_TOKEN ?? ""),
  };
}

export async function pickNativeFolder(): Promise<string | null> {
  const win = window as unknown as { __TAURI_INTERNALS__?: unknown };
  if (win.__TAURI_INTERNALS__) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      return await invoke<string | null>("pick_workspace_folder");
    } catch {
      return null;
    }
  }
  return null;
}

class DaemonClient {
  private ws: WebSocket | null = null;
  private conn: DaemonConnection | null = null;
  private reqCounter = 0;
  private readonly pending = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();
  private readonly eventListeners = new Set<EventListener>();
  private readonly statusListeners = new Set<StatusListener>();
  private connectPromise: Promise<void> | null = null;
  private reconnectTimer: number | null = null;

  getHttpBaseUrl(): string {
    return `http://127.0.0.1:${this.conn?.port ?? 41920}`;
  }

  onEvent(fn: EventListener): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  onStatus(fn: StatusListener): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  private notifyStatus(connected: boolean) {
    for (const fn of this.statusListeners) fn(connected);
  }

  async connect(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = (async () => {
      if (!this.conn) this.conn = await resolveConnection();
      const qs = this.conn.token ? `?token=${encodeURIComponent(this.conn.token)}` : "";
      const url = `ws://127.0.0.1:${this.conn.port}/ws${qs}`;

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(url);
        let settled = false;

        ws.onopen = () => {
          this.ws = ws;
          this.notifyStatus(true);
          if (!settled) {
            settled = true;
            resolve();
          }
        };

        ws.onmessage = (ev) => {
          let parsed: { event?: DaemonEvent } & Partial<RpcResponse>;
          try {
            parsed = JSON.parse(String(ev.data)) as { event?: DaemonEvent } & Partial<RpcResponse>;
          } catch {
            return;
          }
          if (parsed.event) {
            for (const fn of this.eventListeners) fn(parsed.event);
            return;
          }
          if (parsed.id && this.pending.has(parsed.id)) {
            const p = this.pending.get(parsed.id)!;
            this.pending.delete(parsed.id);
            if (parsed.error) p.reject(new Error(parsed.error.message));
            else p.resolve(parsed.result);
          }
        };

        ws.onerror = () => {
          if (!settled) {
            settled = true;
            reject(new Error(`Could not connect to daemon at ${url}`));
          }
        };

        ws.onclose = () => {
          if (this.ws === ws) this.ws = null;
          this.notifyStatus(false);
          for (const [id, p] of this.pending.entries()) {
            this.pending.delete(id);
            p.reject(new Error("Daemon WebSocket disconnected"));
          }
          if (this.reconnectTimer === null) {
            this.reconnectTimer = window.setTimeout(() => {
              this.reconnectTimer = null;
              void this.connect().catch(() => undefined);
            }, 1500);
          }
        };
      });
    })().finally(() => {
      this.connectPromise = null;
    });

    return this.connectPromise;
  }

  async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    await this.connect();
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("Daemon is not connected");
    }
    const id = `r-${++this.reqCounter}`;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
      });
      this.ws!.send(JSON.stringify({ id, method, params }));
    });
  }
}

export const daemonClient = new DaemonClient();
