import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpServerConfig, McpServerStatus } from "@pi-workbench/shared";

const MAX_MCP_TEXT_CHARS = 12_000;

interface ConnectedServer {
  config: McpServerConfig;
  source: "global" | "workspace";
  client: Client;
  tools: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }>;
}

function sanitizeToolId(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/_+/g, "_").slice(0, 48);
}

function capMcpText(raw: string): string {
  if (raw.length <= MAX_MCP_TEXT_CHARS) return raw;
  const head = Math.floor(MAX_MCP_TEXT_CHARS * 0.65);
  const tail = MAX_MCP_TEXT_CHARS - head;
  return (
    raw.slice(0, head) +
    `\n[... omitted ${raw.length - MAX_MCP_TEXT_CHARS} chars of MCP tool output to protect context window ...]\n` +
    raw.slice(raw.length - tail)
  );
}

/**
 * Loads optional workspace-local MCP definitions from `.pi/mcp.json`, `.mcp.json`,
 * and individual JSON descriptors in `.agents/servers/*.json`.
 */
export function loadWorkspaceMcpConfigs(workspaceDir: string): McpServerConfig[] {
  const byName = new Map<string, McpServerConfig>();

  for (const rel of [".pi/mcp.json", ".mcp.json"]) {
    const full = path.join(workspaceDir, rel);
    if (!existsSync(full)) continue;
    try {
      const parsed = JSON.parse(readFileSync(full, "utf8")) as {
        mcpServers?: Record<
          string,
          {
            command?: string;
            args?: string[];
            env?: Record<string, string>;
            url?: string;
            headers?: Record<string, string>;
            disabled?: boolean;
          }
        >;
      };
      if (!parsed.mcpServers || typeof parsed.mcpServers !== "object") continue;
      for (const [name, entry] of Object.entries(parsed.mcpServers)) {
        if (!entry || typeof entry !== "object") continue;
        const transport = entry.url ? "http" : "stdio";
        byName.set(name, {
          id: `ws-${sanitizeToolId(name)}`,
          name,
          enabled: entry.disabled !== true,
          transport,
          command: entry.command,
          args: Array.isArray(entry.args) ? entry.args.map(String) : undefined,
          env: entry.env,
          url: entry.url,
          headers: entry.headers,
        });
      }
      break;
    } catch {
      // Ignore malformed mcp.json
    }
  }

  // Also load `.agents/servers/*.json` descriptors (e.g. blender.json)
  const agentsServersDir = path.join(workspaceDir, ".agents", "servers");
  if (existsSync(agentsServersDir)) {
    try {
      for (const file of readdirSync(agentsServersDir)) {
        if (!file.toLowerCase().endsWith(".json")) continue;
        const full = path.join(agentsServersDir, file);
        const raw = JSON.parse(readFileSync(full, "utf8")) as {
          id?: string;
          label?: string;
          transport?: string;
          command?: string;
          args?: string[];
          env?: Record<string, string>;
          url?: string | null;
          headers?: Record<string, string>;
          disabled?: boolean;
        };
        if (!raw || typeof raw !== "object") continue;
        const name = (raw.id || path.basename(file, ".json")).trim();
        if (!name || byName.has(name)) continue;
        const transport = raw.transport === "http" || raw.url ? "http" : "stdio";
        byName.set(name, {
          id: `ws-agent-${sanitizeToolId(name)}`,
          name,
          enabled: raw.disabled !== true,
          transport,
          command: raw.command,
          args: Array.isArray(raw.args) ? raw.args.map(String) : undefined,
          env: raw.env,
          url: typeof raw.url === "string" ? raw.url : undefined,
          headers: raw.headers,
        });
      }
    } catch {
      // Ignore unreadable .agents/servers dir
    }
  }

  return Array.from(byName.values());
}

/**
 * Manages live MCP server connections (stdio and Streamable HTTP) and adapts
 * discovered tools into `pi-agent-core` `AgentTool[]` with output capping and
 * native image-block passthrough (so Playwright/Chrome DevTools screenshots feed
 * straight into the VLM and image-aging pruner).
 */
export class McpManager {
  private readonly connected = new Map<string, ConnectedServer>();
  private readonly statuses = new Map<string, McpServerStatus>();

  getStatuses(): McpServerStatus[] {
    return Array.from(this.statuses.values());
  }

