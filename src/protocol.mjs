// Gem — Persistent TLS keepalive Gemini Web protocol & RPC layer (MIT)
// Copyright (c) 2026 Olmo Pallaroni

import { createHash, randomUUID } from "node:crypto";
import https from "node:https";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { GEM_CHROME_UA, parseCookieHeader } from "./cookies.mjs";

export const GEM_ORIGIN = "https://gemini.google.com";
export const GEM_DEFAULT_PA_HOST = "https://geminiweb-pa.clients6.google.com";
export const GEM_GQL_SUB_SIGNATURE = "2//jkyLeqbh5nmFyM/1TSaWdaQv9jYNtCq858xN60Xi+M=";
export const GEM_GQL_OPERATION_NAME = "graphqlSubscriptionChatTransportSubscription";
export const GEM_CLIENT_CAPABILITIES_IDS = [4, 33, 22, 6, 16, 19, 20, 38];

const MAX_RESPONSE_HEADER_BYTES = 256 * 1024;
const MAX_RESPONSE_BODY_BYTES = 8 * 1024 * 1024;

export const gemHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 24,
  maxFreeSockets: 8,
  scheduling: "lifo",
});

export const MODE_CATEGORY_SPECS = {
  auto: ["MODE_CATEGORY_AUTO", 4],
  fast: ["MODE_CATEGORY_FAST", 1],
  "fast-dynamic": ["MODE_CATEGORY_FAST_DYNAMIC_THINKING", 5],
  thinking: ["MODE_CATEGORY_THINKING", 2],
  pro: ["MODE_CATEGORY_PRO", 3],
  "flash-lite": ["MODE_CATEGORY_FLASH_LITE", 6],
  "flash-plus": ["MODE_CATEGORY_FLASH_PLUS", 7],
  ultra: ["MODE_CATEGORY_ULTRA", 8],
};

export const MODE_CATEGORY_INT_TO_ENUM = Object.fromEntries(
  Object.values(MODE_CATEGORY_SPECS).map(([enumName, num]) => [num, enumName]),
);

export const MODE_CATEGORY_ENUM_TO_INT = Object.fromEntries(Object.values(MODE_CATEGORY_SPECS));

export const EFFORT_SPECS = {
  auto: ["THINKING_LEVEL_UNSPECIFIED", 0],
  unspecified: ["THINKING_LEVEL_UNSPECIFIED", 0],
  low: ["THINKING_LEVEL_STANDARD", 1],
  standard: ["THINKING_LEVEL_STANDARD", 1],
  medium: ["THINKING_LEVEL_MEDIUM", 4],
  high: ["THINKING_LEVEL_EXTENDED", 2],
  extended: ["THINKING_LEVEL_EXTENDED", 2],
  xhigh: ["THINKING_LEVEL_EXTENDED", 2],
  max: ["THINKING_LEVEL_EXTENDED", 2],
  deep: ["THINKING_LEVEL_DEEP_THINK", 3],
};

export const FEATURE_MODE_ENUMS = {
  remy: "FEATURE_MODE_REMY",
  janus: "FEATURE_MODE_JANUS_REMY",
  vesper: "FEATURE_MODE_VESPER",
  chat: "",
};

function encodeVarint(value) {
  const bytes = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

const pv = (field, value) => Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(value)]);
const pb = (field, data) => Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(data.length), data]);
const ps = (field, value) => pb(field, Buffer.from(value, "utf8"));
const pp = (field, values) => pb(field, Buffer.concat(values.map((v) => encodeVarint(v))));

export function buildGemExtHeaders(params) {
  const parts = [pv(1, 1)];
  if (params.modeId) parts.push(ps(5, params.modeId));
  parts.push(ps(7, params.locale || "en"));
  parts.push(pp(9, GEM_CLIENT_CAPABILITIES_IDS));
  if (params.modeCategoryNum > 0) parts.push(pv(15, params.modeCategoryNum));
  if (params.thinkingLevelNum > 0) parts.push(pv(16, params.thinkingLevelNum));
  parts.push(ps(17, randomUUID()));
  parts.push(pb(18, ps(1, params.bl)));
  if (params.routingVariantId) parts.push(ps(26, params.routingVariantId));
  parts.push(ps(28, params.timezone || "UTC"));

  return {
    "x-goog-ext-525001261-bin": Buffer.concat(parts).toString("base64"),
    "x-goog-ext-73010989-bin": pv(1, 0).toString("base64"),
    "x-goog-ext-525005358-bin": Buffer.concat([ps(1, params.turnId), pv(2, 1)]).toString("base64"),
    "x-goog-ext-73010990-bin": Buffer.concat([pv(1, 0), pv(2, 0), pv(3, 0)]).toString("base64"),
  };
}

