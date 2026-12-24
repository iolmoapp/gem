#!/usr/bin/env node
// Gem CLI v1.1.0 (MIT) — https://github.com/iolmoapp/gem
// Copyright (c) 2026 Olmo Pallaroni

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import readline from "node:readline";
import {
  discoverInstalledChromiumProfiles,
  extractChromiumGoogleCookies,
  extractCookieHeaderFromInput,
} from "../src/cookies.mjs";
import { createGemGatewayServer, GEM_VERSION } from "../src/gateway.mjs";
import {
  executeLocalTool,
  isMutatingLocalTool,
  LOCAL_TOOL_DEFINITIONS,
} from "../src/local-tools.mjs";
import {
  GemMcpHub,
  loadGemMcpConfig,
  MCP_BRIDGE_TOOL_DEFINITIONS,
  removeGemMcpServer,
  saveGemMcpServer,
} from "../src/mcp-client.mjs";
import {
  fetchGeminiWebUsage,
  listGeminiWebConversations,
  syncGeminiSessionState,
} from "../src/protocol.mjs";
import {
  cloneSessionRecord,
  createSessionRecord,
  exportSessionMarkdown,
  listSessionRecords,
  loadSessionRecord,
  saveSessionRecord,
} from "../src/sessions.mjs";
import {
  buildSkillInvocationPrompt,
  formatSkillsForPrompt,
  loadGemSkills,
} from "../src/skills.mjs";
import {
  buildToolSystemInstruction,
  compactTextMiddle,
  fitSectionsWithinLimit,
  GEM_MAX_PROMPT_CHARS,
  GemStreamingToolParser,
  normalizeEffort,
} from "../src/tool-bridge.mjs";
import { streamGemTurn } from "../src/transport.mjs";
import { runGemTui } from "../src/tui.mjs";

const GEM_HOME = process.env.GEM_HOME?.trim() || join(homedir(), ".gem");
const PASEO_HOME = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
const ANTIGRAVITLY_DATA = join(PASEO_HOME, "plugin-data", "antigravitly");
const PASEO_GW_CFG = join(ANTIGRAVITLY_DATA, "gateway", "gateway_config.json");
const PASEO_GW_KEY = join(ANTIGRAVITLY_DATA, "gateway", "api-key");
const MAX_TOOL_ROUNDS = 40;

const USE_COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const c = {
  reset: USE_COLOR ? "\x1b[0m" : "",
  bold: USE_COLOR ? "\x1b[1m" : "",
  dim: USE_COLOR ? "\x1b[2m" : "",
  cyan: USE_COLOR ? "\x1b[36m" : "",
  green: USE_COLOR ? "\x1b[32m" : "",
  yellow: USE_COLOR ? "\x1b[33m" : "",
  red: USE_COLOR ? "\x1b[31m" : "",
  magenta: USE_COLOR ? "\x1b[35m" : "",
};

const KNOWN_SUBCOMMANDS = new Set([
  "login",
  "logout",
  "status",
  "accounts",
  "models",
  "usage",
  "mcp",
  "skills",
  "chat",
  "gateway",
  "list",
  "update",
  "help",
]);

function printHelp() {
  console.log(`gem ${GEM_VERSION} — Interactive Gemini Web coding agent CLI & OpenAI Gateway (MIT)

Usage:
  gem [options] [prompt]                     Start interactive coding agent session (like agy / pi)
  gem -p, --print [options] <prompt>         Run a single prompt non-interactively and exit
  gem login [--browser <name>] [--profile <dir>] [--slot 0]
  gem login --cookie "<cookie-or-curl>" [--slot 0]
  gem login --status                         Show active signed-in account
  gem logout [account|--all]                 Clear saved local ~/.gem credentials
  gem status                                 Show gateway and account health
  gem accounts [--default <label|email>]     List or set default Google account
  gem models                                 List available Gemini models
  gem usage [--json]                         Show live 5-hour and weekly Gemini quota limits
  gem mcp [list|add <name> <url|cmd...>|remove <name>]
  gem skills [list]                          List discovered Agent Skills
  gem chat [-m <model>] [-e <effort>] <prompt>
  gem gateway [--port 18081] [--key <api-key>]
  gem list                                   List recent Gemini Web conversations
  gem update                                 Update gem CLI to the latest version from GitHub

Options:
  -m, --model <model>                        Model name or ID (e.g. gemini-neon, gemini-helium, auto)
  -e, --effort <low|medium|high>             Thinking level (default: high)
      --mode <ask|auto|chat>                 Tool permission mode: ask (default), auto, or chat (no tools)
      --yolo, --dangerously-skip-permissions Auto-approve all local file & shell tool calls
      --no-tools                             Disable local tools (plain chat mode)
      --no-mcp                               Disable MCP servers for this run
      --no-skills                            Disable Agent Skills for this run
      --no-thinking                          Hide reasoning summaries
  -c, --continue                             Resume most recent saved session in this directory
      --resume [session-id]                  Resume a saved session by ID (or latest)
      --account <label|email>                Select a specific connected Google account
  -p, --print                                Non-interactive print mode (also reads piped stdin)
  -i, --prompt-interactive                   Run an initial prompt and stay in interactive mode
      --output-format <text|json>            Output format for print mode (default: text)
  -v, --version                              Print version
  -h, --help                                 Show this help

Interactive slash commands & shortcuts (live autocomplete on / and @):
  /model [name] (Ctrl+L)   /thinking <low|med|high> (Shift+Tab)   /mode <ask|auto|chat>
  /mcp   /skills   /skill:<name> [args]   /compact   /resume   /fork   /clone   /name
  /session   /export [path]   /settings   /reload   /account   /usage   /new   /copy   /exit
  !<cmd> run shell + attach output   !!<cmd> run shell locally   @<file> fuzzy file picker`);
}

const GEM_ACCOUNTS_DIR = join(GEM_HOME, "accounts");
const GEM_CONFIG_PATH = join(GEM_HOME, "config.json");

function sanitizeAccountSlug(email) {
  return String(email || "account")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "") || "account";
}

function readGemConfig() {
  try {
    return JSON.parse(readFileSync(GEM_CONFIG_PATH, "utf8"));
  } catch {
    return {};
  }
}

