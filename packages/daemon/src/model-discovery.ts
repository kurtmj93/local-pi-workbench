import type { DiscoveredModel, ProviderProfile } from "@pi-workbench/shared";

/**
 * Queries the provider's model listing endpoint (`/v1/models`, llama.cpp `/props`,
 * Anthropic `/v1/models`, or Gemini `/models`) so users can pick models with one click.
 */
export async function discoverModelsForProfile(
  profile: Pick<ProviderProfile, "kind" | "baseUrl" | "apiKey">,
  timeoutMs = 8_000,
): Promise<DiscoveredModel[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const base = profile.baseUrl.trim().replace(/\/+$/, "");

    if (profile.kind === "gemini") {
      const root = base || "https://generativelanguage.googleapis.com/v1beta";
      const url = `${root}/models?key=${encodeURIComponent(profile.apiKey.trim())}`;
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`Gemini /models returned HTTP ${res.status}`);
      const body = (await res.json()) as {
        models?: Array<{ name?: string; displayName?: string; inputTokenLimit?: number }>;
      };
      return (body.models ?? [])
        .map((m) => ({
          id: String(m.name ?? "").replace(/^models\//, ""),
          name: m.displayName,
          contextWindow: typeof m.inputTokenLimit === "number" ? m.inputTokenLimit : undefined,
        }))
        .filter((m) => m.id.length > 0);
    }

    if (profile.kind === "anthropic") {
      const root = (base || "https://api.anthropic.com").replace(/\/v1$/i, "");
      const res = await fetch(`${root}/v1/models`, {
        headers: {
          "x-api-key": profile.apiKey.trim(),
          "anthropic-version": "2023-06-01",
        },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`Anthropic /v1/models returned HTTP ${res.status}`);
      const body = (await res.json()) as {
        data?: Array<{ id?: string; display_name?: string }>;
      };
      return (body.data ?? [])
        .map((m) => ({ id: String(m.id ?? ""), name: m.display_name }))
        .filter((m) => m.id.length > 0);
    }

    // OpenAI / OpenAI-compatible (llama.cpp, vLLM, SGLang, Ollama, OpenRouter)
    const root = base || "http://127.0.0.1:8080/v1";
    const headers: Record<string, string> = {};
    if (profile.apiKey.trim() && profile.apiKey.trim() !== "local") {
      headers.Authorization = `Bearer ${profile.apiKey.trim()}`;
    }

    // Best-effort llama.cpp /props lookup to infer live loaded n_ctx!
    let llamaCtx: number | undefined;
    if (profile.kind === "openai-compatible") {
      try {
        const propsUrl = root.replace(/\/v1$/i, "") + "/props";
        const pr = await fetch(propsUrl, { signal: controller.signal });
        if (pr.ok) {
          const props = (await pr.json()) as {
            default_generation_settings?: { n_ctx?: number };
          };
          const nCtx = props.default_generation_settings?.n_ctx;
          if (typeof nCtx === "number" && nCtx >= 2048) llamaCtx = nCtx;
        }
      } catch {
        // Not llama.cpp; ignore.
      }
    }

    const res = await fetch(`${root}/models`, { headers, signal: controller.signal });
    if (!res.ok) throw new Error(`${root}/models returned HTTP ${res.status}`);
    const body = (await res.json()) as {
      data?: Array<{
        id?: string;
        max_model_len?: number;
        context_length?: number;
        meta?: { n_ctx_train?: number };
      }>;
    };
    return (body.data ?? [])
      .map((m) => ({
        id: String(m.id ?? ""),
        contextWindow:
          llamaCtx ??
          (typeof m.max_model_len === "number"
            ? m.max_model_len
            : typeof m.context_length === "number"
              ? m.context_length
              : typeof m.meta?.n_ctx_train === "number"
                ? m.meta.n_ctx_train
                : undefined),
      }))
      .filter((m) => m.id.length > 0);
  } finally {
    clearTimeout(timer);
  }
}