export function buildSapisidAuthorizationHeader(cookie, nowSec = Math.floor(Date.now() / 1000)) {
  const jar = parseCookieHeader(cookie);
  const pairs = [
    ["SAPISIDHASH", jar.get("SAPISID") || jar.get("__Secure-3PAPISID")],
    ["SAPISID1PHASH", jar.get("__Secure-1PAPISID")],
    ["SAPISID3PHASH", jar.get("__Secure-3PAPISID")],
  ];
  return pairs
    .flatMap(([scheme, secret]) =>
      secret
        ? [`${scheme} ${nowSec}_${createHash("sha1").update(`${nowSec} ${secret} ${GEM_ORIGIN}`).digest("hex")}`]
        : [],
    )
    .join(" ");
}

export function buildGemAuthHeaderLines({ cookie, authuser, apiKey, serverToken }) {
  const sapisid = buildSapisidAuthorizationHeader(cookie);
  const lines = [];
  if (sapisid) lines.push(`Authorization:${sapisid}`);
  lines.push(
    `X-Goog-AuthUser:${authuser}`,
    `X-Goog-Api-Key:${apiKey}`,
    "X-Client-Protocol:webchannel",
  );
  if (serverToken) lines.push(`X-Server-Token:${serverToken}`);
  return lines;
}

export function gemHttpRequest(urlStr, options = {}) {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error("Request aborted"));
      return;
    }
    const body = options.body;
    const req = https.request(
      urlStr,
      {
        agent: gemHttpsAgent,
        method: options.method ?? "GET",
        headers: {
          "User-Agent": GEM_CHROME_UA,
          "Accept-Encoding": "gzip, deflate, br",
          ...(body !== undefined ? { "Content-Length": String(Buffer.byteLength(body, "utf8")) } : {}),
          ...(options.headers ?? {}),
        },
        maxHeaderSize: MAX_RESPONSE_HEADER_BYTES,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const rawHeaders = res.headers;
        if (status >= 300 && status < 400) {
          res.resume();
          cleanup();
          resolve({ status, headers: rawHeaders, text: "" });
          return;
        }
        const encoding = String(rawHeaders["content-encoding"] ?? "").toLowerCase().trim();
        let stream = res;
        if (encoding === "gzip") stream = res.pipe(createGunzip());
        else if (encoding === "br") stream = res.pipe(createBrotliDecompress());
        else if (encoding === "deflate") stream = res.pipe(createInflate());
        const chunks = [];
        let total = 0;
        stream.on("data", (c) => {
          total += c.length;
          if (total <= MAX_RESPONSE_BODY_BYTES) chunks.push(c);
        });
        stream.on("end", () => {
          cleanup();
          resolve({ status, headers: rawHeaders, text: Buffer.concat(chunks).toString("utf8") });
        });
        stream.on("error", (err) => {
          cleanup();
          reject(err);
        });
      },
    );

    const onAbort = () => req.destroy(new Error("Request aborted"));
    const timer = options.timeoutMs ? setTimeout(() => req.destroy(new Error("Request timed out")), options.timeoutMs) : null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => {
      cleanup();
      reject(err);
    });
    if (body !== undefined) req.write(body, "utf8");
    req.end();
  });
}

function readWizJsonString(wiz, key) {
  const raw = new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(wiz)?.[1];
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "string" ? parsed.trim() : "";
  } catch {
    return "";
  }
}

export function parseFullWizData(html) {
  const idx = html.indexOf("WIZ_global_data");
  const wiz = idx >= 0 ? html.slice(idx, idx + 400_000) : html;
  const reportedSlotRaw = /"QrtxK"\s*:\s*"?(\d+)"?/.exec(wiz)?.[1];
  return {
    email: readWizJsonString(wiz, "oPEP7c"),
    reportedSlot: reportedSlotRaw !== undefined ? String(Number(reportedSlotRaw)) : undefined,
    snlm0e: readWizJsonString(wiz, "SNlM0e"),
    bl: readWizJsonString(wiz, "cfb2h"),
    fSid: readWizJsonString(wiz, "FdrFJe"),
    apiKey: readWizJsonString(wiz, "d2zJAe"),
    serverToken: readWizJsonString(wiz, "PI9WOb"),
    paHost: readWizJsonString(wiz, "GK6dn").replace(/\/+$/, "") || GEM_DEFAULT_PA_HOST,
    locale: readWizJsonString(wiz, "TuX5cc") || "en",
  };
}

