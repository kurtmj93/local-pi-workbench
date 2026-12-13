import type { ContextTelemetrySnapshot } from "@pi-workbench/shared";

const CHARS_PER_TOKEN = 4;
const TOKENS_PER_IMAGE = 1200;

export interface PayloadAnalysis {
  messageCount: number;
  assistantMessages: number;
  totalChars: number;
  activeThinkingChars: number;
  toolResultChars: number;
  activeImageCount: number;
  estimatedTokens: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Counts CJK characters (which tokenize at ~1 token/char vs 0.25 for ASCII).
 */
export function countCjkChars(text: string): number {
  let count = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0x3400 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      count += 1;
    }
  }
  return count;
}

function countImagesInContent(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let count = 0;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "image" || block.type === "image_url") count += 1;
  }
  return count;
}

function thinkingCharsInMessage(msg: Record<string, unknown>): number {
  let chars = 0;
  const wireReasoning = msg.reasoning_content ?? msg.reasoning ?? msg.reasoning_text;
  if (typeof wireReasoning === "string") {
    chars += wireReasoning.length;
  }
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (isRecord(block) && block.type === "thinking" && typeof block.thinking === "string") {
        chars += block.thinking.length;
      }
    }
  }
  return chars;
}

function safeJsonLength(val: unknown): number {
  try {
    return JSON.stringify(val)?.length ?? 0;
  } catch {
    return 0;
  }
}

function textCharsWithoutBase64(content: unknown): { chars: number; cjk: number } {
  if (typeof content === "string") {
    return { chars: content.length, cjk: countCjkChars(content) };
  }
  if (!Array.isArray(content)) return { chars: 0, cjk: 0 };
  let chars = 0;
  let cjk = 0;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      chars += block.text.length;
      cjk += countCjkChars(block.text);
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      chars += block.thinking.length;
      cjk += countCjkChars(block.thinking);
    } else if (block.type === "toolCall" || block.type === "tool_use") {
      const s = JSON.stringify(block.arguments ?? block.input ?? "");
      chars += (typeof block.name === "string" ? block.name.length : 0) + s.length;
      cjk += countCjkChars(s);
    }
  }
  return { chars, cjk };
}

/**
 * Inspects either an internal `AgentMessage[]` list or an outgoing provider wire
 * `payload.messages` array for live GUI context breakdown and token estimation.
 */
export function analyzeMessages(messages: readonly unknown[]): PayloadAnalysis {
  let assistantMessages = 0;
  let totalChars = 0;
  let activeThinkingChars = 0;
  let toolResultChars = 0;
  let activeImageCount = 0;
  let totalCjk = 0;

  for (const raw of messages) {
    if (!isRecord(raw)) continue;
    const role = String(raw.role ?? "");
    const imgs = countImagesInContent(raw.content);
    activeImageCount += imgs;

    const { chars: contentChars, cjk } = textCharsWithoutBase64(raw.content);
    totalCjk += cjk;

    if (role === "assistant") {
      assistantMessages += 1;
      const thinkChars = thinkingCharsInMessage(raw);
      activeThinkingChars += thinkChars;
      // If reasoning is stored at top-level (wire payload), add to totalChars
      const topReasoning = raw.reasoning_content ?? raw.reasoning ?? raw.reasoning_text;
      totalChars += contentChars + (typeof topReasoning === "string" ? topReasoning.length : 0);
      if (Array.isArray(raw.tool_calls)) {
        totalChars += safeJsonLength(raw.tool_calls);
      }
    } else if (role === "tool" || role === "toolResult") {
      toolResultChars += contentChars;
      totalChars += contentChars;
    } else {
      totalChars += contentChars;
    }
  }

  const estimatedTokens =
    Math.ceil(totalChars / CHARS_PER_TOKEN) +
    Math.ceil(totalCjk * 0.75) +
    activeImageCount * TOKENS_PER_IMAGE;

  return {
    messageCount: messages.length,
    assistantMessages,
    totalChars,
    activeThinkingChars,
    toolResultChars,
    activeImageCount,
    estimatedTokens,
  };
}

export function calculateKvCacheHitRate(
  inputTokens: number,
  cacheReadTokens: number,
): number | null {
  const denom = inputTokens + cacheReadTokens;
  if (denom <= 0) return null;
  return Math.round((cacheReadTokens / denom) * 1000) / 10;
}

export function buildTelemetrySnapshot(params: {
  requestNumber: number;
  contextWindow: number;
  analysis: PayloadAnalysis;
  lastInputTokens: number;
  lastOutputTokens: number;
  lastCacheReadTokens: number;
  lastCacheWriteTokens: number;
  pendingPruneChars: number;
  batchChars: number;
  totalStubbed: number;
  totalPrunedThinking: number;
  totalAgedImages: number;
  totalCompactions: number;
}): ContextTelemetrySnapshot {
  const totalPromptInput =
    params.lastInputTokens + params.lastCacheReadTokens + params.lastCacheWriteTokens;
  return {
    requestNumber: params.requestNumber,
    contextWindow: params.contextWindow,
    lastInputTokens: totalPromptInput,
    lastOutputTokens: params.lastOutputTokens,
    lastCacheReadTokens: params.lastCacheReadTokens,
    lastCacheWriteTokens: params.lastCacheWriteTokens,
    estimatedTokens: params.analysis.estimatedTokens,
    kvCacheHitRate: calculateKvCacheHitRate(
      params.lastInputTokens + params.lastCacheWriteTokens,
      params.lastCacheReadTokens,
    ),
    messageCount: params.analysis.messageCount,
    assistantMessages: params.analysis.assistantMessages,
    totalChars: params.analysis.totalChars,
    activeThinkingChars: params.analysis.activeThinkingChars,
    toolResultChars: params.analysis.toolResultChars,
    activeImageCount: params.analysis.activeImageCount,
    pendingPruneChars: params.pendingPruneChars,
    batchChars: params.batchChars,
    totalStubbed: params.totalStubbed,
    totalPrunedThinking: params.totalPrunedThinking,
    totalAgedImages: params.totalAgedImages,
    totalCompactions: params.totalCompactions,
    updatedAt: Date.now(),
  };
}
