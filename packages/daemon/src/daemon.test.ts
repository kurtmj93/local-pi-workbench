import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { WorkspaceMediaItem } from "@pi-workbench/shared";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import {
  SubagentSlotGate,
  applySessionDatePin,
  autoCompactThreshold,
  formatLocalYmd,
  formatPrefillStatus,
  isLocalEndpoint,
  parseTransientRetryDelayMs,
  toAgentMessages,
  toChatBlocks,
} from "./agent-session.js";
import { loadWorkspaceMcpConfigs } from "./mcp-manager.js";
import { probeServerSlots } from "./model-discovery.js";
import { buildPiModelBinding } from "./model-factory.js";
import { loadProjectInstructions } from "./project-instructions.js";
import { WorkbenchDaemonServer } from "./server.js";
import { discoverSkills, formatSkillsPromptSection } from "./skills.js";
import {
  applyLineRangeEdit,
  capBashOutput,
  checkWrittenSyntax,
  createWorkbenchTools,
  createWorkspaceExec,
  describeHostShell,
} from "./tools.js";
import { createSessionWorktree, removeSessionWorktree } from "./worktrees.js";

test("applyLineRangeEdit replaces, inserts, appends at EOF, and guards invalid ranges", () => {
  const orig = "a\nb\nc\nd\n";
  const replaced = applyLineRangeEdit(orig, 2, 3, "B\nC");
  assert.equal(replaced.updated, "a\nB\nC\nd\n");
  const inserted = applyLineRangeEdit(orig, 2, 1, "X");
  assert.equal(inserted.updated, "a\nX\nb\nc\nd\n");
  const appended1 = applyLineRangeEdit(orig, 5, 4, "e");
  assert.equal(appended1.updated, "a\nb\nc\nd\ne\n");
  assert.equal(appended1.oldCount, 0);
  const appended2 = applyLineRangeEdit(orig, 5, 5, "e\nf");
  assert.equal(appended2.updated, "a\nb\nc\nd\ne\nf\n");
  assert.equal(appended2.oldCount, 0);
  assert.throws(() => applyLineRangeEdit(orig, 3, 5, "bad"), /out of range/);
  assert.throws(() => applyLineRangeEdit(orig, 5, 6, "bad"), /out of range/);
  assert.throws(() => applyLineRangeEdit(orig, 6, 6, "bad"), /out of range/);
});

test("capBashOutput preserves head and tail when exceeding limit", () => {
  const long = "H".repeat(5000) + "M".repeat(5000) + "T".repeat(5000);
  const capped = capBashOutput(long, 1000);
  assert.ok(capped.startsWith("H".repeat(600)));
  assert.ok(capped.endsWith("T".repeat(400)));
  assert.match(capped, /omitted 14000 chars/);
});

