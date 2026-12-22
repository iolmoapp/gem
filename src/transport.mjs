// Gem — Native BG3 WebChannel v8 streaming transport with instant auto-delete (MIT)
// Copyright (c) 2026 Olmo Pallaroni

import { randomUUID } from "node:crypto";
import https from "node:https";
import { GEM_CHROME_UA } from "./cookies.mjs";
import {
  buildGemAuthHeaderLines,
  buildGemExtHeaders,
  deleteGeminiWebConversation,
  EFFORT_SPECS,
  FEATURE_MODE_ENUMS,
  GEM_DEFAULT_PA_HOST,
  GEM_GQL_OPERATION_NAME,
  GEM_GQL_SUB_SIGNATURE,
  gemHttpRequest,
  gemHttpsAgent,
  GEM_ORIGIN,
  MODE_CATEGORY_ENUM_TO_INT,
  MODE_CATEGORY_SPECS,
} from "./protocol.mjs";

const TERMINAL_PHASES = new Set([
  "COMPLETED",
  "FAILED",
  "STOPPED",
  "HANDED_OFF",
  "REQUIRES_CLIENT_ACTION",
]);

const LEADING_CANNED_BOILERPLATE_RE =
  /^\s*(?:I['’]m having a hard time fulfilling your request\.\s*Can I help you with something else instead\?|I seem to be encountering an error\.\s*Can I try something else for you\?|I encountered an error doing what you asked\.\s*Could you try again\?(?:\s*I['’]ll need your permission to turn on the Workspace app\.)?|I['’]ll need your permission to turn on the Workspace app\.)\s*/i;

const asRecord = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : null);

export function resolveOptimalGemFeatureMode(requested, _modelDisplay, _modeCatEnum, agentSupported) {
  if (requested === "remy") return agentSupported ? "remy" : "chat";
  if (requested === "chat") return "chat";
  return agentSupported ? "remy" : "chat";
}

function resolveModelRouting(requestedModel, state) {
  const models = state.available_models ?? [];
  const raw = String(requestedModel ?? "").trim();
  const lower = raw.toLowerCase().replace(/^(?:gemini|antigravitly)[/:]/, "").replace(/^gemini-/, "");

  const pickRecord = (rec) => {
    const catEnum = rec.mode_category || "MODE_CATEGORY_AUTO";
    return {
      modeId: /^[a-f0-9]{16}$/i.test(rec.id) ? rec.id : "",
      modeCatEnum: catEnum,
      modeCatNum: MODE_CATEGORY_ENUM_TO_INT[catEnum] ?? 4,
      displayName: rec.title || rec.description || raw || "Gemini",
    };
  };

  if (raw && /^[a-f0-9]{16}$/i.test(raw)) {
    const exact = models.find((m) => m.id.toLowerCase() === raw.toLowerCase());
    if (exact) return pickRecord(exact);
    return { modeId: raw, modeCatEnum: "MODE_CATEGORY_PRO", modeCatNum: 3, displayName: raw };
  }

  if (lower) {
    const byTitle = models.find(
      (m) =>
        m.title.toLowerCase() === lower ||
        m.title.toLowerCase().includes(lower) ||
        lower.includes(m.title.toLowerCase()),
    );
    if (byTitle) return pickRecord(byTitle);

    const spec = MODE_CATEGORY_SPECS[lower];
    if (spec) {
      const byCat = models.find((m) => m.mode_category === spec[0]);
      if (byCat) return pickRecord(byCat);
      return { modeId: "", modeCatEnum: spec[0], modeCatNum: spec[1], displayName: raw };
    }
  }

  if (models[0]) return pickRecord(models[0]);
  return { modeId: "", modeCatEnum: "MODE_CATEGORY_AUTO", modeCatNum: 4, displayName: raw || "Gemini Auto" };
}

function stripLeadingCannedBoilerplate(text) {
  let cur = text;
  let had = false;
  while (true) {
    const m = LEADING_CANNED_BOILERPLATE_RE.exec(cur);
    if (!m) break;
    had = true;
    cur = cur.slice(m[0].length);
  }
  return { text: cur, had };
}

