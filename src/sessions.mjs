// Zero-dependency local session persistence, branching, and export for Gem CLI (MIT)
// Copyright (c) 2026 Olmo Pallaroni

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function sessionsRootDir(gemHome = process.env.GEM_HOME?.trim() || join(homedir(), ".gem")) {
  return join(gemHome, "sessions");
}

export function generateSessionId() {
  const ts = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  return `${ts}-${randomBytes(3).toString("hex")}`;
}

export function createSessionRecord({ id = generateSessionId(), name = "", cwd = process.cwd(), model = "", effort = "high", mode = "ask", accountEmail = "", history = [] } = {}) {
  const now = new Date().toISOString();
  return {
    version: 1,
    id,
    name: String(name || "").trim(),
    cwd,
    model,
    effort,
    mode,
    accountEmail,
    createdAt: now,
    updatedAt: now,
    history: Array.isArray(history) ? history.map((m) => ({ role: m.role, text: String(m.text || "") })) : [],
  };
}

export function sessionFilePath(gemHome, sessionId) {
  const safeId = String(sessionId || "").replace(/[^A-Za-z0-9._-]/g, "");
  if (!safeId) throw new Error("Invalid session id.");
  return join(sessionsRootDir(gemHome), `${safeId}.json`);
}

export function saveSessionRecord(gemHome, record) {
  if (!record?.id) return null;
  const dir = sessionsRootDir(gemHome);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = sessionFilePath(gemHome, record.id);
  const payload = {
    version: 1,
    id: record.id,
    name: String(record.name || "").trim(),
    cwd: record.cwd || process.cwd(),
    model: record.model || "",
    effort: record.effort || "high",
    mode: record.mode || "ask",
    accountEmail: record.accountEmail || "",
    createdAt: record.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    history: Array.isArray(record.history)
      ? record.history.map((m) => ({ role: m.role, text: String(m.text || "") }))
      : [],
  };
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, filePath);
  return filePath;
}

export function loadSessionRecord(gemHome, sessionId) {
  const filePath = sessionFilePath(gemHome, sessionId);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || !parsed.id) return null;
    return {
      ...parsed,
      history: Array.isArray(parsed.history) ? parsed.history : [],
      filePath,
    };
  } catch {
    return null;
  }
}

export function listSessionRecords(gemHome, { cwd = "", limit = 50 } = {}) {
  const dir = sessionsRootDir(gemHome);
  if (!existsSync(dir)) return [];
  let files = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const items = [];
  for (const file of files) {
    const full = join(dir, file);
    try {
      const parsed = JSON.parse(readFileSync(full, "utf8"));
      if (!parsed?.id) continue;
      const history = Array.isArray(parsed.history) ? parsed.history : [];
      if (history.length === 0) continue;
      const firstUser = history.find((m) => m.role === "user")?.text || "";
      const preview = firstUser.replace(/\s+/g, " ").trim().slice(0, 72);
      items.push({
        id: parsed.id,
        name: String(parsed.name || "").trim(),
        cwd: parsed.cwd || "",
        model: parsed.model || "",
        effort: parsed.effort || "high",
        mode: parsed.mode || "ask",
        accountEmail: parsed.accountEmail || "",
        createdAt: parsed.createdAt || "",
        updatedAt: parsed.updatedAt || parsed.createdAt || "",
        turns: Math.ceil(history.length / 2),
        messageCount: history.length,
        preview: preview || "(empty)",
        sameCwd: Boolean(cwd && parsed.cwd === cwd),
        filePath: full,
      });
    } catch {
      // Skip corrupt session files.
    }
  }
  items.sort((a, b) => {
    const ta = Date.parse(a.updatedAt || "") || 0;
    const tb = Date.parse(b.updatedAt || "") || 0;
    return tb - ta;
  });
  return items.slice(0, limit);
}

/**
 * Forks a session up to (and excluding) the chosen 0-based user message index in `history`,
 * returning the new record plus the selected user message's text so the user can edit & resend it.
 */
export function forkSessionAtHistoryIndex(record, userHistoryIndex) {
  const history = Array.isArray(record.history) ? record.history : [];
  const clamped = Math.max(0, Math.min(userHistoryIndex, history.length));
  const keptHistory = history.slice(0, clamped);
  const selectedText = history[clamped]?.role === "user" ? String(history[clamped].text || "") : "";
  const baseName = record.name ? `${record.name} (fork)` : "";
  const forked = createSessionRecord({
    name: baseName,
    cwd: record.cwd,
    model: record.model,
    effort: record.effort,
    mode: record.mode,
    accountEmail: record.accountEmail,
    history: keptHistory,
  });
  return { record: forked, selectedText };
}

export function cloneSessionRecord(record) {
  const baseName = record.name ? `${record.name} (clone)` : "";
  return createSessionRecord({
    name: baseName,
    cwd: record.cwd,
    model: record.model,
    effort: record.effort,
    mode: record.mode,
    accountEmail: record.accountEmail,
    history: record.history || [],
  });
}

export function exportSessionMarkdown(record) {
  const title = record.name || `Gem Session ${record.id}`;
  const lines = [
    `# ${title}`,
    "",
    `- **Session ID:** \`${record.id}\``,
    `- **Directory:** \`${record.cwd || ""}\``,
    `- **Model:** \`${record.model || ""}\` (${record.effort || "high"})`,
    `- **Updated:** ${record.updatedAt || new Date().toISOString()}`,
    "",
    "---",
    "",
  ];
  for (const msg of record.history || []) {
    lines.push(msg.role === "user" ? "## User" : "## Assistant");
    lines.push("");
    lines.push(String(msg.text || "").trim());
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
