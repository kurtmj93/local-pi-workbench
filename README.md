# Local Pi Workbench

Lightweight **Tauri 2.0 + Node/Pi + React** desktop workbench combining:
1. **KV-cache-preserving context management** (`packages/context-pruner`): batched tool-output stubbing, image aging, provider-safe unsigned `<thinking>` pruning (with 12+ turn defaults and automatic preservation of vision-turn thinking), persisted `stub-cache.json`, warm compaction (KV prefix reuse + deterministic `text-checkpoint`), and live payload telemetry.
2. **Toggleable, plugin-based asymmetric verification & file-backed Contract Replay** (`packages/verification-engine`, `packages/verifiers`): deterministic domain audit + `check_contract` declarative file-backed regression checks (unit-checked AST math, sweeps, ID-set parity, field/enum checks, strict JSON, and explicit task contracts replayed automatically on every audit pass) → bounded warm-cache auto-repair with snapshot & regression rollback → optional read-only Semantic Self-Review with 1 cleanup round before rollback.
3. **Built-in Verifier Plugins, MCP & Progressive-Disclosure Skills**:
   - **Software Engineering (`swe`)**: auto-detects Node/TS, Rust, Python, Go; runs build / typecheck / lint / tests with Git temp-index snapshot/rollback (never touches your real `git stash` or commit history).
   - **3D Blender (`blender`)**: headless `py_compile` + `blender --background --python` smoke-exec, deterministic `bmesh`/BVH geometry/clash/ground/UV/camera auditor (`audit_bpy.py`), multi-view studio PNG renders fed into the image-aging visual loop, plus `.glb` export rendered in an interactive **Three.js OrbitControls** viewport.
   - **Custom (`custom`)**: workspace `.pi/verifier.json` or GUI shell checks (exit code or JSON findings) + custom semantic rubric.

## Quick Start

```powershell
# 1. Install all workspace dependencies
npm install

# 2. Build all packages + frontend and run all unit tests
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
