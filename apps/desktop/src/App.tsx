import { BookOpen, GitBranch, PanelRightOpen, Plug, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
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
    skills,
    mcpStatuses,
    dockOpen,
    setDockOpen,
    setSettingsOpen,
  } = useWorkbenchStore();

  const [skillsOpen, setSkillsOpen] = useState(false);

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
              {skills.length > 0 && (
                <div className="relative hidden shrink-0 md:block">
                  <button
                    type="button"
                    onClick={() => setSkillsOpen((v) => !v)}
                    className="flex items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] text-emerald-300 hover:bg-emerald-500/20"
                    title="Progressive-disclosure Agent Skills discovered for this workspace"
                  >
                    <Sparkles className="h-3 w-3" />
                    Skills ({skills.length})
                  </button>
                  {skillsOpen && (
                    <div className="absolute left-0 top-7 z-50 w-80 rounded-xl border border-zinc-700 bg-zinc-900 p-2.5 shadow-2xl">
                      <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                        Discovered Agent Skills
                      </div>
                      <div className="max-h-60 space-y-1.5 overflow-y-auto">
                        {skills.map((sk) => (
                          <div
                            key={sk.name}
                            className="rounded-lg border border-zinc-800 bg-zinc-950 p-2 text-xs"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-semibold text-emerald-300">{sk.name}</span>
                              <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[9px] text-zinc-400">
                                {sk.source}
                              </span>
                            </div>
                            <div className="mt-0.5 text-[11px] leading-snug text-zinc-300">
                              {sk.description}
                            </div>
                            <div className="mt-1 truncate font-mono text-[9px] text-zinc-500" title={sk.filePath}>
                              {sk.filePath}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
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
