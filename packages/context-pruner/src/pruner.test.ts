import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { CONTEXT_PRESETS, resolvePruningConfig } from "./presets.js";
import {
  countStubCategories,
  DEFAULT_PRUNE_KEEP_RECENT_THINKING,
  loadStubCache,
  pruneOldToolResults,
  saveStubCache,
} from "./pruner.js";

const imgMsg = (id: string, imgPath: string) => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "read",
  details: { path: imgPath },
  content: [
    { type: "text", text: `Read image ${imgPath}` },
    { type: "image", data: "AAAA", mimeType: "image/png" },
  ],
});

const textMsg = (id: string, chars: number, toolPath?: string) => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "bash",
  ...(toolPath ? { details: { path: toolPath } } : {}),
  content: [{ type: "text", text: "X".repeat(chars) }],
});

const assistantToolTurn = (
  id: string,
  thinkingChars: number,
  opts?: {
    sig?: string;
    api?: string;
    text?: string;
    timestamp?: number;
    withToolCall?: boolean;
  },
) => {
  const content: Array<Record<string, unknown>> = [
    {
      type: "thinking",
      thinking: "R".repeat(thinkingChars),
      ...(opts?.sig !== undefined ? { thinkingSignature: opts.sig } : {}),
    },
  ];
  if (opts?.text !== undefined) {
    content.push({ type: "text", text: opts.text });
  }
  if (opts?.withToolCall !== false) {
    content.push({ type: "toolCall", id, name: "bash", arguments: { command: "echo hi" } });
  }
  return {
    role: "assistant",
    api: opts?.api ?? "openai-completions",
    ...(opts?.timestamp !== undefined ? { timestamp: opts.timestamp } : {}),
    content,
  };
};

test("spaced-out early images age out after imageMaxAgeTools instead of waiting for a 4th image", () => {
  const messages = [
    imgMsg("img-1", "/app/plan1.png"),
    imgMsg("img-2", "/app/plan2.png"),
    imgMsg("img-3", "/app/plan3.png"),
    ...Array.from({ length: 12 }, (_, i) => textMsg(`txt-${i}`, 4000)),
  ];
  const stubCache = new Map<string, string>();
  const res = pruneOldToolResults(messages, stubCache, {
    keepRecent: 6,
    minChars: 1000,
    batchChars: 40_000,
    keepRecentImages: 3,
    imageMaxAgeTools: 12,
    imageWeightChars: 12_000,
  });
  assert.equal(res.changed, true);
  assert.equal(res.agedImages, 3);
  assert.equal(res.pendingChars, 0);
  assert.equal(stubCache.has("img-1"), true);
  assert.equal(stubCache.has("img-2"), true);
  assert.equal(stubCache.has("img-3"), true);
  assert.match(stubCache.get("img-1")!, /pruned old image read \(\/app\/plan1\.png\)/);
  for (let i = 6; i < 12; i += 1) {
    assert.equal(stubCache.has(`txt-${i}`), false);
  }
});

test("rapid-fire images stay protected for keepRecentImages and wait for larger batchChars", () => {
  const messages = Array.from({ length: 10 }, (_, i) => imgMsg(`img-${i}`, `/app/p${i}.png`));
  const stubCache = new Map<string, string>();
  const resWait = pruneOldToolResults(messages, stubCache, {
    keepRecent: 6,
    minChars: 1000,
    batchChars: 100_000,
    keepRecentImages: 3,
    imageMaxAgeTools: 12,
    imageWeightChars: 12_000,
  });
  assert.equal(resWait.changed, false);
  assert.equal(resWait.newlyStubbed, 0);
  assert.equal(resWait.pendingChars, 84_000);

  messages.push(imgMsg("img-10", "/app/p10.png"), imgMsg("img-11", "/app/p11.png"));
  const resFire = pruneOldToolResults(messages, stubCache, {
    keepRecent: 6,
    minChars: 1000,
    batchChars: 100_000,
    keepRecentImages: 3,
    imageMaxAgeTools: 12,
    imageWeightChars: 12_000,
  });
  assert.equal(resFire.changed, true);
  assert.equal(resFire.newlyStubbed, 9);
  assert.equal(resFire.agedImages, 9);
  assert.equal(resFire.pendingChars, 0);
  assert.equal(stubCache.has("img-8"), true);
  assert.equal(stubCache.has("img-9"), false);
  assert.equal(stubCache.has("img-10"), false);
  assert.equal(stubCache.has("img-11"), false);
});

