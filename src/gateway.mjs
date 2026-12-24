// Gem — Standalone zero-dependency OpenAI/Anthropic-compatible local HTTP gateway (MIT)
// Copyright (c) 2026 Olmo Pallaroni

import { randomBytes } from "node:crypto";
import http from "node:http";
import {
  compileOpenAiChatRequest,
  compileOpenAiResponsesRequest,
  GemStreamingToolParser,
} from "./tool-bridge.mjs";
import { streamGemTurn } from "./transport.mjs";

export const GEM_VERSION = "1.3.0";

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body, "utf8")),
    "Access-Control-Allow-Origin": "*",
  });
  res.end(body);
}

function sendSse(res, payload, eventName) {
  if (res.writableEnded) return;
  const data = typeof payload === "string" ? payload : JSON.stringify(payload);
  res.write(eventName ? `event: ${eventName}\ndata: ${data}\n\n` : `data: ${data}\n\n`);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text || "").length / 4));
}

export function createGemGatewayServer({ host = "127.0.0.1", port = 18081, apiKey = "", getCredentials, onRecover }) {
  let server = null;
  let startedAt = Date.now();

  async function runWithRecovery(fn) {
    const creds = await getCredentials();
    if (!creds) throw new Error("Not logged in to Gemini Web. Run `gem login` first.");
    try {
      return await fn(creds);
    } catch (err) {
      if (err?.code === "SESSION_EXPIRED" && onRecover) {
        const next = await onRecover();
        if (next) return await fn(next);
      }
      throw err;
    }
  }

  async function route(req, res) {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, x-api-key, x-gem-effort, x-gem-feature-mode",
      });
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${host}:${port}`);
    if (req.method === "GET" && url.pathname === "/health") {
      const creds = await getCredentials().catch(() => null);
      sendJson(res, 200, {
        status: "ok",
        service: "gem-gateway",
        version: GEM_VERSION,
        pid: process.pid,
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        protocols: ["openai-chat", "openai-responses"],
        baseUrl: `http://${host}:${port}`,
        openaiBaseUrl: `http://${host}:${port}/v1`,
        loggedIn: Boolean(creds),
      });
      return;
    }

    if (apiKey) {
      const auth = String(req.headers.authorization || "");
      const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() ?? String(req.headers["x-api-key"] || "").trim();
      if (bearer !== apiKey) {
        sendJson(res, 401, { error: { message: "Invalid API key.", type: "auth_error" } });
        return;
      }
    }

    if (req.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
      const creds = await getCredentials().catch(() => null);
      const now = Math.floor(Date.now() / 1000);
      const models = (creds?.state?.available_models ?? []).map((m) => ({
        id: `gemini-${m.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
        object: "model",
        created: now,
        owned_by: "gemini",
        displayName: `Gemini · ${m.title}`,
      }));
      sendJson(res, 200, { object: "list", data: models });
      return;
    }

    if (req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const rawModel = String(body.model || "gemini-auto").trim();
      const abort = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) abort.abort();
      });

      if (url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions") {
        const compiled = compileOpenAiChatRequest(body, req.headers["x-gem-effort"]);
        const completionId = `chatcmpl_${randomBytes(12).toString("hex")}`;
        const created = Math.floor(Date.now() / 1000);

        if (body.stream !== true) {
          const result = await runWithRecovery((creds) =>
            streamGemTurn({
              prompt: compiled.prompt,
              state: creds.state,
              cookie: creds.cookie,
              modelId: rawModel,
              effort: compiled.effort,
              autoDelete: true,
              signal: abort.signal,
            }),
          );
          let content = result.text;
          let toolCalls = [];
          if (compiled.toolNonce) {
            const p = new GemStreamingToolParser(compiled.toolNonce, compiled.allowedToolNames);
            const a = p.feed(result.text);
            const b = p.flush();
            content = `${a.textDelta}${b.textDelta}`.trim();
            toolCalls = [...a.toolCalls, ...b.toolCalls];
          }
          sendJson(res, 200, {
            id: completionId,
            object: "chat.completion",
            created,
            model: rawModel,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: toolCalls.length > 0 && !content ? null : content,
                  ...(result.thoughts ? { reasoning_content: result.thoughts } : {}),
                  ...(toolCalls.length > 0
                    ? { tool_calls: toolCalls.map((tc) => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: tc.argumentsJson } })) }
                    : {}),
                },
                finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
              },
            ],
            usage: {
              prompt_tokens: estimateTokens(compiled.prompt),
              completion_tokens: estimateTokens(result.text),
              total_tokens: estimateTokens(compiled.prompt) + estimateTokens(result.text),
            },
          });
          return;
        }

        let headersSent = false;
        const ensureHeaders = () => {
          if (headersSent) return;
          headersSent = true;
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", "Access-Control-Allow-Origin": "*" });
          sendSse(res, { id: completionId, object: "chat.completion.chunk", created, model: rawModel, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
        };

        const parser = compiled.toolNonce ? new GemStreamingToolParser(compiled.toolNonce, compiled.allowedToolNames) : null;
        const collected = [];
        const emitCalls = (calls) => {
          for (const tc of calls) {
            const idx = collected.length;
            collected.push(tc);
            ensureHeaders();
            sendSse(res, {
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model: rawModel,
              choices: [{ index: 0, delta: { tool_calls: [{ index: idx, id: tc.id, type: "function", function: { name: tc.name, arguments: tc.argumentsJson } }] }, finish_reason: null }],
            });
          }
        };

        await runWithRecovery((creds) =>
          streamGemTurn({
            prompt: compiled.prompt,
            state: creds.state,
            cookie: creds.cookie,
            modelId: rawModel,
            effort: compiled.effort,
            autoDelete: true,
            signal: abort.signal,
            onTextDelta(delta) {
              if (parser) {
                const p = parser.feed(delta);
                if (p.textDelta) {
                  ensureHeaders();
                  sendSse(res, { id: completionId, object: "chat.completion.chunk", created, model: rawModel, choices: [{ index: 0, delta: { content: p.textDelta }, finish_reason: null }] });
                }
                if (p.toolCalls.length > 0) emitCalls(p.toolCalls);
              } else {
                ensureHeaders();
                sendSse(res, { id: completionId, object: "chat.completion.chunk", created, model: rawModel, choices: [{ index: 0, delta: { content: delta }, finish_reason: null }] });
              }
            },
          }),
        );
        if (parser) {
          const tail = parser.flush();
          if (tail.textDelta) {
            ensureHeaders();
            sendSse(res, { id: completionId, object: "chat.completion.chunk", created, model: rawModel, choices: [{ index: 0, delta: { content: tail.textDelta }, finish_reason: null }] });
          }
          if (tail.toolCalls.length > 0) emitCalls(tail.toolCalls);
        }
        ensureHeaders();
        sendSse(res, { id: completionId, object: "chat.completion.chunk", created, model: rawModel, choices: [{ index: 0, delta: {}, finish_reason: collected.length > 0 ? "tool_calls" : "stop" }] });
        sendSse(res, "[DONE]");
        res.end();
        return;
      }

      if (url.pathname === "/v1/responses" || url.pathname === "/responses") {
        const compiled = compileOpenAiResponsesRequest(body, req.headers["x-gem-effort"]);
        const respId = `resp_${randomBytes(12).toString("hex")}`;
        const result = await runWithRecovery((creds) =>
          streamGemTurn({
            prompt: compiled.prompt,
            state: creds.state,
            cookie: creds.cookie,
            modelId: rawModel,
            effort: compiled.effort,
            autoDelete: true,
            signal: abort.signal,
          }),
        );
        let text = result.text;
        let calls = [];
        if (compiled.toolNonce) {
          const p = new GemStreamingToolParser(compiled.toolNonce, compiled.allowedToolNames);
          const a = p.feed(result.text);
          const b = p.flush();
          text = `${a.textDelta}${b.textDelta}`.trim();
          calls = [...a.toolCalls, ...b.toolCalls];
        }
        const output = [];
        if (text) output.push({ id: `msg_${randomBytes(8).toString("hex")}`, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] });
        for (const tc of calls) output.push({ id: `fc_${randomBytes(8).toString("hex")}`, type: "function_call", status: "completed", call_id: tc.id, name: tc.name, arguments: tc.argumentsJson });
        sendJson(res, 200, { id: respId, object: "response", status: "completed", model: rawModel, output, output_text: text });
        return;
      }
    }

    sendJson(res, 404, { error: { message: `Unsupported route: ${req.method} ${url.pathname}` } });
  }

  return {
    async start() {
      if (server) return { port };
      startedAt = Date.now();
      const srv = http.createServer((req, res) => {
        void route(req, res).catch((err) => {
          if (!res.headersSent) sendJson(res, 502, { error: { message: err instanceof Error ? err.message : String(err) } });
          else if (!res.writableEnded) res.end();
        });
      });
      await new Promise((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(port, host, () => resolve());
      });
      server = srv;
      return { port };
    },
    async stop() {
      if (!server) return;
      const srv = server;
      server = null;
      await new Promise((resolve) => srv.close(() => resolve()));
    },
  };
}
