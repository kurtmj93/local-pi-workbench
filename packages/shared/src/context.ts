export interface ContextTelemetrySnapshot {
  requestNumber: number;
  contextWindow: number;
  /** Provider-reported total input tokens from last completed response (input + cacheRead + cacheWrite). */
  lastInputTokens: number;
  lastOutputTokens: number;
  lastCacheReadTokens: number;
  lastCacheWriteTokens: number;
  /** Estimated tokens for the outgoing context payload. */
  estimatedTokens: number;
  /** 0..100 percentage of prompt tokens served from KV cache, or null if unavailable. */
  kvCacheHitRate: number | null;
  messageCount: number;
  totalChars: number;
  totalCompactions?: number;
  updatedAt: number;
}
