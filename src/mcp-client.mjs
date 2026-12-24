// Zero-dependency lazy JSON-RPC 2.0 MCP client (stdio + Streamable HTTP) for Gem CLI (MIT)
// Copyright (c) 2026 Olmo Pallaroni

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

const DEFAULT_RPC_TIMEOUT_MS = 25_000;
const DEFAULT_CALL_TIMEOUT_MS = 75_000;
const CMD_HEADER_TTL_MS = 5 * 60_000;

export const MCP_BRIDGE_TOOL_DEFINITIONS = [
  {
    name: "mcp_list_tools",
    description: "List available tools and their JSON schemas on a connected MCP server.",
    parameters: {
      type: "object",
      properties: {
        server: { type: "string", description: "Exact name of the connected MCP server" },
      },
      required: ["server"],
    },
  },
  {
    name: "mcp_call_tool",
    description:
      "Invoke a tool on a connected MCP server. Call mcp_list_tools first if you do not know its exact parameter schema.",
    parameters: {
      type: "object",
      properties: {
        server: { type: "string", description: "Exact name of the connected MCP server" },
        tool: { type: "string", description: "Exact tool name on that MCP server" },
        arguments: { type: "object", description: "Arguments object for the tool" },
      },
      required: ["server", "tool"],
    },
  },
];

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function asStringRecord(val) {
  if (!val || typeof val !== "object" || Array.isArray(val)) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function expandEnvRefs(value) {
  return String(value).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name) => process.env[name] ?? "");
}

function summarizeTarget(cfg) {
  if (cfg.type === "stdio") {
    const base = basename(cfg.command || "");
    const firstArg = (cfg.args || []).find((a) => a && !a.startsWith("-"));
    if (firstArg && /^(?:node|python\d*(?:\.\d+)*|bun|deno|uv|npx|tsx)$/i.test(base)) {
      return `${base} ${basename(firstArg)}`;
    }
    return base || cfg.command || "";
  }
  try {
    const u = new URL(cfg.url);
    const p = u.pathname.replace(/\/+$/, "");
    return p && p !== "/" ? `${u.host}${p}` : u.host;
  } catch {
    return cfg.url || "";
  }
}

