import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BlenderVerifierPlugin,
  createDefaultVerifierRegistry,
  CustomVerifierPlugin,
  detectSweCommands,
  parseBpyAuditStdout,
  parseBpyPreviewsStdout,
  parseSweDiagnostics,
} from "./index.js";

test("parseSweDiagnostics extracts TS, Rust, and Pytest errors cleanly", () => {
  const tsOut = `src/app.ts(42,10): error TS2322: Type 'string' is not assignable to type 'number'.`;
  const tsFindings = parseSweDiagnostics("typecheck", tsOut, 2);
  assert.equal(tsFindings.length, 1);
  assert.equal(tsFindings[0].code, "TS2322");
  assert.equal(tsFindings[0].path, "src/app.ts");
  assert.equal(tsFindings[0].location, "line 42:10");

  const rustOut = `error[E0308]: mismatched types\n  --> src/lib.rs:14:9\n`;
  const rustFindings = parseSweDiagnostics("build", rustOut, 101);
  assert.equal(rustFindings.length, 1);
  assert.equal(rustFindings[0].code, "E0308");
  assert.equal(rustFindings[0].path, "src/lib.rs");

  const pyOut = `FAILED tests/test_math.py::test_add - AssertionError: 3 != 4`;
  const pyFindings = parseSweDiagnostics("test", pyOut, 1);
  assert.equal(pyFindings.length, 1);
  assert.equal(pyFindings[0].path, "tests/test_math.py");
});

test("detectSweCommands discovers Node/TS and Rust workspace commands", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "swe-detect-"));
  try {
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ scripts: { typecheck: "tsc --noEmit", test: "vitest run", lint: "biome check" } }),
      "utf8",
    );
    const det = detectSweCommands(dir);
    assert.equal(det.detected, true);
    assert.match(det.suggested.typecheckCommand ?? "", /typecheck/);
    assert.match(det.suggested.testCommand ?? "", /test/);
    assert.match(det.suggested.lintCommand ?? "", /lint/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BlenderVerifierPlugin detects bpy scripts and parses BPY_AUDIT_JSON + BPY_PREVIEWS_JSON", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bpy-detect-"));
  try {
    writeFileSync(path.join(dir, "build_chair.py"), "import bpy\nbpy.ops.mesh.primitive_cube_add()\n", "utf8");
    const plugin = new BlenderVerifierPlugin();
    const det = await plugin.detect(dir);
    assert.equal(det.detected, true);
    assert.ok(det.confidence > 0.8);

    const parsedAudit = parseBpyAuditStdout(
      `Blender 4.3.0\nBPY_AUDIT_JSON:{"findings":[{"severity":"warning","category":"bvh_clash","path":"chair.blend","location":"Leg_L <-> Seat","code":"BPY_BVH_CLASH","message":"12 overlapping triangles"}],"metrics":{"meshObjects":5,"bvhClashes":1},"sceneSummary":{"dimensions":[0.5,0.5,0.9]}}\nBlender quit`,
    );
    assert.ok(parsedAudit);
    assert.equal(parsedAudit.findings.length, 1);
    assert.equal(parsedAudit.metrics.bvhClashes, 1);

    const parsedPrev = parseBpyPreviewsStdout(
      `Saved: front.png\nBPY_PREVIEWS_JSON:[{"id":"front","label":"Front","path":"/tmp/front.png","kind":"image","mimeType":"image/png"},{"id":"preview-glb","label":"Interactive 3D (.glb)","path":"/tmp/preview.glb","kind":"glb","mimeType":"model/gltf-binary"}]`,
    );
    assert.equal(parsedPrev.length, 2);
    assert.equal(parsedPrev[1].kind, "glb");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CustomVerifierPlugin loads .pi/verifier.json and executes checks", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "custom-ver-"));
  try {
    mkdirSync(path.join(dir, ".pi"), { recursive: true });
    writeFileSync(
      path.join(dir, ".pi", "verifier.json"),
      JSON.stringify({
        checks: [
          { id: "chk1", name: "JSON schema", command: "run-check", severity: "error", jsonFindings: true },
        ],
        rubricPrompt: "Check custom invariants.",
      }),
      "utf8",
    );
    const plugin = new CustomVerifierPlugin();
    const det = await plugin.detect(dir);
    assert.equal(det.detected, true);

    const report = await plugin.audit({
      workspaceDir: dir,
      sessionDir: dir,
      previewDir: dir,
      instruction: "test",
      finalMessage: "done",
      touchedFiles: [],
      pluginConfig: {},
      signal: new AbortController().signal,
      exec: async () => ({
        exitCode: 1,
        timedOut: false,
        output: JSON.stringify([
          { severity: "error", category: "schema", path: "out.json", message: "missing key foo" },
        ]),
      }),
    });
    assert.equal(report.hasErrors, true);
    assert.equal(report.errorCount(), 1);
    assert.equal(report.findings[0].message, "missing key foo");

    const reg = createDefaultVerifierRegistry();
    const resolved = await reg.resolvePlugin(dir, "auto");
    assert.equal(resolved.plugin.id, "custom");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
