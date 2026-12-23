// Gem — OpenAI / Anthropic tool-calling bridge and streaming XML parser (MIT)
// Copyright (c) 2026 Olmo Pallaroni

import { randomBytes } from "node:crypto";

function stringifyContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (!block || typeof block !== "object") continue;
    if (typeof block.text === "string") parts.push(block.text);
    else if (block.type === "tool_result") parts.push(`[Tool result ${String(block.tool_use_id ?? "")}]\n${stringifyContent(block.content)}`);
    else if (block.type === "tool_use") parts.push(`[Tool call ${String(block.name ?? "")} (${String(block.id ?? "")})]\n${JSON.stringify(block.input ?? {})}`);
  }
  return parts.join("\n").trim();
}

export function normalizeToolsList(rawTools) {
  if (!Array.isArray(rawTools)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawTools) {
    if (!item || typeof item !== "object") continue;
    const fn = item.function && typeof item.function === "object" ? item.function : item;
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      description: typeof fn.description === "string" ? fn.description.trim() : "",
      parameters:
        fn.parameters && typeof fn.parameters === "object"
          ? fn.parameters
          : fn.input_schema && typeof fn.input_schema === "object"
            ? fn.input_schema
            : { type: "object", properties: {} },
    });
  }
  return out;
}

export function makeToolTags(nonce) {
  return { open: `<gem_tool_call_${nonce}>`, close: `</gem_tool_call_${nonce}>` };
}

export function buildToolSystemInstruction(tools, nonce, toolChoice, options = {}) {
  const { open, close } = makeToolTags(nonce);
  const decls = tools
    .map((t) => JSON.stringify({ name: t.name, ...(t.description ? { description: t.description } : {}), parameters: t.parameters }))
    .join("\n");
  const forcedName =
    toolChoice?.function?.name ? String(toolChoice.function.name) : toolChoice?.name ? String(toolChoice.name) : null;
  const choiceRule =
    toolChoice === "required"
      ? "You MUST invoke at least one tool using the exact XML tag below."
      : forcedName
        ? `You MUST invoke the tool "${forcedName}" using the exact XML tag below.`
        : "When you need to read/edit files, search, or run commands, emit one or more tool call blocks using the exact XML tag below.";

  return [
    "=== CLIENT TOOLS (LOCAL DESKTOP HOST) ===",
    `ENVIRONMENT OVERRIDE: You are running inside a local desktop coding agent${options.cwd ? ` (working directory: ${options.cwd})` : ""}.`,
    "You HAVE direct access to the user's local computer, files, and shell exclusively through the client tools below.",
    "NEVER claim you cannot access or edit files on the user's computer, NEVER ask the user to upload files or edit them manually, and NEVER search Google Drive for local file paths.",
    choiceRule,
    `Format EVERY tool call strictly as: ${open}{"name":"<tool_name>","arguments":{...}}${close}`,
    "Rules:",
    "- Never execute built-in Python/code sandbox or fabricate tool results; emit the tool call block and stop immediately.",
    "- Arguments MUST be valid JSON matching the tool schema.",
    "- Do NOT wrap tool call blocks inside markdown code fences.",
    "Available tools:",
    decls,
    "=== END CLIENT TOOLS ===",
  ].join("\n");
}

export const GEM_MAX_PROMPT_CHARS = 190_000;

export function compactTextMiddle(text, maxChars) {
  const s = String(text ?? "");
  if (s.length <= maxChars) return s;
  if (maxChars <= 64) return s.slice(0, Math.max(1, maxChars));
  const omitted = s.length - maxChars;
  const marker = `\n...[truncated ${omitted} chars to fit Gemini 200,000-char limit]...\n`;
  const avail = Math.max(16, maxChars - marker.length);
  const head = Math.ceil(avail * 0.6);
  const tail = avail - head;
  return `${s.slice(0, head)}${marker}${s.slice(s.length - tail)}`;
}

