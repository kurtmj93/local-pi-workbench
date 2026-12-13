import assert from "node:assert/strict";
import test from "node:test";
import { analyzeMessages, calculateKvCacheHitRate } from "./telemetry.js";
import {
  buildCachedCompactionRequest,
  buildWarmCompactionInstruction,
  captureCompactionPrompt,
  supportsWireCachedCompaction,
} from "./warm-compact.js";

test("supportsWireCachedCompaction allows localhost and LAN self-hosted openai-completions", () => {
  assert.equal(
    supportsWireCachedCompaction({
      id: "qwen3",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:8080/v1",
      contextWindow: 131072,
    }),
    true,
  );
  assert.equal(
    supportsWireCachedCompaction({
      id: "qwen3",
      api: "openai-completions",
      baseUrl: "http://192.168.1.50:8000/v1",
      contextWindow: 131072,
    }),
    true,
  );
  assert.equal(
    supportsWireCachedCompaction({
      id: "claude",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      contextWindow: 200000,
    }),
    false,
  );
});

test("buildCachedCompactionRequest preserves exact cached prefix and appends unseen tail", () => {
  const model = {
    id: "qwen3-coder",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:8080/v1",
    contextWindow: 128_000,
  };
  const m1 = { role: "user", timestamp: 100, content: [{ type: "text", text: "Build chair" }] };
  const m2 = {
    role: "assistant",
    timestamp: 200,
    content: [{ type: "text", text: "Creating script" }],
  };
  const wirePayload = {
    model: "qwen3-coder",
    stream: true,
    messages: [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "Build chair" },
      { role: "assistant", content: "Creating script" },
    ],
  };
  const captured = captureCompactionPrompt(model, wirePayload, [m1, m2]);
  assert.ok(captured);
  captured.inputTokens = 60_000;

  const m3 = {
    role: "toolResult",
    timestamp: 300,
    toolCallId: "tc-1",
    content: [{ type: "text", text: "chair.blend written" }],
  };
  const instruction = buildWarmCompactionInstruction(true);
  const req = buildCachedCompactionRequest(captured, model, [m1, m2, m3], instruction, 8192);
  assert.ok(req);
  const outMsgs = req.payload.messages as Array<{ role: string; content: string }>;
  assert.equal(outMsgs.length, 4);
  assert.deepEqual(outMsgs.slice(0, 3), wirePayload.messages);
  assert.match(outMsgs[3].content, /chair\.blend written/);
  assert.match(outMsgs[3].content, /Open reasoning/);
});

test("analyzeMessages computes active thinking, tool results, images, and KV hit rate", () => {
  const analysis = analyzeMessages([
    { role: "user", content: [{ type: "text", text: "Inspect render" }] },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "T".repeat(1200) },
        { type: "text", text: "Looking now" },
      ],
    },
    {
      role: "toolResult",
      content: [
        { type: "text", text: "O".repeat(2000) },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
    },
  ]);
  assert.equal(analysis.messageCount, 3);
  assert.equal(analysis.assistantMessages, 1);
  assert.equal(analysis.activeThinkingChars, 1200);
  assert.equal(analysis.toolResultChars, 2000);
  assert.equal(analysis.activeImageCount, 1);
  assert.ok(analysis.estimatedTokens > 1200);
  assert.equal(calculateKvCacheHitRate(2000, 18000), 90);
  assert.equal(calculateKvCacheHitRate(0, 0), null);
});
