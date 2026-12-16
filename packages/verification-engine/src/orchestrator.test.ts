import assert from "node:assert/strict";
import test from "node:test";
import type { VerificationConfig } from "@pi-workbench/shared";
import { runVerificationPipeline } from "./orchestrator.js";
import { createAuditReport, lexicographicRegressed } from "./report.js";
import { parseVerifierVerdict } from "./semantic.js";
import type { AuditReport, SnapshotHandle, VerifierPlugin } from "./types.js";

function makeBaseConfig(overrides?: Partial<VerificationConfig>): VerificationConfig {
  return {
    deterministicAudit: true,
    pluginId: "swe",
    autoRepair: true,
    maxRepairRounds: 3,
    snapshotRollback: true,
    semanticReview: false,
    semanticReviewMode: "in_context",
    ...overrides,
  };
}

function makeMockPlugin(auditReports: AuditReport[]): {
  plugin: VerifierPlugin;
  snapshots: number;
  restores: number;
  cleanups: number;
} {
  let idx = 0;
  const tracker = { snapshots: 0, restores: 0, cleanups: 0 };
  const plugin: VerifierPlugin = {
    id: "mock",
    label: "Mock Verifier",
    description: "Test mock",
    async detect() {
      return { detected: true, confidence: 1 };
    },
    async snapshot(): Promise<SnapshotHandle> {
      tracker.snapshots += 1;
      return { id: `snap-${tracker.snapshots}`, strategy: "file-manifest", createdAt: Date.now(), meta: {} };
    },
    async restore() {
      tracker.restores += 1;
      return { restoredCount: 2, removedCount: 1, summary: "Restored 2 file(s)" };
    },
    async cleanupSnapshot() {
      tracker.cleanups += 1;
    },
    async audit() {
      const r = auditReports[Math.min(idx, auditReports.length - 1)];
      idx += 1;
      return r;
    },
    regressed(before, after) {
      return lexicographicRegressed(before, after, [
        { label: "missing", score: (r) => r.missingTargets.length },
        { label: "errors", score: (r) => r.errorCount() },
      ]);
    },
  };
  return { plugin, get snapshots() { return tracker.snapshots; }, get restores() { return tracker.restores; }, get cleanups() { return tracker.cleanups; } };
}

const dummyExec = async () => ({ exitCode: 0, output: "", timedOut: false });

test("deterministicAudit=false short-circuits without running audit", async () => {
  let audited = false;
  const mock = makeMockPlugin([createAuditReport({ pluginId: "mock" })]);
  mock.plugin.audit = async () => {
    audited = true;
    return createAuditReport({ pluginId: "mock" });
  };
  const res = await runVerificationPipeline({
    config: makeBaseConfig({ deterministicAudit: false }),
    plugin: mock.plugin,
    workspaceDir: "/tmp",
    sessionDir: "/tmp",
    previewDir: "/tmp",
    instruction: "Do work",
    initialFinalMessage: "All done",
    touchedFiles: [],
    exec: dummyExec,
    continueWorker: async () => ({ finalMessage: "", producedTokens: true }),
    signal: new AbortController().signal,
  });
  assert.equal(audited, false);
  assert.equal(res.state.phase, "idle");
  assert.equal(res.finalMessage, "All done");
});

