import type { DiscoveredModel, ProviderProfile } from "@pi-workbench/shared";

export interface SlotProbeResult {
  slots: number;
  source: "configured" | "props" | "slots" | "cloud" | "default-local";
}

function isLocalUrl(baseUrl: string): boolean {
  try {
    const h = new URL(baseUrl).hostname.toLowerCase();
    return (
      h === "localhost" ||
      h === "127.0.0.1" ||
      h === "::1" ||
      h === "[::1]" ||
      h.startsWith("10.") ||
      h.startsWith("192.168.") ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h)
    );
  } catch {
    return false;
  }
}

/**
 * Probes a provider profile's concurrent KV slot capacity.
 * - Explicit `profile.maxSlots >= 1` always wins.
 * - Cloud providers (Anthropic/OpenAI/Gemini or non-local OpenAI-compatible) allow 4 parallel subagents.
 * - Local OpenAI-compatible servers (Strata, llama.cpp) are probed via `/props` (`total_slots`)
 *   and `/slots` (`Array.length`), safely defaulting to 1 slot if neither endpoint responds.
 */
export async function probeServerSlots(
  profile: Pick<ProviderProfile, "kind" | "baseUrl" | "maxSlots">,
  timeoutMs = 1_500,
): Promise<SlotProbeResult> {
  if (
    typeof profile.maxSlots === "number" &&
    Number.isFinite(profile.maxSlots) &&
    profile.maxSlots >= 1
  ) {
    return { slots: Math.min(32, Math.floor(profile.maxSlots)), source: "configured" };
  }

  if (profile.kind !== "openai-compatible") {
    return { slots: 4, source: "cloud" };
  }

  const base = (profile.baseUrl || "http://127.0.0.1:8080/v1").trim().replace(/\/+$/, "");
  if (!isLocalUrl(base)) {
    return { slots: 4, source: "cloud" };
  }

  let origin: string;
  try {
    origin = new URL(base).origin;
  } catch {
    return { slots: 1, source: "default-local" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    try {
      const pr = await fetch(`${origin}/props`, { signal: controller.signal });
      if (pr.ok) {
        const props = (await pr.json()) as { total_slots?: number };
        if (typeof props.total_slots === "number" && props.total_slots >= 1) {
          return { slots: Math.min(32, Math.floor(props.total_slots)), source: "props" };
        }
      }
    } catch {
      // Fall through to /slots probe.
    }

    try {
      const sr = await fetch(`${origin}/slots`, { signal: controller.signal });
      if (sr.ok) {
        const data = (await sr.json()) as unknown;
        if (Array.isArray(data) && data.length >= 1) {
          return { slots: Math.min(32, data.length), source: "slots" };
        }
      }
    } catch {
      // Fall through to safe local default.
    }

    return { slots: 1, source: "default-local" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Queries the provider's model listing endpoint (`/v1/models`, llama.cpp/Strata `/props` & `/slots`,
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

    // OpenAI / OpenAI-compatible (llama.cpp, Strata, vLLM, SGLang, Ollama, OpenRouter)
    const root = base || "http://127.0.0.1:8080/v1";
    const headers: Record<string, string> = {};
    if (profile.apiKey.trim() && profile.apiKey.trim() !== "local") {
      headers.Authorization = `Bearer ${profile.apiKey.trim()}`;
    }

    // Best-effort llama.cpp / Strata /props + /slots lookup to infer live n_ctx & total_slots!
    let llamaCtx: number | undefined;
    let totalSlots: number | undefined;
    if (profile.kind === "openai-compatible") {
      const originRoot = root.replace(/\/v1$/i, "");
      try {
        const pr = await fetch(`${originRoot}/props`, { signal: controller.signal });
        if (pr.ok) {
          const props = (await pr.json()) as {
            default_generation_settings?: { n_ctx?: number };
            total_slots?: number;
          };
          const nCtx = props.default_generation_settings?.n_ctx;
          if (typeof nCtx === "number" && nCtx >= 2048) llamaCtx = nCtx;
          if (typeof props.total_slots === "number" && props.total_slots >= 1) {
            totalSlots = Math.floor(props.total_slots);
          }
        }
      } catch {
        // Not llama.cpp / Strata; ignore.
      }
      if (totalSlots === undefined && isLocalUrl(root)) {
        try {
          const sr = await fetch(`${originRoot}/slots`, { signal: controller.signal });
          if (sr.ok) {
            const slots = (await sr.json()) as unknown;
            if (Array.isArray(slots) && slots.length >= 1) totalSlots = slots.length;
          }
        } catch {
          // Ignore.
        }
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
        ...(totalSlots !== undefined ? { totalSlots } : {}),
      }))
      .filter((m) => m.id.length > 0);
  } finally {
    clearTimeout(timer);
  }
}