test("checkWrittenSyntax catches invalid JSON and Python syntax", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "daemon-syn-"));
  try {
    assert.ok(await checkWrittenSyntax(path.join(dir, "bad.json"), "{bad"));
    assert.equal(await checkWrittenSyntax(path.join(dir, "ok.json"), '{"a":1}'), null);

    const badPy = path.join(dir, "bad.py");
    writeFileSync(badPy, "def broken(:\n  pass\n", "utf8");
    const pyErr = await checkWrittenSyntax(badPy, "def broken(:\n  pass\n");
    assert.ok(pyErr);

    const spacedDir = path.join(dir, "dir with spaces");
    mkdirSync(spacedDir, { recursive: true });
    const okPy = path.join(spacedDir, "ok_script.py");
    writeFileSync(okPy, "x = 1 + 2\n", "utf8");
    const exec = createWorkspaceExec(dir);
    const pyBin = process.platform === "win32" ? "python" : "python3";
    const pyRes = await exec(`${pyBin} -m py_compile "${okPy}"`, { timeoutMs: 15_000 });
    assert.equal(pyRes.exitCode, 0, `py_compile failed: ${pyRes.output}`);

    const host = describeHostShell();
    if (!host.isWindowsCmd) {
      const posixRes = await exec("ls -1 && echo ok-posix | head -n 1", { timeoutMs: 10_000 });
      assert.equal(posixRes.exitCode, 0, `POSIX bash failed: ${posixRes.output}`);
      assert.match(posixRes.output, /ok-posix/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WorkbenchDaemonServer bootstraps, discovers workspace 3D/image media, and serves safely", async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "daemon-data-"));
  const wsDir = mkdtempSync(path.join(tmpdir(), "daemon-ws-"));
  mkdirSync(path.join(wsDir, "renders"), { recursive: true });
  writeFileSync(path.join(wsDir, "renders", "hero.png"), Buffer.from([137, 80, 78, 71]));
  writeFileSync(path.join(wsDir, "model.glb"), Buffer.from("glTF"));

  const daemon = new WorkbenchDaemonServer({ port: 0, dataDir, token: "secret-tok" });
  try {
    const { port } = await daemon.start();
    assert.ok(port > 0);

    const boot = await daemon.handleRpc({ id: "1", method: "app.bootstrap" });
    assert.equal(boot.error, undefined);

    const wsRes = await daemon.handleRpc({
      id: "2",
      method: "workspaces.add",
      params: { path: wsDir, name: "Demo 3D" },
    });
    const workspaceId = (wsRes.result as { workspace: { id: string } }).workspace.id;

    const sessRes = await daemon.handleRpc({
      id: "3",
      method: "sessions.create",
      params: { workspaceId },
    });
    const sessionId = (sessRes.result as { session: { id: string } }).session.id;

    const upd = await daemon.handleRpc({
      id: "4",
      method: "sessions.update",
      params: { sessionId, permissionMode: "approve-writes-bash" },
    });
    assert.equal(
      (upd.result as { session: { permissionMode: string } }).session.permissionMode,
      "approve-writes-bash",
    );

    const mediaRes = await daemon.handleRpc({
      id: "5",
      method: "workspaces.media",
      params: { workspaceId, sessionId },
    });
    const media = (mediaRes.result as { media: WorkspaceMediaItem[] }).media;
    assert.equal(media.length, 2);
    const glb = media.find((m) => m.kind === "glb");
    const img = media.find((m) => m.kind === "image");
    assert.ok(glb && img);

    const okResp = await fetch(glb.url);
    assert.equal(okResp.status, 200);
    assert.equal(okResp.headers.get("content-type"), "model/gltf-binary");

    // Path traversal must be rejected
    const badResp = await fetch(
      `http://127.0.0.1:${port}/media?workspaceId=${encodeURIComponent(workspaceId)}&path=../secret.png`,
    );
    assert.equal(badResp.status, 404);

    const tools = createWorkbenchTools({ workspaceDir: wsDir });
    assert.ok(tools.some((t) => t.name === "edit_lines"));
    assert.ok(tools.some((t) => t.name === "todo_write"));
    assert.equal(tools.some((t) => t.name === "check_contract"), false);
  } finally {
    await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test("loadProjectInstructions loads global and workspace AGENTS.md with CLAUDE.md fallback", () => {
  const globalDir = mkdtempSync(path.join(tmpdir(), "piwb-global-"));
  const wsDir = mkdtempSync(path.join(tmpdir(), "piwb-ws-"));
  try {
    writeFileSync(path.join(globalDir, "AGENTS.md"), "Global rule: be concise.", "utf8");
    writeFileSync(path.join(wsDir, "CLAUDE.md"), "Workspace Claude rule.", "utf8");
    const r1 = loadProjectInstructions(wsDir, globalDir);
    assert.equal(r1.sources.length, 2);
    assert.match(r1.text, /Global rule: be concise/);
    assert.match(r1.text, /Workspace Claude rule/);

    writeFileSync(path.join(wsDir, "AGENTS.md"), "Workspace AGENTS rule wins.", "utf8");
    const r2 = loadProjectInstructions(wsDir, globalDir);
    assert.match(r2.text, /Workspace AGENTS rule wins/);
    assert.doesNotMatch(r2.text, /Workspace Claude rule/);
  } finally {
    rmSync(globalDir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test("loadWorkspaceMcpConfigs parses .pi/mcp.json and .agents/servers/*.json", () => {
  const wsDir = mkdtempSync(path.join(tmpdir(), "piwb-mcp-"));
  try {
    mkdirSync(path.join(wsDir, ".pi"), { recursive: true });
    writeFileSync(
      path.join(wsDir, ".pi", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest"] },
          localHttp: { url: "http://127.0.0.1:8083/mcp" },
        },
      }),
      "utf8",
    );
    mkdirSync(path.join(wsDir, ".agents", "servers"), { recursive: true });
    writeFileSync(
      path.join(wsDir, ".agents", "servers", "blender.json"),
      JSON.stringify({
        command: "python",
        args: ["scripts/blender_mcp.py"],
      }),
      "utf8",
    );
    const cfgs = loadWorkspaceMcpConfigs(wsDir);
    assert.equal(cfgs.length, 3);
    assert.equal(cfgs[0].transport, "stdio");
    assert.equal(cfgs[1].transport, "http");
    const blender = cfgs.find((c) => c.name === "blender");
    assert.ok(blender);
    assert.equal(blender.transport, "stdio");
    assert.equal(blender.command, "python");
    assert.deepEqual(blender.args, ["scripts/blender_mcp.py"]);
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test("discoverSkills scans .agents/skills and .pi/skills with workspace override and progressive-disclosure formatting", () => {
  const globalDir = mkdtempSync(path.join(tmpdir(), "piwb-sk-global-"));
  const wsDir = mkdtempSync(path.join(tmpdir(), "piwb-sk-ws-"));
  try {
    mkdirSync(path.join(globalDir, "skills", "shared-skill"), { recursive: true });
    writeFileSync(
      path.join(globalDir, "skills", "shared-skill", "SKILL.md"),
      "---\nname: shared-skill\ndescription: Global version\n---\n# Global\n",
      "utf8",
    );
    mkdirSync(path.join(wsDir, ".agents", "skills", "bionic-blender-pipeline"), { recursive: true });
    writeFileSync(
      path.join(wsDir, ".agents", "skills", "bionic-blender-pipeline", "SKILL.md"),
      "---\nname: bionic-blender-pipeline\ndescription: >\n  Multi-line Blender 4.5 asset\n  pipeline instructions.\n---\n# Pipeline\n",
      "utf8",
    );
    mkdirSync(path.join(wsDir, ".pi", "skills", "shared-skill"), { recursive: true });
    writeFileSync(
      path.join(wsDir, ".pi", "skills", "shared-skill", "SKILL.md"),
      "---\nname: shared-skill\ndescription: Workspace override wins\n---\n# WS\n",
      "utf8",
    );

    const skills = discoverSkills(wsDir, globalDir);
    const blenderSkill = skills.find((s) => s.name === "bionic-blender-pipeline");
    assert.ok(blenderSkill);
    assert.equal(blenderSkill.source, "workspace");
    assert.equal(blenderSkill.description, "Multi-line Blender 4.5 asset pipeline instructions.");
    assert.ok(
      blenderSkill.filePath.endsWith(
        path.join(".agents", "skills", "bionic-blender-pipeline", "SKILL.md"),
      ),
    );

    const shared = skills.find((s) => s.name === "shared-skill");
    assert.ok(shared);
    assert.equal(shared.source, "workspace");
    assert.equal(shared.description, "Workspace override wins");

    const prompt = formatSkillsPromptSection([blenderSkill]);
    assert.match(prompt, /Available Agent Skills/);
    assert.match(prompt, /bionic-blender-pipeline/);
    assert.match(prompt, /SKILL\.md/);
    assert.equal(formatSkillsPromptSection([]), "");
  } finally {
    rmSync(globalDir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test("parseTransientRetryDelayMs retries 429/503/rate limits and skips 401/400", () => {
  assert.equal(parseTransientRetryDelayMs("HTTP 429 rate limit exceeded", 0), 3000);
  assert.equal(parseTransientRetryDelayMs("503 Service Unavailable", 1), 6000);
  assert.equal(parseTransientRetryDelayMs("Please retry in 12s", 0), 14000);
  assert.equal(parseTransientRetryDelayMs("401 Unauthorized invalid api key", 0), null);
  assert.equal(parseTransientRetryDelayMs("400 Bad Request", 0), null);
});

test("toChatBlocks and toAgentMessages preserve thinkingSignature across reloads", () => {
  const blocks = toChatBlocks([
    { type: "thinking", thinking: "step 1", thinkingSignature: "reasoning_content" },
    { type: "thinking", thinking: "signed", thinkingSignature: "EqoBCkY..." },
    { type: "text", text: "done" },
  ]);
  assert.equal(blocks[0].thinkingSignature, "reasoning_content");
  assert.equal(blocks[1].thinkingSignature, "EqoBCkY...");

  const dummyProfile = {
    id: "p1",
    name: "Local",
    kind: "openai-compatible" as const,
    baseUrl: "http://127.0.0.1:8080/v1",
    apiKey: "local",
    modelId: "qwen",
    contextWindow: 131072,
    maxTokens: 16384,
    supportsImages: true,
    supportsReasoning: true,
    defaultThinking: "medium" as const,
  };

  const restored = toAgentMessages(
    [
      {
        id: "m1",
        role: "assistant",
        timestamp: 1,
        content: [
          { type: "thinking", thinking: "explicit", thinkingSignature: "reasoning" },
          { type: "thinking", thinking: "legacy" },
          { type: "text", text: "ok" },
        ],
      },
    ],
    dummyProfile,
    "openai-completions",
  );
  const content = (restored[0] as unknown as { content: Array<Record<string, unknown>> }).content;
  assert.equal(content[0].thinkingSignature, "reasoning");
  assert.equal(content[1].thinkingSignature, "reasoning_content");

  const restoredAnthropic = toAgentMessages(
    [
      {
        id: "m2",
        role: "assistant",
        timestamp: 2,
        content: [
          { type: "thinking", thinking: "unsigned" },
          { type: "text", text: "ok" },
        ],
      },
    ],
    { ...dummyProfile, kind: "anthropic" },
    "anthropic-messages",
  );
  const anthContent = (
    restoredAnthropic[0] as unknown as { content: Array<Record<string, unknown>> }
  ).content;
  assert.equal(anthContent[0].thinkingSignature, undefined);
});

test("session fork, full-text search, inspect_subagent tool, and git worktree lifecycle work", async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "piwb-wt-data-"));
  const repoDir = mkdtempSync(path.join(tmpdir(), "piwb-wt-repo-"));
  const daemon = new WorkbenchDaemonServer({ port: 0, dataDir });
  try {
    execFileSync("git", ["init"], { cwd: repoDir, windowsHide: true });
    execFileSync("git", ["config", "user.email", "t@example.com"], {
      cwd: repoDir,
      windowsHide: true,
    });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, windowsHide: true });
    writeFileSync(path.join(repoDir, "README.md"), "# Hello\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, windowsHide: true });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, windowsHide: true });

    const wt = await createSessionWorktree({ repoDir, dataDir, sessionId: "abcdef123456" });
    assert.equal(existsSync(path.join(wt.worktreePath, "README.md")), true);
    assert.equal(wt.branch, "pi-wb/abcdef12");
    await removeSessionWorktree({ repoDir, worktreePath: wt.worktreePath, branch: wt.branch });
    assert.equal(existsSync(wt.worktreePath), false);

    const wsRes = await daemon.handleRpc({
      id: "w1",
      method: "workspaces.add",
      params: { path: repoDir },
    });
    const wsId = (wsRes.result as { workspace: { id: string } }).workspace.id;
    const sRes = await daemon.handleRpc({
      id: "s1",
      method: "sessions.create",
      params: { workspaceId: wsId, title: "Blender Chair Build" },
    });
    const sessId = (sRes.result as { session: { id: string } }).session.id;

    const search = await daemon.handleRpc({
      id: "q1",
      method: "sessions.search",
      params: { query: "chair" },
    });
    assert.equal((search.result as { hits: unknown[] }).hits.length, 1);

    const forked = await daemon.handleRpc({
      id: "f1",
      method: "sessions.fork",
      params: { sessionId: sessId, title: "Chair Variant B" },
    });
    assert.equal(
      (forked.result as { session: { forkedFromSessionId: string } }).session.forkedFromSessionId,
      sessId,
    );

    const tools = createWorkbenchTools({
      workspaceDir: repoDir,
      inspectSubagent: async () => "summary",
    });
    assert.ok(tools.some((t) => t.name === "inspect_subagent"));
  } finally {
    await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("buildPiModelBinding preserves xhigh reasoning_effort for OpenAI-compatible endpoints", () => {
  const { model } = buildPiModelBinding({
    id: "muse",
    name: "Muse Glimmer 1.5",
    kind: "openai-compatible",
    baseUrl: "http://127.0.0.1:8086/v1",
    apiKey: "local",
    modelId: "muse-glimmer-1.5",
    contextWindow: 393_216,
    maxTokens: 16_384,
    supportsImages: true,
    supportsReasoning: true,
    defaultThinking: "xhigh",
  });
  assert.equal(clampThinkingLevel(model, "xhigh"), "xhigh");
  assert.equal(clampThinkingLevel(model, "high"), "high");
  assert.equal(model.thinkingLevelMap?.xhigh, "xhigh");
});

test("applySessionDatePin pins current_date on local OpenAI-compatible endpoints only", () => {
  const ts = new Date(2026, 11, 23, 23, 45, 0).getTime();
  assert.equal(formatLocalYmd(ts), "2026-12-23");
  assert.equal(isLocalEndpoint("http://127.0.0.1:8086/v1"), true);
  assert.equal(isLocalEndpoint("https://api.openai.com/v1"), false);

  const pinned = applySessionDatePin(
    { model: "muse-glimmer-1.5", messages: [] },
    { kind: "openai-compatible", baseUrl: "http://127.0.0.1:8086/v1" },
    ts,
  );
  assert.deepEqual(pinned?.chat_template_kwargs, { current_date: "2026-12-23" });

  // Cloud OpenAI must never receive chat_template_kwargs
  const cloud = applySessionDatePin(
    { model: "gpt-4.1", messages: [] },
    { kind: "openai", baseUrl: "https://api.openai.com/v1" },
    ts,
  );
  assert.equal(cloud, undefined);
});

test("formatPrefillStatus reports cold prefill progress, cached prefill, and waiting fallback", () => {
  assert.equal(
    formatPrefillStatus({
      modelId: "muse-glimmer-1.5",
      expectedTokens: 162_500,
      elapsedSec: 95,
      slot: {
        is_processing: true,
        n_prompt_tokens_processed: 81_250,
        n_prompt_tokens_cache: 0,
        next_token: [{ n_decoded: 0 }],
      },
    }),
    "Prefilling 81.3K / ~162.5K tokens (50%) · 95s…",
  );
  assert.equal(
    formatPrefillStatus({
      modelId: "muse-glimmer-1.5",
      expectedTokens: 162_500,
      elapsedSec: 4,
      slot: {
        is_processing: true,
        n_prompt_tokens_processed: 2_400,
        n_prompt_tokens_cache: 160_100,
        next_token: [{ n_decoded: 0 }],
      },
    }),
    "Prefilling 2.4K new (160.1K cached) · 4s…",
  );
  assert.equal(
    formatPrefillStatus({
      modelId: "qwen4-35b-a3b",
      expectedTokens: 42_000,
      elapsedSec: 6,
      slot: null,
    }),
    "Waiting for qwen4-35b-a3b (~42.0K tokens) · 6s…",
  );
});

test("autoCompactThreshold and toAgentMessages compaction checkpoint reload work cleanly", () => {
  // 196,608 - 16,384 = 180,224 -> 90% = 162,201
  assert.equal(autoCompactThreshold(196_608, 16_384), 162_201);
  // 163,840 - 16,384 = 147,456 -> 90% = 132,710
  assert.equal(autoCompactThreshold(163_840, 16_384), 132_710);

  const dummyProfile = {
    id: "p1",
    name: "Local",
    kind: "openai-compatible" as const,
    baseUrl: "http://127.0.0.1:8086/v1",
    apiKey: "local",
    modelId: "muse-glimmer-1.5",
    contextWindow: 196_608,
    maxTokens: 16_384,
    supportsImages: true,
    supportsReasoning: true,
    defaultThinking: "xhigh" as const,
  };

  const reloaded = toAgentMessages(
    [
      { id: "u1", role: "user", timestamp: 1, content: [{ type: "text", text: "old turn 1" }] },
      { id: "a1", role: "assistant", timestamp: 2, content: [{ type: "text", text: "old reply 1" }] },
      {
        id: "c1",
        role: "system",
        harnessTag: "compaction",
        timestamp: 3,
        content: [{ type: "text", text: "[Compaction Checkpoint #1]\n\nSummary here." }],
      },
      { id: "u2", role: "user", timestamp: 4, content: [{ type: "text", text: "post-compact turn" }] },
    ],
    dummyProfile,
    "openai-completions",
  );
  // Pre-compaction messages are skipped; checkpoint becomes opening user msg followed by post-compact turn
  assert.equal(reloaded.length, 2);
  assert.equal(reloaded[0].role, "user");
  const firstText = (reloaded[0] as { content: Array<{ text?: string }> }).content[0].text;
  assert.match(firstText ?? "", /Compaction Checkpoint #1/);
  assert.equal(reloaded[1].role, "user");
  const secondText = (reloaded[1] as { content: Array<{ text?: string }> }).content[0].text;
  assert.equal(secondText, "post-compact turn");
});

test("SubagentSlotGate enforces 1-slot sequential FIFO, N-slot parallelism, and abort cleanup", async () => {
  const gate = new SubagentSlotGate();
  const order: string[] = [];
  const queueEvents: Array<[string, number, number]> = [];

  const rel1 = await gate.acquire(1);
  order.push("start-1");
  assert.equal(gate.activeCount, 1);

  const ac2 = new AbortController();
  const p2 = gate.acquire(1, ac2.signal, (pos, tot) => queueEvents.push(["2", pos, tot]));
  const p3 = gate.acquire(1, undefined, (pos, tot) => queueEvents.push(["3", pos, tot]));
  assert.equal(gate.queuedCount, 2);

  // Abort #2 while queued; #3 should move to queue position 1
  ac2.abort();
  await assert.rejects(p2, /cancelled/i);
  assert.equal(gate.queuedCount, 1);
  assert.deepEqual(queueEvents[queueEvents.length - 1], ["3", 1, 1]);

  rel1();
  const rel3 = await p3;
  order.push("start-3");
  assert.equal(gate.activeCount, 1);
  assert.equal(gate.queuedCount, 0);
  rel3();
  assert.equal(gate.activeCount, 0);
  assert.deepEqual(order, ["start-1", "start-3"]);

  // 2-slot mode allows 2 active simultaneously and queues the 3rd
  const a = await gate.acquire(2);
  const b = await gate.acquire(2);
  assert.equal(gate.activeCount, 2);
  let cEntered = false;
  const cProm = gate.acquire(2).then((rel) => {
    cEntered = true;
    return rel;
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(cEntered, false);
  assert.equal(gate.queuedCount, 1);
  a();
  const c = await cProm;
  assert.equal(cEntered, true);
  assert.equal(gate.activeCount, 2);
  b();
  c();
  assert.equal(gate.activeCount, 0);
});

test("probeServerSlots detects /props total_slots, /slots array length, and Strata prefill status", async () => {
  // Explicit override always wins
  assert.deepEqual(
    await probeServerSlots({
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:9999/v1",
      maxSlots: 3,
    }),
    { slots: 3, source: "configured" },
  );
  // Cloud providers allow parallel subagents
  assert.deepEqual(
    await probeServerSlots({ kind: "anthropic", baseUrl: "https://api.anthropic.com" }),
    { slots: 4, source: "cloud" },
  );

  // Mock local server serving /props total_slots=2, then /slots fallback
  let mode: "props" | "slots" | "none" = "props";
  const srv = createServer((req, res) => {
    if (mode === "props" && req.url === "/props") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total_slots: 2, default_generation_settings: { n_ctx: 196608 } }));
      return;
    }
    if (mode === "slots" && req.url === "/slots") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: 0 }, { id: 1 }, { id: 2 }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  try {
    const addr = srv.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    assert.deepEqual(await probeServerSlots({ kind: "openai-compatible", baseUrl }), {
      slots: 2,
      source: "props",
    });
    mode = "slots";
    assert.deepEqual(await probeServerSlots({ kind: "openai-compatible", baseUrl }), {
      slots: 3,
      source: "slots",
    });
    mode = "none";
    assert.deepEqual(await probeServerSlots({ kind: "openai-compatible", baseUrl }), {
      slots: 1,
      source: "default-local",
    });
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  // PolyStrata /slots prefill formatting
  assert.equal(
    formatPrefillStatus({
      modelId: "mistral-5-nano",
      expectedTokens: 64_163,
      elapsedSec: 31,
      slot: {
        id: 0,
        is_processing: true,
        phase: "reading the prompt",
        prefill_done: 47_553,
        prefill_total: 64_163,
      },
    }),
    "Prefilling 47.6K / 64.2K tokens (74%) · 31s…",
  );

  // Slot-aware inspect_subagent tool description & toolCallId forwarding
  let seenCallId = "";
  const oneSlotTools = createWorkbenchTools({
    workspaceDir: tmpdir(),
    subagentSlotLimit: 1,
    inspectSubagent: async (id) => {
      seenCallId = id;
      return "ok";
    },
  });
  const sub1 = oneSlotTools.find((t) => t.name === "inspect_subagent");
  assert.ok(sub1);
  assert.match(sub1.description, /1 KV slot.*at most ONE/i);
  await sub1.execute("call-abc", { task: "check" });
  assert.equal(seenCallId, "call-abc");

  const twoSlotTools = createWorkbenchTools({
    workspaceDir: tmpdir(),
    subagentSlotLimit: 2,
    inspectSubagent: async () => "ok",
  });
  const sub2 = twoSlotTools.find((t) => t.name === "inspect_subagent");
  assert.ok(sub2);
  assert.match(sub2.description, /2 parallel KV slots.*up to 2/i);
});
