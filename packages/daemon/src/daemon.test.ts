import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parseTransientRetryDelayMs, toAgentMessages, toChatBlocks } from "./agent-session.js";
import { loadWorkspaceMcpConfigs } from "./mcp-manager.js";
import { loadProjectInstructions } from "./project-instructions.js";
import { WorkbenchDaemonServer } from "./server.js";
import { discoverSkills, formatSkillsPromptSection } from "./skills.js";
import {
  applyLineRangeEdit,
  capBashOutput,
  checkWrittenSyntax,
  createWorkbenchTools,
  createWorkspaceExec,
} from "./tools.js";
import { createSessionWorktree, removeSessionWorktree } from "./worktrees.js";

test("applyLineRangeEdit replaces, inserts, appends at EOF, and guards invalid ranges", () => {
  const orig = "a\nb\nc\nd\n";
  const replaced = applyLineRangeEdit(orig, 2, 3, "B\nC");
  assert.equal(replaced.updated, "a\nB\nC\nd\n");
  const inserted = applyLineRangeEdit(orig, 2, 1, "X");
  assert.equal(inserted.updated, "a\nX\nb\nc\nd\n");
  // Pure EOF append works with both (total+1, total) and (total+1, total+1)
  const appended1 = applyLineRangeEdit(orig, 5, 4, "e");
  assert.equal(appended1.updated, "a\nb\nc\nd\ne\n");
  assert.equal(appended1.oldCount, 0);
  const appended2 = applyLineRangeEdit(orig, 5, 5, "e\nf");
  assert.equal(appended2.updated, "a\nb\nc\nd\ne\nf\n");
  assert.equal(appended2.oldCount, 0);
  // Real out-of-range edits still throw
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

    // Regression test: createWorkspaceExec must preserve double-quoted paths on Windows
    // (previously `spawn("cmd.exe", ["/d", "/s", "/c", cmd])` without `shell: true` mangled quotes).
    const spacedDir = path.join(dir, "dir with spaces");
    mkdirSync(spacedDir, { recursive: true });
    const okPy = path.join(spacedDir, "ok_script.py");
    writeFileSync(okPy, "x = 1 + 2\n", "utf8");
    const exec = createWorkspaceExec(dir);
    const pyBin = process.platform === "win32" ? "python" : "python3";
    const pyRes = await exec(`${pyBin} -m py_compile "${okPy}"`, { timeoutMs: 15_000 });
    assert.equal(pyRes.exitCode, 0, `py_compile failed: ${pyRes.output}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WorkbenchDaemonServer bootstraps, creates workspaces/sessions, and updates configs via RPC", async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "daemon-data-"));
  const wsDir = mkdtempSync(path.join(tmpdir(), "daemon-ws-"));
  writeFileSync(path.join(wsDir, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "echo ok" } }), "utf8");

  const daemon = new WorkbenchDaemonServer({ port: 0, dataDir, token: "secret-tok" });
  try {
    const { port } = await daemon.start();
    assert.ok(port > 0);

    const boot = await daemon.handleRpc({ id: "1", method: "app.bootstrap" });
    assert.equal(boot.error, undefined);
    assert.ok(Array.isArray((boot.result as { plugins: unknown[] }).plugins));

    const wsRes = await daemon.handleRpc({
      id: "2",
      method: "workspaces.add",
      params: { path: wsDir, name: "Demo SWE" },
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
      params: {
        sessionId,
        permissionMode: "approve-writes-bash",
        verificationConfig: {
          deterministicAudit: true,
          autoRepair: true,
          maxRepairRounds: 2,
          snapshotRollback: true,
          semanticReview: true,
          semanticReviewMode: "in_context",
          pluginId: "swe",
        },
      },
    });
    assert.equal((upd.result as { session: { permissionMode: string } }).session.permissionMode, "approve-writes-bash");

    const tools = createWorkbenchTools({ workspaceDir: wsDir });
    assert.ok(tools.some((t) => t.name === "edit_lines"));
    assert.ok(tools.some((t) => t.name === "todo_write"));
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
    assert.ok(blenderSkill.filePath.endsWith(path.join(".agents", "skills", "bionic-blender-pipeline", "SKILL.md")));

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
    defaultContextPreset: "local-tight" as const,
  };

  // Explicit signature round-trip + legacy openai-completions fallback when signature absent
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

  // Never fabricate signatures on Anthropic/Gemini APIs
  const restoredAnthropic = toAgentMessages(
    [
      {
        id: "m2",
        role: "assistant",
        timestamp: 2,
        content: [{ type: "thinking", thinking: "unsigned" }, { type: "text", text: "ok" }],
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
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repoDir, windowsHide: true });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, windowsHide: true });
    writeFileSync(path.join(repoDir, "README.md"), "# Hello\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, windowsHide: true });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, windowsHide: true });

    const wt = await createSessionWorktree({ repoDir, dataDir, sessionId: "abcdef123456" });
    assert.equal(existsSync(path.join(wt.worktreePath, "README.md")), true);
    assert.equal(wt.branch, "pi-wb/abcdef12");
    await removeSessionWorktree({ repoDir, worktreePath: wt.worktreePath, branch: wt.branch });
    assert.equal(existsSync(wt.worktreePath), false);

    const wsRes = await daemon.handleRpc({ id: "w1", method: "workspaces.add", params: { path: repoDir } });
    const wsId = (wsRes.result as { workspace: { id: string } }).workspace.id;
    const sRes = await daemon.handleRpc({
      id: "s1",
      method: "sessions.create",
      params: { workspaceId: wsId, title: "Blender Chair Audit" },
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
      checkContract: async () => "ok PASS",
      inspectSubagent: async () => "summary",
    });
    assert.ok(tools.some((t) => t.name === "check_contract"));
    assert.ok(tools.some((t) => t.name === "inspect_subagent"));

    // Verify replay RPC lifecycle via daemon
    writeFileSync(path.join(repoDir, "out.json"), JSON.stringify({ count: 5, limit: 10 }), "utf8");
    const detail1 = await daemon.handleRpc({
      id: "d1",
      method: "sessions.get",
      params: { sessionId: sessId },
    });
    assert.deepEqual((detail1.result as { replayChecks: unknown[] }).replayChecks, []);

    const rerun = await daemon.handleRpc({
      id: "rr1",
      method: "replay.run",
      params: { sessionId: sessId },
    });
    assert.deepEqual((rerun.result as { checks: unknown[] }).checks, []);

    const clr = await daemon.handleRpc({
      id: "rc1",
      method: "replay.clear",
      params: { sessionId: sessId },
    });
    assert.deepEqual((clr.result as { checks: unknown[] }).checks, []);
  } finally {
    await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});
