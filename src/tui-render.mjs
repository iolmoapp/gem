// Gem TUI — Pi-inspired terminal layout, theme, markdown, and autocomplete renderer (MIT)
// Copyright (c) 2026 Olmo Pallaroni

import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

// ---------------------------------------------------------------------------
// ANSI color / theme utilities (zero external dependencies)
// ---------------------------------------------------------------------------

const NO_COLOR = Boolean(process.env.NO_COLOR);
const COLOR_TERM = String(process.env.COLORTERM || "").toLowerCase();
const TERM_PROGRAM = String(process.env.TERM_PROGRAM || "");
const IS_TRUECOLOR =
  !NO_COLOR && (COLOR_TERM.includes("truecolor") || COLOR_TERM.includes("24bit") || TERM_PROGRAM === "iTerm.app" || TERM_PROGRAM === "WezTerm" || TERM_PROGRAM === "ghostty" || TERM_PROGRAM === "vscode" || Boolean(process.env.WT_SESSION));

export const RESET = "\x1b[0m";

export function fgRgb(r, g, b) {
  if (NO_COLOR) return "";
  if (IS_TRUECOLOR) return `\x1b[38;2;${r};${g};${b}m`;
  // Map RGB to closest xterm-256 cube color (16..231).
  const ri = Math.round((r / 255) * 5);
  const gi = Math.round((g / 255) * 5);
  const bi = Math.round((b / 255) * 5);
  return `\x1b[38;5;${16 + 36 * ri + 6 * gi + bi}m`;
}

export function bgRgb(r, g, b) {
  if (NO_COLOR) return "";
  if (IS_TRUECOLOR) return `\x1b[48;2;${r};${g};${b}m`;
  const ri = Math.round((r / 255) * 5);
  const gi = Math.round((g / 255) * 5);
  const bi = Math.round((b / 255) * 5);
  return `\x1b[48;5;${16 + 36 * ri + 6 * gi + bi}m`;
}

export const T = {
  reset: NO_COLOR ? "" : "\x1b[0m",
  bold: NO_COLOR ? "" : "\x1b[1m",
  dim: NO_COLOR ? "" : "\x1b[2m",
  italic: NO_COLOR ? "" : "\x1b[3m",
  underline: NO_COLOR ? "" : "\x1b[4m",

  // Gemini-rebranded palette (cool sapphire / indigo / violet / sky)
  cyan: fgRgb(56, 189, 248),
  blue: fgRgb(96, 165, 250),
  indigo: fgRgb(129, 140, 248),
  violet: fgRgb(167, 139, 250),
  text: fgRgb(244, 244, 245),
  subtle: fgRgb(161, 161, 170),
  muted: fgRgb(113, 113, 122),
  border: fgRgb(63, 63, 70),

  // Semantic accents
  green: fgRgb(74, 222, 128),
  yellow: fgRgb(251, 191, 36),
  red: fgRgb(248, 113, 113),

  // Subtle dark backgrounds (Pi-style blocks)
  userBg: bgRgb(29, 35, 48),
  toolBg: bgRgb(24, 27, 34),
  codeBg: bgRgb(21, 24, 33),
  selBg: bgRgb(39, 46, 66),
  thoughtFg: fgRgb(138, 146, 165),
};

export function effortBorderColor(effort, isShell = false) {
  if (isShell) return T.yellow;
  switch (effort) {
    case "low":
      return T.cyan;
    case "medium":
      return T.blue;
    case "high":
    default:
      return T.violet;
  }
}

export function paint(code, text) {
  if (!code || NO_COLOR) return String(text);
  return `${code}${text}${T.reset}`;
}

// ---------------------------------------------------------------------------
// ANSI-aware width, truncation, padding, and wrapping
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

export function stripAnsi(str) {
  return String(str || "").replace(ANSI_RE, "");
}

function isWideCodePoint(cp) {
  return (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  );
}

function isCombiningCodePoint(cp) {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0x200d
  );
}

