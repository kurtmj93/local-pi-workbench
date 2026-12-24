import { Box, FileDiff, RefreshCw, X } from "lucide-react";
import { useState } from "react";
import { useWorkbenchStore, type DockTab } from "../store/workbench-store";
import { GlbViewport } from "./GlbViewport";

export function WorkbenchDock() {
  const {
    dockOpen,
    dockTab,
    setDockOpen,
    setDockTab,
    mediaFiles,
    changedFiles,
    refreshMedia,
    refreshChangedFiles,
  } = useWorkbenchStore();

  const [selectedGlbPath, setSelectedGlbPath] = useState<string | null>(null);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null);

  if (!dockOpen) return null;

  const glbFiles = mediaFiles.filter((m) => m.kind === "glb");
  const imgFiles = mediaFiles.filter((m) => m.kind === "image");
  const activeGlb =
    glbFiles.find((g) => g.path === selectedGlbPath) ?? glbFiles[0] ?? null;

  const tabs: Array<{ id: DockTab; label: string; icon: typeof Box; badge?: number }> = [
    {
      id: "previews",
      label: "3D / Views",
      icon: Box,
      badge: mediaFiles.length || undefined,
    },
    {
      id: "files",
      label: "Files",
      icon: FileDiff,
      badge: changedFiles.length || undefined,
    },
  ];

  return (
    <aside className="flex h-full w-[420px] shrink-0 flex-col border-l border-zinc-800 bg-zinc-900/80">
      <div className="flex items-center justify-between border-b border-zinc-800 px-2 py-1.5">
        <div className="flex gap-1">
          {tabs.map((t) => {
            const Icon = t.icon;
            const active = dockTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setDockTab(t.id)}
                className={`flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                  active
                    ? "bg-emerald-500/20 text-emerald-200"
                    : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{t.label}</span>
                {t.badge !== undefined && t.badge > 0 && (
                  <span className="rounded-full bg-zinc-800 px-1.5 font-mono text-[10px] text-zinc-200">
                    {t.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={() => setDockOpen(false)}
          className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
          title="Collapse workbench dock"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3 text-xs">
        {/* TAB 1: THREE.JS GLB VIEWPORT + WORKSPACE RENDER GALLERY */}
        {dockTab === "previews" && (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold text-zinc-300">
                Workspace 3D Models &amp; Renders
              </span>
              <button
                type="button"
                onClick={() => void refreshMedia()}
                className="flex items-center gap-1 rounded bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-300 hover:bg-zinc-700"
              >
                <RefreshCw className="h-3 w-3" />
                Refresh
              </button>
            </div>

            {glbFiles.length > 1 && (
              <select
                value={activeGlb?.path ?? ""}
                onChange={(e) => setSelectedGlbPath(e.target.value)}
                className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 font-mono text-[11px] text-zinc-200 outline-none focus:border-emerald-500"
              >
                {glbFiles.map((g) => (
                  <option key={g.path} value={g.path}>
                    {g.path}
                  </option>
                ))}
              </select>
            )}

            {activeGlb && <GlbViewport url={activeGlb.url} />}

            {imgFiles.length > 0 ? (
              <div>
                <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                  Images &amp; Renders ({imgFiles.length})
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {imgFiles.map((img) => (
                    <button
                      key={img.path}
                      type="button"
                      onClick={() => setLightboxUrl(img.url)}
                      className="group overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950 text-left hover:border-emerald-500/60"
                      title={img.path}
                    >
                      <img
                        src={img.url}
                        alt={img.name}
                        className="aspect-square w-full object-cover transition group-hover:scale-[1.02]"
                      />
                      <div className="truncate px-2 py-1 font-mono text-[10px] text-zinc-300">
                        {img.path}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              !activeGlb && (
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-4 text-zinc-400">
                  No <code>.glb</code> models or render images found in this workspace yet. Any{" "}
                  <code>.glb</code>, <code>.gltf</code>, <code>.png</code>, or <code>.jpg</code>{" "}
                  exported by Blender or your scripts will appear here automatically.
                </div>
              )
            )}
          </div>
        )}

        {/* TAB 2: CHANGED FILES & DIFF */}
        {dockTab === "files" && (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold text-zinc-300">
                Working Tree Changes ({changedFiles.length})
              </span>
              <button
                type="button"
                onClick={() => void refreshChangedFiles()}
                className="flex items-center gap-1 rounded bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-300 hover:bg-zinc-700"
              >
                <RefreshCw className="h-3 w-3" />
                Refresh
              </button>
            </div>
            {changedFiles.length === 0 ? (
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-4 text-zinc-400">
                No git working-tree changes detected in this workspace.
              </div>
            ) : (
              <div className="space-y-1.5">
                {changedFiles.map((f) => {
                  const open = selectedDiffPath === f.path;
                  return (
                    <div key={f.path} className="rounded-lg border border-zinc-800 bg-zinc-950">
                      <button
                        type="button"
                        onClick={() => setSelectedDiffPath(open ? null : f.path)}
                        className="flex w-full items-center justify-between px-2.5 py-1.5 text-left font-mono text-[11px]"
                      >
                        <span className="truncate text-zinc-200">{f.path}</span>
                        <span
                          className={`ml-2 rounded px-1.5 py-0.5 text-[10px] uppercase ${
                            f.status === "added" || f.status === "untracked"
                              ? "bg-emerald-500/20 text-emerald-300"
                              : f.status === "deleted"
                                ? "bg-rose-500/20 text-rose-300"
                                : "bg-amber-500/20 text-amber-300"
                          }`}
                        >
                          {f.status}
                        </span>
                      </button>
                      {open && f.diff && (
                        <pre className="max-h-72 overflow-auto border-t border-zinc-800 p-2 font-mono text-[10px] text-zinc-300">
                          {f.diff}
                        </pre>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Image Lightbox */}
      {lightboxUrl && (
        <div
          onClick={() => setLightboxUrl(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-8"
        >
          <img
            src={lightboxUrl}
            alt="Full preview"
            className="max-h-full max-w-full rounded-xl border border-zinc-700 shadow-2xl"
          />
        </div>
      )}
    </aside>
  );
}
