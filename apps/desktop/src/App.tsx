import { BookOpen, GitBranch, PanelRightOpen, Plug } from "lucide-react";
import { useEffect } from "react";
import { ChatPane } from "./components/ChatPane";
import { Composer } from "./components/Composer";
import { ContextMeter } from "./components/ContextMeter";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { VerificationStrip } from "./components/VerificationStrip";
import { WorkbenchDock } from "./components/WorkbenchDock";
import { useWorkbenchStore } from "./store/workbench-store";

export function App() {
  const {
    init,
    loading,
    error,
    workspaces,
    activeWorkspaceId,
    sessions,
    activeSessionId,
    projectInstructionSources,
    mcpStatuses,
    dockOpen,
    setDockOpen,
    setSettingsOpen,
  } = useWorkbenchStore();

  useEffect(() => {
    void init();
  }, [init]);

  const workspace = workspaces.find((w) => w.id === activeWorkspaceId);
  const session = sessions.find((s) => s.id === activeSessionId);
  const activeMcpTools = mcpStatuses
    .filter((s) => s.connected)
    .reduce((sum, s) => sum + s.toolNames.length, 0);

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-zinc-950 text-zinc-100">
      <Sidebar />

      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Topbar */}
        <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-zinc-800 bg-zinc-900/60 px-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <div className="truncate text-sm font-semibold text-zinc-100">
                {session?.title ?? "No Active Session"}
              </div>
              {session?.worktreeBranch && (
                <span
                  className="flex shrink-0 items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] text-emerald-300"
                  title={session.worktreePath}
                >
                  <GitBranch className="h-3 w-3" />
                  {session.worktreeBranch}
                </span>
              )}
              {projectInstructionSources.length > 0 && (
                <span
                  className="hidden shrink-0 items-center gap-1 rounded-full border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono text-[10px] text-zinc-300 md:flex"
                  title={`Auto-loaded:\n${projectInstructionSources.join("\n")}`}
                >
                  <BookOpen className="h-3 w-3 text-emerald-400" />
                  AGENTS.md
                </span>
              )}
              {activeMcpTools > 0 && (
                <button
                  type="button"
                  onClick={() => setSettingsOpen(true)}
                  className="hidden shrink-0 items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] text-emerald-300 hover:bg-emerald-500/20 md:flex"
                  title="Connected MCP server tools"
                >
                  <Plug className="h-3 w-3" />
                  MCP: {activeMcpTools} tools
                </button>
              )}
            </div>
            {workspace && (
              <div className="truncate font-mono text-[11px] text-zinc-400">
                {session?.worktreePath ?? workspace.path}
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <ContextMeter />
            {!dockOpen && (
              <button
                type="button"
                onClick={() => setDockOpen(true)}
                className="rounded-lg border border-zinc-700 bg-zinc-900 p-1.5 text-zinc-300 hover:bg-zinc-800"
                title="Open Workbench Dock"
              >
                <PanelRightOpen className="h-4 w-4" />
              </button>
            )}
          </div>
        </header>

        {error && (
          <div className="border-b border-rose-500/40 bg-rose-950/50 px-4 py-2 text-xs text-rose-200">
            {error}
          </div>
        )}

        {loading ? (
          <div className="flex flex-1 items-center justify-center text-sm text-zinc-400">
            Connecting to Local Pi Workbench daemon…
          </div>
        ) : !session ? (
          <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-zinc-400">
            Select or add a workspace folder in the sidebar to start a session.
          </div>
        ) : (
          <>
            <ChatPane />
            <VerificationStrip />
            <Composer />
          </>
        )}
      </main>

      <WorkbenchDock />
      <SettingsModal />
    </div>
  );
}