function normalizeServerConfig(name, raw, source) {
  if (!name || name === "paseo" || !raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const enabled = raw.enabled !== false && raw.disabled !== true;
  const description = typeof raw.description === "string" && raw.description.trim()
    ? raw.description.trim()
    : undefined;
  const timeoutSec =
    typeof raw.timeout === "number" && Number.isFinite(raw.timeout) && raw.timeout > 0
      ? raw.timeout < 1000
        ? raw.timeout * 1000
        : raw.timeout
      : undefined;

  const rawUrl =
    typeof raw.url === "string"
      ? raw.url.trim()
      : typeof raw.serverUrl === "string"
        ? raw.serverUrl.trim()
        : "";
  if (rawUrl) {
    const type = raw.type === "sse" ? "sse" : "http";
    const headers = asStringRecord(raw.headers);
    const config = {
      type,
      url: rawUrl,
      ...(headers ? { headers } : {}),
    };
    return {
      name,
      transport: type,
      config,
      target: summarizeTarget(config),
      description,
      enabled,
      timeoutMs: timeoutSec,
      source,
    };
  }

  if (typeof raw.command === "string" && raw.command.trim()) {
    const command = raw.command.trim();
    const args = Array.isArray(raw.args)
      ? raw.args.filter((item) => typeof item === "string")
      : undefined;
    const env = asStringRecord(raw.env);
    const config = {
      type: "stdio",
      command,
      ...(args && args.length > 0 ? { args } : {}),
      ...(env ? { env } : {}),
    };
    return {
      name,
      transport: "stdio",
      config,
      target: summarizeTarget(config),
      description,
      enabled,
      timeoutMs: timeoutSec,
      source,
    };
  }

  return null;
}

function loadServersFromFile(filePath, source) {
  const doc = readJsonSafe(filePath);
  const rawMap = doc?.mcpServers || doc?.["mcp-servers"];
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return [];
  const list = [];
  for (const [name, raw] of Object.entries(rawMap)) {
    const parsed = normalizeServerConfig(name, raw, source);
    if (parsed) list.push({ parsed, raw });
  }
  return list;
}

/**
 * Loads Gem CLI MCP servers with clean precedence:
 * 1. Explicit GEM_MCP_CONFIG / MCPSLY_GEMINI_MCP_CONFIG env override
 * 2. User config: ~/.gem/mcp.json (or fallback to Antigravitly's MCPsly-synced mcp.json, then ~/.agents/mcps/mcp.json)
 * 3. Project overlay: <cwd>/.gem/mcp.json (may add servers or disable user servers via `{ enabled: false }`)
 * 4. Persisted ~/.gem/config.json disabledMcps overrides
 */
export function loadGemMcpConfig({
  gemHome = process.env.GEM_HOME?.trim() || join(homedir(), ".gem"),
  paseoHome = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo"),
  cwd = process.cwd(),
  disabledMcps = [],
  env = process.env,
} = {}) {
  const map = new Map();
  const sources = [];
  const disabledSet = new Set(Array.isArray(disabledMcps) ? disabledMcps : []);

  const envPath = env.GEM_MCP_CONFIG?.trim() || env.MCPSLY_GEMINI_MCP_CONFIG?.trim() || "";
  if (envPath) {
    sources.push(envPath);
    for (const { parsed } of loadServersFromFile(envPath, envPath)) {
      map.set(parsed.name, parsed);
    }
  } else {
    const gemMcpPath = join(gemHome, "mcp.json");
    const antigravitlyMcpPath = join(paseoHome, "plugin-data", "antigravitly", "mcp.json");
    const canonicalMcpPath = join(homedir(), ".agents", "mcps", "mcp.json");

    // Pick the highest-precedence user catalog so MCPsly-disabled servers are not resurrected.
    const userPath = existsSync(gemMcpPath)
      ? gemMcpPath
      : existsSync(antigravitlyMcpPath)
        ? antigravitlyMcpPath
        : existsSync(canonicalMcpPath)
          ? canonicalMcpPath
          : null;

    if (userPath) {
      sources.push(userPath);
      for (const { parsed } of loadServersFromFile(userPath, userPath)) {
        map.set(parsed.name, parsed);
      }
    }

    const projectPath = cwd ? join(cwd, ".gem", "mcp.json") : "";
    if (projectPath && existsSync(projectPath)) {
      sources.push(projectPath);
      const doc = readJsonSafe(projectPath);
      const rawMap = doc?.mcpServers || doc?.["mcp-servers"] || {};
      for (const [name, raw] of Object.entries(rawMap)) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        if ((raw.enabled === false || raw.disabled === true) && !raw.url && !raw.serverUrl && !raw.command) {
          const existing = map.get(name);
          if (existing) existing.enabled = false;
          continue;
        }
        const parsed = normalizeServerConfig(name, raw, projectPath);
        if (parsed) map.set(parsed.name, parsed);
      }
    }
  }

  for (const entry of map.values()) {
    if (disabledSet.has(entry.name)) {
      entry.enabled = false;
    }
  }

  return {
    sources,
    configPath: join(gemHome, "mcp.json"),
    servers: map,
  };
}

export function saveGemMcpServer(gemHome, name, entry) {
  const cleanName = String(name || "").trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(cleanName) || cleanName === "paseo") {
    throw new Error('MCP server name must match /^[A-Za-z0-9_-]{1,64}$/ and cannot be "paseo".');
  }
  const filePath = join(gemHome, "mcp.json");
  const existing = readJsonSafe(filePath) || {};
  const mapKey = existing["mcp-servers"] && !existing.mcpServers ? "mcp-servers" : "mcpServers";
  const current =
    existing[mapKey] && typeof existing[mapKey] === "object" && !Array.isArray(existing[mapKey])
      ? { ...existing[mapKey] }
      : {};
  current[cleanName] = entry;
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.gem.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ ...existing, [mapKey]: current }, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tmp, filePath);
  return filePath;
}