export async function fetchGemAvailableModels({ cookie, authuser, bl, fSid, snlm0e, rpcPrefix, signal }) {
  const prefix = rpcPrefix || (authuser === "0" ? "/_/BardChatUi" : `/u/${authuser}/_/BardChatUi`);
  const reqid = String((Date.now() % 900_000) + 100_000);
  const qs = new URLSearchParams({ rpcids: "otAQ7b", "source-path": "/app", bl, "f.sid": fSid, hl: "en", _reqid: reqid, rt: "c" });
  const fReq = JSON.stringify([[["otAQ7b", "[]", null, "generic"]]]);
  const form = new URLSearchParams({ "f.req": fReq, at: snlm0e });

  const res = await gemHttpRequest(`${GEM_ORIGIN}${prefix}/data/batchexecute?${qs.toString()}`, {
    method: "POST",
    headers: {
      Cookie: cookie,
      "X-Goog-AuthUser": authuser,
      Origin: GEM_ORIGIN,
      Referer: `${GEM_ORIGIN}/`,
      "X-Same-Domain": "1",
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
    },
    body: form.toString(),
    signal,
    timeoutMs: 12_000,
  });
  if (res.status !== 200) return [];

  const text = res.text.replace(/^\s*\)\]\}'\s*/, "");
  let payload = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("[")) continue;
    try {
      const parsed = JSON.parse(line);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (Array.isArray(item) && item[0] === "wrb.fr" && item[1] === "otAQ7b" && typeof item[2] === "string") {
            payload = JSON.parse(item[2]);
            break;
          }
        }
      }
      if (payload) break;
    } catch {
      // Skip framing lines.
    }
  }
  if (!payload) return [];

  const rawEntries = [];
  const walk = (obj, depth = 0) => {
    if (depth > 10 || !Array.isArray(obj)) return;
    if (obj.length >= 2 && typeof obj[0] === "string" && /^[a-f0-9]{16}$/i.test(obj[0]) && typeof obj[1] === "string") {
      const id = obj[0];
      const desc = typeof obj[2] === "string" ? obj[2] : "";
      let modeCategory = "";
      let title = "";
      for (const el of obj) {
        if (Array.isArray(el) && el.length >= 2 && typeof el[0] === "number" && el[0] >= 1 && el[0] <= 12 && typeof el[1] === "string") {
          modeCategory = MODE_CATEGORY_INT_TO_ENUM[el[0]] ?? "";
          title = el[1].trim();
        }
      }
      if (!title) title = obj[1].trim();
      rawEntries.push({ id, title, description: desc || title, mode_category: modeCategory });
      return;
    }
    for (const child of obj) {
      if (Array.isArray(child)) walk(child, depth + 1);
    }
  };
  walk(payload);

  const byId = new Map();
  for (const e of rawEntries) {
    if (!byId.has(e.id) || (e.mode_category && !byId.get(e.id).mode_category)) byId.set(e.id, e);
  }
  return [...byId.values()];
}