test("imageMaxAgeTools=0 preserves count-only image protection", () => {
  const messages = [
    imgMsg("img-1", "/app/old.png"),
    ...Array.from({ length: 15 }, (_, i) => textMsg(`txt-${i}`, 6000)),
  ];
  const stubCache = new Map<string, string>();
  const res = pruneOldToolResults(messages, stubCache, {
    keepRecent: 6,
    minChars: 1000,
    batchChars: 40_000,
    keepRecentImages: 3,
    imageMaxAgeTools: 0,
    imageWeightChars: 12_000,
  });
  assert.equal(res.changed, true);
  assert.equal(stubCache.has("img-1"), false);
});

test("old unsigned assistant thinking blocks batch-prune while preserving toolCalls, text, and recent thinking", () => {
  const messages = Array.from({ length: 10 }, (_, i) =>
    assistantToolTurn(`call-${i}`, 12_000, {
      sig: i % 2 === 0 ? "reasoning_content" : "reasoning",
      text: `step ${i}`,
    }),
  );
  const stubCache = new Map<string, string>();

  const resWait = pruneOldToolResults(messages, stubCache, {
    keepRecent: 6,
    minChars: 1000,
    batchChars: 50_000,
    keepRecentThinking: 6,
    minThinkingChars: 400,
  });
  assert.equal(resWait.changed, false);
  assert.equal(resWait.newlyStubbed, 0);
  assert.equal(resWait.prunedThinking, 0);
  assert.equal(resWait.pendingChars, 48_000);

  messages.push(assistantToolTurn("call-10", 12_000, { sig: "reasoning_content", text: "step 10" }));
  const resFire = pruneOldToolResults(messages, stubCache, {
    keepRecent: 6,
    minChars: 1000,
    batchChars: 50_000,
    keepRecentThinking: 6,
    minThinkingChars: 400,
  });
  assert.equal(resFire.changed, true);
  assert.equal(resFire.prunedThinking, 5);
  assert.equal(resFire.savedThinkingChars, 60_000);
  assert.equal(resFire.newlyStubbed, 5);

  for (let i = 0; i < 5; i += 1) {
    const content = (resFire.messages[i] as { content: Array<Record<string, unknown>> }).content;
    assert.equal(content.some((b) => b.type === "thinking"), false);
    assert.equal(content.some((b) => b.type === "text" && b.text === `step ${i}`), true);
    assert.equal(content.some((b) => b.type === "toolCall" && b.id === `call-${i}`), true);
  }
  for (let i = 5; i < 11; i += 1) {
    const content = (resFire.messages[i] as { content: Array<Record<string, unknown>> }).content;
    assert.equal(content.some((b) => b.type === "thinking"), true);
  }

  messages.push(assistantToolTurn("call-11", 12_000, { sig: "reasoning_content", text: "step 11" }));
  const resStable = pruneOldToolResults(messages, stubCache, {
    keepRecent: 6,
    minChars: 1000,
    batchChars: 50_000,
    keepRecentThinking: 6,
    minThinkingChars: 400,
  });
  assert.equal(resStable.changed, true);
  assert.equal(resStable.newlyStubbed, 0);
  assert.equal(resStable.prunedThinking, 0);
  assert.equal(resStable.pendingChars, 12_000);
});

