import assert from "node:assert/strict";
import { createCipheriv, createHash } from "node:crypto";
import test from "node:test";
import { decryptChromiumCookieValue } from "../src/cookies.mjs";
import { GemStreamingToolParser, makeToolTags } from "../src/tool-bridge.mjs";
import { extractGemFrameSnapshot, parseWebChannelFrames, resolveOptimalGemFeatureMode } from "../src/transport.mjs";

test("decrypts Chromium v10 cookies and strips v24+ SHA-256(host_key) prefix", () => {
  const key = Buffer.from("0123456789abcdef");
  const iv = Buffer.alloc(16, 0x20);
  const hostKey = ".google.com";
  const hostHash = createHash("sha256").update(hostKey, "utf8").digest();
  const rawValue = "g.a000TEST_1PSID_VALUE";
  const cipher = createCipheriv("aes-128-cbc", key, iv);
  const encrypted = Buffer.concat([
    Buffer.from("v10", "ascii"),
    cipher.update(Buffer.concat([hostHash, Buffer.from(rawValue, "utf8")])),
    cipher.final(),
  ]);
  assert.equal(decryptChromiumCookieValue(encrypted, hostKey, { v10: key }), rawValue);
});

test("uses remy when agent_supported is true and falls back to chat otherwise", () => {
  assert.equal(resolveOptimalGemFeatureMode("auto", "Neon", "MODE_CATEGORY_PRO", true), "remy");
  assert.equal(resolveOptimalGemFeatureMode("auto", "Auto", "MODE_CATEGORY_FLASH_LITE", true), "remy");
  assert.equal(resolveOptimalGemFeatureMode("chat", "Auto", "MODE_CATEGORY_FLASH_LITE", true), "chat");
  assert.equal(resolveOptimalGemFeatureMode("auto", "Neon", "MODE_CATEGORY_PRO", false), "chat");
});

test("parses Closure WebChannel frames incrementally across chunk boundaries", () => {
  const f1 = JSON.stringify([[1, ["c", "sid123", "", 8]]]);
  const f2 = JSON.stringify([[2, [{ data: { ok: true } }]]]);
  const wire = `${f1.length}\n${f1}${f2.length}\n${f2.slice(0, 10)}`;
  const first = parseWebChannelFrames(wire);
  assert.equal(first.frames.length, 1);
  const second = parseWebChannelFrames(first.remainder + f2.slice(10));
  assert.equal(second.frames.length, 1);
  assert.equal(second.remainder, "");
});

test("extracts STATE_COMPLETE, conversationId, text, and thoughts from BG3 frames", () => {
  const snap = extractGemFrameSnapshot({
    data: {
      generate: {
        phase: "COMPLETED",
        conversationId: "c_abc123def456",
        turn: {
          response: {
            selectedResponseId: "rc_1",
            modelResponses: [
              {
                responseId: "rc_1",
                markdownResponse: "All good.",
                completeness: { state: "STATE_COMPLETE" },
                thoughts: [{ text: "Verifying" }],
              },
            ],
          },
        },
      },
    },
  });
  assert.equal(snap.isResponseComplete, true);
  assert.equal(snap.conversationId, "c_abc123def456");
  assert.equal(snap.text, "All good.");
  assert.deepEqual(snap.thoughts, ["Verifying"]);
});

test("GemStreamingToolParser separates prose and split-chunk XML tool calls", () => {
  const nonce = "deadbeef";
  const { open, close } = makeToolTags(nonce);
  const parser = new GemStreamingToolParser(nonce, new Set(["read_file"]));
  const payload = `Checking...\n${open}\n{"name":"read_file","arguments":{"path":"README.md"}}\n${close}\nDone.`;
  let prose = "";
  const calls = [];
  for (let i = 0; i < payload.length; i += 6) {
    const r = parser.feed(payload.slice(i, i + 6));
    prose += r.textDelta;
    calls.push(...r.toolCalls);
  }
  const tail = parser.flush();
  prose += tail.textDelta;
  calls.push(...tail.toolCalls);
  assert.equal(prose, "Checking...\n\nDone.");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "read_file");
  assert.deepEqual(JSON.parse(calls[0].argumentsJson), { path: "README.md" });
});
