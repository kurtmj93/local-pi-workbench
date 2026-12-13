import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface PruneOptions {
  keepRecent: number;
  minChars: number;
  batchChars: number;
  keepRecentImages?: number;
  imageMaxAgeTools?: number;
  imageWeightChars?: number;
  keepRecentThinking?: number;
  minThinkingChars?: number;
  preserveVisionThinking?: boolean;
  protectedIds?: ReadonlySet<string>;
  pathByCallId?: ReadonlyMap<string, string>;
  protectedPaths?: readonly string[];
}

export interface PruneResult<T = unknown> {
  messages: T[];
  changed: boolean;
  newlyStubbed: number;
  savedChars: number;
  prunedThinking: number;
  savedThinkingChars: number;
  agedImages: number;
  /** Accumulated eligible-but-not-yet-flushed chars after this pass (0 right after a flush). */
  pendingChars: number;
  /** Number of currently stubbed entries in stubCache (text + images + thinking). */
  totalStubbed: number;
}

export const DEFAULT_PRUNE_KEEP_RECENT_IMAGES = 3;
export const DEFAULT_PRUNE_IMAGE_MAX_AGE_TOOLS = 12;
export const DEFAULT_PRUNE_IMAGE_WEIGHT_CHARS = 12_000;
export const DEFAULT_PRUNE_KEEP_RECENT_THINKING = 12;
export const DEFAULT_PRUNE_MIN_THINKING_CHARS = 400;
export const DEFAULT_PRESERVE_VISION_THINKING = true;

export const UNSIGNED_THINKING_SIGNATURES = new Set([
  "",
  "reasoning",
  "reasoning_content",
  "reasoning_text",
]);

export const PRUNED_THINKING_MARKER = "__PRUNED_THINKING__";
export const PRUNED_IMAGE_PREFIX = "[pruned old image read";

const DEFAULT_PROTECTED_PATH_RE = /(?:^|[\\/])(?:task|facts|corpus_index)\.md$/i;

export function loadStubCache(filePath: string): Map<string, string> {
  const cache = new Map<string, string>();
  if (!filePath) return cache;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof v === "string") cache.set(k, v);
      }
    }
  } catch {
    // No persisted cache yet or unreadable; start empty.
  }
  return cache;
}

export function saveStubCache(filePath: string, cache: Map<string, string>): void {
  if (!filePath) return;
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(cache.entries())), "utf8");
    renameSync(tmp, filePath);
  } catch {
    // Ignore non-fatal cache persistence errors.
  }
}

export function countStubCategories(cache: ReadonlyMap<string, string>): {
  total: number;
  thinking: number;
  images: number;
  toolOutputs: number;
} {
  let thinking = 0;
  let images = 0;
  let toolOutputs = 0;
  for (const val of cache.values()) {
    if (val === PRUNED_THINKING_MARKER) thinking += 1;
    else if (val.startsWith(PRUNED_IMAGE_PREFIX)) images += 1;
    else toolOutputs += 1;
  }
  return { total: cache.size, thinking, images, toolOutputs };
}

export function isUnsignedThinkingSignature(sig: unknown): boolean {
  if (sig === undefined || sig === null) return true;
  return typeof sig === "string" && UNSIGNED_THINKING_SIGNATURES.has(sig);
}

export function isThinkingPrunableApi(api: unknown): boolean {
  return api === undefined || api === null || api === "" || api === "openai-completions";
}

function hasNonThinkingAssistantContent(content: unknown[]): boolean {
  return content.some((block) => {
    if (!block || typeof block !== "object") return false;
    const b = block as Record<string, unknown>;
    if (b.type === "toolCall" || b.type === "tool_use") return true;
    if (b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0) return true;
    if (b.type === "thinking" && !isUnsignedThinkingSignature(b.thinkingSignature)) return true;
    return false;
  });
}

function getUnsignedThinkingChars(content: unknown[]): number {
  let chars = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (
      b.type === "thinking" &&
      typeof b.thinking === "string" &&
      isUnsignedThinkingSignature(b.thinkingSignature)
    ) {
      chars += b.thinking.length;
    }
  }
  return chars;
}