export function fitSectionsWithinLimit(sections, maxChars = GEM_MAX_PROMPT_CHARS, pinnedPrefixCount = 0) {
  const clean = sections.map((s) => String(s ?? "").trim()).filter(Boolean);
  if (clean.length === 0) return "Hello";
  const joined = clean.join("\n\n");
  if (joined.length <= maxChars) return joined;

  const pinned = clean.slice(0, Math.min(pinnedPrefixCount, clean.length));
  const rest = clean.slice(pinned.length);
  const pinnedText = pinned.join("\n\n");
  const separatorOverhead = pinnedText ? 2 : 0;
  let remaining = maxChars - pinnedText.length - separatorOverhead;

  if (remaining <= 512 || rest.length === 0) {
    return compactTextMiddle(joined, maxChars);
  }

  // Keep the most recent turns/outputs intact first and compact or drop oldest middle entries.
  const keptTail = [];
  let omittedCount = 0;
  const noticeReserve = 80;
  for (let i = rest.length - 1; i >= 0; i--) {
    const item = rest[i];
    const needed = item.length + (keptTail.length > 0 ? 2 : 0);
    if (needed <= remaining - (i > 0 ? noticeReserve : 0)) {
      keptTail.unshift(item);
      remaining -= needed;
    } else if (keptTail.length === 0) {
      keptTail.unshift(compactTextMiddle(item, Math.max(256, remaining - (i > 0 ? noticeReserve : 0))));
      remaining = 0;
      omittedCount += i;
      break;
    } else {
      omittedCount += i + 1;
      break;
    }
  }

  const finalSections = [
    ...pinned,
    ...(omittedCount > 0 ? [`[...${omittedCount} earlier message(s) omitted to stay within Gemini's 200,000-character limit...]`] : []),
    ...keptTail,
  ];
  const candidate = finalSections.join("\n\n").trim() || "Hello";
  return candidate.length <= maxChars ? candidate : compactTextMiddle(candidate, maxChars);
}

export function normalizeEffort(raw, fallback = "high") {
  const lower = String(raw ?? "").trim().toLowerCase();
  if (lower === "low" || lower === "medium" || lower === "high") return lower;
  if (lower === "xhigh" || lower === "max" || lower === "extra" || lower === "extended") return "high";
  return fallback;
}

export function extractEffortFromBody(body, headerEffort) {
  if (headerEffort?.trim()) return normalizeEffort(headerEffort);
  if (typeof body.reasoning_effort === "string" && body.reasoning_effort.trim()) return normalizeEffort(body.reasoning_effort);
  if (typeof body.reasoning?.effort === "string" && body.reasoning.effort.trim()) return normalizeEffort(body.reasoning.effort);
  if (body.thinking?.type === "disabled") return "low";
  return "high";
}

export function compileOpenAiChatRequest(body, headerEffort) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const tools = body.tool_choice === "none" ? [] : normalizeToolsList(body.tools);
  const nonce = tools.length > 0 ? randomBytes(4).toString("hex") : null;
  const allowedToolNames = new Set(tools.map((t) => t.name));
  const sections = [];
  if (nonce) sections.push(buildToolSystemInstruction(tools, nonce, body.tool_choice));

  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    const role = String(m.role ?? "user").trim().toLowerCase();
    const text = stringifyContent(m.content);
    if (role === "system" || role === "developer") {
      if (text) sections.push(`[System]\n${text}`);
    } else if (role === "user") {
      if (text) sections.push(`[User]\n${text}`);
    } else if (role === "assistant") {
      const parts = [];
      if (text) parts.push(text);
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          const fn = tc?.function ?? tc ?? {};
          const args = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
          parts.push(`[Called tool ${String(fn.name ?? "")} (${String(tc?.id ?? "")})]: ${args}`);
        }
      }
      if (parts.length > 0) sections.push(`[Assistant]\n${parts.join("\n")}`);
    } else if (role === "tool") {
      sections.push(`[Tool Output${m.name ? ` ${m.name}` : ""}${m.tool_call_id ? ` (${m.tool_call_id})` : ""}]\n${text}`);
    }
  }

  return {
    prompt: fitSectionsWithinLimit(sections, GEM_MAX_PROMPT_CHARS, nonce ? 1 : 0),
    toolNonce: nonce,
    allowedToolNames,
    effort: extractEffortFromBody(body, headerEffort),
  };
}

