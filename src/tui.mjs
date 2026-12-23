// Gem TUI — Raw-mode interactive terminal controller inspired by Pi (MIT)
// Copyright (c) 2026 Olmo Pallaroni

import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import {
  computeAutocomplete,
  effortBorderColor,
  renderInteractiveBottom,
  renderMarkdown,
  renderThinkingLines,
  renderToolCard,
  renderUserMessageBlock,
  renderWelcomeHeader,
  SLASH_COMMANDS,
  T,
  truncateVisible,
  visibleWidth,
} from "./tui-render.mjs";

const execFileAsync = promisify(execFile);

const EFFORT_CYCLE = ["low", "medium", "high"];
const SYNC_START = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const PASTE_ON = "\x1b[?2004h";
const PASTE_OFF = "\x1b[?2004l";

// ---------------------------------------------------------------------------
// Terminal key sequence parser (CSI, SS3, Alt, Ctrl, Shift+Tab, Bracketed Paste)
// ---------------------------------------------------------------------------

export function parseTerminalInput(bufStr, pasteState) {
  const events = [];
  let s = bufStr;
  let i = 0;

  while (i < s.length) {
    if (pasteState.active) {
      const endIdx = s.indexOf("\x1b[201~", i);
      if (endIdx === -1) {
        pasteState.buffer += s.slice(i);
        break;
      }
      pasteState.buffer += s.slice(i, endIdx);
      pasteState.active = false;
      events.push({ type: "paste", text: pasteState.buffer.replace(/\r\n?/g, "\n") });
      pasteState.buffer = "";
      i = endIdx + 6;
      continue;
    }

    if (s.startsWith("\x1b[200~", i)) {
      pasteState.active = true;
      pasteState.buffer = "";
      i += 6;
      continue;
    }

    const ch = s[i];

    // Escape sequences
    if (ch === "\x1b") {
      if (i + 1 >= s.length) {
        events.push({ type: "key", name: "escape" });
        i += 1;
        continue;
      }
      const next = s[i + 1];

      // Alt+Enter -> newline
      if (next === "\r" || next === "\n") {
        events.push({ type: "key", name: "newline" });
        i += 2;
        continue;
      }
      // Option/Alt word navigation
      if (next === "b" || next === "B") {
        events.push({ type: "key", name: "word-left" });
        i += 2;
        continue;
      }
      if (next === "f" || next === "F") {
        events.push({ type: "key", name: "word-right" });
        i += 2;
        continue;
      }
      if (next === "\x7f" || next === "\x08") {
        events.push({ type: "key", name: "delete-word" });
        i += 2;
        continue;
      }

      // CSI sequences: \x1b[...
      if (next === "[") {
        const rest = s.slice(i + 2);
        const m = /^([0-9;?]*)([A-Za-z~])/.exec(rest);
        if (m) {
          const params = m[1];
          const final = m[2];
          i += 2 + m[0].length;
          if (final === "Z") {
            events.push({ type: "key", name: "shift-tab" });
          } else if (final === "A") {
            events.push({ type: "key", name: "up" });
          } else if (final === "B") {
            events.push({ type: "key", name: "down" });
          } else if (final === "C") {
            events.push({ type: "key", name: params.includes(";3") || params.includes(";5") ? "word-right" : "right" });
          } else if (final === "D") {
            events.push({ type: "key", name: params.includes(";3") || params.includes(";5") ? "word-left" : "left" });
          } else if (final === "H") {
            events.push({ type: "key", name: "home" });
          } else if (final === "F") {
            events.push({ type: "key", name: "end" });
          } else if (final === "~") {
            if (params === "3") events.push({ type: "key", name: "delete" });
            else if (params === "1" || params === "7") events.push({ type: "key", name: "home" });
            else if (params === "4" || params === "8") events.push({ type: "key", name: "end" });
            else if (params === "27;2;13" || params === "27;3;13") events.push({ type: "key", name: "newline" });
          } else if (final === "u") {
            // Kitty / CSI-u protocol (Ghostty, WezTerm, iTerm2, VS Code)
            if (params.startsWith("13;") && params !== "13;1") {
              events.push({ type: "key", name: "newline" });
            } else if (params === "13" || params === "13;1") {
              events.push({ type: "key", name: "enter" });
            } else if (params === "9;2") {
              events.push({ type: "key", name: "shift-tab" });
            } else if (params === "27" || params.startsWith("27;")) {
              events.push({ type: "key", name: "escape" });
            }
          }
          continue;
        }
      }

      // SS3 sequences: \x1bO...
      if (next === "O" && i + 2 < s.length) {
        const code = s[i + 2];
        i += 3;
        if (code === "H") events.push({ type: "key", name: "home" });
        else if (code === "F") events.push({ type: "key", name: "end" });
        else if (code === "A") events.push({ type: "key", name: "up" });
        else if (code === "B") events.push({ type: "key", name: "down" });
        else if (code === "C") events.push({ type: "key", name: "right" });
        else if (code === "D") events.push({ type: "key", name: "left" });
        continue;
      }

      events.push({ type: "key", name: "escape" });
      i += 1;
      continue;
    }

    const code = ch.charCodeAt(0);
    if (ch === "\r") {
      events.push({ type: "key", name: "enter" });
      i += 1;
    } else if (ch === "\n") {
      events.push({ type: "key", name: "newline" });
      i += 1;
    } else if (ch === "\t") {
      events.push({ type: "key", name: "tab" });
      i += 1;
    } else if (code === 0x7f || code === 0x08) {
      events.push({ type: "key", name: "backspace" });
      i += 1;
    } else if (code === 0x03) {
      events.push({ type: "key", name: "ctrl-c" });
      i += 1;
    } else if (code === 0x04) {
      events.push({ type: "key", name: "ctrl-d" });
      i += 1;
    } else if (code === 0x01) {
      events.push({ type: "key", name: "home" });
      i += 1;
    } else if (code === 0x05) {
      events.push({ type: "key", name: "end" });
      i += 1;
    } else if (code === 0x0b) {
      events.push({ type: "key", name: "kill-end" });
      i += 1;
    } else if (code === 0x15) {
      events.push({ type: "key", name: "kill-start" });
      i += 1;
    } else if (code === 0x17) {
      events.push({ type: "key", name: "delete-word" });
      i += 1;
    } else if (code === 0x0c) {
      events.push({ type: "key", name: "ctrl-l" });
      i += 1;
    } else if (code === 0x0f) {
      events.push({ type: "key", name: "ctrl-o" });
      i += 1;
    } else if (code === 0x10) {
      events.push({ type: "key", name: "ctrl-p" });
      i += 1;
    } else if (code === 0x14) {
      events.push({ type: "key", name: "ctrl-t" });
      i += 1;
    } else if (code === 0x18) {
      events.push({ type: "key", name: "ctrl-x" });
      i += 1;
    } else if (code >= 0x20) {
      const cp = s.codePointAt(i);
      const glyph = String.fromCodePoint(cp);
      events.push({ type: "text", text: glyph });
      i += glyph.length;
    } else {
      i += 1;
    }
  }
  return events;
}