function writeGemConfig(patch) {
  const next = { ...readGemConfig(), ...patch };
  mkdirSync(GEM_HOME, { recursive: true, mode: 0o700 });
  writeFileSync(GEM_CONFIG_PATH, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return next;
}

function saveStandaloneAccount({ cookie, state, cookieSource, makeDefault = true }) {
  const email = String(state?.email || "").trim().toLowerCase();
  const slug = sanitizeAccountSlug(email || `slot-${state?.authuser || "0"}`);
  const dir = join(GEM_ACCOUNTS_DIR, slug);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cookiePath = join(dir, "cookie.txt");
  const statePath = join(dir, "session_state.json");
  const enrichedState = {
    ...state,
    ...(cookieSource ? { cookie_source: cookieSource } : {}),
  };
  writeFileSync(cookiePath, `${cookie}\n`, { mode: 0o600 });
  writeFileSync(statePath, `${JSON.stringify(enrichedState, null, 2)}\n`, { mode: 0o600 });

  // Also mirror into legacy ~/.gem/cookie.txt & session_state.json when default for backward compatibility.
  if (makeDefault) {
    mkdirSync(GEM_HOME, { recursive: true, mode: 0o700 });
    writeFileSync(join(GEM_HOME, "cookie.txt"), `${cookie}\n`, { mode: 0o600 });
    writeFileSync(join(GEM_HOME, "session_state.json"), `${JSON.stringify(enrichedState, null, 2)}\n`, { mode: 0o600 });
    writeGemConfig({ defaultAccountId: `gem:${slug}` });
  }

  return {
    id: `gem:${slug}`,
    label: (email.split("@")[0] || slug),
    email,
    source: "gem",
    connected: true,
    isDefault: makeDefault,
    cookie,
    state: enrichedState,
    cookiePath,
    statePath,
    browserSource: cookieSource?.browser ? cookieSource : null,
  };
}

function loadStandaloneAccounts() {
  const cfg = readGemConfig();
  const defaultId = typeof cfg.defaultAccountId === "string" ? cfg.defaultAccountId : "";
  const out = [];
  const seenEmails = new Set();

  if (existsSync(GEM_ACCOUNTS_DIR)) {
    let dirs = [];
    try {
      dirs = readdirSync(GEM_ACCOUNTS_DIR);
    } catch {
      dirs = [];
    }
    for (const dir of dirs) {
      const cookiePath = join(GEM_ACCOUNTS_DIR, dir, "cookie.txt");
      const statePath = join(GEM_ACCOUNTS_DIR, dir, "session_state.json");
      if (!existsSync(cookiePath) || !existsSync(statePath)) continue;
      try {
        const cookie = readFileSync(cookiePath, "utf8").trim();
        const state = JSON.parse(readFileSync(statePath, "utf8"));
        if (!cookie || !state?.email) continue;
        const email = String(state.email).trim();
        const id = `gem:${dir}`;
        seenEmails.add(email.toLowerCase());
        out.push({
          id,
          label: email.split("@")[0] || dir,
          email,
          source: "gem",
          connected: true,
          isDefault: id === defaultId,
          cookie,
          state,
          cookiePath,
          statePath,
          browserSource: state?.cookie_source?.browser ? state.cookie_source : null,
        });
      } catch {
        // Skip corrupt account folder.
      }
    }
  }

  // Backward-compatible legacy ~/.gem/cookie.txt + session_state.json
  const legacyCookiePath = join(GEM_HOME, "cookie.txt");
  const legacyStatePath = join(GEM_HOME, "session_state.json");
  if (existsSync(legacyCookiePath) && existsSync(legacyStatePath)) {
    try {
      const cookie = readFileSync(legacyCookiePath, "utf8").trim();
      const state = JSON.parse(readFileSync(legacyStatePath, "utf8"));
      if (cookie && state?.email && !seenEmails.has(String(state.email).toLowerCase())) {
        out.push({
          id: "gem-local",
          label: String(state.email).split("@")[0] || "local",
          email: String(state.email),
          source: "gem",
          connected: true,
          isDefault: out.length === 0 || defaultId === "gem-local",
          cookie,
          state,
          cookiePath: legacyCookiePath,
          statePath: legacyStatePath,
          browserSource: state?.cookie_source?.browser ? state.cookie_source : null,
        });
      }
    } catch {
      // Ignore corrupt legacy files.
    }
  }

  if (out.length > 0 && !out.some((a) => a.isDefault)) {
    out[0].isDefault = true;
  }
  out.sort((a, b) => (a.isDefault !== b.isDefault ? (a.isDefault ? -1 : 1) : a.label.localeCompare(b.label)));
  return out;
}

async function performStandaloneLogin({ browser = "", profile = "", slot = "0", cookieInput = "" } = {}) {
  if (cookieInput) {
    const cookie = extractCookieHeaderFromInput(cookieInput);
    if (!cookie) {
      throw new Error("Empty cookie input. Pass a Cookie header or Copy as cURL snippet from gemini.google.com.");
    }
    const state = await syncGeminiSessionState({ cookie, slot });
    return saveStandaloneAccount({ cookie, state, cookieSource: { kind: "cookie", slot }, makeDefault: true });
  }

  if (browser) {
    const resolvedProfile = profile || "Default";
    const { cookie } = await extractChromiumGoogleCookies(browser, resolvedProfile);
    const state = await syncGeminiSessionState({ cookie, slot });
    return saveStandaloneAccount({
      cookie,
      state,
      cookieSource: { browser, profile: resolvedProfile, slot },
      makeDefault: true,
    });
  }

  // Auto-discover installed Chromium browsers & profiles (macOS / Linux) for zero-config standalone login.
  const candidates = await discoverInstalledChromiumProfiles();
  if (candidates.length === 0) {
    throw new Error(
      process.platform === "win32"
        ? "On Windows, pass your Gemini cookies via: gem login --cookie \"<Copy as cURL or Cookie header from gemini.google.com>\""
        : "No Chromium browser profiles detected. Pass --browser <chrome|arc|brave|edge> or --cookie \"<Cookie header>\".",
    );
  }

  let lastErr = null;
  for (const cand of candidates) {
    try {
      const { cookie } = await extractChromiumGoogleCookies(cand.browser, cand.profileDir);
      const state = await syncGeminiSessionState({ cookie, slot });
      if (state?.email) {
        return saveStandaloneAccount({
          cookie,
          state,
          cookieSource: { browser: cand.browser, profile: cand.profileDir, slot },
          makeDefault: true,
        });
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `Could not find an active gemini.google.com login in detected browsers (${candidates.map((c) => `${c.browser}/${c.profileDir}`).slice(0, 4).join(", ")}). Sign in at https://gemini.google.com or run: gem login --cookie "<Cookie header>"${lastErr ? ` (${lastErr.message})` : ""}`,
  );
}

function loadAntigravitlyAccounts() {
  const accountsRoot = join(ANTIGRAVITLY_DATA, "accounts");
  if (!existsSync(accountsRoot)) return [];
  let defaultAccountId = null;
  try {
    const settings = JSON.parse(readFileSync(join(ANTIGRAVITLY_DATA, "settings.json"), "utf8"));
    if (typeof settings?.defaultAccountId === "string") defaultAccountId = settings.defaultAccountId;
  } catch {
    // Ignore missing settings.
  }

  const out = [];
  let dirs = [];
  try {
    dirs = readdirSync(accountsRoot);
  } catch {
    return [];
  }

  for (const dir of dirs) {
    const accPath = join(accountsRoot, dir, "account.json");
    if (!existsSync(accPath)) continue;
    try {
      const acc = JSON.parse(readFileSync(accPath, "utf8"));
      if (!acc?.sessionDir || acc.health === "disconnected") continue;
      const cookiePath = join(accountsRoot, dir, acc.sessionDir, "cookie.txt");
      const statePath = join(accountsRoot, dir, acc.sessionDir, "session_state.json");
      if (!existsSync(cookiePath) || !existsSync(statePath)) continue;
      const cookie = readFileSync(cookiePath, "utf8").trim();
      const state = JSON.parse(readFileSync(statePath, "utf8"));
      if (!cookie || !state) continue;
      out.push({
        id: acc.id || dir,
        label: acc.label || acc.email?.split("@")[0] || dir,
        email: acc.email || state.email || "",
        source: "antigravitly",
        connected: acc.health === "connected",
        isDefault: acc.id === defaultAccountId,
        cookie,
        state,
        cookiePath,
        statePath,
        browserSource: acc.source?.kind === "browser" ? acc.source : null,
      });
    } catch {
      // Skip malformed account folder.
    }
  }

  out.sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    if (Boolean(a.connected) !== Boolean(b.connected)) return a.connected ? -1 : 1;
    return a.label.localeCompare(b.label);
  });
  return out;
}

function listAllAccounts() {
  const standalone = loadStandaloneAccounts();
  const paseo = loadAntigravitlyAccounts();
  const combined = [];
  const seenEmails = new Set();

  // Standalone ~/.gem accounts work anywhere without Paseo; Paseo Antigravitly accounts merge in seamlessly if present.
  for (const acc of standalone) {
    const key = acc.email.toLowerCase();
    if (key && seenEmails.has(key)) continue;
    if (key) seenEmails.add(key);
    combined.push(acc);
  }
  for (const acc of paseo) {
    const key = acc.email.toLowerCase();
    if (key && seenEmails.has(key)) continue;
    if (key) seenEmails.add(key);
    combined.push(acc);
  }
  const hasExplicitDefault = combined.some((a) => a.isDefault);
  if (!hasExplicitDefault && combined.length > 0) combined[0].isDefault = true;
  return combined;
}

function resolveActiveAccount(selector) {
  const all = listAllAccounts();
  if (all.length === 0) return null;
  if (selector) {
    const q = selector.trim().toLowerCase();
    const match = all.find(
      (a) =>
        a.email.toLowerCase() === q ||
        a.label.toLowerCase() === q ||
        a.id.toLowerCase() === q ||
        a.email.toLowerCase().includes(q) ||
        a.label.toLowerCase().includes(q),
    );
    if (match) return match;
  }
  return all.find((a) => a.isDefault) ?? all[0];
}

async function recoverAccountSession(acc) {
  const browser = acc.browserSource?.browser || acc.state?.cookie_source?.browser;
  const profile = acc.browserSource?.profileDir || acc.state?.cookie_source?.profile_id || acc.state?.cookie_source?.profile || "Default";
  const slot = acc.browserSource?.slot || acc.state?.authuser || "0";
  if (!browser) return null;
  try {
    const { cookie } = await extractChromiumGoogleCookies(browser, profile);
    const state = await syncGeminiSessionState({ cookie, slot });
    writeFileSync(acc.cookiePath, `${cookie}\n`, { mode: 0o600 });
    writeFileSync(acc.statePath, `${JSON.stringify({ ...state, cookie_source: acc.state?.cookie_source }, null, 2)}\n`, { mode: 0o600 });
    acc.cookie = cookie;
    acc.state = state;
    return acc;
  } catch {
    return null;
  }
}

function loadPaseoGatewayTarget() {
  if (!existsSync(PASEO_GW_CFG)) return null;
  try {
    const cfg = JSON.parse(readFileSync(PASEO_GW_CFG, "utf8"));
    const port = typeof cfg.port === "number" && cfg.port > 0 ? cfg.port : 18081;
    const apiKey = existsSync(PASEO_GW_KEY)
      ? readFileSync(PASEO_GW_KEY, "utf8").trim()
      : cfg.keys?.[0]?.key ?? "";
    return { port, apiKey };
  } catch {
    return null;
  }
}

function localHttpJson(port, path, method, apiKey, bodyObj) {
  return new Promise((resolve, reject) => {
    const body = bodyObj ? JSON.stringify(bodyObj) : undefined;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          ...(body ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) } : {}),
        },
        timeout: 120_000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (ch) => chunks.push(ch));
        res.on("end", () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function formatModelSlug(title) {
  const slug = String(title || "auto")
    .trim()
    .toLowerCase()
    .replace(/^gemini\s+/i, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `gemini-${slug || "auto"}`;
}

function resolveModelList(acc) {
  const raw = acc?.state?.available_models ?? [];
  if (raw.length === 0) {
    return [{ id: "gemini-auto", title: "Auto", modeId: "" }];
  }
  return raw.map((m) => ({
    id: formatModelSlug(m.title),
    title: m.title || "Gemini",
    modeId: m.id || "",
    description: m.description || "",
  }));
}

function formatQuotaBar(fractionUsed, width = 20) {
  if (fractionUsed === null || !Number.isFinite(fractionUsed)) return "[unknown]".padEnd(width + 2);
  const left = Math.max(0, Math.min(1, 1 - fractionUsed));
  const filled = Math.round(left * width);
  const bar = "█".repeat(filled) + "░".repeat(width - filled);
  const pct = Math.round(left * 100);
  const color = pct <= 10 ? c.red : pct <= 30 ? c.yellow : c.green;
  return `${color}${bar}${c.reset} ${pct}% left`;
}

function formatResetRelative(iso) {
  if (!iso) return "";
  const diff = Date.parse(iso) - Date.now();
  if (!Number.isFinite(diff) || diff <= 0) return "resetting now";
  const d = Math.floor(diff / 86_400_000);
  const h = Math.floor((diff % 86_400_000) / 3_600_000);
  const m = Math.floor((diff % 3_600_000) / 60_000);
  if (d > 0) return `resets in ${d}d ${h}h`;
  if (h > 0) return `resets in ${h}h ${m}m`;
  return `resets in ${Math.max(1, m)}m`;
}

async function fetchUsageForAccount(acc) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20_000);
  try {
    try {
      return await fetchGeminiWebUsage({
        cookie: acc.cookie,
        slot: acc.state?.authuser || "0",
        signal: ctrl.signal,
      });
    } catch {
      const recovered = await recoverAccountSession(acc);
      if (!recovered) throw new Error("Gemini Web session expired. Run `gem login` to refresh your session.");
      return await fetchGeminiWebUsage({
        cookie: recovered.cookie,
        slot: recovered.state?.authuser || "0",
        signal: ctrl.signal,
      });
    }
  } finally {
    clearTimeout(timer);
  }
}