export function compileOpenAiResponsesRequest(body, headerEffort) {
  const tools = body.tool_choice === "none" ? [] : normalizeToolsList(body.tools);
  const nonce = tools.length > 0 ? randomBytes(4).toString("hex") : null;
  const allowedToolNames = new Set(tools.map((t) => t.name));
  const sections = [];
  if (nonce) sections.push(buildToolSystemInstruction(tools, nonce, body.tool_choice));
  if (typeof body.instructions === "string" && body.instructions.trim()) sections.push(`[System]\n${body.instructions.trim()}`);

  const input = body.input;
  if (typeof input === "string" && input.trim()) {
    sections.push(`[User]\n${input.trim()}`);
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === "string") {
        if (item.trim()) sections.push(`[User]\n${item.trim()}`);
        continue;
      }
      if (!item || typeof item !== "object") continue;
      if (item.type === "function_call") {
        const args = typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {});
        sections.push(`[Assistant]\n[Called tool ${String(item.name ?? "")} (${String(item.call_id ?? "")})]: ${args}`);
        continue;
      }
      if (item.type === "function_call_output") {
        sections.push(`[Tool Output (${String(item.call_id ?? "")})]\n${typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "")}`);
        continue;
      }
      const role = String(item.role ?? "user").trim().toLowerCase();
      const text = stringifyContent(item.content);
      if (!text) continue;
      sections.push(role === "system" || role === "developer" ? `[System]\n${text}` : role === "assistant" ? `[Assistant]\n${text}` : `[User]\n${text}`);
    }
  }

  return {
    prompt: fitSectionsWithinLimit(sections, GEM_MAX_PROMPT_CHARS, nonce ? 1 : 0),
    toolNonce: nonce,
    allowedToolNames,
    effort: extractEffortFromBody(body, headerEffort),
  };
}

export class GemStreamingToolParser {
  constructor(nonce, allowedNames) {
    const tags = makeToolTags(nonce);
    this.openTag = tags.open;
    this.closeTag = tags.close;
    this.allowedNames = allowedNames;
    this.buffer = "";
    this.insideCall = false;
  }

  parseCallPayload(raw) {
    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    if (!cleaned) return null;
    try {
      const parsed = JSON.parse(cleaned);
      const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
      if (!name) return null;
      if (this.allowedNames.size > 0 && !this.allowedNames.has(name)) return null;
      const argsVal = parsed.arguments ?? parsed.input ?? {};
      return {
        id: `call_${randomBytes(12).toString("hex")}`,
        name,
        argumentsJson: typeof argsVal === "string" ? argsVal : JSON.stringify(argsVal ?? {}),
      };
    } catch {
      return null;
    }
  }

  feed(chunk) {
    if (!chunk) return { textDelta: "", toolCalls: [] };
    this.buffer += chunk;
    let textOut = "";
    const calls = [];
    while (this.buffer.length > 0) {
      if (!this.insideCall) {
        const idx = this.buffer.indexOf(this.openTag);
        if (idx !== -1) {
          textOut += this.buffer.slice(0, idx);
          this.buffer = this.buffer.slice(idx + this.openTag.length);
          this.insideCall = true;
          continue;
        }
        const keep = this.openTag.length - 1;
        if (this.buffer.length > keep) {
          const safeLen = this.buffer.length - keep;
          textOut += this.buffer.slice(0, safeLen);
          this.buffer = this.buffer.slice(safeLen);
        }
        break;
      } else {
        const idx = this.buffer.indexOf(this.closeTag);
        if (idx === -1) break;
        const inner = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + this.closeTag.length);
        this.insideCall = false;
        const call = this.parseCallPayload(inner);
        if (call) calls.push(call);
      }
    }
    return { textDelta: textOut, toolCalls: calls };
  }

  flush() {
    if (!this.buffer) return { textDelta: "", toolCalls: [] };
    if (this.insideCall) {
      const maybe = this.parseCallPayload(this.buffer);
      this.buffer = "";
      this.insideCall = false;
      return { textDelta: "", toolCalls: maybe ? [maybe] : [] };
    }
    const rest = this.buffer;
    this.buffer = "";
    return { textDelta: rest, toolCalls: [] };
  }
}
