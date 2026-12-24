export interface WarmCompactionModelInfo {
  id: string;
  api?: string;
  baseUrl?: string;
  contextWindow: number;
}

export interface HistoryMessageLike {
  role: string;
  timestamp?: number;
  toolCallId?: string;
  content?: unknown;
}

export interface CachedCompactionPrompt {
  model: string;
  baseUrl: string;
  payload: Record<string, unknown>;
  messages: Array<Record<string, unknown> & { role: string }>;
  history: string[];
  inputTokens: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Generalized warm-compaction eligibility:
 * Unlike the localhost-only guard, supports local loopback, LAN/self-hosted
 * OpenAI-compatible servers (llama.cpp, vLLM, SGLang, Ollama), and cloud endpoints
 * when warmCompact is enabled.
 */
export function supportsWireCachedCompaction(model: WarmCompactionModelInfo): boolean {
  if (model.api !== "openai-completions") return false;
  if (!model.baseUrl) return false;
  try {
    const url = new URL(model.baseUrl);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export function historyKey(message: HistoryMessageLike): string {
  const toolCallId = message.role === "toolResult" ? (message.toolCallId ?? "") : "";
  return JSON.stringify([message.role, message.timestamp ?? 0, toolCallId]);
}

export function serializeUnseenMessages(messages: readonly HistoryMessageLike[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    let body = "";
    if (typeof m.content === "string") {
      body = m.content;
    } else if (Array.isArray(m.content)) {
      body = m.content
        .map((block) => {
          if (!isRecord(block)) return "";
          if (block.type === "text" && typeof block.text === "string") return block.text;
          if (block.type === "toolCall" && typeof block.name === "string") {
            return `[toolCall ${block.name}(${JSON.stringify(block.arguments ?? {}).slice(0, 400)})]`;
          }
          if (block.type === "image") return "[image]";
          return "";
        })
        .filter(Boolean)
        .join("\n");
    }
    if (body.trim()) {
      lines.push(`[${m.role}]\n${body.trim()}`);
    }
  }
  return lines.join("\n\n");
}

export function captureCompactionPrompt(
  model: WarmCompactionModelInfo,
  payload: unknown,
  input: readonly HistoryMessageLike[],
): CachedCompactionPrompt | undefined {
  if (
    !isRecord(payload) ||
    payload.model !== model.id ||
    (payload.n !== undefined && payload.n !== 1) ||
    (payload.tool_choice !== undefined && payload.tool_choice !== "auto") ||
    payload.response_format !== undefined ||
    !Array.isArray(payload.messages) ||
    !payload.messages.every(
      (message): message is Record<string, unknown> & { role: string } =>
        isRecord(message) && typeof message.role === "string",
    )
  ) {
    return undefined;
  }
  return {
    model: model.id,
    baseUrl: model.baseUrl ?? "",
    payload,
    messages: payload.messages,
    history: input.filter((message) => message.role !== "system").map(historyKey),
    inputTokens: 0,
  };
}

export function buildWarmCompactionInstruction(enableTextCheckpoint: boolean): string {
  return (
    "Compaction checkpoint: summarize our work so far so we can continue cleanly in a compacted context. " +
    "Include: (1) task goal and exact required deliverable file paths/formats, " +
    "(2) verified findings, equations, parameters, and numbers already extracted from files, " +
    "(3) files created or modified so far, and " +
    "(4) exact next steps remaining. " +
    "Use the latest tool results to distinguish confirmed findings from work still pending. " +
    "Be concise, preserve exact paths, values, and units, and do not call any tools." +
    (enableTextCheckpoint
      ? " Add a short Open reasoning section, up to about 800 tokens. Preserve unresolved hypotheses, why consequential alternatives were ruled out, and the observation or calculation needed to decide next. State what is provisional. Carry forward useful conclusions without quoting private reasoning or entire tool results."
      : "")
  );
}

/**
 * Reuses the exact wire-level KV-cached message prefix from the last request and
 * appends only unseen trailing messages + the compaction checkpoint instruction.
 */
export function buildCachedCompactionRequest(
  cached: CachedCompactionPrompt,
  model: WarmCompactionModelInfo,
  conversationMessages: readonly HistoryMessageLike[],
  instruction: string,
  maxTokens: number,
): { payload: Record<string, unknown>; text: string; maxTokens: number } | undefined {
  if (
    cached.model !== model.id ||
    cached.baseUrl !== (model.baseUrl ?? "") ||
    cached.inputTokens <= 0 ||
    cached.history.length === 0
  ) {
    return undefined;
  }

  const conversation = conversationMessages.filter((message) => message.role !== "system");
  const positions = new Map(cached.history.map((key, index) => [key, index]));
  let covered = 0;
  let previous = -1;
  for (const message of conversation) {
    const position = positions.get(historyKey(message));
    if (position === undefined) break;
    if (position <= previous) return undefined;
    previous = position;
    covered += 1;
  }
  if (covered === 0) return undefined;
  const unseen = conversation.slice(covered);
  if (unseen.some((message) => positions.has(historyKey(message)))) return undefined;

  const tail = serializeUnseenMessages(unseen);
  const text = tail
    ? `Recent messages since the last model request follow. Treat them as conversation history.\n\n${tail}\n\n${instruction}`
    : instruction;

  const remaining =
    model.contextWindow -
    cached.inputTokens -
    Math.ceil(Buffer.byteLength(text, "utf8") / 2) -
    256;
  const output = Math.min(maxTokens, remaining);
  if (output < Math.min(1024, maxTokens)) return undefined;

  const { max_tokens: _mt, max_completion_tokens: _mct, ...payload } = cached.payload;
  return {
    text,
    maxTokens: output,
    payload: {
      ...payload,
      messages: [...cached.messages, { role: "user", content: text }],
      ...(cached.payload.max_completion_tokens === undefined
        ? { max_tokens: output }
        : { max_completion_tokens: output }),
    },
  };
}