function extractThoughtTexts(node, out, depth = 0) {
  if (depth > 8 || node == null) return;
  if (typeof node === "string") {
    const s = node.trim();
    if (s && !out.includes(s)) out.push(s);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) extractThoughtTexts(item, out, depth + 1);
    return;
  }
  const rec = asRecord(node);
  if (!rec) return;
  for (const key of ["markdownText", "text", "summary", "title", "thought"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim() && !out.includes(val.trim())) out.push(val.trim());
  }
  for (const key of ["thoughtSteps", "steps", "thoughts", "blocks", "items", "content", "structuredThoughtSteps"]) {
    if (rec[key]) extractThoughtTexts(rec[key], out, depth + 1);
  }
}

function extractAstText(node, out, depth = 0) {
  if (depth > 14 || node == null) return;
  if (typeof node === "string") {
    out.push(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) extractAstText(item, out, depth + 1);
    return;
  }
  const rec = asRecord(node);
  if (!rec) return;
  if (typeof rec.text === "string") out.push(rec.text);
  if (typeof rec.markdown === "string") out.push(rec.markdown);
  for (const key of ["constrainedChildren", "children", "nodes", "parts", "elements"]) {
    if (rec[key]) extractAstText(rec[key], out, depth + 1);
  }
}

export function extractGemFrameSnapshot(item) {
  const snap = {
    phase: "",
    isResponseComplete: false,
    errors: [],
    conversationId: "",
    requestId: "",
    responseId: "",
    modelAttributionName: "",
    resolvedModeCategory: "",
    thinkingLevel: "",
    text: "",
    thoughts: [],
    sawCannedError: false,
  };

  if (Array.isArray(item.errors)) {
    for (const e of item.errors) {
      if (asRecord(e)) snap.errors.push(e);
      else if (typeof e === "string" && e.trim()) snap.errors.push({ message: e.trim() });
    }
  }
  if (asRecord(item.error)) snap.errors.push(item.error);

  const data = asRecord(item.data);
  const gen = asRecord(data?.generate);
  if (!gen) return snap;

  if (typeof gen.phase === "string") snap.phase = gen.phase;
  if (asRecord(gen.error)) snap.errors.push(gen.error);
  if (typeof gen.conversationId === "string" && gen.conversationId) snap.conversationId = gen.conversationId;
  if (typeof gen.requestId === "string" && gen.requestId) snap.requestId = gen.requestId;

  const turn = asRecord(gen.turn);
  if (!turn) return snap;

  const cti = asRecord(turn.currentTurnIdentifiers);
  if (cti) {
    if (typeof cti.conversationId === "string" && cti.conversationId) snap.conversationId = cti.conversationId;
    if (typeof cti.requestId === "string" && cti.requestId) snap.requestId = cti.requestId;
    if (typeof cti.responseId === "string" && cti.responseId) snap.responseId = cti.responseId;
  }

  const resp = asRecord(turn.response) ?? turn;
  if (typeof resp.selectedResponseId === "string" && resp.selectedResponseId) snap.responseId = resp.selectedResponseId;
  if (typeof resp.modelAttributionName === "string") snap.modelAttributionName = resp.modelAttributionName.trim();
  if (typeof resp.resolvedModeCategory === "string") snap.resolvedModeCategory = resp.resolvedModeCategory.trim();
  if (typeof resp.thinkingLevel === "string") snap.thinkingLevel = resp.thinkingLevel.trim();

  const mrList = Array.isArray(resp.modelResponses) ? resp.modelResponses : [];
  let chosen = null;
  if (mrList.length > 0) {
    const selId = typeof resp.selectedResponseId === "string" ? resp.selectedResponseId : "";
    if (selId) chosen = mrList.find((m) => asRecord(m)?.responseId === selId) ?? null;
    if (!chosen) chosen = asRecord(mrList[0]);
  }

  if (chosen) {
    if (!snap.responseId && typeof chosen.responseId === "string") snap.responseId = chosen.responseId;
    const completeness = asRecord(chosen.completeness);
    if (completeness?.state === "STATE_COMPLETE") snap.isResponseComplete = true;

    const mdResp = chosen.markdownResponse;
    const mdRec = asRecord(mdResp);
    let rawText = "";
    if (typeof mdResp === "string" && mdResp.trim()) rawText = mdResp;
    else if (mdRec && typeof mdRec.text === "string" && mdRec.text.trim()) rawText = mdRec.text;
    else {
      const tr = chosen.textResponse;
      const trRec = asRecord(tr);
      if (typeof tr === "string" && tr.trim()) rawText = tr;
      else if (trRec && typeof trRec.text === "string" && trRec.text.trim()) rawText = trRec.text;
    }

    if (rawText) {
      const cleaned = stripLeadingCannedBoilerplate(rawText);
      if (cleaned.had) snap.sawCannedError = true;
      snap.text = cleaned.text;
    }

    for (const tkey of ["thinkingState", "thoughtSteps", "thoughtBlocks", "thoughts", "structuredThought", "structuredThoughtSteps"]) {
      if (chosen[tkey]) extractThoughtTexts(chosen[tkey], snap.thoughts);
    }
  }

  if (!snap.text) {
    const spr = asRecord(resp.selectedParsedResponse);
    if (spr && Array.isArray(spr.constrainedChildren)) {
      const parts = [];
      extractAstText(spr.constrainedChildren, parts);
      const joined = parts.join("").trim();
      if (joined) {
        const cleaned = stripLeadingCannedBoilerplate(joined);
        if (cleaned.had) snap.sawCannedError = true;
        snap.text = cleaned.text;
      }
    }
  }

  return snap;
}