export function charCellWidth(ch) {
  const cp = ch.codePointAt(0);
  if (cp === undefined || cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (isCombiningCodePoint(cp)) return 0;
  return isWideCodePoint(cp) ? 2 : 1;
}

export function visibleWidth(str) {
  const plain = stripAnsi(str);
  let w = 0;
  for (const ch of plain) {
    w += charCellWidth(ch);
  }
  return w;
}

export function truncateVisible(str, maxWidth, ellipsis = "…") {
  if (maxWidth <= 0) return "";
  if (visibleWidth(str) <= maxWidth) return str;
  const ellW = visibleWidth(ellipsis);
  const target = Math.max(0, maxWidth - ellW);
  let out = "";
  let w = 0;
  let i = 0;
  const src = String(str);
  while (i < src.length) {
    if (src[i] === "\x1b") {
      ANSI_RE.lastIndex = i;
      const m = ANSI_RE.exec(src);
      if (m && m.index === i) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    const cp = src.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const cw = charCellWidth(ch);
    if (w + cw > target) break;
    out += ch;
    w += cw;
    i += ch.length;
  }
  return `${out}${T.reset}${ellipsis}`;
}

export function padRightVisible(str, width) {
  const vw = visibleWidth(str);
  if (vw >= width) return truncateVisible(str, width, "");
  return str + " ".repeat(width - vw);
}

export function joinLeftRight(left, right, width) {
  const rw = visibleWidth(right);
  const lw = visibleWidth(left);
  if (lw + 1 + rw <= width) {
    return `${left}${" ".repeat(width - lw - rw)}${right}`;
  }
  const availLeft = Math.max(4, width - rw - 1);
  const truncLeft = truncateVisible(left, availLeft);
  const gap = Math.max(1, width - visibleWidth(truncLeft) - rw);
  return `${truncLeft}${" ".repeat(gap)}${right}`;
}

export function fillBgLine(content, bgCode, width) {
  if (NO_COLOR || !bgCode) return truncateVisible(content, width, "");
  const clipped = truncateVisible(content, width, "");
  const vw = visibleWidth(clipped);
  const pad = Math.max(0, width - vw);
  // Re-apply bg after any inline resets so the background bar stays continuous.
  const stabilized = clipped.replace(/\x1b\[0m/g, `\x1b[0m${bgCode}`);
  return `${bgCode}${stabilized}${" ".repeat(pad)}${T.reset}`;
}

// ---------------------------------------------------------------------------
// Gem Antigravity-style pixel-art Gemini 4-point star logo & Welcome Header
// ---------------------------------------------------------------------------

export function supportsPixelLogo() {
  return TERM_PROGRAM !== "Apple_Terminal" && !NO_COLOR;
}

// 12x10 pixel grid (5 terminal rows via half-blocks) matching Antigravity's vibrant rainbow
// pixel-art style mapped onto the Gemini 4-point star silhouette.
const GEM_PIXEL_PALETTE = {
  O: [255, 146, 0],   // vivid Google orange peak
  R: [255, 86, 94],   // coral-red top-right
  C: [255, 118, 92],  // warm coral bridge
  Y: [226, 182, 90],  // golden amber
  L: [164, 214, 96],  // lime-chartreuse
  G: [110, 206, 108], // emerald green
  M: [94, 214, 146],  // mint green
  T: [92, 192, 182],  // aqua teal
  P: [216, 106, 116], // rose-coral
  V: [158, 104, 224], // vibrant violet
  I: [118, 122, 238], // indigo
  B: [98, 146, 255],  // Google royal blue
  S: [96, 182, 255],  // bright sky blue
  W: [134, 152, 228], // luminous center core
};

const GEM_STAR_GRID = [
  ".....OR.....",
  ".....OC.....",
  "....YOCR....",
  "...LGCPVM...",
  "MGLGTWVIBBSB",
  "SMGTBWWBIBBS",
  "...TSBBIB...",
  "....SBBB....",
  ".....SB.....",
  ".....SB.....",
];

function renderHalfBlockPixelGrid(grid, palette) {
  const out = [];
  for (let r = 0; r < grid.length; r += 2) {
    const topRow = grid[r] || "";
    const botRow = grid[r + 1] || "";
    const cols = Math.max(topRow.length, botRow.length);
    let line = "";
    for (let c = 0; c < cols; c++) {
      const topRgb = palette[topRow[c]];
      const botRgb = palette[botRow[c]];
      if (!topRgb && !botRgb) {
        line += " ";
      } else if (topRgb && !botRgb) {
        line += `${fgRgb(topRgb[0], topRgb[1], topRgb[2])}▀${T.reset}`;
      } else if (!topRgb && botRgb) {
        line += `${fgRgb(botRgb[0], botRgb[1], botRgb[2])}▄${T.reset}`;
      } else {
        line += `${fgRgb(topRgb[0], topRgb[1], topRgb[2])}${bgRgb(botRgb[0], botRgb[1], botRgb[2])}▀${T.reset}`;
      }
    }
    out.push(line);
  }
  return out;
}

/**
 * 12-cell × 5-line Antigravity-style rainbow pixel-art Gemini 4-point star emblem,
 * with clean wordmark fallback on Apple Terminal / NO_COLOR.
 */
export function gemLogoLines() {
  if (!supportsPixelLogo()) {
    return [`${T.bold}${T.cyan}✦${T.blue} g${T.violet}e${T.indigo}m${T.reset}`];
  }
  return renderHalfBlockPixelGrid(GEM_STAR_GRID, GEM_PIXEL_PALETTE);
}

export function formatCwdShort(cwd) {
  const home = homedir();
  if (!home) return cwd;
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const rel = relative(resolvedHome, resolvedCwd);
  if (rel === "") return "~";
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
    return `~${sep}${rel}`;
  }
  return cwd;
}

export function renderWelcomeHeader({
  version,
  model,
  effort,
  mode,
  account,
  modelsCount,
  mcpCount = 0,
  skillsCount = 0,
  cwd,
  gitBranch,
  width,
}) {
  const w = Math.max(44, width);
  const logoLines = gemLogoLines();
  const titleLine =
    `${T.bold}${T.text}gem${T.reset} ${T.muted}v${version}${T.reset}` +
    `  ${T.border}·${T.reset}  ${T.text}${model}${T.reset} ${effortBorderColor(effort)}(${effort})${T.reset}`;
  const extras = [
    `${modelsCount} model${modelsCount === 1 ? "" : "s"}`,
    `mode:${mode}`,
    ...(mcpCount > 0 ? [`${mcpCount} MCP${mcpCount === 1 ? "" : "s"}`] : []),
    ...(skillsCount > 0 ? [`${skillsCount} skill${skillsCount === 1 ? "" : "s"}`] : []),
  ].join(" · ");
  const accountLine =
    `${T.subtle}${account.label}${T.reset} ${T.muted}(${account.email})${T.reset}` +
    `  ${T.border}·${T.reset}  ${T.muted}${extras}${T.reset}`;
  const cwdLine = `${T.muted}${formatCwdShort(cwd)}${gitBranch ? ` (${gitBranch})` : ""}${T.reset}`;
  const hintsLine = [
    `${T.subtle}/${T.muted} commands`,
    `${T.subtle}@${T.muted} files`,
    `${T.subtle}!${T.muted} shell`,
    `${T.subtle}shift+tab${T.muted} thinking`,
    `${T.subtle}ctrl+l${T.muted} model`,
  ].join(` ${T.border}·${T.reset} `);

  const lines = [""];
  if (logoLines.length >= 5) {
    const rightRows = ["", titleLine, accountLine, cwdLine, hintsLine];
    for (let i = 0; i < logoLines.length; i++) {
      const right = rightRows[i] || "";
      lines.push(truncateVisible(right ? ` ${logoLines[i]}   ${right}` : ` ${logoLines[i]}`, w));
    }
  } else {
    lines.push(truncateVisible(` ${logoLines[0]}   ${titleLine}`, w));
    lines.push(truncateVisible(`         ${accountLine}`, w));
    lines.push(truncateVisible(`         ${cwdLine}`, w));
    lines.push(truncateVisible(`         ${hintsLine}`, w));
  }
  lines.push("");
  return lines;
}

// ---------------------------------------------------------------------------
// Slash commands & live autocomplete engine
// ---------------------------------------------------------------------------

export const SLASH_COMMANDS = [
  { name: "model", aliases: ["m"], args: "[name]", description: "Select Gemini model (Ctrl+L)", opensPicker: "model" },
  { name: "thinking", aliases: ["effort", "e"], args: "[low|medium|high]", description: "Set thinking effort (Shift+Tab)", opensPicker: "thinking" },
  { name: "mode", aliases: [], args: "[ask|auto|chat]", description: "Set tool permission mode", opensPicker: "mode" },
  { name: "mcp", aliases: [], args: "[tools|enable|disable|reconnect]", description: "Manage MCP servers & inspect tools", opensPicker: "mcp" },
  { name: "skills", aliases: ["skill"], args: "[reload|enable|disable]", description: "Browse, toggle, or invoke skills (/skill:<name>)", opensPicker: "skills" },
  { name: "settings", aliases: [], args: "", description: "Interactive CLI preferences menu", opensPicker: "settings" },
  { name: "compact", aliases: [], args: "[instructions]", description: "Summarize conversation to free context window" },
  { name: "resume", aliases: [], args: "[id]", description: "Resume a previous saved session", opensPicker: "resume" },
  { name: "fork", aliases: [], args: "", description: "Fork conversation from an earlier user message", opensPicker: "fork" },
  { name: "clone", aliases: [], args: "", description: "Duplicate current session into a new session" },
  { name: "name", aliases: [], args: "[title]", description: "Set or show current session name" },
  { name: "session", aliases: [], args: "", description: "Show session info, MCPs, skills & context stats" },
  { name: "export", aliases: [], args: "[path]", description: "Export session to Markdown (.md) or JSON (.json)" },
  { name: "reload", aliases: [], args: "", description: "Reload MCP servers, skills, config & accounts" },
  { name: "account", aliases: ["accounts"], args: "[name|email]", description: "Switch connected Google account", opensPicker: "account" },
  { name: "login", aliases: [], args: "[browser]", description: "Sign in to Gemini from browser profile" },
  { name: "logout", aliases: [], args: "", description: "Clear saved local ~/.gem credentials" },
  { name: "usage", aliases: ["quota"], args: "", description: "Show live 5h & weekly Gemini quota limits" },
  { name: "new", aliases: ["clear"], args: "", description: "Start a new conversation (clear history)" },
  { name: "copy", aliases: [], args: "", description: "Copy last assistant response (Ctrl+X)" },
  { name: "thoughts", aliases: [], args: "[on|off]", description: "Toggle thinking blocks visibility (Ctrl+T)" },
  { name: "status", aliases: [], args: "", description: "Show session, account, model & context budget" },
  { name: "hotkeys", aliases: ["keys"], args: "", description: "Show keyboard shortcuts" },
  { name: "update", aliases: [], args: "", description: "Update gem CLI from GitHub" },
  { name: "help", aliases: ["h"], args: "", description: "Show commands & usage help" },
  { name: "exit", aliases: ["quit", "q"], args: "", description: "Quit gem" },
];

export function filterSlashCommands(query, skills = []) {
  const q = String(query || "").trim().toLowerCase().replace(/^\/+/, "");
  const dynamicSkills = (skills || [])
    .filter((s) => s.enabled !== false)
    .map((s) => ({
      name: `skill:${s.name}`,
      aliases: [],
      args: "[args]",
      description: s.description ? `Skill: ${s.description}` : `Invoke skill ${s.name}`,
      isSkill: true,
      skillName: s.name,
    }));

  if (!q) {
    return SLASH_COMMANDS.slice();
  }

  const pool = [...SLASH_COMMANDS, ...dynamicSkills];
  const scored = [];
  for (const cmd of pool) {
    const names = [cmd.name, ...(cmd.aliases || [])];
    if (cmd.skillName) names.push(cmd.skillName);
    let score = -1;
    for (const n of names) {
      const nl = n.toLowerCase();
      if (nl === q) score = Math.max(score, 100);
      else if (nl.startsWith(q)) score = Math.max(score, 80 - Math.min(30, nl.length - q.length));
      else if (nl.includes(q)) score = Math.max(score, 50);
    }
    if (score < 0 && cmd.description.toLowerCase().includes(q)) {
      score = 25;
    }
    // Slight preference for built-ins when query doesn't explicitly start with "skill:".
    if (score >= 0 && cmd.isSkill && !q.startsWith("skill:")) {
      score -= 10;
    }
    if (score >= 0) scored.push({ cmd, score });
  }
  scored.sort((a, b) => b.score - a.score || a.cmd.name.localeCompare(b.cmd.name));
  return scored.map((s) => s.cmd);
}

// ---------------------------------------------------------------------------
// Fast @file fuzzy search for autocomplete
// ---------------------------------------------------------------------------

const IGNORE_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  ".nuxt",
  "dist",
  "build",
  "coverage",
  ".cache",
  ".turbo",
  ".venv",
  "__pycache__",
  "target",
]);

