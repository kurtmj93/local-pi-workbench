import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  auditExplicitFileContracts,
  extractExplicitFileContracts,
  parseStrictJson,
  registerReplayChecks,
  replayOutcomesToFindings,
  runReplayChecks,
} from "./contract-replay.js";
import { runVerificationPipeline } from "./orchestrator.js";
import { createAuditReport, lexicographicRegressed } from "./report.js";
import { FileManifestSnapshotStrategy } from "./snapshots.js";
import type { VerifierPlugin } from "./types.js";

test("parseStrictJson rejects duplicate keys and non-finite numbers", () => {
  assert.deepEqual(parseStrictJson('{"a":1,"b":[2,3]}'), { a: 1, b: [2, 3] });
  assert.throws(() => parseStrictJson('{"a":1,"a":2}'), /duplicate JSON key/);
  assert.throws(() => parseStrictJson('{"nested":{"k":1,"k":2}}'), /duplicate JSON key/);
  assert.throws(() => parseStrictJson('{"x":NaN}'));
  assert.throws(() => parseStrictJson('{"x":Infinity}'));
});

test("registerReplayChecks evaluates unit-checked math, sweeps, IDs, and field enums against workspace files", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "piwb-replay-"));
  try {
    writeFileSync(
      path.join(dir, "audit_out.json"),
      JSON.stringify({
        metrics: {
          height_cm: 240,
          power_kw: 0.85,
          stress_mpa: 12,
        },
        parts: [
          { id: "trunk", kind: "wood", tris: 1200 },
          { id: "canopy", kind: "foliage", tris: 3500 },
        ],
      }),
      "utf8",
    );
    writeFileSync(
      path.join(dir, "expected.csv"),
      "part_id,max_tris\ntrunk,2000\ncanopy,4000\n",
      "utf8",
    );

    const payload = JSON.stringify([
      {
        id: "height-check",
        source: "spec p1",
        inputs: {
          h: { file: "audit_out.json", path: ["metrics", "height_cm"], unit: "cm" },
          limit: { file: "audit_out.json", path: ["metrics", "height_cm"], unit: "cm" },
        },
        lhs: "h",
        op: "<=",
        rhs: "3 * (limit / h)", // 240 cm <= 3 m? Let's test explicit cm vs m below
      },
      {
        id: "power-sweep",
        source: "electrical spec",
        inputs: {
          p: { file: "audit_out.json", path: ["metrics", "power_kw"], unit: "kW" },
          cap: 1000,
        },
        lhs: "p * 1.1",
        op: "<=",
        rhs: "cap * 1", // wait: cap is dimensionless unless given unit! Let's test unit-matched check below
      },
    ]);
    // Pure unit mismatch check returns UNKNOWN (and must NOT be registered!)
    const badRes = registerReplayChecks({ workspaceDir: dir, existing: [], rawJson: payload });
    assert.equal(badRes.outcomes[1].status, "UNKNOWN");
    assert.match(badRes.outcomes[1].detail, /unit mismatch/);
    assert.equal(badRes.registry.some((r) => r.id === "power-sweep"), false);

    // Properly unit-matched checks: kW vs W (via file ref with unit), N/mm^2 vs MPa, CSV rowwise, IDs, field enum
    writeFileSync(
      path.join(dir, "limits.json"),
      JSON.stringify({ cap_w: 1000, stress_limit_nmm2: 15, max_height_m: 3.0 }),
      "utf8",
    );

    const validPayload = JSON.stringify([
      {
        id: "power-budget",
        source: "spec §2",
        inputs: {
          p: { file: "audit_out.json", path: ["metrics", "power_kw"], unit: "kW" },
          cap: { file: "limits.json", path: ["cap_w"], unit: "W" },
        },
        lhs: "p * 1.1",
        op: "<=",
        rhs: "cap",
        sweep: { cap: [900, 1000] },
      },
      {
        id: "stress-units",
        source: "structural §4",
        inputs: {
          s: { file: "audit_out.json", path: ["metrics", "stress_mpa"], unit: "MPa" },
          lim: { file: "limits.json", path: ["stress_limit_nmm2"], unit: "N/mm^2" },
        },
        lhs: "s",
        op: "<=",
        rhs: "lim",
      },
      {
        id: "part-ids",
        source: "asset manifest",
        inputs: {
          actual: { file: "audit_out.json", path: ["parts"], column: "id" },
          expected: { file: "expected.csv", column: "part_id" },
        },
        ids: ["actual", "expected"],
      },
      {
        id: "part-kinds",
        source: "material schema",
        inputs: {
          kinds: { file: "audit_out.json", path: ["parts"], column: "kind" },
        },
        field: "kinds",
        type: "string",
        enum: ["wood", "foliage", "bark"],
      },
      {
        id: "rowwise-tris",
        source: "lod budget",
        inputs: {
          actual: { file: "audit_out.json", path: ["parts"], column: "tris" },
          budget: { file: "expected.csv", column: "max_tris" },
        },
        lhs: "actual",
        op: "<=",
        rhs: "budget",
      },
      {
        id: "numeric-rhs-literal",
        source: "manifest parity",
        inputs: {
          h: { file: "audit_out.json", path: ["metrics", "height_cm"] },
        },
        lhs: "h",
        op: "==",
        rhs: 240,
      },
    ]);

    const res = registerReplayChecks({ workspaceDir: dir, existing: [], rawJson: validPayload });
    assert.equal(res.registry.length, 6);
    assert.equal(res.outcomes.find((o) => o.id === "numeric-rhs-literal")?.status, "PASS");
    assert.equal(res.outcomes.find((o) => o.id === "power-budget")?.status, "SENSITIVE"); // 935 W <= 1000 W (PASS), fails 900 W
    assert.equal(res.outcomes.find((o) => o.id === "stress-units")?.status, "PASS");
    assert.equal(res.outcomes.find((o) => o.id === "part-ids")?.status, "PASS");
    assert.equal(res.outcomes.find((o) => o.id === "part-kinds")?.status, "PASS");
    assert.equal(res.outcomes.find((o) => o.id === "rowwise-tris")?.status, "PASS");

    // Now break the file on disk (drop canopy ID + blow triangle budget) and replay!
    writeFileSync(
      path.join(dir, "audit_out.json"),
      JSON.stringify({
        metrics: { height_cm: 240, power_kw: 0.85, stress_mpa: 12 },
        parts: [
          { id: "trunk", kind: "wood", tris: 2500 },
          { id: "trunk", kind: "metal", tris: 3500 },
        ],
      }),
      "utf8",
    );
    const replayed = runReplayChecks(
      dir,
      res.registry.map((r) => r.spec),
    );
    assert.equal(replayed.find((o) => o.id === "part-ids")?.status, "FAIL");
    assert.equal(replayed.find((o) => o.id === "part-kinds")?.status, "FAIL");
    assert.equal(replayed.find((o) => o.id === "rowwise-tris")?.status, "FAIL");
    assert.match(replayed.find((o) => o.id === "rowwise-tris")!.detail, /row 1/);

    const findings = replayOutcomesToFindings(replayed);
    assert.equal(findings.filter((f) => f.severity === "error").length, 3);
    assert.equal(findings.filter((f) => f.severity === "warning").length, 1); // SENSITIVE
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verification pipeline rolls back edits when replayed contract check regresses", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "piwb-orch-replay-"));
  const snapDir = mkdtempSync(path.join(tmpdir(), "piwb-orch-snap-"));
  try {
    const dataFile = path.join(dir, "metrics.json");
    writeFileSync(dataFile, JSON.stringify({ tris: 1000, budget: 2000 }), "utf8");
    const reg = registerReplayChecks({
      workspaceDir: dir,
      existing: [],
      rawJson: JSON.stringify([
        {
          id: "tri-budget",
          source: "mesh spec",
          inputs: {
            t: { file: "metrics.json", path: ["tris"] },
            b: { file: "metrics.json", path: ["budget"] },
          },
          lhs: "t",
          op: "<=",
          rhs: "b",
        },
      ]),
    });
    assert.equal(reg.outcomes[0].status, "PASS");

    const strategy = new FileManifestSnapshotStrategy();
    let baseErrors = 1;
    const plugin: VerifierPlugin = {
      id: "swe",
      label: "Mock",
      description: "Mock",
      detect: async () => ({ detected: true, confidence: 1 }),
      snapshot: (ctx) => strategy.capture(ctx.workspaceDir),
      restore: (ctx, h) => strategy.restore(ctx.workspaceDir, h),
      cleanupSnapshot: (_ctx, h) => strategy.cleanup(h),
      audit: async () =>
        createAuditReport({
          pluginId: "swe",
          checkedFiles: ["metrics.json"],
          findings:
            baseErrors > 0
              ? [{ severity: "error", category: "lint", path: "app.ts", message: "lint issue" }]
              : [],
        }),
      regressed: (before, after) =>
        lexicographicRegressed(before, after, [
          { label: "lint", score: (r) => r.findings.filter((f) => f.category === "lint").length },
        ]),
    };

    const res = await runVerificationPipeline({
      config: {
        deterministicAudit: true,
        pluginId: "swe",
        autoRepair: true,
        maxRepairRounds: 1,
        snapshotRollback: true,
        contractReplay: true,
        semanticReview: false,
        semanticReviewMode: "in_context",
      },
      plugin,
      workspaceDir: dir,
      sessionDir: snapDir,
      previewDir: snapDir,
      instruction: "Fix lint without exceeding triangle budget.",
      initialFinalMessage: "initial",
      touchedFiles: ["metrics.json"],
      exec: async () => ({ exitCode: 0, output: "", timedOut: false }),
      continueWorker: async () => {
        // Worker fixes lint, BUT breaks metrics.json triangle budget!
        baseErrors = 0;
        writeFileSync(dataFile, JSON.stringify({ tris: 9000, budget: 2000 }), "utf8");
        return { finalMessage: "fixed lint", producedTokens: true };
      },
      extraAudit: async (ctx) => {
        const replayed = runReplayChecks(
          ctx.workspaceDir,
          reg.registry.map((r) => r.spec),
        );
        return replayOutcomesToFindings(replayed);
      },
      signal: new AbortController().signal,
    });

    // Must have detected the contract_replay regression and rolled back metrics.json!
    assert.equal(res.state.timeline.some((t) => t.stage === "repair_rollback"), true);
    assert.deepEqual(JSON.parse(readFileSync(dataFile, "utf8")), { tris: 1000, budget: 2000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(snapDir, { recursive: true, force: true });
  }
});

test("extractExplicitFileContracts enforces unambiguous keys/columns/IDs and ignores optional prose", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "piwb-explicit-"));
  try {
    const prompt = [
      "Save summary to `report.json`.",
      "Required keys: `version`, `total_cost`",
      "Optional example keys: `notes`",
      "Save table to `items.csv`.",
      "Required columns: `id`, `mass_kg`",
      "Unique key: `id`",
      "Required IDs: `A1`, `A2`",
    ].join("\n");

    const extracted = extractExplicitFileContracts(prompt);
    assert.equal(extracted.length, 2);
    assert.deepEqual(extracted[0].keys, ["version", "total_cost"]);
    assert.equal(extracted[1].uniqueKey, "id");
    assert.deepEqual(extracted[1].requiredIds, ["A1", "A2"]);

    writeFileSync(path.join(dir, "report.json"), JSON.stringify({ version: 1 }), "utf8");
    writeFileSync(path.join(dir, "items.csv"), "id,mass_kg\nA1,10\nA1,12\n", "utf8");

    const findings = auditExplicitFileContracts(dir, prompt);
    assert.equal(findings.some((f) => f.code === "missing_json_key" && f.location === "total_cost"), true);
    assert.equal(findings.some((f) => f.code === "invalid_ids"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