export function removeGemMcpServer(gemHome, name) {
  const cleanName = String(name || "").trim();
  const filePath = join(gemHome, "mcp.json");
  if (!existsSync(filePath)) return false;
  const existing = readJsonSafe(filePath);
  if (!existing || typeof existing !== "object") return false;
  let removed = false;
  const next = { ...existing };
  for (const key of ["mcpServers", "mcp-servers"]) {
    if (next[key] && typeof next[key] === "object" && !Array.isArray(next[key])) {
      const copy = { ...next[key] };
      if (Object.prototype.hasOwnProperty.call(copy, cleanName)) {
        delete copy[cleanName];
        next[key] = copy;
        removed = true;
      }
    }
  }
  if (removed) {
    const tmp = `${filePath}.gem.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, filePath);
  }
  return removed;
}

class StdioMcpConnection {
  constructor(cfg, timeoutMs) {
    this.cfg = cfg;
    this.callTimeoutMs = timeoutMs || DEFAULT_CALL_TIMEOUT_MS;
    this.child = null;
    this.nextId = 1;
    this.buffer = "";
    this.initialized = false;
    this.pending = new Map();
    this.lastError = null;
  }

  isConnected() {
    return Boolean(this.initialized && this.child && this.child.exitCode === null && !this.child.killed);
  }

  ensureProcess() {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    const child = spawn(this.cfg.command, this.cfg.args || [], {
      env: { ...process.env, ...(this.cfg.env || {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.initialized = false;
    this.buffer = "";
    const failAll = (reason) => {
      this.lastError = reason;
      for (const [id, waiter] of this.pending) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(reason));
        this.pending.delete(id);
      }
    };
    child.stdin.on("error", (err) => failAll(err.message));
    child.stdout.on("error", (err) => failAll(err.message));
    child.stderr.on("error", () => {});
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      this.buffer += chunk;
      let nl;
      while ((nl = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (typeof msg.id === "number") {
            const waiter = this.pending.get(msg.id);
            if (waiter) {
              this.pending.delete(msg.id);
              clearTimeout(waiter.timer);
              if (msg.error) {
                waiter.reject(new Error(msg.error.message || `MCP error ${msg.error.code ?? ""}`));
              } else {
                waiter.resolve(msg.result);
              }
            }
          }
        } catch {
          // Ignore non-JSON stdout lines emitted during MCP startup.
        }
      }
    });
    child.on("error", (err) => failAll(err.message));
    child.on("close", (code) => {
      failAll(`MCP server exited (code ${code ?? "null"})`);
      if (this.child === child) {
        this.child = null;
        this.initialized = false;
      }
    });
    return child;
  }

  rpc(method, params, timeoutMs = DEFAULT_RPC_TIMEOUT_MS, signal) {
    const child = this.ensureProcess();
    const id = this.nextId++;
    const line = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    return new Promise((resolve, reject) => {
      const cleanupAbort = () => {
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        const waiter = this.pending.get(id);
        if (waiter) {
          this.pending.delete(id);
          clearTimeout(waiter.timer);
          reject(new Error(`MCP ${method} aborted`));
        }
      };
      if (signal?.aborted) {
        reject(new Error(`MCP ${method} aborted`));
        return;
      }
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        cleanupAbort();
        this.pending.delete(id);
        reject(new Error(`MCP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          cleanupAbort();
          resolve(v);
        },
        reject: (e) => {
          cleanupAbort();
          reject(e);
        },
        timer,
      });
      try {
        child.stdin.write(line, "utf8", (err) => {
          if (!err) return;
          const waiter = this.pending.get(id);
          if (waiter) {
            this.pending.delete(id);
            clearTimeout(waiter.timer);
            cleanupAbort();
            waiter.reject(err);
          }
        });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        cleanupAbort();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async initialize(signal) {
    if (this.initialized && this.child && this.child.exitCode === null && !this.child.killed) {
      return;
    }
    await this.rpc(
      "initialize",
      {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "gem-cli", version: "1.3.0" },
      },
      DEFAULT_RPC_TIMEOUT_MS,
      signal,
    );
    try {
      this.child?.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`,
        "utf8",
      );
    } catch {
      // Best-effort notification.
    }
    this.initialized = true;
    this.lastError = null;
  }

  async listTools(signal) {
    await this.initialize(signal);
    return this.rpc("tools/list", {}, DEFAULT_RPC_TIMEOUT_MS, signal);
  }

  async callTool(name, args, signal) {
    await this.initialize(signal);
    return this.rpc("tools/call", { name, arguments: args }, this.callTimeoutMs, signal);
  }

  close() {
    const child = this.child;
    this.child = null;
    this.initialized = false;
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("MCP connection closed"));
      this.pending.delete(id);
    }
    if (child && !child.killed) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited child.
      }
    }
  }
}

class HttpMcpConnection {
  constructor(cfg, timeoutMs) {
    this.cfg = cfg;
    this.callTimeoutMs = timeoutMs || DEFAULT_CALL_TIMEOUT_MS;
    this.sessionId = null;
    this.protocolVersion = "2024-11-05";
    this.initialized = false;
    this.nextId = 1;
    this.cmdCache = new Map();
    this.lastError = null;
  }

  isConnected() {
    return this.initialized;
  }

  resolveHeaders(forceRefresh = false) {
    const out = {};
    const rawHeaders = this.cfg.headers || {};
    const now = Date.now();
    for (const [k, v] of Object.entries(rawHeaders)) {
      const trimmed = String(v).trim();
      if (!trimmed) continue;
      if (trimmed.startsWith("!")) {
        const cached = this.cmdCache.get(trimmed);
        if (!forceRefresh && cached && now - cached.ts < CMD_HEADER_TTL_MS) {
          out[k] = cached.value;
        } else {
          const resolved = execFileSync("/bin/sh", ["-c", trimmed.slice(1)], {
            encoding: "utf8",
            timeout: 10_000,
            stdio: ["ignore", "pipe", "ignore"],
          }).trim();
          if (resolved) {
            this.cmdCache.set(trimmed, { value: resolved, ts: now });
            out[k] = resolved;
          }
        }
      } else {
        const expanded = expandEnvRefs(v);
        if (expanded.trim()) out[k] = expanded;
      }
    }
    return out;
  }

  async rpc(method, params, timeoutMs = DEFAULT_RPC_TIMEOUT_MS, signal, attempt = 0) {
    const id = this.nextId++;
    const authHeaders = this.resolveHeaders(attempt > 0);
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...authHeaders,
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    if (this.protocolVersion) headers["MCP-Protocol-Version"] = this.protocolVersion;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw new Error(`MCP ${method} aborted`);
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const res = await fetch(this.cfg.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: controller.signal,
      });

      if (res.status === 401 && attempt === 0) {
        return this.rpc(method, params, timeoutMs, signal, 1);
      }

      const sid = res.headers.get("mcp-session-id");
      if (sid) this.sessionId = sid;

      const text = await res.text();
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 240)}`);
      }
      const trimmed = text.trim();
      if (!trimmed) return {};

      let parsed = null;
      if (trimmed.startsWith("{")) {
        parsed = JSON.parse(trimmed);
      } else {
        for (const line of trimmed.split(/\r?\n/)) {
          if (!line.startsWith("data:")) continue;
          const body = line.slice(5).trim();
          if (!body || body === "[DONE]") continue;
          try {
            const obj = JSON.parse(body);
            if ("result" in obj || "error" in obj) parsed = obj;
          } catch {
            // Keep scanning SSE lines.
          }
        }
      }
      if (!parsed) throw new Error("MCP HTTP server returned an unreadable JSON-RPC response.");
      if (parsed.error) throw new Error(parsed.error.message || "MCP HTTP RPC error");
      return parsed.result;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  async initialize(signal) {
    if (this.initialized) return;
    try {
      const res = await this.rpc(
        "initialize",
        {
          protocolVersion: this.protocolVersion,
          capabilities: {},
          clientInfo: { name: "gem-cli", version: "1.3.0" },
        },
        DEFAULT_RPC_TIMEOUT_MS,
        signal,
      );
      if (typeof res?.protocolVersion === "string" && res.protocolVersion) {
        this.protocolVersion = res.protocolVersion;
      }
    } catch {
      // Some stateless HTTP MCP endpoints do not require initialize; allow tools/list to proceed.
    }
    this.initialized = true;
    this.lastError = null;
  }

  async listTools(signal) {
    await this.initialize(signal);
    return this.rpc("tools/list", {}, DEFAULT_RPC_TIMEOUT_MS, signal);
  }

  async callTool(name, args, signal) {
    await this.initialize(signal);
    return this.rpc("tools/call", { name, arguments: args }, this.callTimeoutMs, signal);
  }

  close() {
    this.sessionId = null;
    this.initialized = false;
    this.cmdCache.clear();
  }
}