let fileIndexCache = { cwd: "", at: 0, entries: [] };

function buildWorkspaceFileIndex(cwd, maxEntries = 1500, maxDepth = 4) {
  const now = Date.now();
  if (fileIndexCache.cwd === cwd && now - fileIndexCache.at < 5000) {
    return fileIndexCache.entries;
  }
  const entries = [];
  const walk = (dir, relPrefix, depth) => {
    if (entries.length >= maxEntries || depth > maxDepth) return;
    let items;
    try {
      items = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const item of items) {
      if (entries.length >= maxEntries) break;
      if (item.name === ".DS_Store" || IGNORE_DIRS.has(item.name)) continue;
      if (depth === 0 && item.name.startsWith(".") && item.name !== ".env.example") continue;
      const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        entries.push({ path: `${rel}/`, isDir: true, name: item.name });
        walk(join(dir, item.name), rel, depth + 1);
      } else {
        entries.push({ path: rel, isDir: false, name: item.name });
      }
    }
  };
  walk(cwd, "", 0);
  fileIndexCache = { cwd, at: now, entries };
  return entries;
}

function fuzzyScore(candidate, query) {
  if (!query) return 1;
  const c = candidate.toLowerCase();
  const q = query.toLowerCase();
  if (c === q) return 200;
  if (c.startsWith(q)) return 140 - Math.min(40, c.length - q.length);
  const idx = c.indexOf(q);
  if (idx >= 0) return 90 - Math.min(40, idx);
  let qi = 0;
  let gaps = 0;
  for (let i = 0; i < c.length && qi < q.length; i++) {
    if (c[i] === q[qi]) qi++;
    else if (qi > 0) gaps++;
  }
  if (qi < q.length) return -1;
  return Math.max(10, 60 - gaps);
}