test("signed thinking blocks, native signed-thinking APIs, and thinking-only turns are never pruned", () => {
  const messages = [
    assistantToolTurn("call-signed", 50_000, { sig: "EqoBCkYIARgC..." }),
    assistantToolTurn("call-gemini", 50_000, { api: "google-generative-ai" }),
    assistantToolTurn("call-anthropic", 50_000, { api: "anthropic-messages" }),
    assistantToolTurn("call-only-think", 50_000, {
      sig: "reasoning_content",
      withToolCall: false,
      timestamp: 1700000001,
    }),
    assistantToolTurn("call-recent", 2_000, { sig: "reasoning_content" }),
  ];
  const stubCache = new Map<string, string>();
  const res = pruneOldToolResults(messages, stubCache, {
    keepRecent: 1,
    minChars: 1000,
    batchChars: 10_000,
    keepRecentThinking: 1,
    minThinkingChars: 400,
  });
  assert.equal(res.changed, false);
  assert.equal(res.prunedThinking, 0);
  assert.equal(stubCache.size, 0);
});

test("keepRecentThinking=-1 disables thinking pruning", () => {
  const messages = Array.from({ length: 8 }, (_, i) =>
    assistantToolTurn(`call-${i}`, 20_000, { sig: "reasoning_content" }),
  );
  const stubCache = new Map<string, string>();
  const res = pruneOldToolResults(messages, stubCache, {
    keepRecent: 6,
    minChars: 1000,
    batchChars: 10_000,
    keepRecentThinking: -1,
    minThinkingChars: 400,
  });
  assert.equal(res.changed, false);
  assert.equal(res.prunedThinking, 0);
});