// ---------------------------------------------------------------------------
// Helpers: git branch detection, clipboard copy, shell execution
// ---------------------------------------------------------------------------

async function detectGitBranch(cwd) {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      timeout: 2000,
    });
    const b = stdout.trim();
    return b && b !== "HEAD" ? b : "";
  } catch {
    return "";
  }
}

function copyToClipboard(text) {
  const value = String(text || "");
  if (!value) return false;
  const cmds =
    process.platform === "darwin"
      ? [["pbcopy", []]]
      : process.platform === "win32"
        ? [["clip", []]]
        : [
            ["wl-copy", []],
            ["xclip", ["-selection", "clipboard"]],
            ["xsel", ["--clipboard", "--input"]],
          ];
  for (const [cmd, args] of cmds) {
    const res = spawnSync(cmd, args, { input: value, encoding: "utf8", timeout: 3000 });
    if (res.status === 0) return true;
  }
  return false;
}

async function runShellCommand(command, cwd, signal) {
  const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
  const args = process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-lc", command];
  const started = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(shell, args, {
      cwd,
      timeout: 60_000,
      maxBuffer: 2 * 1024 * 1024,
      signal,
    });
    const out = [stdout, stderr].filter(Boolean).join("\n").trimEnd();
    return { ok: true, output: out || "(no output)", durationMs: Date.now() - started };
  } catch (err) {
    const out = [err?.stdout, err?.stderr, err?.message].filter(Boolean).join("\n").trimEnd();
    return { ok: false, output: out || "Command failed.", durationMs: Date.now() - started };
  }
}

// ---------------------------------------------------------------------------
// Main Pi-inspired interactive TUI session
// ---------------------------------------------------------------------------