function getAssistantThinkingKey(
  msg: Record<string, unknown>,
  content: unknown[],
  idx: number,
): string {
  for (const block of content) {
    if (block && typeof block === "object") {
      const b = block as Record<string, unknown>;
      if (
        (b.type === "toolCall" || b.type === "tool_use") &&
        typeof b.id === "string" &&
        b.id.length > 0
      ) {
        return `think:${b.id}`;
      }
    }
  }
  if (typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)) {
    return `think:ts:${msg.timestamp}`;
  }
  if (typeof msg.id === "string" && msg.id.length > 0) {
    return `think:id:${msg.id}`;
  }
  return `think:idx:${idx}`;
}

/**
 * Returns true if the assistant turn at `assistantIdx` immediately follows an image
 * read (`read` image, `inspect_drawing`, already-stubbed image read, or user image
 * message). Those turns often transcribe visual details exclusively inside `<thinking>`,
 * so preserving their reasoning prevents visual amnesia once the raw image ages out.
 */
function followsImageMessage(
  messages: unknown[],
  assistantIdx: number,
  infoByIdx: ReadonlyMap<number, { text: string; hasImage: boolean; imageCount: number }>,
  stubCache: ReadonlyMap<string, string>,
): boolean {
  for (let j = assistantIdx - 1; j >= 0; j -= 1) {
    const prev = messages[j] as Record<string, unknown> | null;
    if (!prev || typeof prev !== "object") continue;
    if (prev.role === "assistant") break;
    if (prev.role === "toolResult" || prev.role === "tool") {
      const info = infoByIdx.get(j);
      if (info?.hasImage) return true;
      const toolName = String(prev.toolName ?? prev.name ?? "");
      if (toolName === "inspect_drawing") return true;
      if (info?.text.startsWith(PRUNED_IMAGE_PREFIX)) return true;
      const prevKey = String(prev.toolCallId ?? prev.tool_call_id ?? `idx:${j}`);
      if (stubCache.get(prevKey)?.startsWith(PRUNED_IMAGE_PREFIX)) return true;
    } else if (prev.role === "user") {
      if (getMessageTextInfo(prev.content).hasImage) return true;
    }
  }
  return false;
}

export function getMessageTextInfo(content: unknown): {
  text: string;
  hasImage: boolean;
  imageCount: number;
} {
  if (typeof content === "string") {
    return { text: content, hasImage: false, imageCount: 0 };
  }
  if (Array.isArray(content)) {
    let imageCount = 0;
    const parts: string[] = [];
    for (const block of content) {
      if (block && typeof block === "object") {
        const b = block as Record<string, unknown>;
        if (b.type === "image") imageCount += 1;
        else if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
      }
    }
    return { text: parts.join("\n"), hasImage: imageCount > 0, imageCount };
  }
  return { text: "", hasImage: false, imageCount: 0 };
}

function withReplacedText(
  msg: Record<string, unknown>,
  stubText: string,
): Record<string, unknown> {
  if (typeof msg.content === "string") {
    return { ...msg, content: stubText };
  }
  return { ...msg, content: [{ type: "text", text: stubText }] };
}

function isProtectedPath(itemPath: string, extraPatterns?: readonly string[]): boolean {
  if (!itemPath) return false;
  if (DEFAULT_PROTECTED_PATH_RE.test(itemPath)) return true;
  if (!extraPatterns || extraPatterns.length === 0) return false;
  const normalized = itemPath.replace(/\\/g, "/");
  for (const pat of extraPatterns) {
    if (!pat) continue;
    try {
      if (new RegExp(pat, "i").test(normalized)) return true;
    } catch {
      if (normalized.toLowerCase().includes(pat.toLowerCase())) return true;
    }
  }
  return false;
}

/**
 * KV-cache-preserving batched pruner:
 * - Stubs large old text tool outputs once accumulated pending chars >= batchChars.
 * - Ages out old images (beyond keepRecentImages OR older than imageMaxAgeTools).
 * - Strips old unsigned assistant `<thinking>` blocks on openai-completions turns
 *   while strictly preserving signed Anthropic/Gemini thinking and thinking-only turns.
 * - Persists stub decisions in `stubCache` so prompt prefixes stay byte-identical
 *   between batch flushes and across repair/continue turns.
 */
