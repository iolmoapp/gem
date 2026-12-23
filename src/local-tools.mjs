// Gem — Local filesystem & shell tools for interactive CLI sessions (MIT)
// Copyright (c) 2026 Olmo Pallaroni

import { spawn } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { access, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

const MAX_READ_BYTES = 128 * 1024;
const MAX_SHELL_OUTPUT_CHARS = 24 * 1024;
const MAX_SEARCH_MATCHES = 80;
const IGNORED_SEARCH_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
  "__pycache__",
]);

export const LOCAL_TOOL_DEFINITIONS = [
  {
    name: "read_file",
    description: "Read the text contents of a local file on the host computer.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or workspace-relative file path" },
        start_line: { type: "number", description: "Optional 1-indexed start line" },
        end_line: { type: "number", description: "Optional 1-indexed end line (inclusive)" },
      },
      required: ["path"],
    },
  },
  {
    name: "edit_file",
    description:
      "Replace an exact target substring in an existing local file with replacement text. Read the file first to get the exact target text.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or workspace-relative file path" },
        target: { type: "string", description: "Exact existing text in the file to replace" },
        replacement: { type: "string", description: "Replacement text" },
      },
      required: ["path", "target", "replacement"],
    },
  },
  {
    name: "write_file",
    description: "Create a new local file, overwrite an existing file, or append to a file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or workspace-relative file path" },
        content: { type: "string", description: "Full text content to write or append" },
        append: { type: "boolean", description: "If true, append instead of overwriting" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "list_dir",
    description: "List files and subdirectories in a local directory.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path (defaults to current working directory)" },
      },
    },
  },
  {
    name: "search_files",
    description: "Search for a text substring (case-insensitive) inside files under a directory.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text to search for" },
        path: { type: "string", description: "Directory to search (defaults to current working directory)" },
      },
      required: ["query"],
    },
  },
  {
    name: "run_command",
    description: "Run a shell command on the local computer and return stdout, stderr, and exit code.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command string to execute" },
        cwd: { type: "string", description: "Optional working directory" },
        timeout_ms: { type: "number", description: "Optional timeout in ms (default 30000, max 120000)" },
      },
      required: ["command"],
    },
  },
];

export function isMutatingLocalTool(name) {
  return name === "edit_file" || name === "write_file" || name === "run_command";
}

async function fileExists(filePath) {
  try {
    await access(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveLocalToolPath(rawPath, sessionCwd) {
  const trimmed = String(rawPath ?? "").trim().replace(/^@/, "");
  if (!trimmed) return sessionCwd || homedir();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  if (isAbsolute(trimmed)) return trimmed;
  const base = sessionCwd?.trim() || process.cwd();
  const resolved = resolve(base, trimmed);
  if (await fileExists(resolved)) return resolved;
  if (process.platform !== "win32") {
    const rooted = `/${trimmed}`;
    if (await fileExists(rooted)) return rooted;
  }
  return resolved;
}

function execShell(command, cwd, timeoutMs, signal) {
  return new Promise((resolvePromise) => {
    const isWin = process.platform === "win32";
    const shell = isWin
      ? process.env.COMSPEC || "cmd.exe"
      : existsSync("/bin/zsh")
        ? "/bin/zsh"
        : existsSync("/bin/bash")
          ? "/bin/bash"
          : "/bin/sh";
    const shellArgs = isWin
      ? ["/d", "/s", "/c", command]
      : shell.endsWith("/sh")
        ? ["-c", command]
        : ["-lc", command];
    const child = spawn(shell, shellArgs, {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let combined = "";
    let timedOut = false;
    let settled = false;

    const append = (chunk) => {
      if (combined.length >= MAX_SHELL_OUTPUT_CHARS) return;
      combined += chunk.toString("utf8");
      if (combined.length > MAX_SHELL_OUTPUT_CHARS) {
        combined = `${combined.slice(0, MAX_SHELL_OUTPUT_CHARS)}\n... [truncated]`;
      }
    };

    const killChild = () => {
      try {
        child.kill("SIGTERM");
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already exited.
          }
        }, 1500);
      } catch {
        // Already exited.
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    const onAbort = () => killChild();
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise({ exitCode: 1, output: err.message, timedOut });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise({ exitCode: code, output: combined.trimEnd(), timedOut });
    });
  });
}

async function recursiveSearch(dir, queryLower, matches, depth = 0) {
  if (depth > 8 || matches.length >= MAX_SEARCH_MATCHES) return;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (matches.length >= MAX_SEARCH_MATCHES) break;
    if (entry.isDirectory()) {
      if (IGNORED_SEARCH_DIRS.has(entry.name)) continue;
      await recursiveSearch(join(dir, entry.name), queryLower, matches, depth + 1);
      continue;
    }
    if (!entry.isFile()) continue;
    const filePath = join(dir, entry.name);
    const info = await stat(filePath).catch(() => null);
    if (!info || info.size > 512 * 1024) continue;
    const text = await readFile(filePath, "utf8").catch(() => null);
    if (!text || text.includes("\0")) continue;
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(queryLower)) {
        matches.push(`${filePath}:${i + 1}: ${lines[i].trim().slice(0, 180)}`);
        if (matches.length >= MAX_SEARCH_MATCHES) break;
      }
    }
  }
}

