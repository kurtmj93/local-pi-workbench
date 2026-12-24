# Local Pi Workbench

Lightweight **Tauri 2.0 + Node/Pi + React** desktop agent workbench built for local and cloud models:

- **Pure append-only KV history + warm compaction** — zero mid-history pruning or stubbing, with automatic mid-loop (~90%) and on-demand warm KV-cached compaction + deterministic text-checkpoint handoff, plus cumulative session KV telemetry.
- **Core engineering tools** — `read` (text + images), `write`, `edit`, `edit_lines`, `grep`, head/tail-capped `bash`, `todo_write`, and read-only `inspect_subagent`, with a simple per-session `Auto-Approve` toggle.
- **Standard project & ecosystem conventions** — automatic `AGENTS.md` / `CLAUDE.md` loading, progressive-disclosure Agent Skills (`.agents/skills`, `.pi/skills`), and global/workspace MCP servers (`.pi/mcp.json`, `.mcp.json`, `.agents/servers/*.json`).
- **Interactive 3D & Media Dock** — automatically discovers `.glb` / `.gltf` models (rendered in an interactive Three.js OrbitControls viewport) and `.png` / `.jpg` / `.webp` renders directly in your workspace, alongside a git changed-files diff tab.
- **Multi-session ergonomics** — 60fps streaming, non-fighting smart scroll, rich Markdown + LaTeX + Mermaid, image paste/drop, session branching/forking, full-text search, and optional git worktree isolation.

## Quick Start

```powershell
# 1. Install workspace dependencies
npm install

# 2. Build all packages + frontend and run unit tests
npm run build
npm test

# 3. Launch the Tauri 2.0 desktop app
npm run tauri:dev
```

### Browser-only Dev Mode (optional)
```powershell
# Terminal 1: start Node agent daemon on port 41920
npm run dev:daemon

# Terminal 2: start Vite React UI on http://localhost:1420
npm run dev:ui
```