export async function syncGeminiSessionState({ cookie, slot = "0", signal }) {
  const authuser = String(Number(slot || "0"));
  const basePrefix = authuser === "0" ? "" : `/u/${authuser}`;
  const reqHeaders = {
    Cookie: cookie,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
  };

  let html = "";
  let pagePath = "/app";
  let agentSupported = false;

  const agentRes = await gemHttpRequest(`${GEM_ORIGIN}${basePrefix}/agent`, {
    method: "GET",
    headers: reqHeaders,
    signal,
    timeoutMs: 15_000,
  }).catch(() => null);

  if (agentRes && agentRes.status === 200 && agentRes.text.includes("WIZ_global_data")) {
    html = agentRes.text;
    pagePath = "/agent";
    agentSupported = true;
  } else {
    const appRes = await gemHttpRequest(`${GEM_ORIGIN}${basePrefix}/app`, {
      method: "GET",
      headers: reqHeaders,
      signal,
      timeoutMs: 15_000,
    });
    if (appRes.status >= 300 && appRes.status < 400) {
      throw new Error("Gemini Web session expired or is not signed in.");
    }
    html = appRes.text;
  }

  const wiz = parseFullWizData(html);
  if (!wiz.email || !wiz.snlm0e || !wiz.bl) {
    throw new Error("Gemini Web session expired or is not signed in.");
  }
  if (wiz.reportedSlot !== undefined && Number(wiz.reportedSlot) !== Number(authuser)) {
    throw new Error(`Expected Google slot u/${authuser}, got u/${wiz.reportedSlot}.`);
  }

  const confirmedSlot = wiz.reportedSlot ?? authuser;
  const rpcPrefix = confirmedSlot === "0" ? "/_/BardChatUi" : `/u/${confirmedSlot}/_/BardChatUi`;
  const availableModels = await fetchGemAvailableModels({
    cookie,
    authuser: confirmedSlot,
    bl: wiz.bl,
    fSid: wiz.fSid,
    snlm0e: wiz.snlm0e,
    rpcPrefix,
    signal,
  }).catch(() => []);

  return {
    logged_in: true,
    synced_at: Math.floor(Date.now() / 1000),
    email: wiz.email.toLowerCase(),
    authuser: confirmedSlot,
    bl: wiz.bl,
    api_key: wiz.apiKey,
    f_sid: wiz.fSid,
    snlm0e: wiz.snlm0e,
    server_token: wiz.serverToken,
    page_path: pagePath,
    agent_supported: agentSupported,
    account_locale: wiz.locale || "en",
    rpc_prefix: rpcPrefix,
    pa_host: wiz.paHost || GEM_DEFAULT_PA_HOST,
    available_models: availableModels,
  };
}

export async function deleteGeminiWebConversation({
  conversationId,
  cookie,
  slot = "0",
  snlm0e,
  bl = "",
  fSid = "",
  rpcPrefix = "",
  sourcePath = "/app",
  signal,
}) {
  const cleanId = String(conversationId || "").trim();
  if (!/^c_[0-9a-f]{8,}$/i.test(cleanId)) return false;

  const authuser = String(Number(slot || "0"));
  const defaultPrefix = authuser === "0" ? "" : `/u/${authuser}`;
  const prefix = rpcPrefix.trim() || `${defaultPrefix}/_/BardChatUi`;
  const reqid = String((Date.now() % 900_000) + 100_000);
  const qs = new URLSearchParams({ rpcids: "GzXR5e", "source-path": sourcePath, hl: "en-US", _reqid: reqid, rt: "c" });
  if (bl) qs.set("bl", bl);
  if (fSid) qs.set("f.sid", fSid);
  const fReq = JSON.stringify([[["GzXR5e", JSON.stringify([cleanId]), null, "generic"]]]);
  const form = new URLSearchParams({ "f.req": fReq, ...(snlm0e ? { at: snlm0e } : {}) });

  const res = await gemHttpRequest(`${GEM_ORIGIN}${prefix}/data/batchexecute?${qs.toString()}`, {
    method: "POST",
    headers: {
      Cookie: cookie,
      "X-Goog-AuthUser": authuser,
      Origin: GEM_ORIGIN,
      Referer: `${GEM_ORIGIN}${defaultPrefix}${sourcePath}`,
      "X-Same-Domain": "1",
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
    },
    body: form.toString(),
    signal,
    timeoutMs: 10_000,
  }).catch(() => null);

  if (!res || res.status !== 200) return false;
  return res.text.includes('"wrb.fr","GzXR5e"') && !res.text.includes('["er"');
}