export function pruneOldToolResults<T>(
  messages: T[],
  stubCache: Map<string, string>,
  opts: PruneOptions,
): PruneResult<T> {
  const toolIndices: number[] = [];
  const imageToolIndices: number[] = [];
  const assistantIndices: number[] = [];
  const infoByIdx = new Map<number, { text: string; hasImage: boolean; imageCount: number }>();

  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i] as Record<string, unknown> | null;
    if (!m || typeof m !== "object") continue;
    if (m.role === "toolResult" || m.role === "tool") {
      toolIndices.push(i);
      const info = getMessageTextInfo(m.content);
      infoByIdx.set(i, info);
      if (info.hasImage) imageToolIndices.push(i);
    } else if (m.role === "assistant" && Array.isArray(m.content)) {
      assistantIndices.push(i);
    }
  }

  const keepRecentImages = opts.keepRecentImages ?? DEFAULT_PRUNE_KEEP_RECENT_IMAGES;
  const imageMaxAgeTools = opts.imageMaxAgeTools ?? DEFAULT_PRUNE_IMAGE_MAX_AGE_TOOLS;
  const imageWeightChars = opts.imageWeightChars ?? DEFAULT_PRUNE_IMAGE_WEIGHT_CHARS;
  const keepRecentThinking = opts.keepRecentThinking ?? DEFAULT_PRUNE_KEEP_RECENT_THINKING;
  const minThinkingChars = opts.minThinkingChars ?? DEFAULT_PRUNE_MIN_THINKING_CHARS;
  const preserveVisionThinking = opts.preserveVisionThinking ?? DEFAULT_PRESERVE_VISION_THINKING;
  const thinkingPruningEnabled = Number.isFinite(keepRecentThinking) && keepRecentThinking >= 0;

  const recentImageAgeIdx =
    imageMaxAgeTools > 0
      ? new Set(toolIndices.slice(Math.max(0, toolIndices.length - imageMaxAgeTools)))
      : null;
  const protectedImageIdx = new Set(
    (keepRecentImages > 0 ? imageToolIndices.slice(-keepRecentImages) : []).filter(
      (idx) => recentImageAgeIdx === null || recentImageAgeIdx.has(idx),
    ),
  );
  const cutoff = Math.max(0, toolIndices.length - Math.max(0, opts.keepRecent));
  const recentTextIdx = new Set(toolIndices.slice(cutoff));
  const thinkingCutoff = thinkingPruningEnabled
    ? Math.max(0, assistantIndices.length - keepRecentThinking)
    : assistantIndices.length;
  const recentThinkingIdx = new Set(assistantIndices.slice(thinkingCutoff));

  const candidates: Array<{
    idx: number;
    key: string;
    toolName: string;
    text: string;
    hasImage: boolean;
    imgPath: string;
  }> = [];
  const thinkingCandidates: Array<{
    idx: number;
    key: string;
    thinkingChars: number;
  }> = [];
  let pendingChars = 0;

  for (const idx of toolIndices) {
    const m = messages[idx] as Record<string, unknown>;
    const key = String(m.toolCallId ?? m.tool_call_id ?? `idx:${idx}`);
    if (stubCache.has(key)) continue;
    if (opts.protectedIds?.has(key)) continue;
    const details = m.details as Record<string, unknown> | undefined;
    const itemPath =
      opts.pathByCallId?.get(key) ?? (typeof details?.path === "string" ? details.path : "");
    if (isProtectedPath(itemPath, opts.protectedPaths)) continue;

    const info = infoByIdx.get(idx) ?? { text: "", hasImage: false, imageCount: 0 };
    if (info.hasImage) {
      if (protectedImageIdx.has(idx)) continue;
      const toolName = String(m.toolName ?? m.name ?? "tool");
      candidates.push({ idx, key, toolName, text: info.text, hasImage: true, imgPath: itemPath });
      pendingChars += imageWeightChars;
      continue;
    }
    if (recentTextIdx.has(idx)) continue;
    if (info.text.length < opts.minChars) continue;
    const toolName = String(m.toolName ?? m.name ?? "tool");
    candidates.push({ idx, key, toolName, text: info.text, hasImage: false, imgPath: itemPath });
    pendingChars += info.text.length;
  }

  if (thinkingPruningEnabled) {
    for (const idx of assistantIndices) {
      if (recentThinkingIdx.has(idx)) continue;
      if (preserveVisionThinking && followsImageMessage(messages, idx, infoByIdx, stubCache)) {
        continue;
      }
      const m = messages[idx] as Record<string, unknown>;
      if (!isThinkingPrunableApi(m.api)) continue;
      const content = m.content as unknown[];
      if (!hasNonThinkingAssistantContent(content)) continue;
      const key = getAssistantThinkingKey(m, content, idx);
      if (stubCache.has(key)) continue;
      const thinkingChars = getUnsignedThinkingChars(content);
      if (thinkingChars < minThinkingChars) continue;
      thinkingCandidates.push({ idx, key, thinkingChars });
      pendingChars += thinkingChars;
    }
  }

  let newlyStubbed = 0;
  let savedChars = 0;
  let prunedThinking = 0;
  let savedThinkingChars = 0;
  let agedImages = 0;
  let remainingPendingChars = pendingChars;

  if (pendingChars >= opts.batchChars && (candidates.length > 0 || thinkingCandidates.length > 0)) {
    for (const c of candidates) {
      let stub: string;
      if (c.hasImage) {
        const hint = c.imgPath ? ` (${c.imgPath})` : "";
        stub = `${PRUNED_IMAGE_PREFIX}${hint} to save context; re-read if needed]`;
        savedChars += imageWeightChars;
        agedImages += 1;
      } else {
        const preview = c.text.replace(/\s+/g, " ").trim().slice(0, 160);
        stub = `[pruned old ${c.toolName} output (${c.text.length} chars) to save context; preview: ${preview} ... — re-run/re-read if needed]`;
        savedChars += Math.max(0, c.text.length - stub.length);
      }
      stubCache.set(c.key, stub);
      newlyStubbed += 1;
    }
    for (const tc of thinkingCandidates) {
      stubCache.set(tc.key, PRUNED_THINKING_MARKER);
      savedChars += tc.thinkingChars;
      savedThinkingChars += tc.thinkingChars;
      newlyStubbed += 1;
      prunedThinking += 1;
    }
    remainingPendingChars = 0;
  }

  let changed = false;
  const out = messages.slice();
  for (const idx of toolIndices) {
    const m = messages[idx] as Record<string, unknown>;
    const key = String(m.toolCallId ?? m.tool_call_id ?? `idx:${idx}`);
    const stub = stubCache.get(key);
    if (stub !== undefined) {
      out[idx] = withReplacedText(m, stub) as T;
      changed = true;
    }
  }
  if (thinkingPruningEnabled) {
    for (const idx of assistantIndices) {
      const m = messages[idx] as Record<string, unknown>;
      if (!isThinkingPrunableApi(m.api)) continue;
      const content = m.content as unknown[];
      const key = getAssistantThinkingKey(m, content, idx);
      if (stubCache.get(key) === PRUNED_THINKING_MARKER) {
        const filtered = content.filter((block) => {
          if (!block || typeof block !== "object") return true;
          const b = block as Record<string, unknown>;
          return !(b.type === "thinking" && isUnsignedThinkingSignature(b.thinkingSignature));
        });
        if (filtered.length !== content.length && filtered.length > 0) {
          out[idx] = { ...m, content: filtered } as T;
          changed = true;
        }
      }
    }
  }

  return {
    messages: changed ? out : messages,
    changed,
    newlyStubbed,
    savedChars,
    prunedThinking,
    savedThinkingChars,
    agedImages,
    pendingChars: remainingPendingChars,
    totalStubbed: stubCache.size,
  };
}
