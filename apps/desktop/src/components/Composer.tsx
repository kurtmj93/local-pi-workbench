import type { ChatImageAttachment, PermissionMode, ThinkingLevel } from "@pi-workbench/shared";
import { ImagePlus, Send, Shield, ShieldAlert, Square, X } from "lucide-react";
import { useRef, useState } from "react";
import { useWorkbenchStore } from "../store/workbench-store";

function fileToImageAttachment(file: File): Promise<ChatImageAttachment | null> {
  if (!file.type.startsWith("image/")) return Promise.resolve(null);
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      if (comma < 0) return resolve(null);
      resolve({
        mimeType: file.type || "image/png",
        data: result.slice(comma + 1),
        name: file.name || "pasted-image.png",
      });
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

export function Composer() {
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<ChatImageAttachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const {
    settings,
    sessions,
    activeSessionId,
    isRunning,
    sendPrompt,
    abortTurn,
    updateSession,
  } = useWorkbenchStore();

  const session = sessions.find((s) => s.id === activeSessionId);
  if (!session) return null;

  const profiles = settings?.profiles ?? [];

  const ingestFiles = async (files: Iterable<File>) => {
    const added: ChatImageAttachment[] = [];
    for (const f of files) {
      const att = await fileToImageAttachment(f);
      if (att) added.push(att);
    }
    if (added.length > 0) {
      setAttachments((prev) => [...prev, ...added].slice(0, 8));
    }
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imgFiles: File[] = [];
    for (const item of items) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) imgFiles.push(f);
      }
    }
    if (imgFiles.length > 0) {
      e.preventDefault();
      await ingestFiles(imgFiles);
    }
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    const files = Array.from(e.dataTransfer?.files ?? []).filter((f) =>
      f.type.startsWith("image/"),
    );
    if (files.length > 0) {
      await ingestFiles(files);
    }
  };

  const handleSend = async () => {
    const trimmed = text.trim();
    if ((!trimmed && attachments.length === 0) || isRunning) return;
    const toSend = attachments;
    setText("");
    setAttachments([]);
    await sendPrompt(trimmed, toSend);
  };

  const togglePermission = () => {
    const next: PermissionMode =
      session.permissionMode === "auto-approve" ? "approve-writes-bash" : "auto-approve";
    void updateSession({ permissionMode: next });
  };

  return (
    <div className="border-t border-zinc-800 bg-zinc-950 px-4 py-3">
      <div className="mx-auto max-w-3xl">
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => void handleDrop(e)}
          className={`relative rounded-xl border bg-zinc-900 transition ${
            dragOver
              ? "border-emerald-400 ring-2 ring-emerald-500/30"
              : "border-zinc-700/90 focus-within:border-emerald-500"
          }`}
        >
          {/* Attached reference images (paste or drag-drop) */}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-2 border-b border-zinc-800 px-3 pt-2.5 pb-2">
              {attachments.map((att, idx) => (
                <div
                  key={idx}
                  className="group relative overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950"
                >
                  <img
                    src={`data:${att.mimeType};base64,${att.data}`}
                    alt={att.name ?? "attachment"}
                    className="h-16 w-16 object-cover"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setAttachments((prev) => prev.filter((_, i) => i !== idx))
                    }
                    className="absolute right-0.5 top-0.5 rounded-full bg-black/75 p-0.5 text-zinc-200 hover:bg-rose-600"
                    title="Remove image"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <textarea
            rows={3}
            value={text}
            disabled={isRunning}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => void handlePaste(e)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder="Describe a coding task or 3D Blender asset… Paste (Ctrl+V) or drop reference images here (Enter to send)"
            className="w-full resize-none bg-transparent px-3.5 pt-3 pb-2 text-sm text-zinc-100 placeholder-zinc-500 outline-none disabled:opacity-60"
          />

          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              void ingestFiles(files);
              e.target.value = "";
            }}
          />

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800 px-3 py-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <button
                type="button"
                disabled={isRunning}
                onClick={() => fileInputRef.current?.click()}
                className="flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-300 hover:border-emerald-500/60 hover:text-emerald-300 disabled:opacity-40"
                title="Attach reference images (or paste/drag-drop)"
              >
                <ImagePlus className="h-3.5 w-3.5" />
              </button>

              <select
                value={session.profileId}
                disabled={isRunning}
                onChange={(e) => void updateSession({ profileId: e.target.value })}
                className="rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-200 outline-none focus:border-emerald-500"
              >
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.modelId})
                  </option>
                ))}
              </select>

              <select
                value={session.thinkingLevel}
                disabled={isRunning}
                onChange={(e) =>
                  void updateSession({ thinkingLevel: e.target.value as ThinkingLevel })
                }
                className="rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-300 outline-none focus:border-emerald-500"
                title="Reasoning / thinking level"
              >
                <option value="off">Think: Off</option>
                <option value="minimal">Think: Minimal</option>
                <option value="low">Think: Low</option>
                <option value="medium">Think: Medium</option>
                <option value="high">Think: High</option>
                <option value="xhigh">Think: Max</option>
              </select>

              <button
                type="button"
                onClick={togglePermission}
                className={`flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition ${
                  session.permissionMode === "auto-approve"
                    ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                    : "border-amber-500/40 bg-amber-500/10 text-amber-300"
                }`}
                title="Click to toggle per-session tool permission mode"
              >
                {session.permissionMode === "auto-approve" ? (
                  <>
                    <Shield className="h-3.5 w-3.5" />
                    Auto-Approve
                  </>
                ) : (
                  <>
                    <ShieldAlert className="h-3.5 w-3.5" />
                    Approve Writes/Bash
                  </>
                )}
              </button>
            </div>

            {isRunning ? (
              <button
                type="button"
                onClick={() => void abortTurn()}
                className="flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
                Stop
              </button>
            ) : (
              <button
                type="button"
                disabled={!text.trim() && attachments.length === 0}
                onClick={() => void handleSend()}
                className="flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
              >
                <Send className="h-3.5 w-3.5" />
                Send
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