export async function listGeminiWebConversations({
  cookie,
  slot = "0",
  snlm0e,
  bl = "",
  fSid = "",
  rpcPrefix = "",
  limit = 15,
  signal,
}) {
  const authuser = String(Number(slot || "0"));
  const defaultPrefix = authuser === "0" ? "" : `/u/${authuser}`;
  const prefix = rpcPrefix.trim() || `${defaultPrefix}/_/BardChatUi`;
  const reqid = String((Date.now() % 900_000) + 100_000);
  const qs = new URLSearchParams({ rpcids: "MaZiqc", "source-path": "/app", hl: "en-US", _reqid: reqid, rt: "c" });
  if (bl) qs.set("bl", bl);
  if (fSid) qs.set("f.sid", fSid);
  const filterObj = [null, null, 1, null, null, null, null, null, null, 1];
  const fReq = JSON.stringify([[["MaZiqc", JSON.stringify([limit, null, filterObj]), null, "generic"]]]);
  const form = new URLSearchParams({ "f.req": fReq, ...(snlm0e ? { at: snlm0e } : {}) });

  const res = await gemHttpRequest(`${GEM_ORIGIN}${prefix}/data/batchexecute?${qs.toString()}`, {
    method: "POST",
    headers: {
      Cookie: cookie,
      "X-Goog-AuthUser": authuser,
      Origin: GEM_ORIGIN,
      Referer: `${GEM_ORIGIN}${defaultPrefix}/app`,
      "X-Same-Domain": "1",
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
    },
    body: form.toString(),
    signal,
    timeoutMs: 10_000,
  }).catch(() => null);

  if (!res || res.status !== 200) return [];
  const items = [];
  const seen = new Set();
  const walk = (node, depth = 0) => {
    if (depth > 10 || !Array.isArray(node)) return;
    if (node.length >= 2 && typeof node[0] === "string" && /^c_[0-9a-f]{8,}$/i.test(node[0])) {
      if (!seen.has(node[0])) {
        seen.add(node[0]);
        items.push({ id: node[0], title: typeof node[1] === "string" ? node[1].trim() : "" });
      }
      return;
    }
    for (const c of node) if (Array.isArray(c)) walk(c, depth + 1);
  };
  for (const line of res.text.replace(/^\s*\)\]\}'\s*/, "").split(/\r?\n/)) {
    if (!line.trim().startsWith("[")) continue;
    try {
      const parsed = JSON.parse(line);
      for (const entry of Array.isArray(parsed) ? parsed : []) {
        if (Array.isArray(entry) && entry[0] === "wrb.fr" && entry[1] === "MaZiqc" && typeof entry[2] === "string") {
          walk(JSON.parse(entry[2]));
        }
      }
    } catch {
      // Ignore framing lines.
    }
  }
  return items;
}

const GSTATIC_ASSETS_BASE = "https://www.gstatic.com/bg3/boq-bard-web/islands/assets/";
const USAGE_QUERY_VARIABLES = {
  includeUsageLimits: true,
  g1Request: {
    entrypoints: [
      "GEMINI_USAGE_SETTINGS_UPGRADE_BANNER",
      "GEMINI_USAGE_SETTINGS_AI_CREDITS_UPSELL_CARD",
      "GEMINI_USAGE_SETTINGS_UPGRADE_AND_CREDITS_BANNER",
    ],
  },
  workspaceRequest: {
    recommendationsForSurfaceRequests: [
      {
        recommendationSurface: { rpOnramp: "GEMINI_CHAT_USAGE_LIMITS_UPSELL", version: "1" },
        maxRecommendationCount: 1,
      },
    ],
  },
};

function findUniqueMatches(source, pattern) {
  return [...new Set(Array.from(source.matchAll(pattern), (m) => m[1]))];
}

async function discoverUsageQuerySignature(html, signal) {
  const cache = new Map();
  const loadAsset = (fileName) => {
    if (cache.has(fileName)) return cache.get(fileName);
    const p = gemHttpRequest(new URL(fileName, GSTATIC_ASSETS_BASE).toString(), { signal, timeoutMs: 12_000 })
      .then((r) => (r.status >= 200 && r.status < 300 ? r.text : ""))
      .catch(() => "");
    cache.set(fileName, p);
    return p;
  };
  const extractSig = (script) =>
    /\bid:\s*["'`]([\w./+=-]+)["'`]\s*,\s*metadata:\s*\{[^}]*\}\s*,\s*name:\s*["'`]UsagePageQuery["'`]/.exec(script)?.[1];

  for (const file of findUniqueMatches(html, /\/assets\/(UsagePage(?:Surface|Loading)?-[\w-]+\.js)/g).slice(0, 4)) {
    const sig = extractSig(await loadAsset(file));
    if (sig) return sig;
  }
  for (const entry of findUniqueMatches(html, /\/assets\/(islands-[\w-]+\.js)/g).slice(0, 2)) {
    const routes = findUniqueMatches(await loadAsset(entry), /\.\/(usage-[\w-]+\.js)/g);
    for (const route of routes.slice(0, 2)) {
      const body = await loadAsset(route);
      const direct = extractSig(body);
      if (direct) return direct;
      const chunks = findUniqueMatches(body, /\.\/((?:UsagePage[\w]*|shared)-[\w-]+\.js)/g);
      const bodies = await Promise.all(chunks.slice(0, 16).map(loadAsset));
      const found = bodies.map(extractSig).find(Boolean);
      if (found) return found;
    }
  }
  throw new Error("Could not locate Gemini Web usage query signature.");
}

