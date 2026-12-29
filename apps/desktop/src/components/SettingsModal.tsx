import type {
  AppSettings,
  DiscoveredModel,
  McpServerConfig,
  ProviderKind,
  ProviderProfile,
  ThinkingLevel,
} from "@pi-workbench/shared";
import { Plug, Plus, RefreshCw, Save, Search, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useWorkbenchStore } from "../store/workbench-store";
import { NumericInput } from "./NumericInput";

type SettingsTab = "profiles" | "mcp";

export function SettingsModal() {
  const {
    settingsOpen,
    setSettingsOpen,
    settings,
    mcpStatuses,
    saveSettings,
    discoverModels,
    reloadMcp,
  } = useWorkbenchStore();

  const [tab, setTab] = useState<SettingsTab>("profiles");
  const [draft, setDraft] = useState<AppSettings | null>(null);
  const [selectedProfileId, setSelectedProfileId] = useState<string>("");
  const [discovered, setDiscovered] = useState<DiscoveredModel[]>([]);
  const [discovering, setDiscovering] = useState(false);
  const [discoverErr, setDiscoverErr] = useState<string | null>(null);
  const [reloadingMcp, setReloadingMcp] = useState(false);

  useEffect(() => {
    if (settingsOpen && settings) {
      const cloned = structuredClone(settings);
      if (!Array.isArray(cloned.mcpServers)) cloned.mcpServers = [];
      setDraft(cloned);
      setSelectedProfileId(cloned.activeProfileId || cloned.profiles[0]?.id || "");
      setDiscovered([]);
      setDiscoverErr(null);
    }
  }, [settingsOpen, settings]);

  if (!settingsOpen || !draft) return null;

  const selected = draft.profiles.find((p) => p.id === selectedProfileId) ?? draft.profiles[0];

  const updateProfile = (patch: Partial<ProviderProfile>) => {
    if (!selected) return;
    setDraft({
      ...draft,
      profiles: draft.profiles.map((p) => (p.id === selected.id ? { ...p, ...patch } : p)),
    });
  };

  const addProfile = () => {
    const id = `custom-${Date.now().toString(36)}`;
    const newProfile: ProviderProfile = {
      id,
      name: "Custom Local Endpoint",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:8080/v1",
      apiKey: "local",
      modelId: "my-model",
      contextWindow: 163_840,
      maxTokens: 16_384,
      supportsImages: true,
      supportsReasoning: true,
      defaultThinking: "high",
    };
    setDraft({ ...draft, profiles: [...draft.profiles, newProfile] });
    setSelectedProfileId(id);
    setDiscovered([]);
  };

  const deleteProfile = (id: string) => {
    if (draft.profiles.length <= 1) return;
    const remaining = draft.profiles.filter((p) => p.id !== id);
    setDraft({
      ...draft,
      profiles: remaining,
      activeProfileId: draft.activeProfileId === id ? remaining[0].id : draft.activeProfileId,
    });
    setSelectedProfileId(remaining[0].id);
  };

  const handleDiscover = async () => {
    if (!selected) return;
    setDiscovering(true);
    setDiscoverErr(null);
    try {
      const list = await discoverModels({
        kind: selected.kind,
        baseUrl: selected.baseUrl,
        apiKey: selected.apiKey,
      });
      setDiscovered(list);
      if (list.length === 0) setDiscoverErr("Endpoint returned 0 models.");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setDiscoverErr(
        msg.includes("Unknown method")
          ? `${msg} — the background Node daemon is from an older build; restart the app (npm run tauri:dev).`
          : msg,
      );
    } finally {
      setDiscovering(false);
    }
  };

  const addMcpServer = (template: "playwright" | "chrome-devtools" | "stdio" | "http") => {
    const id = `mcp-${Date.now().toString(36)}`;
    let entry: McpServerConfig;
    if (template === "playwright") {
      entry = {
        id,
        name: "playwright",
        enabled: true,
        transport: "stdio",
        command: "npx",
        args: ["-y", "@playwright/mcp@latest"],
      };
    } else if (template === "chrome-devtools") {
      entry = {
        id,
        name: "chrome-devtools",
        enabled: true,
        transport: "stdio",
        command: "npx",
        args: ["-y", "chrome-devtools-mcp@latest"],
      };
    } else if (template === "http") {
      entry = {
        id,
        name: "local-mcp-http",
        enabled: true,
        transport: "http",
        url: "http://127.0.0.1:8000/mcp",
      };
    } else {
      entry = {
        id,
        name: "custom-mcp",
        enabled: true,
        transport: "stdio",
        command: "npx",
        args: [],
      };
    }
    setDraft({ ...draft, mcpServers: [...draft.mcpServers, entry] });
  };

  const updateMcp = (id: string, patch: Partial<McpServerConfig>) => {
    setDraft({
      ...draft,
      mcpServers: draft.mcpServers.map((s) => (s.id === id ? { ...s, ...patch } : s)),
    });
  };

  const removeMcp = (id: string) => {
    setDraft({ ...draft, mcpServers: draft.mcpServers.filter((s) => s.id !== id) });
  };

  const handleSave = async () => {
    await saveSettings(draft);
    setSettingsOpen(false);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
      <div className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-zinc-700 bg-zinc-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3">
          <div className="flex items-center gap-4">
            <h2 className="text-sm font-semibold text-zinc-100">Workbench Settings</h2>
            <div className="flex gap-1 rounded-lg bg-zinc-950 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setTab("profiles")}
                className={`rounded-md px-3 py-1 font-medium transition ${
                  tab === "profiles"
                    ? "bg-emerald-500/20 text-emerald-200"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                Models
              </button>
              <button
                type="button"
                onClick={() => setTab("mcp")}
                className={`flex items-center gap-1.5 rounded-md px-3 py-1 font-medium transition ${
                  tab === "mcp"
                    ? "bg-emerald-500/20 text-emerald-200"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <Plug className="h-3.5 w-3.5" />
                MCP Servers ({draft.mcpServers.length})
              </button>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setSettingsOpen(false)}
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* TAB 1: MODEL PROFILES */}
        {tab === "profiles" && (
          <div className="grid min-h-0 flex-1 grid-cols-12 overflow-hidden">
            <div className="col-span-4 overflow-y-auto border-r border-zinc-800 p-3">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                  Profiles
                </span>
                <button
                  type="button"
                  onClick={addProfile}
                  className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-emerald-400 hover:bg-zinc-800"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add
                </button>
              </div>
              <div className="space-y-1">
                {draft.profiles.map((p) => (
                  <div
                    key={p.id}
                    onClick={() => {
                      setSelectedProfileId(p.id);
                      setDiscovered([]);
                      setDiscoverErr(null);
                    }}
                    className={`flex cursor-pointer items-center justify-between rounded-lg px-2.5 py-2 text-xs ${
                      p.id === selected?.id
                        ? "bg-emerald-500/20 font-medium text-emerald-200"
                        : "text-zinc-300 hover:bg-zinc-800/70"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="truncate">{p.name}</div>
                      <div className="truncate font-mono text-[10px] text-zinc-400">
                        {p.modelId}
                      </div>
                    </div>
                    {draft.profiles.length > 1 && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          deleteProfile(p.id);
                        }}
                        className="rounded p-1 text-zinc-500 hover:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="col-span-8 space-y-4 overflow-y-auto p-4 text-xs">
              {selected && (
                <div className="space-y-3">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    Selected Model Profile
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <label className="block">
                      <span className="text-zinc-400">Profile Name</span>
                      <input
                        type="text"
                        value={selected.name}
                        onChange={(e) => updateProfile({ name: e.target.value })}
                        className="mt-1 w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-zinc-100"
                      />
                    </label>
                    <label className="block">
                      <span className="text-zinc-400">Provider API Kind</span>
                      <select
                        value={selected.kind}
                        onChange={(e) => updateProfile({ kind: e.target.value as ProviderKind })}
                        className="mt-1 w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-zinc-100"
                      >
                        <option value="openai-compatible">
                          OpenAI-Compatible (Local / Strata / llama.cpp)
                        </option>
                        <option value="anthropic">Anthropic Messages</option>
                        <option value="openai">OpenAI</option>
                        <option value="gemini">Google Gemini</option>
                      </select>
                    </label>
                    <label className="col-span-2 block">
                      <span className="text-zinc-400">Base URL</span>
                      <input
                        type="text"
                        value={selected.baseUrl}
                        onChange={(e) => updateProfile({ baseUrl: e.target.value })}
                        className="mt-1 w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 font-mono text-zinc-100"
                      />
                    </label>

                    <div className="col-span-2">
                      <div className="flex items-center justify-between">
                        <span className="text-zinc-400">Model ID</span>
                        <button
                          type="button"
                          disabled={discovering}
                          onClick={() => void handleDiscover()}
                          className="flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-[11px] text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
                        >
                          <Search className="h-3 w-3" />
                          {discovering ? "Discovering…" : "Discover Models (/v1/models)"}
                        </button>
                      </div>
                      <input
                        type="text"
                        value={selected.modelId}
                        onChange={(e) => updateProfile({ modelId: e.target.value })}
                        className="mt-1 w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 font-mono text-zinc-100"
                      />
                      {discoverErr && (
                        <div className="mt-1 text-[11px] text-rose-400">{discoverErr}</div>
                      )}
                      {discovered.length > 0 && (
                        <div className="mt-2 flex max-h-28 flex-wrap gap-1.5 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950 p-2">
                          {discovered.map((m) => (
                            <button
                              key={m.id}
                              type="button"
                              onClick={() =>
                                updateProfile({
                                  modelId: m.id,
                                  ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
                                })
                              }
                              className={`rounded border px-2 py-0.5 font-mono text-[11px] ${
                                selected.modelId === m.id
                                  ? "border-emerald-500 bg-emerald-500/20 text-emerald-200"
                                  : "border-zinc-700 bg-zinc-900 text-zinc-300 hover:border-emerald-500/50"
                              }`}
                            >
                              {m.id}
                              {m.contextWindow || m.totalSlots
                                ? ` (${[
                                    m.contextWindow ? `${Math.round(m.contextWindow / 1024)}K` : "",
                                    m.totalSlots
                                      ? `${m.totalSlots} ${m.totalSlots === 1 ? "slot" : "slots"}`
                                      : "",
                                  ]
                                    .filter(Boolean)
                                    .join(" · ")})`
                                : ""}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    <label className="block">
                      <span className="text-zinc-400">API Key</span>
                      <input
                        type="password"
                        value={selected.apiKey}
                        onChange={(e) => updateProfile({ apiKey: e.target.value })}
                        className="mt-1 w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 font-mono text-zinc-100"
                      />
                    </label>
                    <label className="block">
                      <span className="text-zinc-400">Context Window (tokens)</span>
                      <NumericInput
                        min={1024}
                        max={2_000_000}
                        value={selected.contextWindow}
                        onCommit={(contextWindow) => updateProfile({ contextWindow })}
                        placeholder="e.g. 163840 or 204800"
                        className="mt-1 w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 font-mono text-zinc-100"
                      />
                    </label>
                    <label className="block">
                      <span className="text-zinc-400">Max Output Tokens</span>
                      <NumericInput
                        min={512}
                        max={131_072}
                        value={selected.maxTokens}
                        onCommit={(maxTokens) => updateProfile({ maxTokens })}
                        className="mt-1 w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 font-mono text-zinc-100"
                      />
                    </label>
                    <label className="block">
                      <span className="text-zinc-400">Default Thinking Level</span>
                      <select
                        value={selected.defaultThinking}
                        onChange={(e) =>
                          updateProfile({ defaultThinking: e.target.value as ThinkingLevel })
                        }
                        className="mt-1 w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-zinc-100"
                      >
                        <option value="off">Off</option>
                        <option value="minimal">Minimal</option>
                        <option value="low">Low</option>
                        <option value="medium">Medium</option>
                        <option value="high">High</option>
                        <option value="xhigh">Max</option>
                      </select>
                    </label>
                    <label className="col-span-2 block">
                      <span className="text-zinc-400">
                        Max Parallel KV Slots (0 = Auto-detect via /props &amp; /slots)
                      </span>
                      <NumericInput
                        min={0}
                        max={32}
                        value={selected.maxSlots ?? 0}
                        onCommit={(v) => updateProfile({ maxSlots: v > 0 ? v : undefined })}
                        placeholder="0 (auto)"
                        className="mt-1 w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 font-mono text-zinc-100"
                      />
                      <span className="mt-1 block text-[11px] text-zinc-500">
                        Controls `inspect_subagent` concurrency: 1-slot local servers run subagents
                        sequentially; 2+ slot servers allow parallel subagents up to the slot count.
                      </span>
                    </label>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 2: MCP SERVERS */}
        {tab === "mcp" && (
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-zinc-400">
                Global MCP servers (plus workspace <code>.pi/mcp.json</code>, <code>.mcp.json</code>
                , and <code>.agents/servers/*.json</code> auto-loaded automatically).
              </div>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => addMcpServer("playwright")}
                  className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-300 hover:bg-emerald-500/20"
                >
                  + Playwright MCP
                </button>
                <button
                  type="button"
                  onClick={() => addMcpServer("chrome-devtools")}
                  className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-300 hover:bg-emerald-500/20"
                >
                  + Chrome DevTools MCP
                </button>
                <button
                  type="button"
                  onClick={() => addMcpServer("stdio")}
                  className="rounded-md border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-[11px] text-zinc-300 hover:border-zinc-500"
                >
                  + Stdio Server
                </button>
                <button
                  type="button"
                  onClick={() => addMcpServer("http")}
                  className="rounded-md border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-[11px] text-zinc-300 hover:border-zinc-500"
                >
                  + Streamable HTTP
                </button>
                <button
                  type="button"
                  disabled={reloadingMcp}
                  onClick={async () => {
                    setReloadingMcp(true);
                    try {
                      await reloadMcp();
                    } finally {
                      setReloadingMcp(false);
                    }
                  }}
                  className="flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-[11px] text-zinc-200 hover:bg-zinc-700"
                >
                  <RefreshCw className={`h-3 w-3 ${reloadingMcp ? "animate-spin" : ""}`} />
                  Reload
                </button>
              </div>
            </div>

            {draft.mcpServers.length === 0 ? (
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-6 text-center text-zinc-400">
                No global MCP servers configured yet. Click <strong>+ Playwright MCP</strong> or{" "}
                <strong>+ Chrome DevTools MCP</strong> above, then Save to connect.
              </div>
            ) : (
              <div className="space-y-3">
                {draft.mcpServers.map((srv) => {
                  const status = mcpStatuses.find((s) => s.id === srv.id);
                  return (
                    <div
                      key={srv.id}
                      className="space-y-2.5 rounded-xl border border-zinc-800 bg-zinc-950 p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={srv.enabled}
                            onChange={(e) => updateMcp(srv.id, { enabled: e.target.checked })}
                            className="accent-emerald-500"
                          />
                          <input
                            type="text"
                            value={srv.name}
                            onChange={(e) => updateMcp(srv.id, { name: e.target.value })}
                            className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono text-xs font-semibold text-zinc-100"
                          />
                          <select
                            value={srv.transport}
                            onChange={(e) =>
                              updateMcp(srv.id, {
                                transport: e.target.value as "stdio" | "http",
                              })
                            }
                            className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300"
                          >
                            <option value="stdio">stdio</option>
                            <option value="http">streamable-http</option>
                          </select>
                          {status && (
                            <span
                              className={`rounded-full px-2 py-0.5 font-mono text-[10px] ${
                                status.connected
                                  ? "bg-emerald-500/15 text-emerald-300"
                                  : status.error
                                    ? "bg-rose-500/15 text-rose-300"
                                    : "bg-zinc-800 text-zinc-400"
                              }`}
                            >
                              {status.connected
                                ? `Connected · ${status.toolNames.length} tool(s)`
                                : status.error
                                  ? "Error"
                                  : "Idle"}
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => removeMcp(srv.id)}
                          className="rounded p-1 text-zinc-500 hover:text-rose-400"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      {srv.transport === "stdio" ? (
                        <div className="grid grid-cols-3 gap-2">
                          <label className="block">
                            <span className="text-[10px] text-zinc-400">Command</span>
                            <input
                              type="text"
                              value={srv.command ?? ""}
                              onChange={(e) => updateMcp(srv.id, { command: e.target.value })}
                              placeholder="npx"
                              className="mt-0.5 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono text-zinc-100"
                            />
                          </label>
                          <label className="col-span-2 block">
                            <span className="text-[10px] text-zinc-400">
                              Arguments (space-separated)
                            </span>
                            <input
                              type="text"
                              value={(srv.args ?? []).join(" ")}
                              onChange={(e) =>
                                updateMcp(srv.id, {
                                  args: e.target.value.trim()
                                    ? e.target.value.trim().split(/\s+/)
                                    : [],
                                })
                              }
                              placeholder="-y @playwright/mcp@latest"
                              className="mt-0.5 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono text-zinc-100"
                            />
                          </label>
                        </div>
                      ) : (
                        <label className="block">
                          <span className="text-[10px] text-zinc-400">Streamable HTTP URL</span>
                          <input
                            type="text"
                            value={srv.url ?? ""}
                            onChange={(e) => updateMcp(srv.id, { url: e.target.value })}
                            placeholder="http://127.0.0.1:8000/mcp"
                            className="mt-0.5 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono text-zinc-100"
                          />
                        </label>
                      )}

                      {status?.error && (
                        <div className="rounded bg-rose-950/40 px-2 py-1 font-mono text-[10px] text-rose-300">
                          {status.error}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        <div className="flex justify-end gap-2 border-t border-zinc-800 px-5 py-3">
          <button
            type="button"
            onClick={() => setSettingsOpen(false)}
            className="rounded-lg border border-zinc-700 px-3.5 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            className="flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
          >
            <Save className="h-3.5 w-3.5" />
            Save &amp; Apply
          </button>
        </div>
      </div>
    </div>
  );
}
