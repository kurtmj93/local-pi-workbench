import {
  createModels,
  createProvider,
  type Api,
  type Model,
  type Models,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { ProviderProfile } from "@pi-workbench/shared";

function normalizeAnthropicBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return trimmed.replace(/\/v1$/i, "") || trimmed;
}

export function buildPiModelBinding(profile: ProviderProfile): {
  models: Models;
  model: Model<Api>;
  api: Api;
} {
  let api: Api;
  let adapter: ProviderStreams;
  let baseUrl = profile.baseUrl.trim();

  switch (profile.kind) {
    case "anthropic":
      api = "anthropic-messages";
      adapter = anthropicMessagesApi();
      baseUrl = normalizeAnthropicBaseUrl(baseUrl || "https://api.anthropic.com");
      break;
    case "gemini":
      api = "google-generative-ai";
      adapter = googleGenerativeAIApi();
      baseUrl = baseUrl || "https://generativelanguage.googleapis.com/v1beta";
      break;
    case "openai":
      api = "openai-completions";
      adapter = openAICompletionsApi();
      baseUrl = baseUrl || "https://api.openai.com/v1";
      break;
    case "openai-compatible":
    default:
      api = "openai-completions";
      adapter = openAICompletionsApi();
      baseUrl = baseUrl || "http://127.0.0.1:8080/v1";
      break;
  }

  const providerId = profile.id;
  const inputModalities: Array<"text" | "image"> = profile.supportsImages
    ? ["text", "image"]
    : ["text"];

  const model = {
    id: profile.modelId,
    name: profile.name,
    api,
    provider: providerId,
    baseUrl,
    reasoning: profile.supportsReasoning,
    // Opt into native `xhigh` reasoning_effort on OpenAI-compatible/OpenAI endpoints
    // (pi-ai otherwise clamps `xhigh` down to `high` when thinkingLevelMap.xhigh is undefined).
    ...(profile.supportsReasoning && api === "openai-completions"
      ? { thinkingLevelMap: { xhigh: "xhigh" } }
      : {}),
    input: inputModalities,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: Math.max(4096, profile.contextWindow || 131_072),
    maxTokens: Math.max(1024, profile.maxTokens || 16_384),
  } as Model<Api>;

  const apiKey = profile.apiKey.trim() || "local-no-key";
  const models = createModels({
    authContext: { env: async () => undefined, fileExists: async () => false },
  });
  models.setProvider(
    createProvider({
      id: providerId,
      name: profile.name,
      baseUrl,
      models: [model],
      auth: {
        apiKey: {
          name: `${profile.name} API key`,
          resolve: async () => ({ auth: { apiKey } }),
        },
      },
      api: adapter,
    }),
  );

  return { models, model, api };
}
