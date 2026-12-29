import type { ContextTelemetrySnapshot } from "./context.js";

export type ProviderKind = "openai-compatible" | "anthropic" | "openai" | "gemini";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export type PermissionMode = "auto-approve" | "approve-writes-bash";

export interface ProviderProfile {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  contextWindow: number;
  maxTokens: number;
  /** Optional explicit parallel KV slot count (undefined or 0 = auto-detect via /props or /slots). */
  maxSlots?: number;
  supportsImages: boolean;
  supportsReasoning: boolean;
  defaultThinking: ThinkingLevel;
}

export interface DiscoveredModel {
  id: string;
  name?: string;
  contextWindow?: number;
  totalSlots?: number;
}

export type McpTransportKind = "stdio" | "http";

export interface McpServerConfig {
  id: string;
  name: string;
  enabled: boolean;
  transport: McpTransportKind;
  /** For stdio transport (e.g., "npx" or "uvx") */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** For streamable-http transport (e.g., "http://127.0.0.1:8000/mcp") */
  url?: string;
  headers?: Record<string, string>;
}

export interface McpServerStatus {
  id: string;
  name: string;
  enabled: boolean;
  connected: boolean;
  source: "global" | "workspace";
  toolNames: string[];
  error?: string;
}

export interface TodoItem {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "blocked";
}

export interface WorkspaceRecord {
  id: string;
  name: string;
  path: string;
  createdAt: number;
  lastOpenedAt: number;
}

export interface SessionRecord {
  id: string;
  workspaceId: string;
  title: string;
  profileId: string;
  thinkingLevel: ThinkingLevel;
  permissionMode: PermissionMode;
  /** Optional isolated git worktree path if session was started in worktree mode. */
  worktreePath?: string;
  worktreeBranch?: string;
  /** Parent session id when branched/forked from an earlier session. */
  forkedFromSessionId?: string;
  createdAt: number;
  updatedAt: number;
  isRunning?: boolean;
}

export interface SessionSearchHit {
  sessionId: string;
  workspaceId: string;
  title: string;
  snippet: string;
  matchedIn: "title" | "message";
  timestamp: number;
}

export interface ChatImageAttachment {
  mimeType: string;
  data: string;
  name?: string;
}

export interface ChatContentBlock {
  type: "text" | "thinking" | "image" | "toolCall";
  text?: string;
  thinking?: string;
  thinkingSignature?: string;
  mimeType?: string;
  data?: string;
  url?: string;
  toolCallId?: string;
  toolName?: string;
  args?: Record<string, unknown>;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "toolResult" | "system";
  timestamp: number;
  content: ChatContentBlock[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  /** Optional tag for compaction checkpoint messages. */
  harnessTag?: "compaction";
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
}

export interface PendingApproval {
  id: string;
  sessionId: string;
  toolName: string;
  toolCallId: string;
  summary: string;
  args: Record<string, unknown>;
  createdAt: number;
}

export interface AppSettings {
  profiles: ProviderProfile[];
  activeProfileId: string;
  defaultPermissionMode: PermissionMode;
  mcpServers: McpServerConfig[];
}

export interface ChangedFileItem {
  path: string;
  status: "added" | "modified" | "deleted" | "untracked";
  diff?: string;
}

export interface WorkspaceMediaItem {
  /** Workspace-relative path using forward slashes. */
  path: string;
  name: string;
  kind: "glb" | "image";
  url: string;
  mtimeMs: number;
  size: number;
}

/** JSON-RPC request envelope (Client -> Daemon). */
export interface RpcRequest {
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

/** JSON-RPC response envelope (Daemon -> Client). */
export interface RpcResponse {
  id: string;
  result?: unknown;
  error?: { code: string; message: string };
}

export interface SubagentToolStep {
  toolCallId: string;
  toolName: string;
  summary: string;
  status: "running" | "done" | "error";
  elapsedMs?: number;
}

export interface ToolProgressSnapshot {
  phase: "queued" | "prefilling" | "thinking" | "tool" | "writing";
  statusText: string;
  turn?: number;
  maxTurns?: number;
  slotLimit?: number;
  queuePosition?: number;
  queueTotal?: number;
  startedAt: number;
  elapsedSec: number;
  thinkingChars?: number;
  textChars?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  steps?: SubagentToolStep[];
  latestSnippet?: string;
}

/** Push event envelope (Daemon -> Client). */
export type DaemonEvent =
  | {
      type: "session.state";
      sessionId: string;
      isRunning: boolean;
      statusText?: string;
    }
  | {
      type: "chat.message";
      sessionId: string;
      message: ChatMessage;
    }
  | {
      type: "chat.delta";
      sessionId: string;
      messageId: string;
      deltaKind: "text" | "thinking";
      delta: string;
    }
  | {
      type: "chat.tool_start";
      sessionId: string;
      toolCallId: string;
      toolName: string;
      args: Record<string, unknown>;
    }
  | {
      type: "chat.tool_progress";
      sessionId: string;
      toolCallId: string;
      toolName: string;
      progress: ToolProgressSnapshot;
    }
  | {
      type: "chat.tool_end";
      sessionId: string;
      toolCallId: string;
      toolName: string;
      isError: boolean;
      outputPreview: string;
    }
  | {
      type: "context.telemetry";
      sessionId: string;
      telemetry: ContextTelemetrySnapshot;
    }
  | {
      type: "permission.request";
      approval: PendingApproval;
    }
  | {
      type: "permission.resolved";
      approvalId: string;
      sessionId: string;
      approved: boolean;
    }
  | {
      type: "todos.updated";
      sessionId: string;
      todos: TodoItem[];
    };

export interface SkillSummary {
  name: string;
  description: string;
  filePath: string;
  source: "workspace" | "global";
}

export interface SessionDetailPayload {
  session: SessionRecord;
  messages: ChatMessage[];
  telemetry: ContextTelemetrySnapshot | null;
  todos: TodoItem[];
  pendingApprovals: PendingApproval[];
  projectInstructionSources: string[];
  skills: SkillSummary[];
  mcpStatuses: McpServerStatus[];
}
