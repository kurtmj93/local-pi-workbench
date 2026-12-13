import assert from "node:assert/strict";
import test from "node:test";
import { buildTextCheckpoint, messagesAfterRequest } from "./text-checkpoint.js";

const call = (id: string, tool: string, args: Record<string, unknown>) => ({
  sourceEntry: { id: "call-" + id },
  messages: [
    {
      role: "assistant",
      content: [
        { type: "thinking", text: "old raw reasoning" },
        { type: "toolCall", name: tool, id, arguments: args },
      ],
    },
  ],
});

const result = (id: string, text: string, isError = false) => ({
  sourceEntry: { id: "result-" + id },
  messages: [{ role: "toolResult", toolCallId: id, content: [{ type: "text", text }], isError }],
});

const defaults = {
  workdir: "/app",
  brief: "Write the verification report.",
  deliverablePaths: ["/app/report.md"],
  summary: "### Open reasoning\nCheck whether the exception applies.",
  keepRecentTokens: 20_000,
  firstKeptEntryId: "call-a",
};

test("keeps source locations and changed observations in order, deduplicating identical reads", () => {
  const args = { path: "brief.txt", offset: 18, limit: 2 };
  const entries = [
    call("old", "read", { path: "old.txt" }),
    result("old", "Excluded older evidence"),
    call("a", "read", args),
    result("a", "Limit was 12 m."),
    call("b", "read", args),
    result("b", "Limit is 18 m."),
    call("c", "read", args),
    result("c", "Limit is 18 m."),
  ];
  const checkpoint = buildTextCheckpoint({ ...defaults, entries });
  assert.ok(checkpoint);
  assert.equal(checkpoint.evidence.length, 2);
  assert.match(checkpoint.text, /read \/app\/brief.txt .*"offset":18/);
  assert.match(checkpoint.text, /Limit was 12 m\.[\s\S]*Limit is 18 m\./);
  assert.match(checkpoint.text, /Open reasoning/);
  assert.match(checkpoint.text, /\/app\/report.md/);
  assert.doesNotMatch(checkpoint.text, /old raw reasoning|Excluded older evidence/);
});

test("keeps latest tool errors within budget and clips supersized observations", () => {
  const entries = [
    call("a", "bash", { command: "validate" }),
    result("a", "Missing required sheet", true),
    call("b", "read", { path: "large.txt" }),
    result("b", "A".repeat(25_000)),
  ];
  const checkpoint = buildTextCheckpoint({ ...defaults, keepRecentTokens: 1_000, entries });
  assert.ok(checkpoint);
  assert.match(checkpoint.text, /validate \(error\)[\s\S]*Missing required sheet/);
  assert.match(checkpoint.text, /Excerpt shortened in checkpoint/);
  assert.ok(checkpoint.text.length < 4_100);
});

test("reuses previous evidence without retaining an in-flight tool call", () => {
  const record = { label: "read /app/spec.txt", output: "Source threshold is 12.", isError: false };
  const complete = buildTextCheckpoint({
    ...defaults,
    entries: [call("a", "bash", {}), result("a", "done")],
    previousEvidence: [record],
  });
  assert.ok(complete);
  assert.match(complete.text, /Source threshold is 12/);
  assert.equal(buildTextCheckpoint({ ...defaults, entries: [call("a", "bash", {})] }), undefined);
});

test("preserves pinned brief reads predating the tail and uses newest facts", () => {
  const entries = [
    call("brief", "read", { path: "task.md" }),
    result("brief", "Full deliverable constraints."),
    call("notes1", "read", { path: "/tmp/facts.md" }),
    result("notes1", "Draft threshold is 12."),
    call("a", "read", { path: "spec.txt" }),
    result("a", "Relevant section."),
    call("notes2", "read", { path: "/tmp/facts.md" }),
    result("notes2", "Verified threshold is 18."),
  ];
  const checkpoint = buildTextCheckpoint({ ...defaults, entries });
  assert.ok(checkpoint);
  assert.match(checkpoint.text, /read \/app\/task.md\nFull deliverable constraints/);
  assert.match(checkpoint.text, /Verified threshold is 18/);
  assert.doesNotMatch(checkpoint.text, /Draft threshold/);
});

test("appends completed messages after cached request and rejects invalidated prefixes", () => {
  const entries = [
    { sourceEntry: { id: "prompt", type: "message" }, messages: ["original user input"] },
    { sourceEntry: { id: "cached", type: "message" }, messages: ["cached tool result"] },
    { sourceEntry: { id: "assistant", type: "message" }, messages: ["new tool call"] },
    { sourceEntry: { id: "tool", type: "message" }, messages: ["new verified source value"] },
  ];
  assert.deepEqual(messagesAfterRequest(entries, "cached"), [
    "new tool call",
    "new verified source value",
  ]);
  assert.deepEqual(messagesAfterRequest(entries, "tool"), []);
  assert.equal(messagesAfterRequest([entries[0]], null), undefined);
  assert.equal(
    messagesAfterRequest(
      [entries[0], { sourceEntry: { id: "cmp", type: "compaction" }, messages: [] }],
      "prompt",
    ),
    undefined,
  );
});

test("preserves todoChecklist in text checkpoint when provided", () => {
  const entries = [
    call("a", "read", { path: "spec.txt" }),
    result("a", "Spec clause 4.2 applies."),
  ];
  const checkpoint = buildTextCheckpoint({
    ...defaults,
    entries,
    todoChecklist: "- [x] t1: Read spec\n- [ ] t2: Verify clause 4.2",
  });
  assert.ok(checkpoint);
  assert.match(checkpoint.text, /## Checklist\n- \[x\] t1: Read spec\n- \[ \] t2: Verify clause 4\.2/);
});
