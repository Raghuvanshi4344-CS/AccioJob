import test from "node:test";
import assert from "node:assert/strict";
import { moderateMessage } from "../src/ai.js";

test("chat moderation falls back locally when Gemini is unavailable", async () => {
  const originalKey = process.env.GEMINI_API_KEY;
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const warnings = [];
  process.env.GEMINI_API_KEY = "test-key";
  globalThis.fetch = async () => ({
    ok: false,
    status: 503,
    text: async () => JSON.stringify({ error: { message: "service unavailable" } })
  });
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    assert.equal(await moderateMessage("that was shit"), true);
    assert.equal(await moderateMessage("great shot"), false);
    assert.match(warnings[0], /service unavailable/);
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
  }
});