  async syncServers(
    globalConfigs: readonly McpServerConfig[],
    workspaceDir?: string,
  ): Promise<McpServerStatus[]> {
    const desired: Array<{ config: McpServerConfig; source: "global" | "workspace" }> = [
      ...globalConfigs.map((config) => ({ config, source: "global" as const })),
      ...(workspaceDir
        ? loadWorkspaceMcpConfigs(workspaceDir).map((config) => ({
            config,
            source: "workspace" as const,
          }))
        : []),
    ];

    const desiredById = new Map(desired.map((d) => [d.config.id, d]));

    // Disconnect removed or disabled servers
    for (const [id, conn] of Array.from(this.connected.entries())) {
      const target = desiredById.get(id);
      const changed =
        !target ||
        !target.config.enabled ||
        JSON.stringify(target.config) !== JSON.stringify(conn.config);
      if (changed) {
        try {
          await conn.client.close();
        } catch {
          // Ignore close errors.
        }
        this.connected.delete(id);
      }
    }

    this.statuses.clear();

    for (const { config, source } of desired) {
      if (!config.enabled) {
        this.statuses.set(config.id, {
          id: config.id,
          name: config.name,
          enabled: false,
          connected: false,
          source,
          toolNames: [],
        });
        continue;
      }

      const existing = this.connected.get(config.id);
      if (existing) {
        this.statuses.set(config.id, {
          id: config.id,
          name: config.name,
          enabled: true,
          connected: true,
          source,
          toolNames: existing.tools.map((t) => t.name),
        });
        continue;
      }

      try {
        const client = new Client({ name: "local-pi-workbench", version: "0.1.0" });
        if (config.transport === "http") {
          if (!config.url?.trim()) throw new Error("HTTP MCP server requires a URL.");
          const transport = new StreamableHTTPClientTransport(new URL(config.url), {
            requestInit: config.headers ? { headers: config.headers } : undefined,
          });
          await client.connect(transport);
        } else {
          if (!config.command?.trim()) throw new Error("Stdio MCP server requires a command.");
          // On Windows, npx/uvx need shell resolution via cmd.exe if bare command name
          const isWin = process.platform === "win32";
          const needsCmd = isWin && /^(?:npx|npm|pnpm|uvx)$/i.test(config.command.trim());
          const cmd = needsCmd ? "cmd.exe" : config.command.trim();
          const args = needsCmd
            ? ["/d", "/s", "/c", config.command.trim(), ...(config.args ?? [])]
            : (config.args ?? []);
          const env: Record<string, string> = {};
          for (const [k, v] of Object.entries(process.env)) {
            if (typeof v === "string") env[k] = v;
          }
          if (config.env) Object.assign(env, config.env);
          const transport = new StdioClientTransport({ command: cmd, args, env });
          await client.connect(transport);
        }

        const listed = await client.listTools();
        const tools = (listed.tools ?? []).map((t) => ({
          name: t.name,
          description: t.description ?? `MCP tool ${t.name} from ${config.name}`,
          inputSchema: (t.inputSchema as Record<string, unknown>) ?? {
            type: "object",
            properties: {},
          },
        }));

        this.connected.set(config.id, { config, source, client, tools });
        this.statuses.set(config.id, {
          id: config.id,
          name: config.name,
          enabled: true,
          connected: true,
          source,
          toolNames: tools.map((t) => t.name),
        });
      } catch (err) {
        this.statuses.set(config.id, {
          id: config.id,
          name: config.name,
          enabled: true,
          connected: false,
          source,
          toolNames: [],
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return this.getStatuses();
  }

  /**
   * Builds `pi-agent-core` `AgentTool[]` wrappers for all connected MCP servers.
   */
  buildAgentTools(): AgentTool<any>[] {
    const out: AgentTool<any>[] = [];
    for (const conn of this.connected.values()) {
      const prefix = sanitizeToolId(conn.config.name.toLowerCase());
      for (const tool of conn.tools) {
        const namespaced = `mcp_${prefix}_${sanitizeToolId(tool.name)}`;
        out.push({
          name: namespaced,
          label: `${conn.config.name}: ${tool.name}`,
          description: `[MCP ${conn.config.name}] ${tool.description}`,
          parameters: tool.inputSchema as any,
          execute: async (_id, params: Record<string, unknown>) => {
            const res = await conn.client.callTool({
              name: tool.name,
              arguments: params ?? {},
            });
            const blocks: Array<
              | { type: "text"; text: string }
              | { type: "image"; data: string; mimeType: string }
            > = [];
            const rawContent = Array.isArray(res.content) ? res.content : [];
            for (const item of rawContent) {
              if (!item || typeof item !== "object") continue;
              const c = item as Record<string, unknown>;
              if (c.type === "text" && typeof c.text === "string") {
                blocks.push({ type: "text", text: capMcpText(c.text) });
              } else if (
                c.type === "image" &&
                typeof c.data === "string" &&
                typeof c.mimeType === "string"
              ) {
                blocks.push({ type: "image", data: c.data, mimeType: c.mimeType });
              } else if (c.type === "resource") {
                blocks.push({ type: "text", text: capMcpText(JSON.stringify(c)) });
              }
            }
            if (blocks.length === 0) {
              blocks.push({ type: "text", text: "(empty MCP tool response)" });
            }
            return {
              content: blocks,
              details: { mcpServer: conn.config.name, mcpTool: tool.name, isError: Boolean(res.isError) },
            };
          },
        });
      }
    }
    return out;
  }

  async closeAll(): Promise<void> {
    for (const conn of this.connected.values()) {
      try {
        await conn.client.close();
      } catch {
        // Ignore close errors.
      }
    }
    this.connected.clear();
    this.statuses.clear();
  }
}
