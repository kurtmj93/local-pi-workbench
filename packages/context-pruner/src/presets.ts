import type {
  ContextPruningConfig,
  ContextPruningPresetId,
  ProviderKind,
} from "@pi-workbench/shared";

export const CONTEXT_PRESETS: Record<Exclude<ContextPruningPresetId, "custom">, ContextPruningConfig> = {
  "local-tight": {
    preset: "local-tight",
    enabled: true,
    keepRecent: 6,
    minChars: 1000,
    batchChars: 40_000,
    keepRecentImages: 3,
    imageMaxAgeTools: 12,
    imageWeightChars: 12_000,
    keepRecentThinking: 12,
    minThinkingChars: 400,
    preserveVisionThinking: true,
    warmCompact: true,
    warmCompactMaxTokens: 16_384,
    enableTextCheckpoint: true,
    autoCompactRatio: 0.9,
    protectedPaths: [],
  },
  "local-large": {
    preset: "local-large",
    enabled: true,
    keepRecent: 8,
    minChars: 1200,
    batchChars: 60_000,
    keepRecentImages: 4,
    imageMaxAgeTools: 16,
    imageWeightChars: 12_000,
    keepRecentThinking: 16,
    minThinkingChars: 400,
    preserveVisionThinking: true,
    warmCompact: true,
    warmCompactMaxTokens: 24_576,
    enableTextCheckpoint: true,
    autoCompactRatio: 0.9,
    protectedPaths: [],
  },
  cloud: {
    preset: "cloud",
    enabled: true,
    keepRecent: 8,
    minChars: 1500,
    batchChars: 100_000,
    keepRecentImages: 4,
    imageMaxAgeTools: 16,
    imageWeightChars: 12_000,
    // Safe on cloud: only unsigned openai-completions thinking is ever pruned;
    // Anthropic/Gemini signed blocks are strictly untouched.
    keepRecentThinking: 12,
    minThinkingChars: 400,
    preserveVisionThinking: true,
    warmCompact: true,
    warmCompactMaxTokens: 24_576,
    enableTextCheckpoint: false,
    autoCompactRatio: 0.9,
    protectedPaths: [],
  },
  off: {
    preset: "off",
    enabled: false,
    keepRecent: 6,
    minChars: 1000,
    batchChars: 40_000,
    keepRecentImages: 3,
    imageMaxAgeTools: 12,
    imageWeightChars: 12_000,
    keepRecentThinking: -1,
    minThinkingChars: 400,
    preserveVisionThinking: true,
    warmCompact: true,
    warmCompactMaxTokens: 24_576,
    enableTextCheckpoint: false,
    autoCompactRatio: 0.9,
    protectedPaths: [],
  },
};

export function defaultPresetForModel(
  kind: ProviderKind,
  contextWindow: number,
): Exclude<ContextPruningPresetId, "custom"> {
  if (kind === "anthropic" || kind === "gemini" || kind === "openai" || contextWindow >= 200_000) {
    return "cloud";
  }
  if (contextWindow >= 160_000) {
    return "local-large";
  }
  return "local-tight";
}

export function resolvePruningConfig(
  input?: Partial<ContextPruningConfig> | null,
): ContextPruningConfig {
  const presetId = input?.preset ?? "local-tight";
  const base =
    presetId === "custom"
      ? CONTEXT_PRESETS["local-tight"]
      : CONTEXT_PRESETS[presetId] ?? CONTEXT_PRESETS["local-tight"];
  return {
    ...base,
    ...input,
    preset: presetId,
    preserveVisionThinking: input?.preserveVisionThinking ?? base.preserveVisionThinking ?? true,
    protectedPaths: Array.isArray(input?.protectedPaths)
      ? input.protectedPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      : [...base.protectedPaths],
  };
}