test("semanticReview runs independently when deterministicAudit=false without calling plugin.audit", async () => {
  let audited = false;
  let reviewed = false;
  let fixed = false;
  const mock = makeMockPlugin([createAuditReport({ pluginId: "mock" })]);
  mock.plugin.audit = async () => {
    audited = true;
    return createAuditReport({ pluginId: "mock" });
  };
  const res = await runVerificationPipeline({
    config: makeBaseConfig({
      deterministicAudit: false,
      semanticReview: true,
      semanticReviewMode: "in_context",
    }),
    plugin: mock.plugin,
    workspaceDir: "/tmp",
    sessionDir: "/tmp",
    previewDir: "/tmp",
    instruction: "Write a clean summary",
    initialFinalMessage: "Draft summary",
    touchedFiles: ["README.md"],
    exec: dummyExec,
    continueWorker: async ({ tag }) => {
      assert.equal(tag, "semantic_fix");
      fixed = true;
      return { finalMessage: "Improved summary", producedTokens: true };
    },
    runSemanticReview: async () => {
      reviewed = true;
      return { rawText: "1. Missing conclusion section." };
    },
    signal: new AbortController().signal,
  });
  assert.equal(audited, false);
  assert.equal(reviewed, true);
  assert.equal(fixed, true);
  assert.equal(res.state.phase, "passed");
  assert.equal(res.finalMessage, "Improved summary");
});

test("rollback on regression restores snapshot, informs model on next round, and recovers cleanly", async () => {
  const err1 = createAuditReport({
    pluginId: "mock",
    checkedFiles: ["app.ts"],
    findings: [{ severity: "error", category: "typecheck", path: "app.ts", message: "TS2322 bad type" }],
  });
  const errWorse = createAuditReport({
    pluginId: "mock",
    checkedFiles: ["app.ts"],
    findings: [
      { severity: "error", category: "typecheck", path: "app.ts", message: "TS2322 bad type" },
      { severity: "error", category: "typecheck", path: "app.ts", message: "TS1005 syntax error" },
      { severity: "error", category: "test", path: "app.test.ts", message: "test broke" },
    ],
  });
  const clean = createAuditReport({ pluginId: "mock", checkedFiles: ["app.ts"], findings: [] });

  const mock = makeMockPlugin([err1, errWorse, clean]);
  const receivedPrompts: string[] = [];

  const res = await runVerificationPipeline({
    config: makeBaseConfig({ maxRepairRounds: 3 }),
    plugin: mock.plugin,
    workspaceDir: "/tmp",
    sessionDir: "/tmp",
    previewDir: "/tmp",
    instruction: "Fix types",
    initialFinalMessage: "Initial attempt",
    touchedFiles: ["app.ts"],
    exec: dummyExec,
    continueWorker: async ({ prompt, round }) => {
      receivedPrompts.push(prompt);
      return { finalMessage: `Round ${round} summary`, producedTokens: true };
    },
    signal: new AbortController().signal,
  });

  assert.equal(res.state.phase, "passed");
  assert.equal(mock.restores, 1);
  assert.equal(mock.cleanups, 2);
  assert.equal(receivedPrompts.length, 2);
  assert.match(receivedPrompts[1], /ROLLED BACK to the pre-repair snapshot/);
  assert.match(receivedPrompts[1], /TS1005 syntax error/);
  assert.equal(res.finalMessage, "Round 2 summary");
  assert.equal(res.state.timeline.some((t) => t.stage === "repair_rollback"), true);
});

test("circuit-breaks after 2 consecutive rollbacks and preserves pre-repair finalMessage", async () => {
  const err1 = createAuditReport({
    pluginId: "mock",
    findings: [{ severity: "error", category: "test", path: "a.ts", message: "1 fail" }],
  });
  const err2 = createAuditReport({
    pluginId: "mock",
    findings: [
      { severity: "error", category: "test", path: "a.ts", message: "fail 1" },
      { severity: "error", category: "test", path: "a.ts", message: "fail 2" },
    ],
  });
  const mock = makeMockPlugin([err1, err2, err2]);
  let repairCalls = 0;

  const res = await runVerificationPipeline({
    config: makeBaseConfig({ maxRepairRounds: 5 }),
    plugin: mock.plugin,
    workspaceDir: "/tmp",
    sessionDir: "/tmp",
    previewDir: "/tmp",
    instruction: "Fix tests",
    initialFinalMessage: "Good initial message",
    touchedFiles: [],
    exec: dummyExec,
    continueWorker: async () => {
      repairCalls += 1;
      return { finalMessage: "Broken repair message", producedTokens: true };
    },
    signal: new AbortController().signal,
  });

  assert.equal(repairCalls, 2);
  assert.equal(mock.restores, 2);
  assert.equal(res.state.phase, "failed");
  assert.equal(res.finalMessage, "Good initial message");
});