export async function executeLocalTool(name, args, sessionCwd, signal) {
  const effectiveCwd = sessionCwd?.trim() || process.cwd();

  if (name === "read_file") {
    const rawPath = typeof args.path === "string" ? args.path : "";
    if (!rawPath.trim()) return { ok: false, output: "Error: 'path' is required." };
    const filePath = await resolveLocalToolPath(rawPath, effectiveCwd);
    try {
      const info = await stat(filePath);
      if (info.isDirectory()) {
        return { ok: false, output: `Error: ${filePath} is a directory. Use list_dir instead.` };
      }
      const rawBuf = await readFile(filePath);
      const truncated = rawBuf.length > MAX_READ_BYTES;
      const text = (truncated ? rawBuf.subarray(0, MAX_READ_BYTES) : rawBuf).toString("utf8");
      const lines = text.split("\n");
      const start =
        typeof args.start_line === "number" && Number.isFinite(args.start_line)
          ? Math.max(1, Math.floor(args.start_line))
          : 1;
      const end =
        typeof args.end_line === "number" && Number.isFinite(args.end_line)
          ? Math.min(lines.length, Math.max(start, Math.floor(args.end_line)))
          : lines.length;
      const sliced = lines.slice(start - 1, end).join("\n");
      const footer = truncated ? `\n... [truncated at ${MAX_READ_BYTES} bytes of ${rawBuf.length}]` : "";
      return {
        ok: true,
        output: `File: ${filePath} (lines ${start}-${end} of ${lines.length})\n${sliced}${footer}`,
      };
    } catch (err) {
      return { ok: false, output: `Error reading ${filePath}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  if (name === "edit_file") {
    const rawPath = typeof args.path === "string" ? args.path : "";
    const target = typeof args.target === "string" ? args.target : "";
    const replacement = typeof args.replacement === "string" ? args.replacement : "";
    const filePath = await resolveLocalToolPath(rawPath, effectiveCwd);
    if (!rawPath.trim() || !target) {
      return { ok: false, output: "Error: 'path' and non-empty 'target' are required." };
    }
    try {
      const existing = await readFile(filePath, "utf8");
      if (!existing.includes(target)) {
        return {
          ok: false,
          output: `Error: target string was not found verbatim in ${filePath}. Read the file first and copy exact text.`,
        };
      }
      const next = existing.replace(target, () => replacement);
      await writeFile(filePath, next, "utf8");
      return { ok: true, output: `Updated ${filePath} successfully (${next.length} bytes).` };
    } catch (err) {
      return { ok: false, output: `Error editing ${filePath}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  if (name === "write_file") {
    const rawPath = typeof args.path === "string" ? args.path : "";
    const content = typeof args.content === "string" ? args.content : "";
    const append = args.append === true;
    const filePath = await resolveLocalToolPath(rawPath, effectiveCwd);
    if (!rawPath.trim()) return { ok: false, output: "Error: 'path' is required." };
    try {
      await mkdir(dirname(filePath), { recursive: true });
      if (append) {
        const prev = await readFile(filePath, "utf8").catch(() => "");
        await writeFile(filePath, prev + content, "utf8");
      } else {
        await writeFile(filePath, content, "utf8");
      }
      return { ok: true, output: `${append ? "Appended to" : "Wrote"} ${filePath} (${content.length} chars).` };
    } catch (err) {
      return { ok: false, output: `Error writing ${filePath}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  if (name === "list_dir") {
    const rawPath = typeof args.path === "string" && args.path.trim() ? args.path : effectiveCwd;
    const dirPath = await resolveLocalToolPath(rawPath, effectiveCwd);
    try {
      const entries = await readdir(dirPath, { withFileTypes: true });
      const formatted = entries
        .slice(0, 200)
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .sort();
      return { ok: true, output: `Directory ${dirPath} (${entries.length} entries):\n${formatted.join("\n")}` };
    } catch (err) {
      return { ok: false, output: `Error listing ${dirPath}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  if (name === "search_files") {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    const rawPath = typeof args.path === "string" && args.path.trim() ? args.path : effectiveCwd;
    const dirPath = await resolveLocalToolPath(rawPath, effectiveCwd);
    if (!query) return { ok: false, output: "Error: 'query' is required." };
    const matches = [];
    await recursiveSearch(dirPath, query.toLowerCase(), matches);
    return {
      ok: true,
      output: matches.length > 0 ? matches.join("\n") : `No matches for "${query}" under ${dirPath}.`,
    };
  }

  if (name === "run_command") {
    const command = typeof args.command === "string" ? args.command.trim() : "";
    const rawCwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd : effectiveCwd;
    const cmdCwd = await resolveLocalToolPath(rawCwd, effectiveCwd);
    const timeoutMs =
      typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
        ? Math.max(1000, Math.min(120_000, Math.floor(args.timeout_ms)))
        : 30_000;
    if (!command) return { ok: false, output: "Error: 'command' is required." };
    const res = await execShell(command, cmdCwd, timeoutMs, signal);
    const output = res.timedOut
      ? `Command timed out after ${timeoutMs}ms.\n${res.output}`
      : res.output || `(exit code ${res.exitCode ?? 0}, no output)`;
    return { ok: res.exitCode === 0 && !res.timedOut, output };
  }

  return { ok: false, output: `Error: unknown tool "${name}".` };
}