export function parseWebChannelFrames(buf) {
  const frames = [];
  let pos = 0;
  const n = buf.length;

  while (pos < n) {
    while (pos < n && (buf[pos] === " " || buf[pos] === "\t" || buf[pos] === "\r" || buf[pos] === "\n")) pos++;
    if (pos >= n) break;

    if (buf[pos] >= "0" && buf[pos] <= "9") {
      const nl = buf.indexOf("\n", pos);
      if (nl === -1) break;
      const line = buf.slice(pos, nl).trim();
      if (/^\d+$/.test(line)) {
        pos = nl + 1;
        continue;
      }
    }

    if (buf[pos] !== "[") {
      const nl = buf.indexOf("\n", pos);
      if (nl === -1) break;
      pos = nl + 1;
      continue;
    }

    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = pos; i < n; i++) {
      const ch = buf[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else {
        if (ch === '"') inString = true;
        else if (ch === "[") depth++;
        else if (ch === "]") {
          depth--;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
    }
    if (end === -1) break;
    try {
      frames.push(JSON.parse(buf.slice(pos, end)));
    } catch {
      // Skip malformed frame.
    }
    pos = end;
  }

  return { frames, remainder: buf.slice(pos) };
}

export async function streamGemTurn(options) {
  const startedAt = Date.now();
  const { state, cookie, prompt, signal } = options;
  const authuser = String(Number(state.authuser || "0"));
  const paHost = (state.pa_host || GEM_DEFAULT_PA_HOST).replace(/\/+$/, "");
  const endpoint = `${paHost}/v1/executeGraphqlStream`;
  const authuserQs = authuser !== "0" ? `&authuser=${encodeURIComponent(authuser)}` : "";

  const modelInfo = resolveModelRouting(options.modelId, state);
  const effortKey = String(options.effort ?? "high").trim().toLowerCase();
  const [thinkingEnum, thinkingNum] = EFFORT_SPECS[effortKey] ?? EFFORT_SPECS.high;
  const featureKey = resolveOptimalGemFeatureMode(
    options.featureMode,
    modelInfo.displayName,
    modelInfo.modeCatEnum,
    state.agent_supported !== false,
  );
  const featureEnum = FEATURE_MODE_ENUMS[featureKey];
  const turnId = randomUUID();
  const locale = state.account_locale || "en";
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  const extHeaders = buildGemExtHeaders({
    bl: state.bl,
    turnId,
    locale,
    timezone,
    modeCategoryNum: modelInfo.modeCatNum,
    thinkingLevelNum: thinkingNum,
    modeId: modelInfo.modeId,
  });
  const authHdrLines = buildGemAuthHeaderLines({
    cookie,
    authuser,
    apiKey: state.api_key,
    serverToken: state.server_token,
  });
  const initHdrLines = [
    ...authHdrLines,
    "X-WebChannel-Content-Type:application/json",
    ...Object.entries(extHeaders).map(([k, v]) => `${k}:${v}`),
  ];

  const encodedAuthHdrs = encodeURIComponent(authHdrLines.map((l) => `${l}\r\n`).join(""));
  const encodedInitHdrs = encodeURIComponent(initHdrLines.map((l) => `${l}\r\n`).join(""));

  const reqObj = {
    query: { text: prompt, isZeroStatePrompt: false },
    enableTokenStreaming: true,
    disableQuiz: false,
    clientCapabilities: ["AST", "MULTI_MODE_PICKER"],
    isAgentChat: Boolean(featureEnum),
    clientTurnId: turnId,
    identifiers: {},
    ...(featureEnum ? { userSelectedFeatureMode: featureEnum } : {}),
    ...(modelInfo.modeId ? { requestedModeId: modelInfo.modeId } : {}),
    ...(modelInfo.modeCatEnum !== "MODE_CATEGORY_UNSPECIFIED" ? { requestedModeCategory: modelInfo.modeCatEnum } : {}),
    ...(thinkingEnum !== "THINKING_LEVEL_UNSPECIFIED" ? { requestedThinkingLevel: thinkingEnum } : {}),
  };

  const req0 = JSON.stringify({
    sessionRequest: {
      initialRequest: {
        clientSessionTimeUsec: "0",
        clientMetadata: {
          locale,
          requestSource: "SOURCE_UNSPECIFIED",
          turnId,
          ...(modelInfo.modeId ? { modeId: modelInfo.modeId } : {}),
        },
        sessionStart: {
          bard: { requestTemplate: reqObj, interactionMode: "BARD_INTERACTION_MODE_CLASSIC" },
        },
      },
    },
  });

  const req1 = JSON.stringify({
    start: {
      subscriptionId: "1",
      persistedQueryId: state.gql_sub_signature || GEM_GQL_SUB_SIGNATURE,
      operationName: GEM_GQL_OPERATION_NAME,
      variablesJson: JSON.stringify({
        input: { request: reqObj, clientTurnId: turnId },
        turnConnections: [],
        sidebarConnections: [],
        isAgentDirectMessage: false,
      }),
    },
  });

  const baseRid = 10_000 + Math.floor(Math.random() * 79_000);
  const handshakeUrl = `${endpoint}?VER=8&RID=${baseRid}&CVER=22&X-HTTP-Session-Id=gsessionid&%24httpHeaders=${encodedInitHdrs}&t=1${authuserQs}`;
  const baseHeaders = { Origin: GEM_ORIGIN, Referer: `${GEM_ORIGIN}/`, Cookie: cookie };
  const formHeaders = { ...baseHeaders, "Content-Type": "application/x-www-form-urlencoded" };

  const hs = await gemHttpRequest(handshakeUrl, {
    method: "POST",
    headers: formHeaders,
    body: "count=0",
    signal,
    timeoutMs: 20_000,
  });

  const gsidRaw = hs.headers["x-http-session-id"];
  const gsid = (Array.isArray(gsidRaw) ? gsidRaw[0] : gsidRaw)?.trim() ?? "";
  const sid = /"c","([^"]+)"/.exec(hs.text)?.[1] ?? "";
  if (hs.status === 401 || hs.status === 403) {
    const err = new Error(`Gemini Web rejected authentication (HTTP ${hs.status}).`);
    err.code = "SESSION_EXPIRED";
    throw err;
  }
  if (!gsid || !sid) throw new Error(`Gemini WebChannel handshake failed (HTTP ${hs.status}).`);

  let bestText = "";
  let emittedTextLen = 0;
  const allThoughts = [];
  let conversationId = "";
  let requestId = "";
  let responseId = "";
  let modelDisplay = modelInfo.displayName;
  const allErrors = [];
  let sawTerminal = false;
  let sawResponseComplete = false;
  let sawAuthError = false;

  const inspectWebChannelStatusError = (obj) => {
    const sm = asRecord(obj.__sm__);
    if (!sm) return false;
    const walk = (node) => {
      if (Array.isArray(node)) {
        for (const it of node) walk(it);
        return;
      }
      const rec = asRecord(node);
      if (!rec) return;
      const errObj = asRecord(rec.error);
      if (errObj) {
        allErrors.push(errObj);
        const code = Number(errObj.code ?? 0);
        if (code === 401 || code === 403 || code === 1061) sawAuthError = true;
        sawTerminal = true;
      }
    };
    walk(sm.status);
    return true;
  };

  const consumeFrames = (frames) => {
    for (const frame of frames) {
      if (!Array.isArray(frame)) continue;
      for (const entry of frame) {
        if (!Array.isArray(entry) || entry.length < 2) continue;
        const payload = entry[1];
        const payloadObj = asRecord(payload);
        if (payloadObj) {
          inspectWebChannelStatusError(payloadObj);
          continue;
        }
        if (!Array.isArray(payload)) continue;
        if (payload.length === 1 && payload[0] === "close") {
          sawTerminal = true;
          continue;
        }
        for (const msg of payload) {
          const obj = asRecord(msg);
          if (!obj) continue;
          if (inspectWebChannelStatusError(obj)) continue;
          if ("complete" in obj) sawTerminal = true;
          const ev = asRecord(obj.event);
          if (!ev || typeof ev.payloadJson !== "string") continue;
          let parsedObj = null;
          try {
            parsedObj = asRecord(JSON.parse(ev.payloadJson));
          } catch {
            continue;
          }
          if (!parsedObj) continue;
          const snap = extractGemFrameSnapshot(parsedObj);
          if (snap.conversationId) conversationId = snap.conversationId;
          if (snap.requestId) requestId = snap.requestId;
          if (snap.responseId) responseId = snap.responseId;
          if (snap.modelAttributionName) modelDisplay = snap.modelAttributionName;
          if (snap.errors.length > 0) {
            allErrors.push(...snap.errors);
            for (const errRec of snap.errors) {
              const code = Number(errRec.code ?? 0);
              const msgStr = String(errRec.message ?? "").toLowerCase();
              if (code === 401 || code === 403 || code === 1061 || msgStr.includes("does not have permission")) {
                sawAuthError = true;
              }
            }
            sawTerminal = true;
          }
          if (TERMINAL_PHASES.has(snap.phase)) sawTerminal = true;
          if (snap.isResponseComplete) sawResponseComplete = true;
          else if (snap.phase === "STREAMING" && snap.text.length > bestText.length) sawResponseComplete = false;

          let thoughtsChanged = false;
          for (const t of snap.thoughts) {
            if (!allThoughts.includes(t)) {
              allThoughts.push(t);
              thoughtsChanged = true;
            }
          }
          if (thoughtsChanged && options.onThought) options.onThought(allThoughts.join("\n\n"));
          if (snap.text.length > bestText.length) {
            const delta = snap.text.startsWith(bestText) ? snap.text.slice(emittedTextLen) : snap.text;
            bestText = snap.text;
            emittedTextLen = bestText.length;
            if (delta && options.onTextDelta) options.onTextDelta(delta, bestText);
          }
        }
      }
    }
  };

  const backUrl = `${endpoint}?gsessionid=${encodeURIComponent(gsid)}&VER=8&RID=rpc&SID=${encodeURIComponent(sid)}&AID=0&CI=0&TYPE=xmlhttp&%24httpHeaders=${encodedAuthHdrs}&t=1${authuserQs}`;
  const fwdUrl = `${endpoint}?gsessionid=${encodeURIComponent(gsid)}&VER=8&SID=${encodeURIComponent(sid)}&RID=${baseRid + 1}&AID=0&%24httpHeaders=${encodedAuthHdrs}&t=1${authuserQs}`;
  const fwdBody = `count=2&ofs=0&req0___data__=${encodeURIComponent(req0)}&req1___data__=${encodeURIComponent(req1)}`;
  const idleTimeoutMs = options.idleTimeoutMs ?? 120_000;

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      let buf = "";
      let idleTimer = null;
      let terminalGraceTimer = null;
      let completeSettleTimer = null;
      let fwdSent = false;

      const finish = (err) => {
        if (settled) return;
        settled = true;
        if (idleTimer) clearTimeout(idleTimer);
        if (terminalGraceTimer) clearTimeout(terminalGraceTimer);
        if (completeSettleTimer) clearTimeout(completeSettleTimer);
        signal?.removeEventListener("abort", onAbort);
        backReq.destroy();
        if (err) reject(err);
        else resolve();
      };

      const dispatchForward = () => {
        if (fwdSent || settled) return;
        fwdSent = true;
        void gemHttpRequest(fwdUrl, { method: "POST", headers: formHeaders, body: fwdBody, signal, timeoutMs: 20_000 })
          .then((fwdRes) => {
            if (settled) return;
            if (fwdRes.status === 401 || fwdRes.status === 403) {
              const err = new Error(`Gemini Web rejected request authentication (HTTP ${fwdRes.status}).`);
              err.code = "SESSION_EXPIRED";
              finish(err);
            } else if (fwdRes.status < 200 || fwdRes.status >= 300) {
              finish(new Error(`Gemini Web forward request failed (HTTP ${fwdRes.status}).`));
            }
          })
          .catch((err) => {
            if (!settled) finish(err instanceof Error ? err : new Error(String(err)));
          });
      };

      const resetIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => finish(new Error("Gemini Web stream timed out.")), idleTimeoutMs);
      };

      const onAbort = () => finish(new Error("Request canceled."));
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      resetIdle();

      const backReq = https.request(
        backUrl,
        { agent: gemHttpsAgent, method: "GET", headers: { "User-Agent": GEM_CHROME_UA, ...baseHeaders }, maxHeaderSize: 256 * 1024 },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status === 401 || status === 403) {
            res.resume();
            const err = new Error(`Gemini Web rejected streaming session (HTTP ${status}).`);
            err.code = "SESSION_EXPIRED";
            finish(err);
            return;
          }
          dispatchForward();
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            resetIdle();
            buf += chunk;
            const parsed = parseWebChannelFrames(buf);
            buf = parsed.remainder;
            if (parsed.frames.length > 0) {
              consumeFrames(parsed.frames);
              if (sawTerminal) {
                if (completeSettleTimer) {
                  clearTimeout(completeSettleTimer);
                  completeSettleTimer = null;
                }
                if (bestText.trim().length > 0 && sawResponseComplete) finish();
                else if (!terminalGraceTimer) terminalGraceTimer = setTimeout(() => finish(), 80);
              } else if (sawResponseComplete && bestText.trim().length > 0) {
                if (completeSettleTimer) clearTimeout(completeSettleTimer);
                completeSettleTimer = setTimeout(() => finish(), 250);
              }
            }
          });
          res.on("end", () => {
            if (buf.trim()) consumeFrames(parseWebChannelFrames(buf).frames);
            finish();
          });
          res.on("error", (err) => finish(err));
        },
      );
      backReq.on("error", (err) => {
        if (!settled) finish(err);
      });
      backReq.end();
      setTimeout(() => dispatchForward(), 200);
    });
  } finally {
    if (options.autoDelete !== false && conversationId) {
      const targetConvId = conversationId;
      const deleteSourcePath = featureKey === "remy" ? "/agent" : "/app";
      const deleteNow = () => {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 10_000);
        return deleteGeminiWebConversation({
          conversationId: targetConvId,
          cookie,
          slot: authuser,
          snlm0e: state.snlm0e,
          bl: state.bl,
          fSid: state.f_sid,
          rpcPrefix: state.rpc_prefix,
          sourcePath: deleteSourcePath,
          signal: ctrl.signal,
        })
          .catch(() => false)
          .finally(() => clearTimeout(t));
      };
      if (options.awaitDelete) await deleteNow();
      else void deleteNow();
      for (const delayMs of [3500, 12_000]) {
        const sweep = setTimeout(() => void deleteNow(), delayMs);
        sweep.unref?.();
      }
    }
  }

  if (sawAuthError && !bestText.trim()) {
    const err = new Error("Gemini Web rejected the session token (code 1061).");
    err.code = "SESSION_EXPIRED";
    throw err;
  }

  const elapsedSeconds = (Date.now() - startedAt) / 1000;
  return {
    ok: allErrors.length === 0 && bestText.trim().length > 0,
    text: bestText,
    thoughts: allThoughts.join("\n\n"),
    conversationId,
    requestId,
    responseId,
    modelDisplay,
    elapsedSeconds,
    errors: allErrors,
  };
}