test("semantic self-review allows 1 targeted cleanup round before rolling back semantic edits", async () => {
  const clean = createAuditReport({ pluginId: "mock", checkedFiles: ["mesh.py"], findings: [] });
  const regressed = createAuditReport({
    pluginId: "mock",
    checkedFiles: ["mesh.py"],
    findings: [{ severity: "error", category: "bpy_exec", path: "mesh.py", message: "NameError: math" }],
  });
  const cleanedUp = createAuditReport({ pluginId: "mock", checkedFiles: ["mesh.py"], findings: [] });

  const mock = makeMockPlugin([clean, regressed, cleanedUp]);
  const tags: string[] = [];

  const res = await runVerificationPipeline({
    config: makeBaseConfig({ semanticReview: true, semanticReviewMode: "in_context" }),
    plugin: mock.plugin,
    workspaceDir: "/tmp",
    sessionDir: "/tmp",
    previewDir: "/tmp",
    instruction: "Build chair",
    initialFinalMessage: "Chair built",
    touchedFiles: ["mesh.py"],
    exec: dummyExec,
    continueWorker: async ({ tag }) => {
      tags.push(tag);
      return { finalMessage: `Done ${tag}`, producedTokens: true };
    },
    runSemanticReview: async () => ({ rawText: "1. Chair backrest missing bevel." }),
    signal: new AbortController().signal,
  });

  assert.deepEqual(tags, ["semantic_fix", "semantic_cleanup"]);
  assert.equal(mock.restores, 0);
  assert.equal(res.state.phase, "passed");
  assert.equal(res.finalMessage, "Done semantic_cleanup");
});

test("semantic self-review rolls back if cleanup round still leaves deterministic regression", async () => {
  const clean = createAuditReport({ pluginId: "mock", checkedFiles: ["mesh.py"], findings: [] });
  const regressed = createAuditReport({
    pluginId: "mock",
    checkedFiles: ["mesh.py"],
    findings: [{ severity: "error", category: "bpy_exec", path: "mesh.py", message: "still broken" }],
  });
  const mock = makeMockPlugin([clean, regressed, regressed]);

  const res = await runVerificationPipeline({
    config: makeBaseConfig({ semanticReview: true }),
    plugin: mock.plugin,
    workspaceDir: "/tmp",
    sessionDir: "/tmp",
    previewDir: "/tmp",
    instruction: "Build chair",
    initialFinalMessage: "Clean pass1 summary",
    touchedFiles: ["mesh.py"],
    exec: dummyExec,
    continueWorker: async ({ tag }) => ({ finalMessage: `Attempt ${tag}`, producedTokens: true }),
    runSemanticReview: async () => ({ rawText: "1. Missing detail" }),
    signal: new AbortController().signal,
  });

  assert.equal(mock.restores, 1);
  assert.equal(res.finalMessage, "Clean pass1 summary");
  assert.equal(res.state.timeline.some((t) => t.stage === "semantic_rollback"), true);
});

test("parseVerifierVerdict recognizes PASS vs numbered gaps", () => {
  assert.deepEqual(parseVerifierVerdict("PASS"), { passed: true, gaps: "" });
  assert.deepEqual(parseVerifierVerdict("VERDICT: PASS!"), { passed: true, gaps: "" });
  assert.deepEqual(parseVerifierVerdict("PASS\n1. Wait actually missing file"), {
    passed: false,
    gaps: "PASS\n1. Wait actually missing file",
  });
  assert.deepEqual(parseVerifierVerdict(""), { passed: null, gaps: "" });
});