test("stub-cache persists atomically across reloads and respects custom protected paths", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pruner-test-"));
  try {
    const cacheFile = path.join(dir, "stub-cache.json");
    const messages = [
      textMsg("keep-spec", 20_000, "/proj/SPEC.md"),
      textMsg("drop-log", 20_000, "/proj/build.log"),
      imgMsg("drop-img", "/proj/render_01.png"),
      ...Array.from({ length: 12 }, (_, i) => textMsg(`recent-${i}`, 500)),
    ];
    const cache = new Map<string, string>();
    const res = pruneOldToolResults(messages, cache, {
      keepRecent: 6,
      minChars: 1000,
      batchChars: 25_000,
      keepRecentImages: 2,
      imageMaxAgeTools: 10,
      imageWeightChars: 12_000,
      protectedPaths: ["SPEC\\.md$"],
    });
    assert.equal(res.changed, true);
    assert.equal(cache.has("keep-spec"), false);
    assert.equal(cache.has("drop-log"), true);
    assert.equal(cache.has("drop-img"), true);

    saveStubCache(cacheFile, cache);
    const reloaded = loadStubCache(cacheFile);
    assert.deepEqual(Object.fromEntries(reloaded), Object.fromEntries(cache));
    const counts = countStubCategories(reloaded);
    assert.equal(counts.total, 2);
    assert.equal(counts.images, 1);
    assert.equal(counts.toolOutputs, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("vision-turn thinking is preserved after image reads and user images even after raw images age out", () => {
  const userImgMsg = {
    role: "user",
    content: [
      { type: "text", text: "Check this Blender render" },
      { type: "image", data: "BBBB", mimeType: "image/png" },
    ],
  };
  const messages: Array<Record<string, unknown>> = [
    // User-pasted screenshot followed by assistant analyzing it in <thinking>
    userImgMsg,
    assistantToolTurn("call-after-user-img", 15_000, { sig: "reasoning_content" }),
    // Tool image read followed by assistant transcribing visual details in <thinking>
    imgMsg("img-sheet-1", "/app/render_iso.png"),
    assistantToolTurn("call-after-img", 15_000, { sig: "reasoning_content" }),
    // Parallel tool results (text + image) followed by assistant transcribing details
    textMsg("txt-par", 500),
    imgMsg("img-sheet-2", "/app/render_front.png"),
    assistantToolTurn("call-after-par-img", 15_000, { sig: "reasoning_content" }),
    // 14 non-vision turns: oldest 2 should prune under keepRecentThinking=12, last 12 stay live
    ...Array.from({ length: 14 }, (_, i) => [
      textMsg(`txt-${i}`, 2_000),
      assistantToolTurn(`call-text-${i}`, 12_000, { sig: "reasoning_content" }),
    ]).flat(),
  ];

  const stubCache = new Map<string, string>();
  const res = pruneOldToolResults(messages, stubCache, {
    keepRecent: 4,
    minChars: 1000,
    batchChars: 40_000,
    keepRecentImages: 1,
    imageMaxAgeTools: 4,
    imageWeightChars: 12_000,
    minThinkingChars: 400,
  });

  assert.equal(DEFAULT_PRUNE_KEEP_RECENT_THINKING, 12);
  assert.equal(res.changed, true);
  // Early raw PNGs aged out and were stubbed
  assert.equal(stubCache.has("img-sheet-1"), true);
  assert.equal(stubCache.has("img-sheet-2"), true);
  // All three vision-turn thinking blocks remain protected
  assert.equal(stubCache.has("think:call-after-user-img"), false);
  assert.equal(stubCache.has("think:call-after-img"), false);
  assert.equal(stubCache.has("think:call-after-par-img"), false);
  assert.equal(
    ((res.messages[1] as { content: Array<Record<string, unknown>> }).content).some(
      (b) => b.type === "thinking",
    ),
    true,
  );
  assert.equal(
    ((res.messages[3] as { content: Array<Record<string, unknown>> }).content).some(
      (b) => b.type === "thinking",
    ),
    true,
  );
  assert.equal(
    ((res.messages[6] as { content: Array<Record<string, unknown>> }).content).some(
      (b) => b.type === "thinking",
    ),
    true,
  );
  // Older non-vision turns outside last 12 WERE pruned
  assert.equal(stubCache.has("think:call-text-0"), true);
  assert.equal(stubCache.has("think:call-text-1"), true);
  // Last 12 non-vision turns kept their thinking
  for (let i = 2; i < 14; i += 1) {
    assert.equal(stubCache.has(`think:call-text-${i}`), false);
  }

  // Second pass over the already-stubbed messages still preserves vision-turn thinking
  const res2 = pruneOldToolResults(res.messages, stubCache, {
    keepRecent: 4,
    minChars: 1000,
    batchChars: 10_000,
    keepRecentImages: 1,
    imageMaxAgeTools: 4,
    imageWeightChars: 12_000,
    minThinkingChars: 400,
  });
  assert.equal(stubCache.has("think:call-after-user-img"), false);
  assert.equal(stubCache.has("think:call-after-img"), false);
  assert.equal(stubCache.has("think:call-after-par-img"), false);
  assert.equal(res2.prunedThinking, 0);

  // Explicit opt-out (preserveVisionThinking: false) allows pruning those turns
  const optOutCache = new Map<string, string>();
  const resOptOut = pruneOldToolResults(messages, optOutCache, {
    keepRecent: 4,
    minChars: 1000,
    batchChars: 40_000,
    keepRecentImages: 1,
    imageMaxAgeTools: 4,
    imageWeightChars: 12_000,
    keepRecentThinking: 12,
    minThinkingChars: 400,
    preserveVisionThinking: false,
  });
  assert.equal(resOptOut.changed, true);
  assert.equal(optOutCache.has("think:call-after-user-img"), true);
  assert.equal(optOutCache.has("think:call-after-img"), true);
  assert.equal(optOutCache.has("think:call-after-par-img"), true);
});

test("presets default to 12+ recent thinking turns and preserveVisionThinking enabled", () => {
  assert.equal(CONTEXT_PRESETS["local-tight"].keepRecentThinking, 12);
  assert.equal(CONTEXT_PRESETS["local-tight"].preserveVisionThinking, true);
  assert.equal(CONTEXT_PRESETS["local-large"].keepRecentThinking, 16);
  assert.equal(CONTEXT_PRESETS["local-large"].preserveVisionThinking, true);
  assert.equal(CONTEXT_PRESETS.cloud.keepRecentThinking, 12);
  assert.equal(CONTEXT_PRESETS.cloud.preserveVisionThinking, true);
  assert.equal(resolvePruningConfig({ preset: "local-tight" }).preserveVisionThinking, true);
});