export function searchWorkspaceFiles(cwd, query, limit = 8) {
  const entries = buildWorkspaceFileIndex(cwd);
  const q = String(query || "").trim();
  if (!q) return entries.slice(0, limit);
  const scored = [];
  for (const e of entries) {
    const baseScore = fuzzyScore(e.name, q);
    const pathScore = fuzzyScore(e.path, q);
    const best = Math.max(baseScore + 15, pathScore);
    if (best > 0) scored.push({ entry: e, score: best });
  }
  scored.sort((a, b) => b.score - a.score || a.entry.path.length - b.entry.path.length);
  return scored.slice(0, limit).map((s) => s.entry);
}

/**
 * Computes live autocomplete candidates for the current editor text & cursor:
 * - Slash commands (`/`, `/mo`, etc.)
 * - Slash command argument suggestions (`/model `, `/thinking `, `/mode `, `/account `)
 * - `@file` workspace path suggestions
 */
export function computeAutocomplete(text, cursor, ctx) {
  const before = text.slice(0, cursor);
  // 1. Slash commands (only on single-line input starting with '/')
  if (!text.includes("\n") && text.startsWith("/")) {
    const firstSpace = before.indexOf(" ");
    if (firstSpace === -1) {
      const matches = filterSlashCommands(before.slice(1), ctx.skills || []);
      if (matches.length === 0) return null;
      return {
        kind: "slash",
        replaceStart: 0,
        replaceEnd: cursor,
        items: matches.slice(0, 8).map((cmd) => ({
          id: cmd.name,
          label: `/${cmd.name}${cmd.args ? ` ${cmd.args}` : ""}`,
          detail: cmd.description,
          insertText: cmd.args && !cmd.opensPicker ? `/${cmd.name} ` : `/${cmd.name}`,
          executeImmediately: !cmd.args || Boolean(cmd.opensPicker),
          cmdName: cmd.name,
        })),
      };
    }

    // Argument autocomplete for slash commands
    const cmdName = before.slice(1, firstSpace).toLowerCase();
    const argRaw = before.slice(firstSpace + 1);
    const argQuery = argRaw.trimStart().toLowerCase();
    let rawItems = [];
    if (cmdName === "model" || cmdName === "m") {
      rawItems = (ctx.models || []).map((m) => ({
        id: m.id,
        label: m.id,
        detail: `${m.title}${m.id === ctx.currentModel ? " (active)" : ""}`,
        insertText: `/${cmdName} ${m.id}`,
      }));
    } else if (cmdName === "thinking" || cmdName === "effort" || cmdName === "e") {
      rawItems = [
        { id: "low", label: "low", detail: "Fast responses with lighter reasoning" },
        { id: "medium", label: "medium", detail: "Balanced reasoning depth" },
        { id: "high", label: "high", detail: "Deep reasoning for complex tasks (default)" },
      ].map((x) => ({
        ...x,
        detail: `${x.detail}${x.id === ctx.currentEffort ? " • active" : ""}`,
        insertText: `/${cmdName} ${x.id}`,
      }));
    } else if (cmdName === "mode") {
      rawItems = [
        { id: "ask", label: "ask", detail: "Approve mutating file/shell tools before running" },
        { id: "auto", label: "auto", detail: "Auto-approve all local coding tools" },
        { id: "chat", label: "chat", detail: "Plain chat without local tools" },
      ].map((x) => ({
        ...x,
        detail: `${x.detail}${x.id === ctx.currentMode ? " • active" : ""}`,
        insertText: `/mode ${x.id}`,
      }));
    } else if (cmdName === "mcp") {
      const mcpServers = ctx.mcpServers || [];
      const parts = argRaw.trimStart().split(/\s+/);
      if (parts.length >= 2 && ["tools", "enable", "disable", "reconnect"].includes(parts[0].toLowerCase())) {
        const sub = parts[0].toLowerCase();
        const serverQ = parts.slice(1).join(" ").toLowerCase();
        rawItems = mcpServers
          .filter((s) => !serverQ || s.name.toLowerCase().includes(serverQ))
          .map((s) => ({
            id: `${sub}:${s.name}`,
            label: `${sub} ${s.name}`,
            detail: `${s.transport.toUpperCase()} · ${s.enabled ? "on" : "off"} · ${s.description || s.target}`,
            insertText: `/mcp ${sub} ${s.name}`,
          }));
      } else {
        rawItems = [
          { id: "list", label: "list", detail: "List configured MCP servers & status", insertText: "/mcp list" },
          { id: "reconnect", label: "reconnect", detail: "Reconnect all enabled MCP servers", insertText: "/mcp reconnect" },
          ...mcpServers.map((s) => ({
            id: `tools:${s.name}`,
            label: `tools ${s.name}`,
            detail: `List tools on ${s.name} (${s.enabled ? "on" : "off"})`,
            insertText: `/mcp tools ${s.name}`,
          })),
        ];
      }
    } else if (cmdName === "skills" || cmdName === "skill") {
      const skillsList = ctx.skills || [];
      rawItems = [
        { id: "reload", label: "reload", detail: "Rescan skills directories", insertText: "/skills reload" },
        ...skillsList.map((s) => ({
          id: s.name,
          label: s.name,
          detail: `${s.enabled ? "on" : "off"} · ${s.description || s.relPath}`,
          insertText: `/skill:${s.name} `,
          executeImmediately: false,
        })),
      ];
    } else if (cmdName === "account" || cmdName === "accounts") {
      rawItems = (ctx.accounts || []).map((a) => ({
        id: a.id,
        label: a.label,
        detail: `${a.email} [${a.source}]${a.id === ctx.currentAccountId ? " • active" : ""}`,
        insertText: `/account ${a.label}`,
      }));
    } else if (cmdName === "thoughts") {
      rawItems = [
        { id: "on", label: "on", detail: "Show thinking blocks", insertText: "/thoughts on" },
        { id: "off", label: "off", detail: "Hide thinking blocks", insertText: "/thoughts off" },
      ];
    }

    if (rawItems.length > 0) {
      const filtered = argQuery
        ? rawItems.filter(
            (i) =>
              i.label.toLowerCase().includes(argQuery) ||
              i.detail.toLowerCase().includes(argQuery),
          )
        : rawItems;
      if (filtered.length > 0) {
        return {
          kind: "slash-arg",
          replaceStart: 0,
          replaceEnd: cursor,
          items: filtered.slice(0, 8).map((i) => ({
            executeImmediately: true,
            ...i,
          })),
        };
      }
    }
    return null;
  }

  // 2. `@file` fuzzy path completion (only after start of line or whitespace)
  const atMatch = /(?:^|[\s(])@([^\s@]*)$/.exec(before);
  if (atMatch && ctx.cwd) {
    const query = atMatch[1];
    const replaceStart = before.length - query.length - 1;
    const files = searchWorkspaceFiles(ctx.cwd, query, 8);
    if (files.length === 0) return null;
    return {
      kind: "file",
      replaceStart,
      replaceEnd: cursor,
      items: files.map((f) => ({
        id: f.path,
        label: f.path,
        detail: f.isDir ? "folder" : "file",
        insertText: f.isDir ? `@${f.path}` : `${f.path} `,
        keepOpen: f.isDir,
        executeImmediately: false,
      })),
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Editor text wrapping with exact cursor coordinates
// ---------------------------------------------------------------------------

export function layoutEditorLines(text, cursor, innerWidth) {
  const width = Math.max(10, innerWidth);
  const rawLines = text.split("\n");
  const visualLines = [];
  let offset = 0;
  let cursorRow = 0;
  let cursorCol = 0;
  let cursorPlaced = false;

  for (let li = 0; li < rawLines.length; li++) {
    const raw = rawLines[li];
    const lineStart = offset;
    const lineEnd = lineStart + raw.length;

    if (raw.length === 0) {
      const row = visualLines.length;
      visualLines.push("");
      if (!cursorPlaced && cursor >= lineStart && cursor <= lineEnd) {
        cursorRow = row;
        cursorCol = 0;
        cursorPlaced = true;
      }
    } else {
      let curLine = "";
      let curW = 0;
      let i = 0;
      while (i < raw.length) {
        const absPos = lineStart + i;
        if (!cursorPlaced && cursor === absPos) {
          cursorRow = visualLines.length;
          cursorCol = curW;
          cursorPlaced = true;
        }
        const cp = raw.codePointAt(i);
        const ch = String.fromCodePoint(cp);
        const cw = Math.max(1, charCellWidth(ch));
        if (curW + cw > width && curLine.length > 0) {
          visualLines.push(curLine);
          curLine = ch;
          curW = cw;
        } else {
          curLine += ch;
          curW += cw;
        }
        i += ch.length;
      }
      const endRow = visualLines.length;
      visualLines.push(curLine);
      if (!cursorPlaced && cursor === lineEnd) {
        if (curW >= width) {
          visualLines.push("");
          cursorRow = endRow + 1;
          cursorCol = 0;
        } else {
          cursorRow = endRow;
          cursorCol = curW;
        }
        cursorPlaced = true;
      }
    }
    offset = lineEnd + 1;
  }

  if (visualLines.length === 0) visualLines.push("");
  return { lines: visualLines, cursorRow, cursorCol };
}

// ---------------------------------------------------------------------------
// Pi-style framed editor, dropdown, interactive picker, and 2-line footer
// ---------------------------------------------------------------------------

export function renderFooterLines(state, width) {
  const w = Math.max(30, width);
  const cwdPart = `${T.muted}${formatCwdShort(state.cwd)}${state.gitBranch ? ` (${state.gitBranch})` : ""}${T.reset}`;
  const modeColor =
    state.mode === "auto" ? T.green : state.mode === "chat" ? T.subtle : T.cyan;
  const rightTop =
    `${T.muted}${state.account.label}${T.reset}` +
    ` ${T.border}·${T.reset} ${modeColor}${state.mode}${T.reset}`;

  const approxChars = state.historyChars || 0;
  const ctxPct = Math.min(100, Math.round((approxChars / 190_000) * 100));
  const ctxColor = ctxPct >= 80 ? T.red : ctxPct >= 55 ? T.yellow : T.muted;
  const turns = Math.floor((state.historyCount || 0) / 2);
  const statsParts = [];
  statsParts.push(`${T.muted}${turns} turn${turns === 1 ? "" : "s"}${T.reset}`);
  statsParts.push(`${ctxColor}ctx ${ctxPct}%${T.reset}`);
  if (typeof state.quota5hLeftPct === "number") {
    const qColor =
      state.quota5hLeftPct <= 10 ? T.red : state.quota5hLeftPct <= 30 ? T.yellow : T.muted;
    statsParts.push(`${qColor}5h ${state.quota5hLeftPct}% left${T.reset}`);
  }
  const leftBottom = statsParts.join(` ${T.border}·${T.reset} `);
  const effortColor = effortBorderColor(state.effort, false);
  const rightBottom = `${T.subtle}${state.model}${T.reset} ${T.border}•${T.reset} ${effortColor}${state.effort}${T.reset}`;

  return [
    joinLeftRight(` ${cwdPart}`, `${rightTop} `, w),
    joinLeftRight(` ${leftBottom}`, `${rightBottom} `, w),
  ];
}

export function renderInteractiveBottom(state, width) {
  const w = Math.max(36, width);
  const lines = [];

  // 1. Live working indicator / status toast above editor
  if (state.busy) {
    const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    const spin = frames[state.spinnerTick % frames.length];
    const elapsed = ((Date.now() - state.busyStartedAt) / 1000).toFixed(1);
    const label = state.busyLabel || "Thinking…";
    lines.push(
      truncateVisible(
        ` ${T.violet}${spin}${T.reset} ${T.text}${label}${T.reset} ${T.muted}· ${elapsed}s · esc to interrupt${T.reset}`,
        w,
      ),
    );
  } else if (state.notice) {
    const color =
      state.notice.tone === "error"
        ? T.red
        : state.notice.tone === "warn"
          ? T.yellow
          : state.notice.tone === "ok"
            ? T.green
            : T.subtle;
    lines.push(truncateVisible(` ${color}${state.notice.text}${T.reset}`, w));
  }

  // 2. Active modal picker (Model / Thinking / Mode / Account / Tool Confirmation)
  if (state.picker) {
    const p = state.picker;
    const borderCol = p.tone === "warn" ? T.yellow : effortBorderColor(state.effort, false);
    const titleStr = ` ${p.title} `;
    const barFill = Math.max(2, w - visibleWidth(titleStr) - 2);
    lines.push(`${borderCol}──${T.bold}${titleStr}${T.reset}${borderCol}${"─".repeat(barFill)}${T.reset}`);

    if (p.subtitle) {
      lines.push(truncateVisible(`  ${T.subtle}${p.subtitle}${T.reset}`, w));
    }
    if (p.searchable) {
      const qDisplay = p.filter
        ? `${T.text}${p.filter}${T.reset}`
        : `${T.muted}Type to filter…${T.reset}`;
      lines.push(truncateVisible(`  ${T.cyan}›${T.reset} ${qDisplay}`, w));
    }

    const items = p.filteredItems || p.items || [];
    if (items.length === 0) {
      lines.push(`  ${T.muted}No matching items${T.reset}`);
    } else {
      const maxVisible = 8;
      const start = Math.max(0, Math.min(p.selectedIndex - 3, Math.max(0, items.length - maxVisible)));
      const slice = items.slice(start, start + maxVisible);
      for (let i = 0; i < slice.length; i++) {
        const item = slice[i];
        const absIdx = start + i;
        const selected = absIdx === p.selectedIndex;
        const pointer = selected ? `${T.cyan}▸${T.reset}` : " ";
        const activeMark = item.active ? `${T.green}✓${T.reset} ` : "  ";
        const label = selected ? `${T.bold}${T.text}${item.label}${T.reset}` : `${T.text}${item.label}${T.reset}`;
        const detail = item.detail ? `  ${T.muted}${item.detail}${T.reset}` : "";
        const row = ` ${pointer} ${activeMark}${label}${detail}`;
        lines.push(selected ? fillBgLine(row, T.selBg, w) : truncateVisible(row, w));
      }
      if (items.length > maxVisible) {
        lines.push(`  ${T.muted}(${p.selectedIndex + 1}/${items.length})${T.reset}`);
      }
    }

    lines.push(`${borderCol}${"─".repeat(w)}${T.reset}`);
    lines.push(
      truncateVisible(
        ` ${T.subtle}${p.hint || "↑↓ navigate · enter select · esc cancel"}${T.reset}`,
        w,
      ),
    );
    lines.push(...renderFooterLines(state, w));
    return { lines, cursorRow: -1, cursorCol: 0 };
  }

  // 3. Framed multi-line editor (Pi signature top & bottom colored rules)
  const isShell = state.input.startsWith("!");
  const borderCol = effortBorderColor(state.effort, isShell);
  const topHint = isShell
    ? state.input.startsWith("!!")
      ? " shell (local) "
      : " shell → context "
    : "";
  if (topHint) {
    const rest = Math.max(1, w - topHint.length - 2);
    lines.push(`${borderCol}──${T.bold}${topHint}${T.reset}${borderCol}${"─".repeat(rest)}${T.reset}`);
  } else {
    lines.push(`${borderCol}${"─".repeat(w)}${T.reset}`);
  }

  const promptPrefix = isShell ? `${T.yellow}!${T.reset} ` : `${borderCol}›${T.reset} `;
  const contPrefix = "  ";
  const prefixW = 2;
  const innerW = Math.max(10, w - prefixW - 1);

  const editorStartRow = lines.length;
  let cursorRow = editorStartRow;
  let cursorCol = prefixW;

  if (!state.input) {
    const placeholder = state.busy
      ? `${T.muted}Press Esc to interrupt, or type a follow-up…${T.reset}`
      : `${T.muted}Ask Gem anything…  (/ commands · @ files · ! shell)${T.reset}`;
    lines.push(truncateVisible(`${promptPrefix}${placeholder}`, w));
    cursorRow = editorStartRow;
    cursorCol = prefixW;
  } else {
    const layout = layoutEditorLines(state.input, state.cursor, innerW);
    const maxEditorRows = 8;
    const scrollTop = Math.max(0, layout.cursorRow - maxEditorRows + 1);
    const visibleSlice = layout.lines.slice(scrollTop, scrollTop + maxEditorRows);
    for (let i = 0; i < visibleSlice.length; i++) {
      const pfx = i === 0 && scrollTop === 0 ? promptPrefix : contPrefix;
      lines.push(`${pfx}${T.text}${visibleSlice[i]}${T.reset}`);
    }
    cursorRow = editorStartRow + (layout.cursorRow - scrollTop);
    cursorCol = prefixW + layout.cursorCol;
  }

  lines.push(`${borderCol}${"─".repeat(w)}${T.reset}`);

  // 4. Live Autocomplete Dropdown (right below bottom border, Pi-style!)
  const ac = state.autocomplete;
  if (ac && ac.items.length > 0) {
    const sel = Math.max(0, Math.min(state.autocompleteIndex || 0, ac.items.length - 1));
    const maxLabelLen = Math.min(
      34,
      Math.max(14, ...ac.items.map((it) => visibleWidth(it.label) + 2)),
    );
    for (let i = 0; i < ac.items.length; i++) {
      const item = ac.items[i];
      const isSel = i === sel;
      const pointer = isSel ? `${T.cyan}▸${T.reset}` : " ";
      const labelStyled = isSel
        ? `${T.bold}${T.cyan}${item.label}${T.reset}`
        : `${T.blue}${item.label}${T.reset}`;
      const paddedLabel = padRightVisible(labelStyled, maxLabelLen);
      const detail = `${T.muted}${item.detail}${T.reset}`;
      const row = ` ${pointer} ${paddedLabel} ${detail}`;
      lines.push(isSel ? fillBgLine(row, T.selBg, w) : truncateVisible(row, w));
    }
    const hintText =
      ac.kind === "file"
        ? "↑↓ navigate · tab/enter insert path · esc close"
        : "↑↓ navigate · tab complete · enter run · esc close";
    lines.push(truncateVisible(`   ${T.muted}${hintText}${T.reset}`, w));
  }

  // 5. Pi-style 2-line Footer
  lines.push(...renderFooterLines(state, w));

  return { lines, cursorRow, cursorCol };
}

// ---------------------------------------------------------------------------
// Transcript blocks: User bubble, Thinking block, Tool cards, Markdown
// ---------------------------------------------------------------------------

export function renderUserMessageBlock(text, width) {
  const w = Math.max(30, width);
  const innerW = Math.max(12, w - 4);
  const out = [""];
  const paragraphs = String(text || "").split("\n");
  for (let p = 0; p < paragraphs.length; p++) {
    const wrapped = wrapPlainText(paragraphs[p], innerW);
    for (let i = 0; i < wrapped.length; i++) {
      const marker = p === 0 && i === 0 ? `${T.blue}▎${T.reset} ` : `${T.blue}▎${T.reset} `;
      out.push(fillBgLine(`${marker}${T.bold}${T.text}${wrapped[i]}${T.reset}`, T.userBg, w));
    }
  }
  out.push("");
  return out;
}

export function renderThinkingLines(thoughts, width, expanded = false) {
  if (!thoughts || !thoughts.trim()) return [];
  const w = Math.max(30, width);
  const innerW = Math.max(12, w - 4);
  const rawLines = thoughts.trim().split("\n");
  const wrappedAll = [];
  for (const rl of rawLines) {
    wrappedAll.push(...wrapPlainText(rl, innerW));
  }
  const out = [];
  const maxLines = expanded ? wrappedAll.length : 4;
  const shown = wrappedAll.slice(0, maxLines);
  out.push(`${T.muted}  ╭─ thinking ${expanded ? "(expanded · ctrl+t to hide)" : "(ctrl+t to toggle)"}${T.reset}`);
  for (const line of shown) {
    out.push(`${T.muted}  │ ${T.italic}${T.thoughtFg}${line}${T.reset}`);
  }
  if (wrappedAll.length > maxLines) {
    out.push(`${T.muted}  │ … ${wrappedAll.length - maxLines} more line(s)${T.reset}`);
  }
  out.push(`${T.muted}  ╰─${T.reset}`);
  return out;
}

export function renderToolCard({ name, summary, ok, output, denied, durationMs }, width, expanded = false) {
  const w = Math.max(36, width);
  const icon = denied ? `${T.yellow}⊘${T.reset}` : ok ? `${T.green}✓${T.reset}` : `${T.red}✗${T.reset}`;
  const dur = typeof durationMs === "number" ? ` ${T.muted}(${(durationMs / 1000).toFixed(1)}s)${T.reset}` : "";
  const header = ` ${icon} ${T.bold}${T.cyan}${name}${T.reset} ${T.subtle}${truncateVisible(summary || "", Math.max(10, w - name.length - 16))}${T.reset}${dur}`;
  const out = [fillBgLine(header, T.toolBg, w)];

  const cleanOut = String(output || "").trimEnd();
  if (cleanOut) {
    const outLines = cleanOut.split("\n");
    const limit = expanded ? Math.min(outLines.length, 40) : 4;
    for (let i = 0; i < Math.min(limit, outLines.length); i++) {
      const lineColor = !ok ? T.red : T.muted;
      out.push(fillBgLine(`   ${lineColor}${truncateVisible(outLines[i], w - 4)}${T.reset}`, T.toolBg, w));
    }
    if (outLines.length > limit) {
      out.push(
        fillBgLine(
          `   ${T.muted}… ${outLines.length - limit} more line(s) ${expanded ? "" : "(ctrl+o to expand)"}${T.reset}`,
          T.toolBg,
          w,
        ),
      );
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Terminal Markdown renderer (headings, lists, code blocks, quotes, inline)
// ---------------------------------------------------------------------------

export function wrapPlainText(text, maxWidth) {
  const width = Math.max(8, maxWidth);
  if (!text) return [""];
  const words = text.split(/(\s+)/);
  const lines = [];
  let cur = "";
  let curW = 0;
  for (const tok of words) {
    const tw = visibleWidth(tok);
    if (curW + tw <= width) {
      cur += tok;
      curW += tw;
    } else if (/^\s+$/.test(tok)) {
      if (cur) {
        lines.push(cur);
        cur = "";
        curW = 0;
      }
    } else if (tw > width) {
      if (cur) {
        lines.push(cur);
        cur = "";
        curW = 0;
      }
      let chunk = "";
      let cw = 0;
      for (const ch of tok) {
        const w = charCellWidth(ch);
        if (cw + w > width && chunk) {
          lines.push(chunk);
          chunk = ch;
          cw = w;
        } else {
          chunk += ch;
          cw += w;
        }
      }
      cur = chunk;
      curW = cw;
    } else {
      if (cur) lines.push(cur.trimEnd());
      cur = tok;
      curW = tw;
    }
  }
  if (cur || lines.length === 0) lines.push(cur);
  return lines;
}

function renderInlineMarkdown(line) {
  // Split around inline code spans first so formatting inside `...` is untouched.
  const parts = String(line).split(/(`[^`]+`)/g);
  return parts
    .map((part) => {
      if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
        return `${T.cyan}${part.slice(1, -1)}${T.reset}`;
      }
      return part
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, `${T.blue}${T.underline}$1${T.reset} ${T.muted}($2)${T.reset}`)
        .replace(/\*\*([^*]+)\*\*/g, `${T.bold}${T.text}$1${T.reset}`)
        .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, `$1${T.italic}$2${T.reset}`);
    })
    .join("");
}

export function renderMarkdown(markdown, width) {
  const w = Math.max(32, width);
  const srcLines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let inCode = false;
  let codeLang = "";

  for (let i = 0; i < srcLines.length; i++) {
    const raw = srcLines[i];
    const fence = /^```([a-zA-Z0-9_+-]*)\s*$/.exec(raw.trim());
    if (fence) {
      if (!inCode) {
        inCode = true;
        codeLang = fence[1] || "";
        const label = codeLang ? ` ${codeLang} ` : "";
        const fill = Math.max(2, w - label.length - 5);
        out.push(`  ${T.border}┌─${T.subtle}${label}${T.border}${"─".repeat(fill)}${T.reset}`);
      } else {
        inCode = false;
        codeLang = "";
        out.push(`  ${T.border}└${"─".repeat(Math.max(2, w - 4))}${T.reset}`);
      }
      continue;
    }

    if (inCode) {
      const codeContent = truncateVisible(raw, Math.max(10, w - 6), "…");
      out.push(`  ${T.border}│${T.reset} ${fillBgLine(`${T.cyan}${codeContent}${T.reset}`, T.codeBg, Math.max(10, w - 5))}`);
      continue;
    }

    if (/^\s*([-*_])\1{2,}\s*$/.test(raw)) {
      out.push(`  ${T.border}${"─".repeat(Math.max(8, w - 4))}${T.reset}`);
      continue;
    }

    const heading = /^(#{1,6})\s+(.+)$/.exec(raw);
    if (heading) {
      const level = heading[1].length;
      const color = level === 1 ? T.violet : level === 2 ? T.blue : T.cyan;
      out.push(`  ${T.bold}${color}${renderInlineMarkdown(heading[2])}${T.reset}`);
      continue;
    }

    const quote = /^\s*>\s?(.*)$/.exec(raw);
    if (quote) {
      for (const wl of wrapPlainText(quote[1], w - 6)) {
        out.push(`  ${T.border}▎${T.reset} ${T.italic}${T.subtle}${renderInlineMarkdown(wl)}${T.reset}`);
      }
      continue;
    }

    const bullet = /^(\s*)[-*+]\s+(.+)$/.exec(raw);
    if (bullet) {
      const indent = " ".repeat(Math.min(8, bullet[1].length));
      const wrapped = wrapPlainText(bullet[2], w - indent.length - 5);
      wrapped.forEach((wl, idx) => {
        const pfx = idx === 0 ? `${indent}  ${T.blue}•${T.reset} ` : `${indent}    `;
        out.push(`${pfx}${renderInlineMarkdown(wl)}`);
      });
      continue;
    }

    const ordered = /^(\s*)(\d+)\.\s+(.+)$/.exec(raw);
    if (ordered) {
      const indent = " ".repeat(Math.min(8, ordered[1].length));
      const numStr = `${ordered[2]}.`;
      const wrapped = wrapPlainText(ordered[3], w - indent.length - numStr.length - 4);
      wrapped.forEach((wl, idx) => {
        const pfx =
          idx === 0
            ? `${indent}  ${T.blue}${numStr}${T.reset} `
            : `${indent}  ${" ".repeat(numStr.length)} `;
        out.push(`${pfx}${renderInlineMarkdown(wl)}`);
      });
      continue;
    }

    if (!raw.trim()) {
      out.push("");
      continue;
    }

    for (const wl of wrapPlainText(raw, w - 3)) {
      out.push(`  ${renderInlineMarkdown(wl)}`);
    }
  }

  if (inCode) {
    out.push(`  ${T.border}└${"─".repeat(Math.max(2, w - 4))}${T.reset}`);
  }

  return out;
}