export class GemMcpHub {
  constructor(serversMap = new Map()) {
    this.servers = new Map(serversMap);
    this.conns = new Map();
    this.cachedToolLists = new Map();
    this.lastErrors = new Map();
  }

  replaceServers(serversMap) {
    this.close();
    this.servers = new Map(serversMap);
    this.cachedToolLists.clear();
    this.lastErrors.clear();
  }

  listServers() {
    return [...this.servers.values()].map((entry) => {
      const conn = this.conns.get(entry.name);
      const tools = this.cachedToolLists.get(entry.name);
      return {
        ...entry,
        connected: Boolean(conn?.isConnected()),
        toolCount: Array.isArray(tools) ? tools.length : null,
        lastError: this.lastErrors.get(entry.name) ?? conn?.lastError ?? null,
      };
    });
  }

  listEnabledServers() {
    return [...this.servers.values()].filter((s) => s.enabled);
  }

  setEnabled(name, enabled) {
    const entry = this.servers.get(name);
    if (!entry) return false;
    entry.enabled = Boolean(enabled);
    if (!entry.enabled) {
      this.conns.get(name)?.close();
      this.conns.delete(name);
    }
    return true;
  }

  getConnection(entry) {
    let conn = this.conns.get(entry.name);
    if (!conn) {
      conn =
        entry.config.type === "stdio"
          ? new StdioMcpConnection(entry.config, entry.timeoutMs)
          : new HttpMcpConnection(entry.config, entry.timeoutMs);
      this.conns.set(entry.name, conn);
    }
    return conn;
  }

