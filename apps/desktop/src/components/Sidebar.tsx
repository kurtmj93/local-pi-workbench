import {
  FolderOpen,
  FolderPlus,
  GitBranch,
  MessageSquarePlus,
  Search,
  Settings,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { pickNativeFolder } from "../lib/daemon-client";
import { useWorkbenchStore } from "../store/workbench-store";

export function Sidebar() {
  const {
    connected,
    workspaces,
    sessions,
    activeWorkspaceId,
    activeSessionId,
    searchResults,
    selectWorkspace,
    addWorkspace,
    removeWorkspace,
    createSession,
    forkSession,
    searchSessions,
    selectSession,
    deleteSession,
    setSettingsOpen,
  } = useWorkbenchStore();

  const [manualPath, setManualPath] = useState("");
  const [addingManual, setAddingManual] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void searchSessions(searchQuery);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [searchQuery, searchSessions]);

  const handleAddWorkspace = async () => {
    const picked = await pickNativeFolder();
    if (picked) {
      await addWorkspace(picked);
      return;
    }
    setAddingManual((v) => !v);
  };

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualPath.trim()) return;
    await addWorkspace(manualPath.trim());
    setManualPath("");
    setAddingManual(false);
  };

  const activeSessions = sessions.filter((s) => s.workspaceId === activeWorkspaceId);

  return (
    <aside className="flex h-full w-64 shrink-0 flex-col border-r border-zinc-800 bg-zinc-900/80">
      <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-3">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-emerald-500/20 text-sm font-bold text-emerald-400">
            π
          </div>
          <div>
            <div className="text-sm font-semibold leading-tight text-zinc-100">
              Local Pi Workbench
            </div>
            <div className="flex items-center gap-1.5 text-[11px] text-zinc-400">
              <span
                className={`inline-block h-1.5 w-1.5 rounded-full ${
                  connected ? "bg-emerald-400" : "bg-rose-500"
                }`}
              />
              {connected ? "Daemon connected" : "Disconnected"}
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          title="Settings, Model Discovery & MCP Servers"
        >
          <Settings className="h-4 w-4" />
        </button>
      </div>

      {/* Workspaces section */}
      <div className="border-b border-zinc-800 p-2.5">
        <div className="mb-1.5 flex items-center justify-between px-1">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
            Workspaces
          </span>
          <button
            type="button"
            onClick={() => void handleAddWorkspace()}
            className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-emerald-400 hover:bg-zinc-800"
            title="Open Workspace Folder"
          >
            <FolderPlus className="h-3.5 w-3.5" />
            Add
          </button>
        </div>

        {addingManual && (
          <form onSubmit={(e) => void handleManualSubmit(e)} className="mb-2 flex gap-1">
            <input
              type="text"
              value={manualPath}
              onChange={(e) => setManualPath(e.target.value)}
              placeholder="C:\path\to\project"
              className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-100 outline-none focus:border-emerald-500"
              autoFocus
            />
            <button
              type="submit"
              className="rounded bg-emerald-600 px-2 py-1 text-xs font-medium text-white hover:bg-emerald-500"
            >
              Go
            </button>
          </form>
        )}

        <div className="max-h-32 space-y-0.5 overflow-y-auto">
          {workspaces.length === 0 ? (
            <div className="px-2 py-2 text-xs text-zinc-500">
              Add a workspace folder to start.
            </div>
          ) : (
            workspaces.map((ws) => {
              const active = ws.id === activeWorkspaceId;
              return (
                <div
                  key={ws.id}
                  onClick={() => void selectWorkspace(ws.id)}
                  className={`group flex cursor-pointer items-center justify-between rounded-md px-2 py-1.5 text-xs ${
                    active
                      ? "bg-emerald-500/15 font-medium text-emerald-200"
                      : "text-zinc-300 hover:bg-zinc-800/70"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <FolderOpen className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                    <span className="truncate" title={ws.path}>
                      {ws.name}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void removeWorkspace(ws.id);
                    }}
                    className="hidden rounded p-0.5 text-zinc-500 hover:text-rose-400 group-hover:block"
                    title="Remove workspace"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Full-Text Session Search */}
      <div className="border-b border-zinc-800 p-2">
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-zinc-500" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search sessions & messages…"
            className="w-full rounded-md border border-zinc-800 bg-zinc-950 py-1 pr-6 pl-7 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-emerald-500"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              className="absolute right-1.5 text-zinc-500 hover:text-zinc-200"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {/* Sessions or Search Results */}
      <div className="flex min-h-0 flex-1 flex-col p-2.5">
        {searchQuery.trim() ? (
          <>
            <div className="mb-1.5 px-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              Matches ({searchResults.length})
            </div>
            <div className="flex-1 space-y-1 overflow-y-auto">
              {searchResults.length === 0 ? (
                <div className="px-2 py-2 text-xs text-zinc-500">No matching sessions.</div>
              ) : (
                searchResults.map((hit) => (
                  <button
                    key={hit.sessionId}
                    type="button"
                    onClick={() => {
                      void selectSession(hit.sessionId);
                      setSearchQuery("");
                    }}
                    className="w-full rounded-md border border-zinc-800/80 bg-zinc-950/70 p-2 text-left hover:border-emerald-500/50"
                  >
                    <div className="truncate text-xs font-medium text-zinc-200">{hit.title}</div>
                    <div className="mt-0.5 line-clamp-2 text-[10px] text-zinc-400">
                      {hit.snippet}
                    </div>
                  </button>
                ))
              )}
            </div>
          </>
        ) : (
          <>
            <div className="mb-1.5 flex items-center justify-between px-1">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                Sessions
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={!activeWorkspaceId}
                  onClick={() => void createSession(undefined, { useWorktree: true })}
                  className="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-emerald-300 disabled:opacity-40"
                  title="New session in an isolated Git worktree branch"
                >
                  <GitBranch className="h-3 w-3" />
                  WT
                </button>
                <button
                  type="button"
                  disabled={!activeWorkspaceId}
                  onClick={() => void createSession()}
                  className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-emerald-400 hover:bg-zinc-800 disabled:opacity-40"
                  title="New session"
                >
                  <MessageSquarePlus className="h-3.5 w-3.5" />
                  New
                </button>
              </div>
            </div>

            <div className="flex-1 space-y-0.5 overflow-y-auto">
              {activeSessions.map((sess) => {
                const active = sess.id === activeSessionId;
                return (
                  <div
                    key={sess.id}
                    onClick={() => void selectSession(sess.id)}
                    className={`group flex cursor-pointer items-center justify-between rounded-md px-2 py-1.5 text-xs ${
                      active
                        ? "bg-zinc-800 font-medium text-zinc-100"
                        : "text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200"
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        {sess.isRunning && (
                          <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-400" />
                        )}
                        <span className="truncate">{sess.title}</span>
                      </div>
                      {(sess.worktreeBranch || sess.forkedFromSessionId) && (
                        <div className="mt-0.5 flex items-center gap-1 font-mono text-[9px] text-emerald-400/80">
                          <GitBranch className="h-2.5 w-2.5" />
                          <span>{sess.worktreeBranch ?? "branched"}</span>
                        </div>
                      )}
                    </div>
                    <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void forkSession(sess.id);
                        }}
                        className="rounded p-0.5 text-zinc-500 hover:text-emerald-300"
                        title="Fork/branch session"
                      >
                        <GitBranch className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void deleteSession(sess.id);
                        }}
                        className="rounded p-0.5 text-zinc-500 hover:text-rose-400"
                        title="Delete session"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