export async function fetchGeminiWebUsage({ cookie, slot = "0", signal }) {
  const authuser = String(Number(slot || "0"));
  const prefix = authuser === "0" ? "" : `/u/${authuser}`;
  const pageRes = await gemHttpRequest(`${GEM_ORIGIN}${prefix}/app`, {
    method: "GET",
    headers: { Cookie: cookie, "X-Goog-AuthUser": authuser },
    signal,
    timeoutMs: 15_000,
  });
  if (pageRes.status < 200 || pageRes.status >= 300 || !pageRes.text) {
    throw new Error("Gemini Web session expired or is not signed in.");
  }
  const wiz = parseFullWizData(pageRes.text);
  const sig = await discoverUsageQuerySignature(pageRes.text, signal);
  const qs = new URLSearchParams({
    query_signature: sig,
    variables: JSON.stringify(USAGE_QUERY_VARIABLES),
  });
  const url = `${GEM_ORIGIN}${prefix}/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery?${qs.toString()}`;
  const authHdr = buildSapisidAuthorizationHeader(cookie);
  const qRes = await gemHttpRequest(url, {
    method: "GET",
    headers: {
      Cookie: cookie,
      "X-Goog-AuthUser": authuser,
      Accept: "application/json",
      Origin: GEM_ORIGIN,
      ...(authHdr ? { Authorization: authHdr } : {}),
    },
    signal,
    timeoutMs: 15_000,
  });
  if (qRes.status < 200 || qRes.status >= 300) {
    throw new Error(`Gemini Web usage request failed (HTTP ${qRes.status}).`);
  }
  const parsed = JSON.parse(qRes.text.replace(/^\s*\)\]\}'\s*/, ""));
  const nodes = [];
  const walk = (v, d = 0) => {
    if (d > 14 || !v || typeof v !== "object") return;
    if (Array.isArray(v)) {
      for (const it of v) walk(it, d + 1);
      return;
    }
    if (v.getUsageInfo && Array.isArray(v.getUsageInfo.pools)) nodes.push(v.getUsageInfo);
    for (const c of Object.values(v)) walk(c, d + 1);
  };
  walk(parsed);

  let planLabel = null;
  const byKind = new Map();
  for (const info of nodes) {
    if (!planLabel && typeof info.subscriptionTier === "string") {
      const up = info.subscriptionTier.toUpperCase();
      planLabel = up === "TIER1" || up === "PRO" ? "Google AI Pro" : up === "TIER2" || up === "ULTRA" ? "Google AI Ultra" : up === "HELIUM" || up === "PLUS" ? "Google AI Plus" : info.subscriptionTier;
    }
    for (const pool of info.pools ?? []) {
      if (pool?.poolType !== "GXU_FIVE_HOURLY" && pool?.poolType !== "GXU_WEEKLY") continue;
      const kind = pool.poolType === "GXU_FIVE_HOURLY" ? "5h" : "weekly";
      const label = kind === "5h" ? "Gemini · 5h" : "Gemini · Weekly";
      const rawUsed = pool.percentageUsed;
      const fractionUsed =
        typeof rawUsed === "number" && Number.isFinite(rawUsed) && rawUsed >= 0
          ? rawUsed > 1 && rawUsed <= 100
            ? rawUsed / 100
            : Math.min(rawUsed, 1)
          : null;
      const resetsAt =
        typeof pool.gxu?.windowRefreshesAt === "string" && Number.isFinite(Date.parse(pool.gxu.windowRefreshesAt))
          ? new Date(pool.gxu.windowRefreshesAt).toISOString()
          : null;
      const prev = byKind.get(kind);
      byKind.set(kind, {
        kind,
        label,
        fractionUsed: prev?.fractionUsed ?? fractionUsed,
        resetsAt: prev?.resetsAt ?? resetsAt,
      });
    }
  }
  const windows = [byKind.get("5h"), byKind.get("weekly")].filter(Boolean);
  return { email: wiz.email || null, planLabel, checkedAt: new Date().toISOString(), windows };
}