  async reconnect(serverName, signal) {
    const targets = serverName
      ? [this.servers.get(serverName)].filter(Boolean)
      : this.listEnabledServers();
    if (serverName && targets.length === 0) {
      return [{ name: serverName, ok: false, error: `Unknown MCP server "${serverName}".` }];
    }
    const results = [];
    for (const entry of targets) {
      const prev = this.conns.get(entry.name);
      if (prev) {
        prev.close();
        this.conns.delete(entry.name);
      }
      this.cachedToolLists.delete(entry.name);
      this.lastErrors.delete(entry.name);
      if (!entry.enabled) {
        results.push({ name: entry.name, ok: true, skipped: true, toolCount: 0 });
        continue;
      }
      try {
        const res = await this.getConnection(entry).listTools(signal);
        const tools = Array.isArray(res?.tools) ? res.tools : [];
        this.cachedToolLists.set(entry.name, tools);
        results.push({ name: entry.name, ok: true, toolCount: tools.length });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastErrors.set(entry.name, msg);
        results.push({ name: entry.name, ok: false, error: msg });
      }
    }
    return results;
  }

  async listToolsRaw(serverName, signal) {
    const entry = this.servers.get(serverName);
    if (!entry) {
      throw new Error(
        `Unknown MCP server "${serverName}". Available: ${this.listEnabledServers().map((s) => s.name).join(", ") || "(none)"}`,
      );
    }
    if (!entry.enabled) {
      throw new Error(`MCP server "${serverName}" is disabled.`);
    }
    const result = await this.getConnection(entry).listTools(signal);
    const tools = Array.isArray(result?.tools) ? result.tools : [];
    this.cachedToolLists.set(serverName, tools);
    this.lastErrors.delete(serverName);
    return tools;
  }

  async listTools(serverName, signal) {
    try {
      const tools = await this.listToolsRaw(serverName, signal);
      const compact = tools.map((t) => ({
        name: t.name,
        ...(typeof t.description === "string" ? { description: t.description.slice(0, 180) } : {}),
        inputSchema: t.inputSchema,
      }));
      return { ok: true, output: JSON.stringify(compact, null, 2).slice(0, 22_000) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastErrors.set(serverName, msg);
      return { ok: false, output: `MCP list_tools failed on "${serverName}": ${msg}` };
    }
  }

  async callTool(serverName, toolName, args = {}, signal) {
    const entry = this.servers.get(serverName);
    if (!entry) {
      return {
        ok: false,
        output: `Unknown MCP server "${serverName}". Available: ${this.listEnabledServers().map((s) => s.name).join(", ") || "(none)"}`,
      };
    }
    if (!entry.enabled) {
      return { ok: false, output: `MCP server "${serverName}" is disabled.` };
    }
    try {
      const result = await this.getConnection(entry).callTool(toolName, args, signal);
      this.lastErrors.delete(serverName);
      const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
      const isErr = Boolean(result?.isError);
      return { ok: !isErr, output: text.slice(0, 22_000) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastErrors.set(serverName, msg);
      return { ok: false, output: `MCP call_tool "${serverName}.${toolName}" failed: ${msg}` };
    }
  }

  formatConnectedSummary() {
    const enabled = this.listEnabledServers();
    if (enabled.length === 0) return "";
    const lines = enabled.map(
      (s) => `- ${s.name} (${s.transport}): ${s.description || s.target}`,
    );
    return [
      "[Connected MCP Servers]",
      "You have access to these MCP servers via `mcp_list_tools` and `mcp_call_tool`:",
      ...lines,
    ].join("\n");
  }

  close() {
    for (const conn of this.conns.values()) conn.close();
    this.conns.clear();
  }
}