async function printUsageForAccount(acc, asJson = false) {
  const usage = await fetchUsageForAccount(acc);

  if (asJson) {
    console.log(JSON.stringify({ account: `${acc.label} (${acc.email})`, ...usage }, null, 2));
    return;
  }
  console.log(`${c.bold}Gemini Usage${c.reset}${usage.planLabel ? ` (${usage.planLabel})` : ""} — ${c.cyan}${acc.label} (${acc.email})${c.reset}`);
  if (usage.windows.length === 0) {
    console.log(`${c.dim}No quota windows reported for this account.${c.reset}`);
    return;
  }
  for (const w of usage.windows) {
    const reset = formatResetRelative(w.resetsAt);
    console.log(`  ${w.label.padEnd(16)} ${formatQuotaBar(w.fractionUsed)}${reset ? `  ${c.dim}(${reset})${c.reset}` : ""}`);
  }
}

async function runSelfUpdate({ silent = false } = {}) {
  const repo = process.env.GEM_REPO?.trim() || "iolmoapp/gem";
  const ref = process.env.GEM_REF?.trim() || "main";
  const installDir =
    process.env.GEM_INSTALL_DIR?.trim() ||
    (process.platform === "win32"
      ? join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "gem")
      : join(homedir(), ".local", "share", "gem"));
  const binDir = process.env.GEM_BIN_DIR?.trim() || join(homedir(), ".local", "bin");

  const prevVersion = GEM_VERSION;
  const tmpDir = mkdtempSync(join(tmpdir(), "gem-update-"));
  try {
    mkdirSync(installDir, { recursive: true, mode: 0o755 });
    mkdirSync(binDir, { recursive: true, mode: 0o755 });

    if (process.platform === "win32") {
      const zipPath = join(tmpDir, "gem.zip");
      const zipUrl = `https://codeload.github.com/${repo}/zip/refs/heads/${ref}`;
      const ps = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          `Invoke-WebRequest -Uri '${zipUrl}' -OutFile '${zipPath}' -UseBasicParsing; Expand-Archive -Path '${zipPath}' -DestinationPath '${tmpDir}' -Force`,
        ],
        { stdio: "pipe", encoding: "utf8", timeout: 45_000 },
      );
      if (ps.status !== 0) {
        throw new Error(ps.stderr?.trim() || "Failed to download Gem archive from GitHub.");
      }
    } else {
      const tarPath = join(tmpDir, "gem.tar.gz");
      const tarUrl = `https://codeload.github.com/${repo}/tar.gz/refs/heads/${ref}`;
      const dl = spawnSync("curl", ["-fsSL", tarUrl, "-o", tarPath], {
        stdio: "pipe",
        encoding: "utf8",
        timeout: 45_000,
      });
      if (dl.status !== 0) {
        throw new Error(dl.stderr?.trim() || `curl failed downloading ${tarUrl}`);
      }
      const ex = spawnSync("tar", ["-xzf", tarPath, "-C", tmpDir], {
        stdio: "pipe",
        encoding: "utf8",
        timeout: 30_000,
      });
      if (ex.status !== 0) {
        throw new Error(ex.stderr?.trim() || "Failed to extract Gem archive.");
      }
    }

    const extractedRoot = readdirSync(tmpDir)
      .map((name) => join(tmpDir, name))
      .find((full) => existsSync(join(full, "bin", "gem.mjs")));
    if (!extractedRoot) {
      throw new Error("Downloaded Gem archive did not contain bin/gem.mjs.");
    }

    rmSync(join(installDir, "src"), { recursive: true, force: true });
    rmSync(join(installDir, "bin"), { recursive: true, force: true });
    cpSync(join(extractedRoot, "src"), join(installDir, "src"), { recursive: true });
    cpSync(join(extractedRoot, "bin"), join(installDir, "bin"), { recursive: true });
    cpSync(join(extractedRoot, "package.json"), join(installDir, "package.json"));
    if (existsSync(join(extractedRoot, "LICENSE"))) {
      cpSync(join(extractedRoot, "LICENSE"), join(installDir, "LICENSE"));
    }

    const entryPath = join(installDir, "bin", "gem.mjs");
    if (process.platform !== "win32") {
      chmodSync(entryPath, 0o755);
      const binPath = join(binDir, "gem");
      const wrapper = [
        "#!/bin/sh",
        `# antigravitly-gem-cli (https://github.com/${repo})`,
        "if command -v node >/dev/null 2>&1; then",
        `  exec node '${entryPath}' "$@"`,
        "fi",
        'echo "gem requires Node.js >=22.5 on PATH." >&2',
        "exit 1",
        "",
      ].join("\n");
      writeFileSync(binPath, wrapper, { mode: 0o755 });
      chmodSync(binPath, 0o755);
    } else {
      const cmdPath = join(binDir, "gem.cmd");
      const wrapper = [
        "@echo off",
        `rem antigravitly-gem-cli (https://github.com/${repo})`,
        `where node >nul 2>nul && (node "${entryPath}" %* & exit /b %errorlevel%)`,
        "echo gem requires Node.js >=22.5 on PATH. 1>&2 & exit /b 1",
        "",
      ].join("\r\n");
      writeFileSync(cmdPath, wrapper, "utf8");
    }

    let nextVersion = prevVersion;
    try {
      const pkg = JSON.parse(readFileSync(join(installDir, "package.json"), "utf8"));
      if (typeof pkg.version === "string" && pkg.version.trim()) nextVersion = pkg.version.trim();
    } catch {
      // Keep fallback version.
    }

    const msg =
      nextVersion === prevVersion
        ? `gem ${nextVersion} is already up to date.`
        : `Updated gem ${prevVersion} -> ${nextVersion}`;
    if (!silent) console.log(msg);
    return { code: 0, message: msg };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function executeAgentTurn(session, userPrompt, opts) {
  const {
    cwd,
    mode,
    showThinking,
    quiet,
    signal,
    confirmTool,
    onThought,
    onText,
    onRoundDone,
    onToolStart,
    onToolDone,
  } = opts;
  const toolsEnabled = mode === "ask" || mode === "auto";
  const activeMcps = session.mcpHub ? session.mcpHub.listEnabledServers() : [];
  const toolDefs = toolsEnabled
    ? activeMcps.length > 0
      ? [...LOCAL_TOOL_DEFINITIONS, ...MCP_BRIDGE_TOOL_DEFINITIONS]
      : LOCAL_TOOL_DEFINITIONS
    : [];
  const allowedToolNames = new Set(toolDefs.map((t) => t.name));
  const maxRounds = toolsEnabled ? MAX_TOOL_ROUNDS : 1;
  const turnToolSteps = [];
  let finalText = "";
  let allThoughts = "";
  let lastModelDisplay = session.model;

  const buildPriorTranscript = (budget) => {
    if (session.history.length === 0 || budget <= 200) return "";
    const lines = [];
    let used = 0;
    for (let i = session.history.length - 1; i >= 0; i--) {
      const msg = session.history[i];
      const line = `${msg.role === "user" ? "User" : "Assistant"}: ${msg.text}`;
      if (used + line.length + 2 > budget) break;
      lines.unshift(line);
      used += line.length + 2;
    }
    return lines.length > 0 ? `Previous conversation:\n${lines.join("\n\n")}` : "";
  };

  for (let round = 0; round < maxRounds; round++) {
    if (signal?.aborted) throw new Error("Canceled.");
    const nonce = toolsEnabled ? randomBytes(4).toString("hex") : null;
    const parser = nonce ? new GemStreamingToolParser(nonce, allowedToolNames) : null;

    const pinnedPrefix = [];
    if (nonce) {
      pinnedPrefix.push(buildToolSystemInstruction(toolDefs, nonce, undefined, { cwd }));
      const mcpSummary = session.mcpHub ? session.mcpHub.formatConnectedSummary() : "";
      if (mcpSummary) pinnedPrefix.push(mcpSummary);
    }
    const skillsPrompt = formatSkillsForPrompt(session.skills || []);
    if (skillsPrompt) pinnedPrefix.push(skillsPrompt);
    const dynamicSections = [];
    const prior = buildPriorTranscript(Math.min(50_000, Math.max(0, 90_000 - userPrompt.length)));
    if (prior) dynamicSections.push(prior);
    dynamicSections.push(`[User]\n${userPrompt}`);
    if (turnToolSteps.length > 0) {
      dynamicSections.push(...turnToolSteps);
      dynamicSections.push(
        "[System]\nContinue working toward the user's request using the tool outputs above. Emit another tool call if needed, or give your final answer cleanly.",
      );
    }

    const effectivePrompt = fitSectionsWithinLimit(
      [...pinnedPrefix, ...dynamicSections],
      GEM_MAX_PROMPT_CHARS,
      pinnedPrefix.length,
    );

    let streamedLen = 0;
    let printedThoughtHeader = false;
    let printedThoughtsLen = 0;
    let roundProse = "";
    const roundCalls = [];

    const runStream = () =>
      streamGemTurn({
        prompt: effectivePrompt,
        state: session.account.state,
        cookie: session.account.cookie,
        modelId: session.model,
        effort: session.effort,
        featureMode: "auto",
        autoDelete: true,
        awaitDelete: opts.awaitDelete,
        signal,
        onThought(fullThoughts) {
          if (onThought) onThought(fullThoughts);
          if (!showThinking || quiet || !fullThoughts) return;
          if (fullThoughts.length <= printedThoughtsLen) return;
          const delta = fullThoughts.slice(printedThoughtsLen);
          printedThoughtsLen = fullThoughts.length;
          if (!printedThoughtHeader) {
            printedThoughtHeader = true;
            process.stderr.write(`${c.dim}[thinking] `);
          }
          process.stderr.write(`${c.dim}${delta}${c.reset}`);
        },
        onTextDelta(_delta, accumulated) {
          if (printedThoughtHeader) {
            printedThoughtHeader = false;
            process.stderr.write(`${c.reset}\n`);
          }
          if (parser) {
            const chunk = accumulated.length >= streamedLen ? accumulated.slice(streamedLen) : accumulated;
            streamedLen = accumulated.length;
            if (!chunk) return;
            const parsed = parser.feed(chunk);
            if (parsed.textDelta) {
              roundProse += parsed.textDelta;
              if (onText) onText(roundProse);
              if (!quiet) process.stdout.write(parsed.textDelta);
            }
            if (parsed.toolCalls.length > 0) roundCalls.push(...parsed.toolCalls);
          } else {
            const chunk = accumulated.length >= streamedLen ? accumulated.slice(streamedLen) : accumulated;
            streamedLen = accumulated.length;
            roundProse = accumulated;
            if (onText) onText(roundProse);
            if (!quiet && chunk) process.stdout.write(chunk);
          }
        },
      });

    let result;
    try {
      result = await runStream();
    } catch (err) {
      if (err?.code === "SESSION_EXPIRED") {
        const recovered = await recoverAccountSession(session.account);
        if (recovered) {
          result = await runStream();
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }

    if (printedThoughtHeader) {
      process.stderr.write(`${c.reset}\n`);
    }

    if (parser) {
      if (result.text.length > streamedLen) {
        const rem = parser.feed(result.text.slice(streamedLen));
        if (rem.textDelta) {
          roundProse += rem.textDelta;
          if (!quiet) process.stdout.write(rem.textDelta);
        }
        if (rem.toolCalls.length > 0) roundCalls.push(...rem.toolCalls);
      }
      const tail = parser.flush();
      if (tail.textDelta) {
        roundProse += tail.textDelta;
        if (!quiet) process.stdout.write(tail.textDelta);
      }
      if (tail.toolCalls.length > 0) roundCalls.push(...tail.toolCalls);
    } else if (!roundProse && result.text) {
      roundProse = result.text;
      if (!quiet) process.stdout.write(result.text);
    }

    if (!quiet && roundProse && !roundProse.endsWith("\n")) {
      process.stdout.write("\n");
    }

    if (result.thoughts) allThoughts += (allThoughts ? "\n\n" : "") + result.thoughts;
    if (result.modelDisplay) lastModelDisplay = result.modelDisplay;
    if (onRoundDone) {
      onRoundDone({ roundProse, roundThoughts: result.thoughts || "" });
    }
    if (roundProse.trim()) {
      finalText += (finalText ? "\n\n" : "") + roundProse.trim();
    }

    if (!toolsEnabled || roundCalls.length === 0) break;

    for (const tc of roundCalls) {
      let argsObj = {};
      try {
        const parsed = JSON.parse(tc.argumentsJson);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) argsObj = parsed;
      } catch {
        argsObj = {};
      }

      const summary =
        tc.name === "run_command"
          ? String(argsObj.command || "")
          : tc.name === "mcp_call_tool"
            ? `${argsObj.server || "?"}.${argsObj.tool || "?"}`
            : tc.name === "mcp_list_tools"
              ? String(argsObj.server || "")
              : String(argsObj.path || argsObj.query || tc.argumentsJson.slice(0, 100));
      if (!quiet) {
        process.stderr.write(`${c.cyan}▸ ${tc.name}${c.reset} ${c.dim}${summary}${c.reset}\n`);
      }

      const needsConfirm =
        mode === "ask" && (isMutatingLocalTool(tc.name) || tc.name === "mcp_call_tool");
      if (needsConfirm) {
        const decision = confirmTool ? await confirmTool(tc.name, summary) : "deny";
        if (decision === "always") {
          opts.mode = "auto";
          session.mode = "auto";
        } else if (decision !== "allow") {
          if (!quiet) process.stderr.write(`${c.yellow}  denied by user${c.reset}\n`);
          if (onToolDone) {
            onToolDone({ name: tc.name, summary, ok: false, denied: true, output: "Permission denied by user." });
          }
          turnToolSteps.push(
            `[Assistant called tool ${tc.name}]: ${tc.argumentsJson}\n[Tool Output ${tc.name}]: Permission denied by user.`,
          );
          continue;
        }
      }

      if (onToolStart) onToolStart({ name: tc.name, summary });
      const toolStartMs = Date.now();
      let toolRes;
      if (tc.name === "mcp_list_tools" && session.mcpHub) {
        toolRes = await session.mcpHub.listTools(String(argsObj.server || ""), signal);
      } else if (tc.name === "mcp_call_tool" && session.mcpHub) {
        const toolArgs =
          argsObj.arguments && typeof argsObj.arguments === "object" && !Array.isArray(argsObj.arguments)
            ? argsObj.arguments
            : {};
        toolRes = await session.mcpHub.callTool(
          String(argsObj.server || ""),
          String(argsObj.tool || ""),
          toolArgs,
          signal,
        );
      } else {
        toolRes = await executeLocalTool(tc.name, argsObj, cwd, signal);
      }
      const durationMs = Date.now() - toolStartMs;
      if (onToolDone) {
        onToolDone({ name: tc.name, summary, ok: toolRes.ok, output: toolRes.output, durationMs });
      }
      if (!quiet && !toolRes.ok) {
        process.stderr.write(`${c.red}  ${toolRes.output.split("\n")[0]}${c.reset}\n`);
      }
      const clipped = compactTextMiddle(toolRes.output, 20_000);
      turnToolSteps.push(
        `[Assistant called tool ${tc.name}]: ${tc.argumentsJson}\n[Tool Output ${tc.name}]:\n${clipped}`,
      );
    }
  }

  session.history.push({ role: "user", text: userPrompt });
  if (finalText) session.history.push({ role: "assistant", text: finalText });
  if (session.history.length > 60) session.history = session.history.slice(-60);
  if (session.id && !opts.ephemeral) {
    try {
      saveSessionRecord(GEM_HOME, {
        id: session.id,
        name: session.name || "",
        cwd,
        model: session.model,
        effort: session.effort,
        mode: session.mode,
        accountEmail: session.account?.email || "",
        createdAt: session.createdAt,
        history: session.history,
      });
    } catch {
      // Best-effort session persistence.
    }
  }

  return { text: finalText, thoughts: allThoughts, modelDisplay: lastModelDisplay };
}

async function compactSessionWithGemini(session, instructions = "") {
  const transcript = session.history
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}:\n${m.text}`)
    .join("\n\n");
  const focus = instructions?.trim()
    ? `\nSpecial focus requested by user: ${instructions.trim()}`
    : "";
  const prompt = fitSectionsWithinLimit(
    [
      "Summarize the conversation below into a crisp, dense handoff briefing preserving all technical facts, exact file paths, decisions, commands, errors, and open next steps. Do not invent anything." +
        focus,
      transcript,
    ],
    GEM_MAX_PROMPT_CHARS,
    1,
  );
  const run = () =>
    streamGemTurn({
      prompt,
      state: session.account.state,
      cookie: session.account.cookie,
      modelId: session.model,
      effort: "low",
      featureMode: "chat",
      autoDelete: true,
      awaitDelete: false,
    });
  let res;
  try {
    res = await run();
  } catch (err) {
    if (err?.code === "SESSION_EXPIRED") {
      const recovered = await recoverAccountSession(session.account);
      if (!recovered) throw err;
      res = await run();
    } else {
      throw err;
    }
  }
  const summary = String(res?.text || "").trim();
  if (!summary) throw new Error("Gemini returned an empty compaction summary.");
  return summary;
}

async function runInteractiveRepl(session, initialPrompt = "") {
  const cwd = process.cwd();
  const models = resolveModelList(session.account);
  console.log(
    `${c.bold}${c.cyan}gem${c.reset} ${c.dim}v${GEM_VERSION}${c.reset} · ${c.bold}${session.model}${c.reset} (${session.effort}) · mode:${session.mode} · ${c.dim}${session.account.label} (${session.account.email})${c.reset}`,
  );
  console.log(`${c.dim}cwd: ${cwd} · ${models.length} model(s) · type /help for commands, /exit to quit${c.reset}\n`);

  let activeAbort = null;
  let lastSigintAt = 0;

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: `${c.cyan}gem>${c.reset} `,
    terminal: Boolean(process.stdin.isTTY),
  });

  const askConfirm = (toolName, summary) =>
    new Promise((resolve) => {
      rl.question(
        `${c.yellow}Allow ${toolName}${summary ? ` (${summary.slice(0, 80)})` : ""}? [y/N/a(lways)] ${c.reset}`,
        (answer) => {
          const a = answer.trim().toLowerCase();
          if (a === "a" || a === "always") resolve("always");
          else if (a === "y" || a === "yes") resolve("allow");
          else resolve("deny");
        },
      );
    });

  rl.on("SIGINT", () => {
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
      process.stderr.write(`\n${c.yellow}[canceled]${c.reset}\n`);
      return;
    }
    const now = Date.now();
    if (now - lastSigintAt < 1500) {
      rl.close();
      return;
    }
    lastSigintAt = now;
    console.log(`\n${c.dim}Press Ctrl+C again or type /exit to quit.${c.reset}`);
    rl.prompt();
  });

  const handleSlash = async (line) => {
    const [rawCmd, ...rest] = line.slice(1).trim().split(/\s+/);
    const cmd = (rawCmd || "").toLowerCase();
    const arg = rest.join(" ").trim();
    if (cmd.startsWith("skill:")) {
      const skillName = rawCmd.slice(6).trim();
      const matched = (session.skills || []).find((s) => s.name.toLowerCase() === skillName.toLowerCase());
      if (!matched) {
        console.log(`${c.yellow}Skill "${skillName}" not found.${c.reset}`);
        return true;
      }
      const prompt = buildSkillInvocationPrompt(matched, arg);
      await executeAgentTurn(session, prompt, {
        cwd,
        mode: session.mode,
        showThinking: session.showThinking,
        quiet: false,
        awaitDelete: false,
        confirmTool: askConfirm,
      });
      return true;
    }
    switch (cmd) {
      case "help":
      case "h":
        console.log(`${c.bold}Slash commands:${c.reset}
  /model [name]           Show or switch model (${resolveModelList(session.account).map((m) => m.id).join(", ")})
  /thinking <low|med|hi>  Set thinking effort (current: ${session.effort})
  /mode <ask|auto|chat>   Set tool permission mode (current: ${session.mode})
  /mcp [list|tools|reconnect] Manage MCP servers
  /skills                 List available skills (invoke via /skill:<name> [args])
  /compact [focus]        Summarize conversation history
  /resume [id]            List or resume a saved session
  /clone                  Clone current session to a new ID
  /name [title]           Set or show session name
  /session                Show session, MCP, skill & context info
  /export [path]          Export session to .md or .json
  /reload                 Reload MCPs & skills
  /thoughts [on|off]      Toggle thinking output (current: ${session.showThinking ? "on" : "off"})
  /account [name|email]   List or switch connected Google account
  /usage                  Show live Gemini 5h & weekly quota limits
  /new / /clear           Start a fresh conversation
  /exit                   Quit gem`);
        return true;

      case "exit":
      case "quit":
      case "q":
        rl.close();
        return true;

      case "new":
      case "clear": {
        const fresh = createSessionRecord({ cwd, model: session.model, effort: session.effort, mode: session.mode, accountEmail: session.account?.email || "" });
        session.id = fresh.id;
        session.name = "";
        session.createdAt = fresh.createdAt;
        session.history = [];
        console.log(`${c.dim}Started fresh conversation.${c.reset}`);
        return true;
      }

      case "mcp": {
        if (!session.mcpHub) {
          console.log(`${c.yellow}MCP disabled.${c.reset}`);
          return true;
        }
        const [sub = "list", ...subRest] = arg ? arg.split(/\s+/) : ["list"];
        const target = subRest.join(" ").trim();
        if (sub === "tools" && target) {
          const r = await session.mcpHub.listTools(target);
          console.log(r.output);
        } else if (sub === "reconnect") {
          const res = await session.mcpHub.reconnect(target || undefined);
          for (const item of res) {
            console.log(`  ${item.ok ? `${c.green}✓${c.reset}` : `${c.red}✗${c.reset}`} ${item.name} ${item.ok ? `(${item.toolCount} tools)` : item.error}`);
          }
        } else {
          for (const s of session.mcpHub.listServers()) {
            console.log(`  ${s.enabled ? `${c.green}●${c.reset}` : `${c.dim}○${c.reset}`} ${c.bold}${s.name}${c.reset} (${s.transport}) ${c.dim}${s.description || s.target}${c.reset}`);
          }
        }
        return true;
      }

      case "skills":
      case "skill": {
        for (const s of session.skills || []) {
          console.log(`  ${s.enabled ? `${c.green}●${c.reset}` : `${c.dim}○${c.reset}`} ${c.bold}${s.name}${c.reset} ${c.dim}${s.description || s.relPath}${c.reset}`);
        }
        return true;
      }

      case "compact": {
        if (session.history.length < 2) {
          console.log(`${c.dim}Nothing to compact yet.${c.reset}`);
          return true;
        }
        const summary = await compactSessionWithGemini(session, arg);
        session.history = [
          { role: "user", text: "[Conversation compacted — prior session summary]" },
          { role: "assistant", text: summary },
        ];
        saveSessionRecord(GEM_HOME, { ...session, cwd, accountEmail: session.account?.email || "" });
        console.log(`${c.green}Compacted conversation:${c.reset}\n${summary}`);
        return true;
      }

      case "resume": {
        if (!arg) {
          for (const s of listSessionRecords(GEM_HOME, { cwd, limit: 15 })) {
            console.log(`  ${c.bold}${s.id}${c.reset}  ${s.name || s.preview}  ${c.dim}(${s.turns} turns)${c.reset}`);
          }
          return true;
        }
        const loaded = loadSessionRecord(GEM_HOME, arg);
        if (!loaded) {
          console.log(`${c.yellow}Session "${arg}" not found.${c.reset}`);
          return true;
        }
        session.id = loaded.id;
        session.name = loaded.name || "";
        session.history = loaded.history;
        console.log(`Resumed session ${c.bold}${session.name || session.id}${c.reset}`);
        return true;
      }

      case "clone": {
        const cloned = cloneSessionRecord({ ...session, cwd, accountEmail: session.account?.email || "" });
        session.id = cloned.id;
        session.name = cloned.name;
        saveSessionRecord(GEM_HOME, cloned);
        console.log(`Cloned to session ${c.bold}${session.id}${c.reset}`);
        return true;
      }

      case "name": {
        if (!arg) console.log(`Session: ${session.name || session.id}`);
        else {
          session.name = arg;
          saveSessionRecord(GEM_HOME, { ...session, cwd, accountEmail: session.account?.email || "" });
          console.log(`Renamed session to ${c.bold}${arg}${c.reset}`);
        }
        return true;
      }

      case "session":
      case "status": {
        const mcps = session.mcpHub ? session.mcpHub.listEnabledServers().length : 0;
        const sks = (session.skills || []).filter((s) => s.enabled).length;
        console.log(`Session ${session.id}${session.name ? ` (${session.name})` : ""} · ${session.model} (${session.effort}) · ${Math.floor(session.history.length / 2)} turns · ${mcps} MCPs · ${sks} skills`);
        return true;
      }

      case "export": {
        const outPath = join(cwd, arg || `gem-session-${session.id}.md`);
        const content = outPath.endsWith(".json")
          ? `${JSON.stringify({ ...session, cwd }, null, 2)}\n`
          : exportSessionMarkdown({ ...session, cwd });
        writeFileSync(outPath, content, "utf8");
        console.log(`Exported to ${outPath}`);
        return true;
      }

      case "reload": {
        const cfg = readGemConfig();
        if (session.mcpHub) {
          const loadedMcp = loadGemMcpConfig({ gemHome: GEM_HOME, paseoHome: PASEO_HOME, cwd, disabledMcps: cfg.disabledMcps });
          session.mcpHub.replaceServers(loadedMcp.servers);
        }
        session.skills = loadGemSkills({ gemHome: GEM_HOME, paseoHome: PASEO_HOME, cwd, disabledSkills: cfg.disabledSkills }).skills;
        console.log(`Reloaded MCPs and skills.`);
        return true;
      }

      case "model":
      case "m": {
        const list = resolveModelList(session.account);
        if (!arg) {
          for (const m of list) {
            const mark = m.id === session.model ? `${c.green}*${c.reset}` : " ";
            console.log(` ${mark} ${c.bold}${m.id}${c.reset}  ${c.dim}${m.title}${c.reset}`);
          }
          return true;
        }
        const q = arg.toLowerCase();
        const found = list.find(
          (m) => m.id === q || m.title.toLowerCase() === q || m.id.includes(q) || m.title.toLowerCase().includes(q),
        );
        session.model = found ? found.id : arg;
        console.log(`Model set to ${c.bold}${session.model}${c.reset}`);
        return true;
      }

      case "thinking":
      case "effort":
      case "e": {
        if (!arg) {
          console.log(`Current effort: ${c.bold}${session.effort}${c.reset} (options: low, medium, high)`);
          return true;
        }
        const normalized = arg.toLowerCase().startsWith("med") ? "medium" : normalizeEffort(arg, "");
        if (!normalized) {
          console.log(`${c.yellow}Valid thinking levels: low, medium, high${c.reset}`);
          return true;
        }
        session.effort = normalized;
        console.log(`Thinking effort set to ${c.bold}${session.effort}${c.reset}`);
        return true;
      }

      case "mode": {
        if (!arg) {
          console.log(`Current mode: ${c.bold}${session.mode}${c.reset} (options: ask, auto, chat)`);
          return true;
        }
        const m = arg.toLowerCase();
        if (m !== "ask" && m !== "auto" && m !== "chat") {
          console.log(`${c.yellow}Valid modes: ask, auto, chat${c.reset}`);
          return true;
        }
        session.mode = m;
        console.log(`Mode set to ${c.bold}${session.mode}${c.reset}`);
        return true;
      }

      case "thoughts": {
        if (!arg) session.showThinking = !session.showThinking;
        else session.showThinking = arg.toLowerCase() !== "off" && arg.toLowerCase() !== "false";
        console.log(`Thinking display: ${c.bold}${session.showThinking ? "on" : "off"}${c.reset}`);
        return true;
      }

      case "account":
      case "accounts": {
        const all = listAllAccounts();
        if (!arg) {
          for (const a of all) {
            const mark = a.id === session.account.id ? `${c.green}*${c.reset}` : " ";
            console.log(` ${mark} ${c.bold}${a.label}${c.reset} (${a.email}) ${c.dim}[${a.source}]${c.reset}`);
          }
          return true;
        }
        const next = resolveActiveAccount(arg);
        if (!next) {
          console.log(`${c.yellow}No matching account found.${c.reset}`);
          return true;
        }
        session.account = next;
        console.log(`Switched account to ${c.bold}${next.label}${c.reset} (${next.email})`);
        return true;
      }

      case "usage":
        try {
          await printUsageForAccount(session.account, false);
        } catch (err) {
          console.log(`${c.red}${err instanceof Error ? err.message : String(err)}${c.reset}`);
        }
        return true;

      default:
        console.log(`${c.yellow}Unknown command /${cmd}. Type /help for available commands.${c.reset}`);
        return true;
    }
  };

  const runUserTurn = async (text) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (trimmed.startsWith("/")) {
      await handleSlash(trimmed);
      return;
    }
    const ctrl = new AbortController();
    activeAbort = ctrl;
    try {
      await executeAgentTurn(session, trimmed, {
        cwd,
        mode: session.mode,
        showThinking: session.showThinking,
        quiet: false,
        awaitDelete: false,
        signal: ctrl.signal,
        confirmTool: askConfirm,
      });
    } catch (err) {
      if (!ctrl.signal.aborted) {
        console.error(`${c.red}Error: ${err instanceof Error ? err.message : String(err)}${c.reset}`);
      }
    } finally {
      activeAbort = null;
    }
  };

  if (initialPrompt.trim()) {
    await runUserTurn(initialPrompt);
  }

  rl.prompt();
  for await (const line of rl) {
    await runUserTurn(line);
    if (!rl.closed) rl.prompt();
  }
}

async function readPipedStdin() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8").trim();
}

// ---------------------------------------------------------------------------
// Argument parsing & command dispatch
// ---------------------------------------------------------------------------

const rawArgs = process.argv.slice(2);

if (rawArgs.includes("--version") || rawArgs.includes("-v")) {
  console.log(`gem ${GEM_VERSION} (native Node.js ESM runtime)`);
  process.exit(0);
}

if (rawArgs[0] === "--help" || rawArgs[0] === "-h" || rawArgs[0] === "help") {
  printHelp();
  process.exit(0);
}

const firstToken = rawArgs[0] ?? "";
const subcommand = KNOWN_SUBCOMMANDS.has(firstToken) ? firstToken : null;

function getSubFlag(argsList, flag, fallback = "") {
  const idx = argsList.indexOf(flag);
  return idx >= 0 && argsList[idx + 1] ? argsList[idx + 1] : fallback;
}

if (subcommand === "update") {
  try {
    const res = await runSelfUpdate();
    process.exit(res.code);
  } catch (err) {
    console.error(`gem update failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

if (subcommand === "login") {
  const subArgs = rawArgs.slice(1);
  if (subArgs.includes("--status")) {
    const acc = resolveActiveAccount(getSubFlag(subArgs, "--account", ""));
    if (!acc) {
      console.error("Not signed in. Run `gem login` to sign in from your browser or `gem login --cookie \"...\"`.");
      process.exit(1);
    }
    console.log(`Signed in as ${acc.email} (${acc.label}, source: ${acc.source}).`);
    process.exit(0);
  }
  const browser = getSubFlag(subArgs, "--browser", "");
  const profile = getSubFlag(subArgs, "--profile", "");
  const slot = getSubFlag(subArgs, "--slot", "0");
  let cookieInput = getSubFlag(subArgs, "--cookie", "") || getSubFlag(subArgs, "--curl", "");
  if (!cookieInput && (subArgs.includes("--cookie-stdin") || (!process.stdin.isTTY && !browser))) {
    cookieInput = await readPipedStdin();
  }
  try {
    const acc = await performStandaloneLogin({ browser, profile, slot, cookieInput });
    console.log(
      `Signed in as ${acc.email} (slot u/${acc.state.authuser}, ${acc.state.available_models.length} models, saved to ~/.gem).`,
    );
    process.exit(0);
  } catch (err) {
    console.error(`gem login failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

if (subcommand === "logout") {
  const subArgs = rawArgs.slice(1);
  const target = subArgs.find((a) => !a.startsWith("-")) || "";
  if (subArgs.includes("--all") || !target) {
    rmSync(join(GEM_HOME, "cookie.txt"), { force: true });
    rmSync(join(GEM_HOME, "session_state.json"), { force: true });
    rmSync(GEM_ACCOUNTS_DIR, { recursive: true, force: true });
    rmSync(GEM_CONFIG_PATH, { force: true });
    console.log("Cleared all local ~/.gem session credentials.");
    process.exit(0);
  }
  const slug = sanitizeAccountSlug(target);
  const accDir = join(GEM_ACCOUNTS_DIR, slug);
  if (existsSync(accDir)) {
    rmSync(accDir, { recursive: true, force: true });
    console.log(`Removed local ~/.gem account "${target}".`);
  } else {
    console.log(`No local ~/.gem account matched "${target}".`);
  }
  process.exit(0);
}

if (subcommand === "accounts") {
  const subArgs = rawArgs.slice(1);
  const setDef = getSubFlag(subArgs, "--default", "");
  if (setDef) {
    const match = resolveActiveAccount(setDef);
    if (!match) {
      console.error(`No account matched "${setDef}".`);
      process.exit(1);
    }
    writeGemConfig({ defaultAccountId: match.id });
    console.log(`Default account set to ${match.label} (${match.email}).`);
    process.exit(0);
  }
  const all = listAllAccounts();
  if (all.length === 0) {
    console.error("No Google accounts found. Run `gem login` to sign in.");
    process.exit(1);
  }
  for (const a of all) {
    const def = a.isDefault ? " (default)" : "";
    console.log(`${a.label}\t${a.email}\t${a.source}${def}`);
  }
  process.exit(0);
}

if (subcommand === "status") {
  const paseoTarget = loadPaseoGatewayTarget();
  if (paseoTarget) {
    const gwRes = await localHttpJson(paseoTarget.port, "/health", "GET", paseoTarget.apiKey).catch(() => null);
    if (gwRes && gwRes.status === 200) {
      console.log(gwRes.body);
      process.exit(0);
    }
  }
  const acc = resolveActiveAccount("");
  console.log(
    JSON.stringify(
      {
        version: GEM_VERSION,
        loggedIn: Boolean(acc),
        email: acc?.email ?? null,
        label: acc?.label ?? null,
        source: acc?.source ?? null,
        slot: acc?.state?.authuser ?? null,
        models: (acc?.state?.available_models ?? []).map((m) => m.title),
      },
      null,
      2,
    ),
  );
  process.exit(acc ? 0 : 1);
}

if (subcommand === "models") {
  const paseoTarget = loadPaseoGatewayTarget();
  if (paseoTarget) {
    const gwRes = await localHttpJson(paseoTarget.port, "/v1/models", "GET", paseoTarget.apiKey).catch(() => null);
    if (gwRes && gwRes.status === 200) {
      console.log(gwRes.body);
      process.exit(0);
    }
  }
  const acc = resolveActiveAccount(getSubFlag(rawArgs.slice(1), "--account", ""));
  if (!acc) {
    console.error("Not logged in. Run `gem login` or start Antigravitly in Paseo.");
    process.exit(1);
  }
  console.log(JSON.stringify(resolveModelList(acc), null, 2));
  process.exit(0);
}

if (subcommand === "usage") {
  const subArgs = rawArgs.slice(1);
  const acc = resolveActiveAccount(getSubFlag(subArgs, "--account", ""));
  if (!acc) {
    console.error("Not logged in. Run `gem login` or connect an account in Paseo Antigravitly.");
    process.exit(1);
  }
  try {
    await printUsageForAccount(acc, subArgs.includes("--json"));
    process.exit(0);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

if (subcommand === "mcp") {
  const subArgs = rawArgs.slice(1);
  const action = (subArgs[0] || "list").toLowerCase();
  const cfg = readGemConfig();
  if (action === "list" || action === "ls") {
    const loaded = loadGemMcpConfig({ gemHome: GEM_HOME, paseoHome: PASEO_HOME, cwd: process.cwd(), disabledMcps: cfg.disabledMcps });
    const servers = [...loaded.servers.values()];
    if (subArgs.includes("--json")) {
      console.log(JSON.stringify({ sources: loaded.sources, servers }, null, 2));
      process.exit(0);
    }
    if (servers.length === 0) {
      console.log("No MCP servers configured. Add one with: gem mcp add <name> <url-or-command> [args...]");
      process.exit(0);
    }
    for (const s of servers) {
      console.log(`${s.enabled ? "on " : "off"}\t${s.name}\t${s.transport}\t${s.description || s.target}`);
    }
    process.exit(0);
  }
  if (action === "add") {
    const name = subArgs[1];
    const target = subArgs[2];
    const restArgs = subArgs.slice(3);
    if (!name || !target) {
      console.error("Usage: gem mcp add <name> <https://url | command> [args...]");
      process.exit(2);
    }
    const entry = /^https?:\/\//i.test(target)
      ? { type: "http", url: target }
      : { type: "stdio", command: target, ...(restArgs.length > 0 ? { args: restArgs } : {}) };
    const savedPath = saveGemMcpServer(GEM_HOME, name, entry);
    console.log(`Saved MCP server "${name}" to ${savedPath}`);
    process.exit(0);
  }
  if (action === "remove" || action === "rm" || action === "delete") {
    const name = subArgs[1];
    if (!name) {
      console.error("Usage: gem mcp remove <name>");
      process.exit(2);
    }
    const ok = removeGemMcpServer(GEM_HOME, name);
    console.log(ok ? `Removed MCP server "${name}" from ${join(GEM_HOME, "mcp.json")}` : `MCP server "${name}" not found in ${join(GEM_HOME, "mcp.json")}`);
    process.exit(ok ? 0 : 1);
  }
  console.error(`Unknown mcp subcommand "${action}". Use: list, add, remove`);
  process.exit(2);
}

if (subcommand === "skills") {
  const subArgs = rawArgs.slice(1);
  const cfg = readGemConfig();
  const loaded = loadGemSkills({ gemHome: GEM_HOME, paseoHome: PASEO_HOME, cwd: process.cwd(), disabledSkills: cfg.disabledSkills });
  if (subArgs.includes("--json")) {
    console.log(JSON.stringify(loaded, null, 2));
    process.exit(0);
  }
  if (loaded.skills.length === 0) {
    console.log(`No skills found in ${loaded.skillsDir} or ~/.agents/skills.`);
    process.exit(0);
  }
  for (const s of loaded.skills) {
    console.log(`${s.enabled ? "on " : "off"}\t${s.name}\t${s.source}\t${s.description || s.relPath}`);
  }
  process.exit(0);
}

if (subcommand === "list") {
  const acc = resolveActiveAccount(getSubFlag(rawArgs.slice(1), "--account", ""));
  if (!acc) {
    console.error("Not logged in. Run `gem login` first.");
    process.exit(1);
  }
  const items = await listGeminiWebConversations({
    cookie: acc.cookie,
    slot: acc.state.authuser,
    snlm0e: acc.state.snlm0e,
    bl: acc.state.bl,
    fSid: acc.state.f_sid,
    rpcPrefix: acc.state.rpc_prefix,
  });
  for (const item of items) console.log(`${item.id}\t${item.title}`);
  process.exit(0);
}

if (subcommand === "gateway") {
  const subArgs = rawArgs.slice(1);
  const port = Number(getSubFlag(subArgs, "--port", "18081")) || 18081;
  const apiKey = getSubFlag(subArgs, "--key", "");
  const accountSelector = getSubFlag(subArgs, "--account", "");
  const srv = createGemGatewayServer({
    port,
    apiKey,
    getCredentials: async () => resolveActiveAccount(accountSelector),
    onRecover: async () => {
      const acc = resolveActiveAccount(accountSelector);
      return acc ? recoverAccountSession(acc) : null;
    },
  });
  await srv.start();
  console.log(`Gem gateway listening on http://127.0.0.1:${port}/v1`);
  await new Promise(() => {});
}

// Parse shared options for `gem`, `gem -p ...`, and `gem chat ...`.
const savedCfg = readGemConfig();
const parseList = subcommand === "chat" ? rawArgs.slice(1) : rawArgs;
let model = "";
let effort = normalizeEffort(savedCfg.defaultEffort, "high");
let mode = subcommand === "chat" ? "chat" : (["ask", "auto", "chat"].includes(savedCfg.defaultMode) ? savedCfg.defaultMode : "ask");
let showThinking = savedCfg.showThinking !== false;
let expandTools = Boolean(savedCfg.expandTools);
let enableMcp = true;
let enableSkills = true;
let resumeTarget = null;
let printMode = subcommand === "chat";
let forceInteractive = false;
let accountSelector = "";
let outputFormat = "text";
const promptParts = [];

for (let i = 0; i < parseList.length; i++) {
  const tok = parseList[i];
  if ((tok === "-m" || tok === "--model") && parseList[i + 1]) {
    model = parseList[++i];
  } else if ((tok === "-e" || tok === "--effort") && parseList[i + 1]) {
    effort = normalizeEffort(parseList[++i], "high");
  } else if (tok === "--mode" && parseList[i + 1]) {
    const val = parseList[++i].toLowerCase();
    if (val === "ask" || val === "auto" || val === "chat") mode = val;
  } else if (tok === "--yolo" || tok === "--dangerously-skip-permissions") {
    mode = "auto";
  } else if (tok === "--no-tools") {
    mode = "chat";
  } else if (tok === "--no-mcp") {
    enableMcp = false;
  } else if (tok === "--no-skills") {
    enableSkills = false;
  } else if (tok === "--no-thinking") {
    showThinking = false;
  } else if (tok === "-c" || tok === "--continue") {
    resumeTarget = "__latest_cwd__";
  } else if (tok === "--resume") {
    const next = parseList[i + 1];
    if (next && !next.startsWith("-")) {
      resumeTarget = parseList[++i];
    } else {
      resumeTarget = "__latest__";
    }
  } else if (tok === "-p" || tok === "--print") {
    printMode = true;
  } else if (tok === "-i" || tok === "--prompt-interactive") {
    forceInteractive = true;
  } else if (tok === "--account" && parseList[i + 1]) {
    accountSelector = parseList[++i];
  } else if (tok === "--output-format" && parseList[i + 1]) {
    outputFormat = parseList[++i].toLowerCase();
  } else if (tok === "-h" || tok === "--help") {
    printHelp();
    process.exit(0);
  } else if (tok === "--") {
    promptParts.push(...parseList.slice(i + 1));
    break;
  } else {
    promptParts.push(tok);
  }
}

let account = resolveActiveAccount(accountSelector);
if (!account && process.stdin.isTTY && process.stdout.isTTY && !printMode) {
  // Standalone zero-config onboarding: auto-detect an active Gemini browser session on first launch!
  process.stderr.write(`${c.cyan}✦ gem${c.reset} ${c.dim}No saved account yet — checking local browsers for an active Gemini session…${c.reset}\n`);
  try {
    account = await performStandaloneLogin();
    process.stderr.write(`${c.green}✓${c.reset} Signed in as ${c.bold}${account.email}${c.reset} (saved to ~/.gem)\n`);
  } catch (err) {
    console.error(
      `\nNo signed-in Google account found.\n  • Sign in to https://gemini.google.com in Chrome, Arc, Brave, or Edge and run: ${c.bold}gem login${c.reset}\n  • Or import cookies directly (Windows / Firefox / Safari / headless): ${c.bold}gem login --cookie "<Cookie header or Copy as cURL>"${c.reset}\n`,
    );
    process.exit(1);
  }
}
if (!account) {
  console.error(
    "No signed-in Google account found.\nRun `gem login` (auto-detects Chrome/Arc/Brave/Edge) or `gem login --cookie \"<Cookie header or Copy as cURL>\"`.",
  );
  process.exit(1);
}

const availableModels = resolveModelList(account);
const savedModelMatch =
  typeof savedCfg.defaultModel === "string" &&
  availableModels.find((m) => m.id === savedCfg.defaultModel);
const defaultModel =
  savedModelMatch ?? availableModels.find((m) => m.id === "gemini-neon") ?? availableModels[0];
const resolvedModel = model || defaultModel?.id || "gemini-neon";

const cwd = process.cwd();
const loadedMcp = enableMcp
  ? loadGemMcpConfig({ gemHome: GEM_HOME, paseoHome: PASEO_HOME, cwd, disabledMcps: savedCfg.disabledMcps })
  : null;
const mcpHub = loadedMcp ? new GemMcpHub(loadedMcp.servers) : null;
let loadedSkills = enableSkills
  ? loadGemSkills({ gemHome: GEM_HOME, paseoHome: PASEO_HOME, cwd, disabledSkills: savedCfg.disabledSkills }).skills
  : [];

let baseSession = createSessionRecord({
  cwd,
  model: resolvedModel,
  effort,
  mode,
  accountEmail: account.email,
});

if (resumeTarget) {
  let loadedRec = null;
  if (resumeTarget === "__latest_cwd__" || resumeTarget === "__latest__") {
    const allSaved = listSessionRecords(GEM_HOME, { cwd, limit: 30 });
    const pick =
      resumeTarget === "__latest_cwd__"
        ? allSaved.find((s) => s.sameCwd) ?? allSaved[0]
        : allSaved[0];
    if (pick) loadedRec = loadSessionRecord(GEM_HOME, pick.id);
  } else {
    loadedRec = loadSessionRecord(GEM_HOME, resumeTarget);
  }
  if (loadedRec) {
    baseSession = loadedRec;
  }
}

const session = {
  id: baseSession.id,
  name: baseSession.name || "",
  createdAt: baseSession.createdAt,
  account,
  model: model || baseSession.model || resolvedModel,
  effort,
  mode,
  showThinking,
  expandTools,
  mcpHub,
  skills: loadedSkills,
  history: Array.isArray(baseSession.history) ? baseSession.history : [],
};

const reloadResources = () => {
  const latestCfg = readGemConfig();
  let mcpCount = 0;
  if (mcpHub) {
    const freshMcp = loadGemMcpConfig({
      gemHome: GEM_HOME,
      paseoHome: PASEO_HOME,
      cwd,
      disabledMcps: latestCfg.disabledMcps,
    });
    mcpHub.replaceServers(freshMcp.servers);
    mcpCount = mcpHub.listEnabledServers().length;
  }
  if (enableSkills) {
    loadedSkills = loadGemSkills({
      gemHome: GEM_HOME,
      paseoHome: PASEO_HOME,
      cwd,
      disabledSkills: latestCfg.disabledSkills,
    }).skills;
    session.skills = loadedSkills;
  }
  const skillCount = loadedSkills.filter((s) => s.enabled).length;
  return `Reloaded ${mcpCount} MCP server(s) and ${skillCount} skill(s)`;
};

const toggleMcpEnabled = (name, enabled) => {
  if (!mcpHub) return false;
  const ok = mcpHub.setEnabled(name, enabled);
  if (!ok) return false;
  const latestCfg = readGemConfig();
  const disabled = new Set(Array.isArray(latestCfg.disabledMcps) ? latestCfg.disabledMcps : []);
  if (enabled) disabled.delete(name);
  else disabled.add(name);
  writeGemConfig({ disabledMcps: [...disabled] });
  return true;
};

const toggleSkillEnabled = (name, enabled) => {
  const target = loadedSkills.find((s) => s.name === name);
  if (!target) return false;
  target.enabled = Boolean(enabled);
  const latestCfg = readGemConfig();
  const disabled = new Set(Array.isArray(latestCfg.disabledSkills) ? latestCfg.disabledSkills : []);
  if (enabled) disabled.delete(name);
  else disabled.add(name);
  writeGemConfig({ disabledSkills: [...disabled] });
  return true;
};

const persistSession = (s) => {
  try {
    saveSessionRecord(GEM_HOME, {
      id: s.id,
      name: s.name || "",
      cwd,
      model: s.model,
      effort: s.effort,
      mode: s.mode,
      accountEmail: s.account?.email || "",
      createdAt: s.createdAt,
      history: s.history,
    });
  } catch {
    // Ignore persistence failures.
  }
};

let initialPrompt = promptParts.join(" ").trim();
if (!initialPrompt && !process.stdin.isTTY) {
  initialPrompt = await readPipedStdin();
}

// Non-interactive print mode (`gem -p`, `gem chat`, or piped stdin without TTY).
if (printMode || (!forceInteractive && !process.stdin.isTTY)) {
  if (!initialPrompt) {
    console.error("Usage: gem -p [-m model] [-e low|medium|high] <prompt>");
    mcpHub?.close();
    process.exit(2);
  }
  try {
    const res = await executeAgentTurn(session, initialPrompt, {
      cwd,
      mode: session.mode,
      showThinking: outputFormat === "json" ? false : session.showThinking,
      quiet: outputFormat === "json",
      awaitDelete: true,
      ephemeral: true,
    });
    if (outputFormat === "json") {
      console.log(
        JSON.stringify(
          {
            model: res.modelDisplay,
            effort: session.effort,
            account: session.account.email,
            text: res.text,
            thoughts: res.thoughts || undefined,
          },
          null,
          2,
        ),
      );
    }
    mcpHub?.close();
    process.exit(0);
  } catch (err) {
    mcpHub?.close();
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

// Interactive Pi-style TUI (`gem` or `gem "initial prompt"` or `gem -i "prompt"`).
if (process.stdin.isTTY && process.stdout.isTTY) {
  await runGemTui({
    version: GEM_VERSION,
    session,
    cwd,
    initialPrompt,
    resolveModelList,
    listAllAccounts,
    resolveActiveAccount,
    loginAccount: async (browserArg) => performStandaloneLogin({ browser: browserArg || "" }),
    logoutAccount: (activeAcc) => {
      if (activeAcc?.source === "gem" && activeAcc.cookiePath) {
        const slug = sanitizeAccountSlug(activeAcc.email || activeAcc.label);
        rmSync(join(GEM_ACCOUNTS_DIR, slug), { recursive: true, force: true });
      }
      rmSync(join(GEM_HOME, "cookie.txt"), { force: true });
      rmSync(join(GEM_HOME, "session_state.json"), { force: true });
      return "Cleared local ~/.gem credentials.";
    },
    fetchUsage: fetchUsageForAccount,
    runSelfUpdate: async () => (await runSelfUpdate({ silent: true })).message,
    executeTurn: executeAgentTurn,
    mcpHub,
    getSkills: () => loadedSkills,
    reloadResources,
    toggleMcpEnabled,
    toggleSkillEnabled,
    persistSession,
    listSavedSessions: () => listSessionRecords(GEM_HOME, { cwd, limit: 50 }),
    loadSavedSession: (id) => loadSessionRecord(GEM_HOME, id),
    savePreferences: (patch) => writeGemConfig(patch),
    compactSession: compactSessionWithGemini,
  });
} else {
  await runInteractiveRepl(session, initialPrompt);
  mcpHub?.close();
}
