#!/usr/bin/env node
// Gem CLI v1.0.0 (MIT) — https://github.com/iolmoapp/gem
// Copyright (c) 2026 Olmo Pallaroni

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { extractChromiumGoogleCookies } from "../src/cookies.mjs";
import { createGemGatewayServer, GEM_VERSION } from "../src/gateway.mjs";
import { listGeminiWebConversations, syncGeminiSessionState } from "../src/protocol.mjs";
import { streamGemTurn } from "../src/transport.mjs";

const args = process.argv.slice(2);
const GEM_HOME = process.env.GEM_HOME?.trim() || join(homedir(), ".gem");
const PASEO_GW_CFG = join(homedir(), ".paseo", "plugin-data", "antigravitly", "gateway", "gateway_config.json");
const PASEO_GW_KEY = join(homedir(), ".paseo", "plugin-data", "antigravitly", "gateway", "api-key");

if (args.includes("--version") || args.includes("-v")) {
  console.log(`gem ${GEM_VERSION} (native Node.js ESM runtime)`);
  process.exit(0);
}

if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
  console.log(`gem ${GEM_VERSION} — Ultra-fast native Gemini Web CLI & OpenAI Gateway (MIT)

Usage:
  gem --version
  gem login [--browser chrome] [--profile Default] [--slot 0]
  gem status
  gem models
  gem chat [-m <neon|helium|auto>] [-e <low|medium|high|xhigh>] <prompt>
  gem gateway [--port 18081] [--key <api-key>]
  gem list`);
  process.exit(0);
}

