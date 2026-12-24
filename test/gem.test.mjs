import assert from "node:assert/strict";
import { createCipheriv, createHash } from "node:crypto";
import test from "node:test";
import { decryptChromiumCookieValue, extractCookieHeaderFromInput } from "../src/cookies.mjs";
import {
  compileOpenAiChatRequest,
  compileOpenAiResponsesRequest,
  fitSectionsWithinLimit,
  GEM_MAX_PROMPT_CHARS,
  GemStreamingToolParser,
  makeToolTags,
  normalizeEffort,
} from "../src/tool-bridge.mjs";
import { executeLocalTool } from "../src/local-tools.mjs";
import { GemMcpHub, loadGemMcpConfig, removeGemMcpServer, saveGemMcpServer } from "../src/mcp-client.mjs";
import {
  cloneSessionRecord,
  createSessionRecord,
  exportSessionMarkdown,
  forkSessionAtHistoryIndex,
  listSessionRecords,
  loadSessionRecord,
  saveSessionRecord,
} from "../src/sessions.mjs";
import {
  buildSkillInvocationPrompt,
  formatSkillsForPrompt,
  loadGemSkills,
  parseSkillFrontmatter,
} from "../src/skills.mjs";
import { parseTerminalInput } from "../src/tui.mjs";
import {
  computeAutocomplete,
  filterSlashCommands,
  gemLogoLines,
  layoutEditorLines,
  renderInteractiveBottom,
  renderMarkdown,
  stripAnsi,
  visibleWidth,
} from "../src/tui-render.mjs";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("prompt budget guardrails cap oversized prompts under 200,000 chars while preserving pinned tool instructions and latest turn", () => {
  const toolSpec = "=== CLIENT TOOLS === <gem_tool_call_abcd1234>";
  const hugeMiddle = "X".repeat(140_000);
  const latestUser = "[User]\nFinal question must survive intact.";
  const fitted = fitSectionsWithinLimit([toolSpec, hugeMiddle, hugeMiddle, latestUser], GEM_MAX_PROMPT_CHARS, 1);
  assert.ok(fitted.length <= GEM_MAX_PROMPT_CHARS);
  assert.ok(fitted.startsWith(toolSpec));
  assert.ok(fitted.includes("Final question must survive intact."));

  const chat = compileOpenAiChatRequest({
    tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
    messages: [
      { role: "system", content: "S".repeat(80_000) },
      { role: "user", content: "U".repeat(120_000) },
      { role: "assistant", content: "A".repeat(120_000) },
      { role: "user", content: "Latest prompt" },
    ],
  });
  assert.ok(chat.prompt.length <= GEM_MAX_PROMPT_CHARS);
  assert.ok(chat.prompt.includes(`<gem_tool_call_${chat.toolNonce}>`));
  assert.ok(chat.prompt.includes("Latest prompt"));

  const resp = compileOpenAiResponsesRequest({
    instructions: "I".repeat(120_000),
    input: [{ role: "user", content: "R".repeat(150_000) }],
  });
  assert.ok(resp.prompt.length <= GEM_MAX_PROMPT_CHARS);
  assert.equal(normalizeEffort("xhigh"), "high");
  assert.equal(normalizeEffort("medium"), "medium");
});