export async function runGemTui({
  version,
  session,
  cwd,
  initialPrompt = "",
  resolveModelList,
  listAllAccounts,
  resolveActiveAccount,
  loginAccount,
  logoutAccount,
  fetchUsage,
  runSelfUpdate,
  executeTurn,
}) {
  const stdin = process.stdin;
  const stdout = process.stdout;
  const getCols = () => Math.max(40, stdout.columns || 100);
  const getRows = () => Math.max(16, stdout.rows || 32);

  // TUI state
  const state = {
    cwd,
    gitBranch: "",
    account: session.account,
    model: session.model,
    effort: session.effort,
    mode: session.mode,
    showThinking: session.showThinking,
    expandTools: false,
    historyCount: session.history.length,
    historyChars: 0,
    quota5hLeftPct: null,
    quotaSummary: null,
    lastAssistantText: "",

    input: "",
    cursor: 0,
    inputHistory: [],
    inputHistoryIdx: -1,
    inputDraftBeforeHistory: "",

    autocomplete: null,
    autocompleteIndex: 0,
    autocompleteDismissed: false,

    picker: null,
    busy: false,
    busyStartedAt: 0,
    busyLabel: "",
    spinnerTick: 0,
    notice: null,
    liveStreamThoughts: "",
    liveStreamText: "",
    queuedFollowUp: "",
  };

  let renderedCursorRow = 0;
  let renderedCursorCol = 0;
  let renderedLineCount = 0;
  let closed = false;
  let activeAbort = null;
  let lastSigintAt = 0;
  let spinnerTimer = null;
  let noticeTimer = null;
  let pasteState = { active: false, buffer: "" };
  let exitResolver = null;
  const exitPromise = new Promise((resolve) => {
    exitResolver = resolve;
  });

  const recomputeHistoryStats = () => {
    state.historyCount = session.history.length;
    state.historyChars = session.history.reduce((acc, m) => acc + String(m.text || "").length, 0);
  };

  const setNotice = (text, tone = "info", ttlMs = 3500) => {
    if (noticeTimer) clearTimeout(noticeTimer);
    state.notice = { text, tone };
    render();
    if (ttlMs > 0) {
      noticeTimer = setTimeout(() => {
        state.notice = null;
        render();
      }, ttlMs);
    }
  };

  const refreshAutocomplete = () => {
    if (state.picker || state.autocompleteDismissed) {
      state.autocomplete = null;
      state.autocompleteIndex = 0;
      return;
    }
    const ac = computeAutocomplete(state.input, state.cursor, {
      cwd,
      models: resolveModelList(session.account),
      accounts: listAllAccounts(),
      currentModel: session.model,
      currentEffort: session.effort,
      currentMode: session.mode,
      currentAccountId: session.account.id,
    });
    const prevId = state.autocomplete?.items?.[state.autocompleteIndex]?.id;
    state.autocomplete = ac;
    if (!ac) {
      state.autocompleteIndex = 0;
    } else {
      const keptIdx = prevId ? ac.items.findIndex((it) => it.id === prevId) : -1;
      state.autocompleteIndex = keptIdx >= 0 ? keptIdx : Math.min(state.autocompleteIndex, ac.items.length - 1);
    }
  };

  const buildLiveStreamLines = (cols, maxRows) => {
    if (!state.busy || (!state.liveStreamThoughts && !state.liveStreamText)) return [];
    const lines = [];
    if (state.showThinking && state.liveStreamThoughts && !state.liveStreamText) {
      const tLines = renderThinkingLines(state.liveStreamThoughts, cols, false);
      lines.push(...tLines);
    }
    if (state.liveStreamText) {
      const mdLines = renderMarkdown(state.liveStreamText, cols);
      lines.push(...mdLines);
    }
    if (lines.length <= maxRows) return lines;
    const clipped = lines.slice(lines.length - Math.max(1, maxRows - 1));
    clipped.unshift(`  ${T.muted}… (${lines.length - clipped.length} earlier streaming line(s))${T.reset}`);
    return clipped;
  };

  // Atomic synchronized repaint of optional committed lines + live bottom region.
  const render = (commitLines = null) => {
    if (closed) return;
    const cols = getCols();
    const rows = getRows();

    state.account = session.account;
    state.model = session.model;
    state.effort = session.effort;
    state.mode = session.mode;
    state.showThinking = session.showThinking;
    recomputeHistoryStats();

    const bottom = renderInteractiveBottom(state, cols);
    const maxStreamRows = Math.max(0, rows - bottom.lines.length - 2);
    const streamLines = buildLiveStreamLines(cols, maxStreamRows);
    const dynamicLines = [...streamLines, ...bottom.lines].map((l) =>
      visibleWidth(l) > cols ? truncateVisible(l, cols, "") : l,
    );

    const targetCursorRow = bottom.cursorRow >= 0 ? streamLines.length + bottom.cursorRow : -1;
    const targetCursorCol = bottom.cursorCol;

    let buf = SYNC_START + HIDE_CURSOR;

    // Move back to row 0, col 0 of the previous dynamic block and clear to bottom.
    if (renderedLineCount > 0) {
      if (renderedCursorRow > 0) buf += `\x1b[${renderedCursorRow}A`;
      buf += "\r\x1b[J";
    }

    // Flush any committed transcript lines into native scrollback cleanly.
    if (commitLines && commitLines.length > 0) {
      for (const line of commitLines) {
        buf += `${line}\n`;
      }
    }

    // Paint the fresh dynamic viewport.
    if (dynamicLines.length > 0) {
      buf += dynamicLines.join("\n");
    }

    // Position hardware cursor cleanly inside the editor (or hide for modal pickers).
    if (targetCursorRow >= 0 && targetCursorRow < dynamicLines.length) {
      const up = dynamicLines.length - 1 - targetCursorRow;
      if (up > 0) buf += `\x1b[${up}A`;
      buf += "\r";
      if (targetCursorCol > 0) buf += `\x1b[${targetCursorCol}C`;
      buf += SHOW_CURSOR;
      renderedCursorRow = targetCursorRow;
      renderedCursorCol = targetCursorCol;
    } else {
      renderedCursorRow = Math.max(0, dynamicLines.length - 1);
      renderedCursorCol = 0;
    }

    renderedLineCount = dynamicLines.length;
    buf += SYNC_END;
    stdout.write(buf);
  };

  const commitBlock = (lines) => {
    render(Array.isArray(lines) ? lines : [String(lines)]);
  };

  // Background refresh of git branch + live 5h Gemini quota for footer
  const refreshQuotaQuietly = () => {
    void fetchUsage(session.account)
      .then((u) => {
        if (!u || closed) return;
        state.quotaSummary = u;
        const w5 = u.windows?.find((w) => /5h/i.test(w.label)) || u.windows?.[0];
        if (w5 && typeof w5.fractionUsed === "number" && Number.isFinite(w5.fractionUsed)) {
          state.quota5hLeftPct = Math.round(Math.max(0, Math.min(1, 1 - w5.fractionUsed)) * 100);
          render();
        }
      })
      .catch(() => {});
  };

  const startSpinner = (label) => {
    state.busy = true;
    state.busyStartedAt = Date.now();
    state.busyLabel = label || "Thinking…";
    state.spinnerTick = 0;
    if (spinnerTimer) clearInterval(spinnerTimer);
    spinnerTimer = setInterval(() => {
      state.spinnerTick = (state.spinnerTick + 1) % 10;
      render();
    }, 90);
    render();
  };

  const stopSpinner = () => {
    state.busy = false;
    state.busyLabel = "";
    state.liveStreamThoughts = "";
    state.liveStreamText = "";
    if (spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = null;
    }
    render();
  };

  // -------------------------------------------------------------------------
  // Interactive inline pickers (Model, Thinking, Mode, Account, Tool Approval)
  // -------------------------------------------------------------------------

  const openPicker = ({ title, subtitle = "", items, searchable = false, tone = "default", hint, onSelect, onCancel }) => {
    const initialIdx = Math.max(0, items.findIndex((it) => it.active));
    state.autocomplete = null;
    state.picker = {
      title,
      subtitle,
      items,
      filteredItems: items.slice(),
      searchable,
      filter: "",
      selectedIndex: initialIdx,
      tone,
      hint,
      onSelect,
      onCancel,
    };
    render();
  };

  const updatePickerFilter = (nextFilter) => {
    const p = state.picker;
    if (!p) return;
    p.filter = nextFilter;
    const q = nextFilter.trim().toLowerCase();
    p.filteredItems = q
      ? p.items.filter(
          (it) =>
            it.label.toLowerCase().includes(q) ||
            String(it.detail || "").toLowerCase().includes(q) ||
            String(it.id || "").toLowerCase().includes(q),
        )
      : p.items.slice();
    p.selectedIndex = Math.max(0, Math.min(p.selectedIndex, Math.max(0, p.filteredItems.length - 1)));
    render();
  };

  const closePicker = (invokeCancel = false) => {
    const p = state.picker;
    if (!p) return;
    state.picker = null;
    if (invokeCancel && p.onCancel) p.onCancel();
    refreshAutocomplete();
    render();
  };

  const openModelPicker = () => {
    const models = resolveModelList(session.account);
    openPicker({
      title: "Select Model",
      subtitle: `${models.length} Gemini model(s) on ${session.account.label}`,
      searchable: true,
      items: models.map((m) => ({
        id: m.id,
        label: m.id,
        detail: `${m.title}${m.description ? ` · ${m.description}` : ""}`,
        active: m.id === session.model,
      })),
      onSelect: (item) => {
        session.model = item.id;
        setNotice(`Model switched to ${item.id}`, "ok");
      },
    });
  };

  const openThinkingPicker = () => {
    openPicker({
      title: "Thinking Level",
      subtitle: "Editor border color reflects thinking depth (Shift+Tab cycles)",
      items: [
        { id: "low", label: "low", detail: "Fast responses with lighter reasoning", active: session.effort === "low" },
        { id: "medium", label: "medium", detail: "Balanced reasoning depth", active: session.effort === "medium" },
        { id: "high", label: "high", detail: "Deep reasoning for complex tasks (default)", active: session.effort === "high" },
      ],
      onSelect: (item) => {
        session.effort = item.id;
        setNotice(`Thinking level set to ${item.id}`, "ok");
      },
    });
  };

  const openModePicker = () => {
    openPicker({
      title: "Permission Mode",
      subtitle: "Control how Gem executes local file & shell tools",
      items: [
        { id: "ask", label: "ask", detail: "Confirm mutating edits & shell commands (default)", active: session.mode === "ask" },
        { id: "auto", label: "auto", detail: "Auto-approve all local coding tools", active: session.mode === "auto" },
        { id: "chat", label: "chat", detail: "Plain chat without local tools", active: session.mode === "chat" },
      ],
      onSelect: (item) => {
        session.mode = item.id;
        setNotice(`Mode set to ${item.id}`, "ok");
      },
    });
  };

  const openAccountPicker = () => {
    const all = listAllAccounts();
    openPicker({
      title: "Google Account",
      subtitle: "Connected local & synced accounts",
      searchable: all.length > 4,
      items: all.map((a) => ({
        id: a.id,
        label: a.label,
        detail: `${a.email} · ${a.source}${a.isDefault ? " (default)" : ""}`,
        active: a.id === session.account.id,
        account: a,
      })),
      onSelect: (item) => {
        session.account = item.account;
        state.quota5hLeftPct = null;
        setNotice(`Switched account to ${item.account.label} (${item.account.email})`, "ok");
        refreshQuotaQuietly();
      },
    });
  };

  const askToolConfirmPicker = (toolName, summary) =>
    new Promise((resolve) => {
      openPicker({
        title: `Approve ${toolName}?`,
        subtitle: summary ? summary.slice(0, Math.max(20, getCols() - 6)) : "Mutating tool execution",
        tone: "warn",
        hint: "y allow once · a always allow · n/esc deny · ↑↓ enter",
        items: [
          { id: "allow", label: "Allow once", detail: `Run ${toolName} this time`, active: true },
          { id: "always", label: "Always allow (auto)", detail: "Switch session mode to auto", active: false },
          { id: "deny", label: "Deny", detail: "Skip this tool call", active: false },
        ],
        onSelect: (item) => resolve(item.id),
        onCancel: () => resolve("deny"),
      });
    });

  // -------------------------------------------------------------------------
  // Slash command & shell execution handlers
  // -------------------------------------------------------------------------

  const formatQuotaBar = (fractionUsed, barWidth = 22) => {
    if (fractionUsed === null || !Number.isFinite(fractionUsed)) return "[unknown]";
    const left = Math.max(0, Math.min(1, 1 - fractionUsed));
    const filled = Math.round(left * barWidth);
    const pct = Math.round(left * 100);
    const col = pct <= 10 ? T.red : pct <= 30 ? T.yellow : T.green;
    return `${col}${"█".repeat(filled)}${T.border}${"░".repeat(barWidth - filled)}${T.reset} ${T.text}${pct}% left${T.reset}`;
  };

  const formatResetRel = (iso) => {
    if (!iso) return "";
    const diff = Date.parse(iso) - Date.now();
    if (!Number.isFinite(diff) || diff <= 0) return "resetting now";
    const d = Math.floor(diff / 86_400_000);
    const h = Math.floor((diff % 86_400_000) / 3_600_000);
    const m = Math.floor((diff % 3_600_000) / 60_000);
    if (d > 0) return `resets in ${d}d ${h}h`;
    if (h > 0) return `resets in ${h}h ${m}m`;
    return `resets in ${Math.max(1, m)}m`;
  };

  const handleSlashCommand = async (rawLine) => {
    const [rawCmd, ...rest] = rawLine.slice(1).trim().split(/\s+/);
    const cmd = (rawCmd || "").toLowerCase();
    const arg = rest.join(" ").trim();

    switch (cmd) {
      case "exit":
      case "quit":
      case "q":
        shutdown();
        return;

      case "new":
      case "clear":
        session.history = [];
        state.lastAssistantText = "";
        recomputeHistoryStats();
        commitBlock([`${T.muted}  ─── new conversation ───${T.reset}`, ""]);
        setNotice("Started fresh conversation", "ok");
        return;

      case "model":
      case "m": {
        if (!arg) {
          openModelPicker();
          return;
        }
        const list = resolveModelList(session.account);
        const q = arg.toLowerCase();
        const found = list.find(
          (m) => m.id === q || m.title.toLowerCase() === q || m.id.includes(q) || m.title.toLowerCase().includes(q),
        );
        session.model = found ? found.id : arg;
        setNotice(`Model switched to ${session.model}`, "ok");
        return;
      }

      case "thinking":
      case "effort":
      case "e": {
        if (!arg) {
          openThinkingPicker();
          return;
        }
        const q = arg.toLowerCase();
        const next = q.startsWith("l") ? "low" : q.startsWith("m") ? "medium" : q.startsWith("h") ? "high" : "";
        if (!next) {
          setNotice("Valid thinking levels: low, medium, high", "warn");
          return;
        }
        session.effort = next;
        setNotice(`Thinking level set to ${next}`, "ok");
        return;
      }

      case "mode": {
        if (!arg) {
          openModePicker();
          return;
        }
        const m = arg.toLowerCase();
        if (m !== "ask" && m !== "auto" && m !== "chat") {
          setNotice("Valid modes: ask, auto, chat", "warn");
          return;
        }
        session.mode = m;
        setNotice(`Mode set to ${m}`, "ok");
        return;
      }

      case "thoughts": {
        if (!arg) session.showThinking = !session.showThinking;
        else session.showThinking = arg.toLowerCase() !== "off" && arg.toLowerCase() !== "false";
        setNotice(`Thinking blocks: ${session.showThinking ? "visible" : "hidden"}`, "info");
        return;
      }

      case "account":
      case "accounts": {
        if (!arg) {
          openAccountPicker();
          return;
        }
        const next = resolveActiveAccount(arg);
        if (!next) {
          setNotice(`No account matched "${arg}"`, "warn");
          return;
        }
        session.account = next;
        state.quota5hLeftPct = null;
        setNotice(`Switched account to ${next.label} (${next.email})`, "ok");
        refreshQuotaQuietly();
        return;
      }

      case "login": {
        if (!loginAccount) {
          setNotice("Run `gem login` in your terminal to sign in.", "info");
          return;
        }
        startSpinner(arg ? `Signing in from ${arg}…` : "Scanning installed browsers for Gemini session…");
        try {
          const acc = await loginAccount(arg);
          stopSpinner();
          session.account = acc;
          const nextModels = resolveModelList(acc);
          if (!nextModels.some((m) => m.id === session.model) && nextModels[0]) {
            session.model = nextModels.find((m) => m.id === "gemini-neon")?.id ?? nextModels[0].id;
          }
          state.quota5hLeftPct = null;
          setNotice(`Signed in as ${acc.label} (${acc.email})`, "ok", 4500);
          refreshQuotaQuietly();
        } catch (err) {
          stopSpinner();
          setNotice(err instanceof Error ? err.message : String(err), "error", 6000);
        }
        return;
      }

      case "logout": {
        if (!logoutAccount) {
          setNotice("Run `gem logout` in your terminal to clear local credentials.", "info");
          return;
        }
        const msg = logoutAccount(session.account);
        setNotice(msg, "info", 4500);
        return;
      }

      case "usage":
      case "quota": {
        startSpinner("Fetching live Gemini usage…");
        try {
          const u = await fetchUsage(session.account);
          stopSpinner();
          const lines = [
            `  ${T.bold}${T.text}Gemini Usage${T.reset}${u.planLabel ? ` ${T.violet}(${u.planLabel})${T.reset}` : ""}  ${T.muted}—  ${session.account.label} (${session.account.email})${T.reset}`,
          ];
          if (!u.windows || u.windows.length === 0) {
            lines.push(`  ${T.muted}No quota windows reported.${T.reset}`);
          } else {
            for (const w of u.windows) {
              const reset = formatResetRel(w.resetsAt);
              lines.push(
                `    ${T.subtle}${w.label.padEnd(16)}${T.reset} ${formatQuotaBar(w.fractionUsed)}${reset ? `  ${T.muted}(${reset})${T.reset}` : ""}`,
              );
            }
            const w5 = u.windows.find((w) => /5h/i.test(w.label)) || u.windows[0];
            if (w5 && typeof w5.fractionUsed === "number") {
              state.quota5hLeftPct = Math.round(Math.max(0, Math.min(1, 1 - w5.fractionUsed)) * 100);
            }
          }
          lines.push("");
          commitBlock(lines);
        } catch (err) {
          stopSpinner();
          setNotice(err instanceof Error ? err.message : String(err), "error", 5000);
        }
        return;
      }

      case "copy": {
        if (!state.lastAssistantText) {
          setNotice("No assistant response to copy yet", "warn");
          return;
        }
        const ok = copyToClipboard(state.lastAssistantText);
        setNotice(ok ? "Copied last assistant response to clipboard" : "Clipboard tool not available", ok ? "ok" : "warn");
        return;
      }

      case "status": {
        const ctxPct = Math.min(100, Math.round((state.historyChars / 190_000) * 100));
        commitBlock([
          `  ${T.bold}${T.blue}gem${T.reset} ${T.muted}v${version}${T.reset}`,
          `    ${T.muted}Account:${T.reset}  ${T.text}${session.account.label}${T.reset} ${T.subtle}(${session.account.email})${T.reset} ${T.muted}[${session.account.source}]${T.reset}`,
          `    ${T.muted}Model:${T.reset}    ${T.text}${session.model}${T.reset} ${effortBorderColor(session.effort)}(${session.effort})${T.reset}`,
          `    ${T.muted}Mode:${T.reset}     ${T.text}${session.mode}${T.reset} · ${T.muted}thoughts:${T.reset} ${session.showThinking ? "on" : "off"} · ${T.muted}tools:${T.reset} ${state.expandTools ? "expanded" : "compact"}`,
          `    ${T.muted}Context:${T.reset}  ${Math.floor(session.history.length / 2)} turn(s) · ~${ctxPct}% of 190k guardrail`,
          "",
        ]);
        return;
      }

      case "hotkeys":
      case "keys": {
        commitBlock([
          `  ${T.bold}${T.text}Keyboard Shortcuts${T.reset}`,
          `    ${T.cyan}Enter${T.reset}           Send message / run selected command`,
          `    ${T.cyan}Shift+Enter${T.reset}     Insert newline (or ${T.subtle}Alt+Enter${T.reset} / ${T.subtle}Ctrl+J${T.reset} / trailing ${T.subtle}\\${T.reset})`,
          `    ${T.cyan}Shift+Tab${T.reset}       Cycle thinking level (${T.cyan}low${T.reset} → ${T.blue}medium${T.reset} → ${T.violet}high${T.reset})`,
          `    ${T.cyan}Ctrl+L${T.reset}          Open interactive model selector`,
          `    ${T.cyan}Ctrl+P${T.reset}          Quick-cycle available models`,
          `    ${T.cyan}Ctrl+O${T.reset}          Toggle compact / expanded tool output cards`,
          `    ${T.cyan}Ctrl+T${T.reset}          Toggle thinking blocks display`,
          `    ${T.cyan}Ctrl+X${T.reset}          Copy last assistant response to clipboard`,
          `    ${T.cyan}Esc${T.reset}             Interrupt active turn / close menu / clear input`,
          `    ${T.cyan}Ctrl+C${T.reset}          Cancel turn or clear input (twice to exit)`,
          `    ${T.cyan}/   @   !${T.reset}       Slash commands · @file picker · !shell (!! local)`,
          "",
        ]);
        return;
      }

      case "help":
      case "h": {
        const lines = [`  ${T.bold}${T.text}Slash Commands${T.reset} ${T.muted}(type / for live autocomplete)${T.reset}`];
        for (const sc of SLASH_COMMANDS) {
          const left = `/${sc.name}${sc.args ? ` ${sc.args}` : ""}`;
          lines.push(`    ${T.blue}${left.padEnd(24)}${T.reset} ${T.subtle}${sc.description}${T.reset}`);
        }
        lines.push(`    ${T.yellow}${"!<cmd>".padEnd(24)}${T.reset} ${T.subtle}Run shell command and attach output to conversation${T.reset}`);
        lines.push(`    ${T.yellow}${"!!<cmd>".padEnd(24)}${T.reset} ${T.subtle}Run shell command locally without sending to model${T.reset}`);
        lines.push("");
        commitBlock(lines);
        return;
      }

      case "update": {
        startSpinner("Updating gem CLI from GitHub…");
        try {
          const msg = await runSelfUpdate();
          stopSpinner();
          setNotice(msg || "gem update complete", "ok", 5000);
        } catch (err) {
          stopSpinner();
          setNotice(`Update failed: ${err instanceof Error ? err.message : String(err)}`, "error", 6000);
        }
        return;
      }

      default:
        setNotice(`Unknown command /${cmd} — type /help or press / to see commands`, "warn");
    }
  };

  // -------------------------------------------------------------------------
  // Turn execution (agent streaming + tool cards + shell escape)
  // -------------------------------------------------------------------------

  const runPromptTurn = async (promptText) => {
    const trimmed = promptText.trim();
    if (!trimmed) return;

    // `!` and `!!` shell escape (Pi-style!)
    if (trimmed.startsWith("!")) {
      const localOnly = trimmed.startsWith("!!");
      const cmd = trimmed.slice(localOnly ? 2 : 1).trim();
      if (!cmd) return;
      commitBlock(renderUserMessageBlock(trimmed, getCols()));
      startSpinner(`Running: ${cmd.slice(0, 60)}`);
      const ctrl = new AbortController();
      activeAbort = ctrl;
      try {
        const res = await runShellCommand(cmd, cwd, ctrl.signal);
        stopSpinner();
        commitBlock([
          ...renderToolCard(
            { name: localOnly ? "shell (local)" : "shell", summary: cmd, ok: res.ok, output: res.output, durationMs: res.durationMs },
            getCols(),
            true,
          ),
          "",
        ]);
        if (!localOnly) {
          session.history.push({
            role: "user",
            text: `Ran shell command \`${cmd}\`:\n\`\`\`\n${res.output.slice(0, 12_000)}\n\`\`\``,
          });
          if (session.history.length > 40) session.history = session.history.slice(-40);
          recomputeHistoryStats();
        }
      } finally {
        activeAbort = null;
        render();
      }
      return;
    }

    if (trimmed.startsWith("/")) {
      await handleSlashCommand(trimmed);
      return;
    }

    commitBlock(renderUserMessageBlock(trimmed, getCols()));
    const ctrl = new AbortController();
    activeAbort = ctrl;
    state.liveStreamThoughts = "";
    state.liveStreamText = "";
    startSpinner(`Thinking (${session.model} · ${session.effort})…`);

    try {
      const res = await executeTurn(session, trimmed, {
        cwd,
        mode: session.mode,
        showThinking: session.showThinking,
        quiet: true,
        awaitDelete: false,
        signal: ctrl.signal,
        confirmTool: async (toolName, summary) => {
          state.busyLabel = `Waiting for approval: ${toolName}`;
          const decision = await askToolConfirmPicker(toolName, summary);
          state.busyLabel = `Running ${toolName}…`;
          return decision;
        },
        onThought: (fullThoughts) => {
          state.liveStreamThoughts = fullThoughts || "";
          if (!state.liveStreamText) {
            state.busyLabel = `Thinking (${session.model} · ${session.effort})…`;
          }
          render();
        },
        onText: (accumulated) => {
          state.liveStreamText = accumulated || "";
          state.busyLabel = `Responding (${session.model})…`;
          render();
        },
        onRoundDone: ({ roundProse, roundThoughts }) => {
          const block = [];
          if (session.showThinking && roundThoughts && roundThoughts.trim()) {
            block.push(...renderThinkingLines(roundThoughts, getCols(), false));
          }
          if (roundProse && roundProse.trim()) {
            block.push(...renderMarkdown(roundProse.trim(), getCols()));
            block.push("");
          }
          state.liveStreamThoughts = "";
          state.liveStreamText = "";
          if (block.length > 0) commitBlock(block);
        },
        onToolStart: ({ name, summary }) => {
          state.busyLabel = `Running ${name} ${summary ? summary.slice(0, 48) : ""}`.trim();
          render();
        },
        onToolDone: (toolInfo) => {
          commitBlock([...renderToolCard(toolInfo, getCols(), state.expandTools), ""]);
          state.busyLabel = `Thinking (${session.model} · ${session.effort})…`;
          render();
        },
      });

      stopSpinner();
      if (res?.text) state.lastAssistantText = res.text;
      refreshQuotaQuietly();
    } catch (err) {
      stopSpinner();
      if (ctrl.signal.aborted) {
        commitBlock([`  ${T.yellow}⊘ Interrupted${T.reset}`, ""]);
      } else {
        commitBlock([`  ${T.red}✗ ${err instanceof Error ? err.message : String(err)}${T.reset}`, ""]);
      }
    } finally {
      activeAbort = null;
      render();
    }

    // Drain a follow-up typed while Gemini was working!
    if (state.queuedFollowUp && !closed) {
      const next = state.queuedFollowUp;
      state.queuedFollowUp = "";
      await runPromptTurn(next);
    }
  };

  // -------------------------------------------------------------------------
  // Editor manipulation helpers
  // -------------------------------------------------------------------------

  const insertAtCursor = (str) => {
    state.input = state.input.slice(0, state.cursor) + str + state.input.slice(state.cursor);
    state.cursor += str.length;
    state.autocompleteDismissed = false;
    state.inputHistoryIdx = -1;
    refreshAutocomplete();
    render();
  };

  const applyAutocompleteItem = (item, allowExecute) => {
    const ac = state.autocomplete;
    if (!ac || !item) return;
    const before = state.input.slice(0, ac.replaceStart);
    const after = state.input.slice(ac.replaceEnd);
    state.input = before + item.insertText + after;
    state.cursor = before.length + item.insertText.length;
    state.autocompleteDismissed = false;
    refreshAutocomplete();
    render();

    if (allowExecute && item.executeImmediately) {
      const cmdLine = state.input.trim();
      state.input = "";
      state.cursor = 0;
      state.autocomplete = null;
      render();
      void runPromptTurn(cmdLine);
    }
  };

  const submitInput = () => {
    // Allow trailing backslash + Enter as universal newline escape
    if (state.input.endsWith("\\") && state.cursor === state.input.length) {
      state.input = state.input.slice(0, -1) + "\n";
      state.cursor = state.input.length;
      refreshAutocomplete();
      render();
      return;
    }

    if (state.autocomplete && state.autocomplete.items.length > 0) {
      const item = state.autocomplete.items[state.autocompleteIndex] || state.autocomplete.items[0];
      if (state.autocomplete.kind === "file") {
        applyAutocompleteItem(item, false);
        return;
      }
      if (state.autocomplete.kind === "slash" || state.autocomplete.kind === "slash-arg") {
        // If user typed `/model` and pressed Enter, run `/model` (opens picker); if typed `/mo` and Enter, run selected!
        applyAutocompleteItem(item, true);
        return;
      }
    }

    const text = state.input.trim();
    if (!text) return;

    state.input = "";
    state.cursor = 0;
    state.autocomplete = null;
    state.autocompleteDismissed = false;
    state.inputHistoryIdx = -1;
    if (state.inputHistory[state.inputHistory.length - 1] !== text) {
      state.inputHistory.push(text);
      if (state.inputHistory.length > 200) state.inputHistory.shift();
    }

    if (state.busy) {
      if (text.startsWith("/")) {
        setNotice("Wait for current turn or press Esc to interrupt before running commands", "warn");
        return;
      }
      state.queuedFollowUp = state.queuedFollowUp ? `${state.queuedFollowUp}\n${text}` : text;
      setNotice(`Queued follow-up (${state.queuedFollowUp.slice(0, 48)}${state.queuedFollowUp.length > 48 ? "…" : ""})`, "info");
      return;
    }

    render();
    void runPromptTurn(text);
  };

  // -------------------------------------------------------------------------
  // Input event dispatch
  // -------------------------------------------------------------------------

  const handleKeyEvent = (ev) => {
    if (closed) return;

    // 1. Active inline picker captures all navigation/selection keys
    if (state.picker) {
      const p = state.picker;
      const items = p.filteredItems || [];
      if (ev.type === "key") {
        if (ev.name === "escape" || ev.name === "ctrl-c") {
          closePicker(true);
          return;
        }
        if (ev.name === "up") {
          if (items.length > 0) {
            p.selectedIndex = (p.selectedIndex - 1 + items.length) % items.length;
            render();
          }
          return;
        }
        if (ev.name === "down" || ev.name === "tab") {
          if (items.length > 0) {
            p.selectedIndex = (p.selectedIndex + 1) % items.length;
            render();
          }
          return;
        }
        if (ev.name === "enter") {
          const chosen = items[p.selectedIndex];
          state.picker = null;
          refreshAutocomplete();
          render();
          if (chosen && p.onSelect) p.onSelect(chosen);
          return;
        }
        if (ev.name === "backspace" && p.searchable && p.filter.length > 0) {
          updatePickerFilter(p.filter.slice(0, -1));
          return;
        }
      } else if (ev.type === "text") {
        // Quick y/a/n shortcuts on tool approval picker
        if (!p.searchable && p.tone === "warn") {
          const k = ev.text.toLowerCase();
          const quick = k === "y" ? "allow" : k === "a" ? "always" : k === "n" ? "deny" : null;
          if (quick) {
            const chosen = items.find((it) => it.id === quick);
            state.picker = null;
            render();
            if (chosen && p.onSelect) p.onSelect(chosen);
            return;
          }
        }
        if (p.searchable) {
          updatePickerFilter(p.filter + ev.text);
        }
      }
      return;
    }

    // 2. Paste event -> insert verbatim into multi-line editor
    if (ev.type === "paste") {
      insertAtCursor(ev.text);
      return;
    }

    // 3. Printable text
    if (ev.type === "text") {
      insertAtCursor(ev.text);
      return;
    }

    // 4. Control & navigation keys
    switch (ev.name) {
      case "ctrl-c": {
        if (activeAbort) {
          activeAbort.abort();
          return;
        }
        if (state.input.length > 0) {
          state.input = "";
          state.cursor = 0;
          state.autocomplete = null;
          lastSigintAt = Date.now();
          setNotice("Cleared input · press Ctrl+C again to exit", "info", 2000);
          return;
        }
        const now = Date.now();
        if (now - lastSigintAt < 1800) {
          shutdown();
          return;
        }
        lastSigintAt = now;
        setNotice("Press Ctrl+C again or type /exit to quit", "info", 2000);
        return;
      }

      case "ctrl-d": {
        if (!state.input && !state.busy) {
          shutdown();
        }
        return;
      }

      case "escape": {
        if (activeAbort) {
          activeAbort.abort();
          return;
        }
        if (state.autocomplete) {
          state.autocomplete = null;
          state.autocompleteDismissed = true;
          render();
          return;
        }
        if (state.input.length > 0) {
          state.input = "";
          state.cursor = 0;
          render();
        }
        return;
      }

      case "shift-tab": {
        const idx = EFFORT_CYCLE.indexOf(session.effort);
        session.effort = EFFORT_CYCLE[(idx + 1) % EFFORT_CYCLE.length];
        setNotice(`Thinking level: ${session.effort}`, "info", 2000);
        return;
      }

      case "ctrl-l": {
        if (!state.busy) openModelPicker();
        return;
      }

      case "ctrl-p": {
        const list = resolveModelList(session.account);
        if (list.length > 1) {
          const curIdx = list.findIndex((m) => m.id === session.model);
          const next = list[(curIdx + 1) % list.length];
          session.model = next.id;
          setNotice(`Model: ${next.id} (${next.title})`, "info", 2200);
        }
        return;
      }

      case "ctrl-o": {
        state.expandTools = !state.expandTools;
        setNotice(`Tool output preview: ${state.expandTools ? "expanded" : "compact"}`, "info", 2200);
        return;
      }

      case "ctrl-t": {
        session.showThinking = !session.showThinking;
        setNotice(`Thinking blocks: ${session.showThinking ? "visible" : "hidden"}`, "info", 2200);
        return;
      }

      case "ctrl-x": {
        if (!state.lastAssistantText) {
          setNotice("No assistant response to copy yet", "warn", 2200);
        } else {
          const ok = copyToClipboard(state.lastAssistantText);
          setNotice(ok ? "Copied last assistant response" : "Clipboard unavailable", ok ? "ok" : "warn", 2200);
        }
        return;
      }

      case "enter": {
        submitInput();
        return;
      }

      case "newline": {
        insertAtCursor("\n");
        return;
      }

      case "tab": {
        if (state.autocomplete && state.autocomplete.items.length > 0) {
          const item = state.autocomplete.items[state.autocompleteIndex] || state.autocomplete.items[0];
          applyAutocompleteItem(item, false);
        }
        return;
      }

      case "up": {
        if (state.autocomplete && state.autocomplete.items.length > 0) {
          const len = state.autocomplete.items.length;
          state.autocompleteIndex = (state.autocompleteIndex - 1 + len) % len;
          render();
          return;
        }
        // Navigate multiline editor up, or browse input history when on first line
        const before = state.input.slice(0, state.cursor);
        const nlIdx = before.lastIndexOf("\n");
        if (nlIdx >= 0) {
          const col = before.length - nlIdx - 1;
          const prevLineStart = state.input.lastIndexOf("\n", nlIdx - 1) + 1;
          const prevLineLen = nlIdx - prevLineStart;
          state.cursor = prevLineStart + Math.min(col, prevLineLen);
          render();
          return;
        }
        if (state.inputHistory.length > 0) {
          if (state.inputHistoryIdx === -1) {
            state.inputDraftBeforeHistory = state.input;
            state.inputHistoryIdx = state.inputHistory.length - 1;
          } else if (state.inputHistoryIdx > 0) {
            state.inputHistoryIdx -= 1;
          }
          state.input = state.inputHistory[state.inputHistoryIdx];
          state.cursor = state.input.length;
          state.autocompleteDismissed = false;
          refreshAutocomplete();
          render();
        }
        return;
      }

      case "down": {
        if (state.autocomplete && state.autocomplete.items.length > 0) {
          const len = state.autocomplete.items.length;
          state.autocompleteIndex = (state.autocompleteIndex + 1) % len;
          render();
          return;
        }
        const after = state.input.slice(state.cursor);
        const nextNl = after.indexOf("\n");
        if (nextNl >= 0) {
          const lineStart = state.input.lastIndexOf("\n", state.cursor - 1) + 1;
          const col = state.cursor - lineStart;
          const nextStart = state.cursor + nextNl + 1;
          const nextEndRaw = state.input.indexOf("\n", nextStart);
          const nextEnd = nextEndRaw === -1 ? state.input.length : nextEndRaw;
          state.cursor = nextStart + Math.min(col, nextEnd - nextStart);
          render();
          return;
        }
        if (state.inputHistoryIdx >= 0) {
          if (state.inputHistoryIdx < state.inputHistory.length - 1) {
            state.inputHistoryIdx += 1;
            state.input = state.inputHistory[state.inputHistoryIdx];
          } else {
            state.inputHistoryIdx = -1;
            state.input = state.inputDraftBeforeHistory;
          }
          state.cursor = state.input.length;
          state.autocompleteDismissed = false;
          refreshAutocomplete();
          render();
        }
        return;
      }

      case "left": {
        if (state.cursor > 0) {
          state.cursor -= 1;
          refreshAutocomplete();
          render();
        }
        return;
      }

      case "right": {
        if (state.cursor < state.input.length) {
          state.cursor += 1;
          refreshAutocomplete();
          render();
        }
        return;
      }

      case "word-left": {
        let p = state.cursor;
        while (p > 0 && /\s/.test(state.input[p - 1])) p--;
        while (p > 0 && !/\s/.test(state.input[p - 1])) p--;
        state.cursor = p;
        refreshAutocomplete();
        render();
        return;
      }

      case "word-right": {
        let p = state.cursor;
        while (p < state.input.length && !/\s/.test(state.input[p])) p++;
        while (p < state.input.length && /\s/.test(state.input[p])) p++;
        state.cursor = p;
        refreshAutocomplete();
        render();
        return;
      }

      case "home": {
        const lineStart = state.input.lastIndexOf("\n", state.cursor - 1) + 1;
        state.cursor = lineStart;
        refreshAutocomplete();
        render();
        return;
      }

      case "end": {
        const nextNl = state.input.indexOf("\n", state.cursor);
        state.cursor = nextNl === -1 ? state.input.length : nextNl;
        refreshAutocomplete();
        render();
        return;
      }

      case "backspace": {
        if (state.cursor > 0) {
          state.input = state.input.slice(0, state.cursor - 1) + state.input.slice(state.cursor);
          state.cursor -= 1;
          state.autocompleteDismissed = false;
          refreshAutocomplete();
          render();
        }
        return;
      }

      case "delete": {
        if (state.cursor < state.input.length) {
          state.input = state.input.slice(0, state.cursor) + state.input.slice(state.cursor + 1);
          refreshAutocomplete();
          render();
        }
        return;
      }

      case "delete-word": {
        if (state.cursor > 0) {
          let p = state.cursor;
          while (p > 0 && /\s/.test(state.input[p - 1])) p--;
          while (p > 0 && !/\s/.test(state.input[p - 1])) p--;
          state.input = state.input.slice(0, p) + state.input.slice(state.cursor);
          state.cursor = p;
          state.autocompleteDismissed = false;
          refreshAutocomplete();
          render();
        }
        return;
      }

      case "kill-start": {
        const lineStart = state.input.lastIndexOf("\n", state.cursor - 1) + 1;
        state.input = state.input.slice(0, lineStart) + state.input.slice(state.cursor);
        state.cursor = lineStart;
        refreshAutocomplete();
        render();
        return;
      }

      case "kill-end": {
        const nextNl = state.input.indexOf("\n", state.cursor);
        const end = nextNl === -1 ? state.input.length : nextNl;
        state.input = state.input.slice(0, state.cursor) + state.input.slice(end);
        refreshAutocomplete();
        render();
        return;
      }
    }
  };

  // -------------------------------------------------------------------------
  // Lifecycle: raw mode, resize handler, welcome banner, clean teardown
  // -------------------------------------------------------------------------

  const onData = (chunk) => {
    const str = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    const events = parseTerminalInput(str, pasteState);
    for (const ev of events) {
      handleKeyEvent(ev);
      if (closed) break;
    }
  };

  const onResize = () => {
    if (!closed) render();
  };

  const shutdown = () => {
    if (closed) return;
    closed = true;
    if (activeAbort) activeAbort.abort();
    if (spinnerTimer) clearInterval(spinnerTimer);
    if (noticeTimer) clearTimeout(noticeTimer);
    stdin.off("data", onData);
    stdout.off("resize", onResize);
    if (stdin.isTTY && typeof stdin.setRawMode === "function") {
      try {
        stdin.setRawMode(false);
      } catch {
        // Ignore teardown errors.
      }
    }
    stdin.pause();
    // Clear the dynamic bottom editor cleanly and leave scrollback intact.
    let endBuf = SYNC_START;
    if (renderedLineCount > 0) {
      if (renderedCursorRow > 0) endBuf += `\x1b[${renderedCursorRow}A`;
      endBuf += "\r\x1b[J";
    }
    endBuf += SHOW_CURSOR + PASTE_OFF + SYNC_END;
    stdout.write(endBuf);
    exitResolver?.();
  };

  // Initial startup
  state.gitBranch = await detectGitBranch(cwd);
  if (stdin.isTTY && typeof stdin.setRawMode === "function") {
    stdin.setRawMode(true);
  }
  stdin.resume();
  stdout.write(PASTE_ON);
  stdin.on("data", onData);
  stdout.on("resize", onResize);

  const models = resolveModelList(session.account);
  const welcomeLines = renderWelcomeHeader({
    version,
    model: session.model,
    effort: session.effort,
    mode: session.mode,
    account: session.account,
    modelsCount: models.length,
    cwd,
    gitBranch: state.gitBranch,
    width: getCols(),
  });
  commitBlock(welcomeLines);
  refreshQuotaQuietly();

  if (initialPrompt.trim()) {
    void runPromptTurn(initialPrompt);
  }

  await exitPromise;
}