function loadLocalSession() {
  const cookiePath = join(GEM_HOME, "cookie.txt");
  const statePath = join(GEM_HOME, "session_state.json");
  if (!existsSync(cookiePath) || !existsSync(statePath)) return null;
  return {
    cookie: readFileSync(cookiePath, "utf8").trim(),
    state: JSON.parse(readFileSync(statePath, "utf8")),
  };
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
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function getFlag(flag, fallback = "") {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}

const cmd = args[0];

if (cmd === "login") {
  const browser = getFlag("--browser", "chrome");
  const profile = getFlag("--profile", "Default");
  const slot = getFlag("--slot", "0");
  const { cookie } = await extractChromiumGoogleCookies(browser, profile);
  const state = await syncGeminiSessionState({ cookie, slot });
  mkdirSync(GEM_HOME, { recursive: true, mode: 0o700 });
  writeFileSync(join(GEM_HOME, "cookie.txt"), `${cookie}\n`, { mode: 0o600 });
  writeFileSync(join(GEM_HOME, "session_state.json"), `${JSON.stringify({ ...state, cookie_source: { browser, profile, slot } }, null, 2)}\n`, { mode: 0o600 });
  console.log(`Logged in as ${state.email} (slot u/${state.authuser}, ${state.available_models.length} models).`);
  process.exit(0);
}

if (cmd === "status") {
  const paseoTarget = loadPaseoGatewayTarget();
  if (paseoTarget) {
    const gwRes = await localHttpJson(paseoTarget.port, "/health", "GET", paseoTarget.apiKey).catch(() => null);
    if (gwRes && gwRes.status === 200) {
      console.log(gwRes.body);
      process.exit(0);
    }
  }
  const sess = loadLocalSession();
  console.log(JSON.stringify({
    version: GEM_VERSION,
    loggedIn: Boolean(sess),
    email: sess?.state?.email ?? null,
    slot: sess?.state?.authuser ?? null,
    models: (sess?.state?.available_models ?? []).map((m) => m.title),
  }, null, 2));
  process.exit(sess ? 0 : 1);
}

if (cmd === "models") {
  const paseoTarget = loadPaseoGatewayTarget();
  if (paseoTarget) {
    const gwRes = await localHttpJson(paseoTarget.port, "/v1/models", "GET", paseoTarget.apiKey).catch(() => null);
    if (gwRes && gwRes.status === 200) {
      console.log(gwRes.body);
      process.exit(0);
    }
  }
  const sess = loadLocalSession();
  if (!sess) {
    console.error("Not logged in. Run `gem login` or start Antigravitly in Paseo.");
    process.exit(1);
  }
  console.log(JSON.stringify(sess.state.available_models, null, 2));
  process.exit(0);
}

if (cmd === "list") {
  const sess = loadLocalSession();
  if (!sess) {
    console.error("No local ~/.gem session found. Run `gem login` first.");
    process.exit(1);
  }
  const items = await listGeminiWebConversations({
    cookie: sess.cookie,
    slot: sess.state.authuser,
    snlm0e: sess.state.snlm0e,
    bl: sess.state.bl,
    fSid: sess.state.f_sid,
    rpcPrefix: sess.state.rpc_prefix,
  });
  for (const item of items) console.log(`${item.id}\t${item.title}`);
  process.exit(0);
}

if (cmd === "gateway") {
  const port = Number(getFlag("--port", "18081")) || 18081;
  const apiKey = getFlag("--key", "");
  const srv = createGemGatewayServer({
    port,
    apiKey,
    getCredentials: async () => loadLocalSession(),
    onRecover: async () => {
      const prev = loadLocalSession();
      const src = prev?.state?.cookie_source;
      if (!src) return null;
      const { cookie } = await extractChromiumGoogleCookies(src.browser || "chrome", src.profile || "Default");
      const state = await syncGeminiSessionState({ cookie, slot: src.slot || "0" });
      writeFileSync(join(GEM_HOME, "cookie.txt"), `${cookie}\n`, { mode: 0o600 });
      writeFileSync(join(GEM_HOME, "session_state.json"), `${JSON.stringify({ ...state, cookie_source: src }, null, 2)}\n`, { mode: 0o600 });
      return { cookie, state };
    },
  });
  await srv.start();
  console.log(`Gem gateway listening on http://127.0.0.1:${port}/v1`);
  await new Promise(() => {});
}

if (cmd === "chat") {
  let model = "gemini-neon";
  let effort = "high";
  const promptParts = [];
  for (let i = 1; i < args.length; i++) {
    if ((args[i] === "-m" || args[i] === "--model") && args[i + 1]) model = args[++i];
    else if ((args[i] === "-e" || args[i] === "--effort") && args[i + 1]) effort = args[++i];
    else promptParts.push(args[i]);
  }
  const prompt = promptParts.join(" ").trim();
  if (!prompt) {
    console.error("Usage: gem chat [-m neon|helium|auto] [-e low|medium|high|xhigh] <prompt>");
    process.exit(2);
  }

  // Prefer live Antigravitly gateway when running so shared keepalive sockets and account selection apply.
  const paseoTarget = loadPaseoGatewayTarget();
  if (paseoTarget) {
    const gwRes = await localHttpJson(paseoTarget.port, "/v1/chat/completions", "POST", paseoTarget.apiKey, {
      model,
      reasoning_effort: effort,
      stream: false,
      messages: [{ role: "user", content: prompt }],
    }).catch(() => null);
    if (gwRes && gwRes.status === 200) {
      const parsed = JSON.parse(gwRes.body);
      console.log(parsed.choices?.[0]?.message?.content ?? "");
      process.exit(0);
    }
  }

  const sess = loadLocalSession();
  if (!sess) {
    console.error("Not logged in. Run `gem login` or start Antigravitly in Paseo.");
    process.exit(1);
  }
  const res = await streamGemTurn({
    prompt,
    state: sess.state,
    cookie: sess.cookie,
    modelId: model,
    effort,
    autoDelete: true,
    awaitDelete: true,
  });
  console.log(res.text);
  process.exit(res.ok ? 0 : 1);
}

console.error(`Unknown gem subcommand: ${cmd}`);
process.exit(2);