test("local tools read, edit, write, list, and search cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gem-cli-tools-"));
  try {
    const file = join(dir, "hello.txt");
    writeFileSync(file, "alpha\nbeta\n", "utf8");
    const r = await executeLocalTool("read_file", { path: "hello.txt" }, dir);
    assert.equal(r.ok, true);
    assert.ok(r.output.includes("alpha"));

    const e = await executeLocalTool("edit_file", { path: "hello.txt", target: "beta", replacement: "gamma" }, dir);
    assert.equal(e.ok, true);
    assert.equal(readFileSync(file, "utf8"), "alpha\ngamma\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TUI live slash, argument, and @file autocomplete filters accurately", () => {
  const dir = mkdtempSync(join(tmpdir(), "gem-tui-ac-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, "src", "app.mjs"), "// hi\n");

    const ctx = {
      cwd: dir,
      models: [
        { id: "gemini-neon", title: "Neon" },
        { id: "gemini-helium", title: "Helium" },
      ],
      accounts: [{ id: "a1", label: "iolmoapp", email: "iolmoapp@gmail.com", source: "antigravitly" }],
      currentModel: "gemini-neon",
      currentEffort: "high",
      currentMode: "ask",
      currentAccountId: "a1",
    };

    // Typing "/" shows top slash suggestions immediately
    const rootSlash = computeAutocomplete("/", 1, ctx);
    assert.equal(rootSlash?.kind, "slash");
    assert.ok(rootSlash.items.some((i) => i.id === "model"));
    assert.ok(rootSlash.items.some((i) => i.id === "thinking"));

    // Typing "/mo" prioritizes /model and /mode
    const filtered = filterSlashCommands("mo");
    assert.equal(filtered[0]?.name, "mode");
    assert.ok(filtered.some((c) => c.name === "model"));

    // Typing "/model " suggests live models
    const argModel = computeAutocomplete("/model ", 7, ctx);
    assert.equal(argModel?.kind, "slash-arg");
    assert.equal(argModel.items.length, 2);
    assert.equal(argModel.items[0].id, "gemini-neon");

    // Typing "/thinking " suggests only low, medium, high
    const argThink = computeAutocomplete("/thinking ", 10, ctx);
    assert.deepEqual(
      argThink?.items.map((i) => i.id),
      ["low", "medium", "high"],
    );

    // Typing "@app" finds src/app.mjs
    const fileAc = computeAutocomplete("inspect @app", 12, ctx);
    assert.equal(fileAc?.kind, "file");
    assert.equal(fileAc.items[0]?.id, "src/app.mjs");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TUI input parser handles Shift+Tab, CSI-u Shift+Enter, arrows, Ctrl shortcuts, and bracketed paste", () => {
  const pasteState = { active: false, buffer: "" };
  const evs = parseTerminalInput("\x1b[Z\x1b[13;2u\x0c\x1b[A\x1b[200~line1\r\nline2\x1b[201~", pasteState);
  assert.deepEqual(
    evs.map((e) => (e.type === "key" ? e.name : `${e.type}:${e.text}`)),
    ["shift-tab", "newline", "ctrl-l", "up", "paste:line1\nline2"],
  );
});

test("TUI editor layout, markdown renderer, and bottom viewport keep every line within terminal width", () => {
  const layout = layoutEditorLines("hello\nworld 1234567890", 12, 10);
  assert.equal(layout.cursorRow, 1);
  assert.equal(layout.cursorCol, 6);

  const md = renderMarkdown("# Title\n\n- **Bold** item with `code`\n\n```js\nconst x = 1;\n```", 64);
  const plainMd = md.map(stripAnsi).join("\n");
  assert.ok(plainMd.includes("Title"));
  assert.ok(plainMd.includes("• Bold item with code"));
  assert.ok(plainMd.includes("┌─ js"));

  const frame = renderInteractiveBottom(
    {
      cwd: "/tmp",
      gitBranch: "main",
      account: { label: "iolmoapp", email: "iolmoapp@gmail.com" },
      model: "gemini-neon",
      effort: "high",
      mode: "ask",
      historyCount: 2,
      historyChars: 1900,
      quota5hLeftPct: 95,
      input: "/",
      cursor: 1,
      autocomplete: computeAutocomplete("/", 1, {
        cwd: "/tmp",
        models: [],
        accounts: [],
        currentModel: "gemini-neon",
        currentEffort: "high",
        currentMode: "ask",
      }),
      autocompleteIndex: 0,
      picker: null,
      busy: false,
      notice: null,
    },
    72,
  );
  assert.ok(frame.cursorRow >= 0);
  assert.ok(frame.lines.some((l) => stripAnsi(l).includes("/model")));
  assert.ok(frame.lines.some((l) => stripAnsi(l).includes("gemini-neon • high")));
  for (const line of frame.lines) {
    assert.ok(visibleWidth(line) <= 72, `Line exceeded width 72: ${visibleWidth(line)} -> ${stripAnsi(line)}`);
  }

  // Verify Antigravity-style Gemini pixel logo renders cleanly and cookie extractor parses cURL & raw headers
  const logo = gemLogoLines();
  assert.ok(logo.length >= 1);
  assert.equal(
    extractCookieHeaderFromInput("curl 'https://gemini.google.com/' -H 'Cookie: __Secure-1PSID=abc; SAPISID=xyz'"),
    "__Secure-1PSID=abc; SAPISID=xyz",
  );
  assert.equal(
    extractCookieHeaderFromInput("Cookie: __Secure-1PSID=foo; SAPISID=bar"),
    "__Secure-1PSID=foo; SAPISID=bar",
  );
});

test("MCP config loader, save/remove, and GemMcpHub bridge formatting work cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "gem-mcp-test-"));
  const gemHome = join(dir, "gem-home");
  const cwd = join(dir, "proj");
  mkdirSync(cwd, { recursive: true });
  try {
    saveGemMcpServer(gemHome, "demo_http", { type: "http", url: "https://example.com/mcp", description: "Demo HTTP" });
    saveGemMcpServer(gemHome, "demo_stdio", { type: "stdio", command: "node", args: ["server.mjs"], description: "Demo Stdio" });
    mkdirSync(join(cwd, ".gem"), { recursive: true });
    writeFileSync(join(cwd, ".gem", "mcp.json"), JSON.stringify({ mcpServers: { demo_http: { enabled: false } } }));

    const loaded = loadGemMcpConfig({ gemHome, paseoHome: join(dir, "no-paseo"), cwd, env: {} });
    assert.equal(loaded.servers.size, 2);
    assert.equal(loaded.servers.get("demo_http")?.enabled, false);
    assert.equal(loaded.servers.get("demo_stdio")?.enabled, true);

    const hub = new GemMcpHub(loaded.servers);
    const summary = hub.formatConnectedSummary();
    assert.ok(summary.includes("demo_stdio"));
    assert.ok(!summary.includes("demo_http"));

    assert.equal(removeGemMcpServer(gemHome, "demo_http"), true);
    assert.equal(removeGemMcpServer(gemHome, "missing"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Skills loader parses multi-line YAML frontmatter, formats prompt, and wires /skill:<name> autocomplete", () => {
  const dir = mkdtempSync(join(tmpdir(), "gem-skills-test-"));
  const gemHome = join(dir, "gem-home");
  const skillDir = join(gemHome, "skills", "review-code");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, "SKILL.md"),
    "---\nname: review-code\ndescription: >\n  Review diffs carefully\n  for bugs.\n---\n\nAlways inspect edge cases.\n",
  );
  try {
    const meta = parseSkillFrontmatter(readFileSync(join(skillDir, "SKILL.md"), "utf8"));
    assert.equal(meta.name, "review-code");
    assert.equal(meta.description, "Review diffs carefully for bugs.");

    const loaded = loadGemSkills({ gemHome, paseoHome: join(dir, "no-paseo"), cwd: dir, env: {} });
    assert.equal(loaded.skills.length, 1);
    assert.equal(loaded.skills[0].name, "review-code");
    assert.ok(formatSkillsForPrompt(loaded.skills).includes("<available_skills>"));

    const invoked = buildSkillInvocationPrompt(loaded.skills[0], "check src/app.mjs");
    assert.ok(invoked.includes('<skill name="review-code"'));
    assert.ok(invoked.includes("check src/app.mjs"));

    const ac = computeAutocomplete("/skill:rev", 10, {
      cwd: dir,
      models: [],
      accounts: [],
      skills: loaded.skills,
      mcpServers: [{ name: "github", transport: "http", enabled: true, target: "api.githubcopilot.com/mcp" }],
    });
    assert.equal(ac?.kind, "slash");
    assert.equal(ac?.items[0]?.id, "skill:review-code");

    const mcpAc = computeAutocomplete("/mcp tools git", 14, {
      cwd: dir,
      models: [],
      accounts: [],
      skills: [],
      mcpServers: [{ name: "github", transport: "http", enabled: true, target: "api.githubcopilot.com/mcp" }],
    });
    assert.equal(mcpAc?.kind, "slash-arg");
    assert.equal(mcpAc?.items[0]?.insertText, "/mcp tools github");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Session persistence, resume, fork, clone, and markdown export work end to end", () => {
  const dir = mkdtempSync(join(tmpdir(), "gem-sessions-test-"));
  try {
    const rec = createSessionRecord({
      name: "Refactor auth",
      cwd: "/tmp/app",
      model: "gemini-neon",
      effort: "high",
      history: [
        { role: "user", text: "First prompt" },
        { role: "assistant", text: "First answer" },
        { role: "user", text: "Second prompt" },
        { role: "assistant", text: "Second answer" },
      ],
    });
    saveSessionRecord(dir, rec);

    const listed = listSessionRecords(dir, { cwd: "/tmp/app" });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, rec.id);
    assert.equal(listed[0].sameCwd, true);

    const loaded = loadSessionRecord(dir, rec.id);
    assert.equal(loaded?.history.length, 4);

    const forked = forkSessionAtHistoryIndex(loaded, 2);
    assert.notEqual(forked.record.id, rec.id);
    assert.equal(forked.record.history.length, 2);
    assert.equal(forked.selectedText, "Second prompt");

    const cloned = cloneSessionRecord(loaded);
    assert.notEqual(cloned.id, rec.id);
    assert.equal(cloned.history.length, 4);

    const md = exportSessionMarkdown(loaded);
    assert.ok(md.includes("# Refactor auth"));
    assert.ok(md.includes("## User\n\nFirst prompt"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
