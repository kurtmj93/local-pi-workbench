export type ContextPruningPresetId =
  | "local-tight"
  | "local-large"
  | "cloud"
  | "off"
  | "custom";

export interface ContextPruningConfig {
  preset: ContextPruningPresetId;
  enabled: boolean;
  /** Number of most recent text tool results kept verbatim. */
  keepRecent: number;
  /** Minimum character length for a text tool result to be eligible for stubbing. */
  minChars: number;
  /** Minimum accumulated prunable chars before flushing a batch (preserves KV cache). */
  batchChars: number;
  /** Maximum recent image tool results kept live (within imageMaxAgeTools). */
  keepRecentImages: number;
  /** Images older than this many trailing tool calls age out (0 = count-only). */
  imageMaxAgeTools: number;
  /** Equivalent char weight counted per prunable image toward batchChars. */
  imageWeightChars: number;
  /** Number of recent assistant turns whose unsigned thinking stays live (-1 disables thinking pruning). */
  keepRecentThinking: number;
  /** Minimum unsigned thinking chars in an assistant turn before it becomes prunable. */
  minThinkingChars: number;
  /** Preserve unsigned thinking on assistant turns immediately following image reads or user images (default true). */
  preserveVisionThinking?: boolean;
  /** Reuse live KV-cached prefix when compacting instead of cold-prefilling. */
  warmCompact: boolean;
  /** Max summary output tokens during warm compaction. */
  warmCompactMaxTokens: number;
  /** Build deterministic text checkpoint preserving pinned reads, latest error, and checklist. */
  enableTextCheckpoint: boolean;
  /** Compact automatically at this fraction of safe context budget (default 0.9). */
  autoCompactRatio: number;
  /** Extra basename/path regex patterns protected from stubbing (in addition to task/facts/corpus_index.md). */
  protectedPaths: string[];
}

export interface ContextTelemetrySnapshot {
  requestNumber: number;
  contextWindow: number;
  /** Provider-reported total input tokens from last completed response (input + cacheRead + cacheWrite). */
  lastInputTokens: number;
  lastOutputTokens: number;
  lastCacheReadTokens: number;
  lastCacheWriteTokens: number;
  /** Estimated tokens for the outgoing pruned context. */
  estimatedTokens: number;
  /** 0..100 percentage of prompt tokens served from KV cache, or null if unavailable. */
  kvCacheHitRate: number | null;
  messageCount: number;
  assistantMessages: number;
  totalChars: number;
  activeThinkingChars: number;
  toolResultChars: number;
  activeImageCount: number;
  /** Accumulated eligible-but-not-yet-flushed chars waiting for batchChars. */
  pendingPruneChars: number;
  batchChars: number;
  totalStubbed: number;
  totalPrunedThinking: number;
  totalAgedImages: number;
  totalCompactions: number;
  updatedAt: number;
}

export type ContextEventKind = "context_prune" | "warm_compact" | "cold_compact" | "context_overflow";

export interface ContextEventRecord {
  id: string;
  kind: ContextEventKind;
  timestamp: number;
  summary: string;
  details: Record<string, unknown>;
}
