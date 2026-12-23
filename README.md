<p align="center">
  <img src="assets/icon.png" alt="Gem icon" width="96" height="96" />
</p>

<h1 align="center">Gem</h1>

<p align="center">
  <strong>Standalone interactive Gemini coding agent CLI &amp; OpenAI-compatible local gateway — zero dependencies.</strong>
</p>

<p align="center">
  Works 100% standalone on macOS, Linux, and Windows (no Paseo or external runtime required) — and pairs seamlessly with <a href="https://github.com/iolmoapp/antigravitly">Antigravitly</a>, Codex, Pi, and OpenCode.<br />
  Zero Python · Zero <code>curl</code> subprocesses · Zero npm runtime dependencies · MIT License.
</p>

<p align="center">
  <img src="assets/hero.png" alt="Gem CLI &amp; OpenAI Gateway Overview" width="100%" />
</p>

## Why Gem?

Traditional Gemini Web wrappers spawn Python interpreters and `curl` subprocesses on every turn, stall for 75+ seconds on Pro models in webchannel `chat` mode, and leave dozens of cluttered conversations in your Gemini app history during agentic tool loops.

**Gem** replaces the entire stack with a lean, speed-oriented native Node.js 22+ runtime:

- **9.5× faster `gemini-neon` tool calls (`9.78s` vs `92.7s`):** Empirically tuned BG3 WebChannel v8 routing (`remy` when `/agent` is supported), immediate `STATE_COMPLETE` / `COMPLETED` settlement, and a persistent keepalive TLS pool (`https.Agent`).
- **39 ms Chromium cookie + WAL extraction:** Uses Node 22's built-in `node:sqlite` (`DatabaseSync`) with an ephemeral `Cookies` + `-wal` + `-shm` copy and cached OS keychain keys—never locks running browsers and captures fresh rotated `__Secure-1PSIDTS` tokens immediately.
- **Zero leftover Gemini app chats:** Automatically deletes every ephemeral conversation via `GzXR5e` immediately on completion, plus idempotent `3.5s` and `12s` sweeps to catch late-committed Remy sidebar entries.
- **OpenAI Chat &amp; Responses gateway (`127.0.0.1:18081/v1`):** Exposes `/health`, `/v1/models`, `/v1/chat/completions` (streaming SSE + `reasoning_content` + `tool_calls`), and `/v1/responses` (Codex-ready) with a nonce-tagged streaming XML tool bridge and local-host override against Google Drive refusals.
- **Google 3-tier reasoning alignment:** Maps `low`, `medium`, and `high` (default `high`) directly to native protobuf `x-goog-ext-525001261-bin` headers, with automatic 200k-character prompt compaction guardrails.
- **Pi-style interactive terminal TUI (`gem`):** Type `gem` to launch a framed, thinking-colored multi-line editor with live `/` slash-command & argument autocomplete, `@file` fuzzy path completion, inline pickers (`Ctrl+L` model, `Shift+Tab` thinking level, `/mode`, `/account`, tool approval), rendered Markdown, collapsible thinking blocks (`Ctrl+T`), compact/expandable tool cards (`Ctrl+O`), `!`/`!!` shell escape, live 2-line footer (cwd, git branch, context %, 5h quota), non-interactive `-p`/`--print`, and `gem update`.

<p align="center">
  <img src="assets/benchmarks.png" alt="Gem Speed Benchmarks &amp; Architecture" width="100%" />
</p>

## Installation

### macOS &amp; Linux

```bash
curl -fsSL https://raw.githubusercontent.com/iolmoapp/gem/main/install.sh | bash
gem --version
```

> Installs cleanly to `~/.local/share/gem` and `~/.local/bin/gem` without ever touching macOS's `/usr/bin/gem`.

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/iolmoapp/gem/main/install.ps1 | iex
gem --version
```

> **Standalone &amp; zero-config:** Works completely standalone in any terminal — on first launch `gem` automatically detects an active Gemini session in Chrome, Arc, Brave, Edge, Chromium, or Vivaldi (or run `gem login --cookie "<Copy as cURL>"` on Windows/Firefox/Safari/headless). If you also use [Antigravitly](https://github.com/iolmoapp/antigravitly) in Paseo, `gem` automatically shares its connected Google accounts too.

## CLI Usage

```bash
# Launch the interactive Gemini coding agent in the current directory (auto-detects browser login on first run)
gem

# Authenticate standalone (auto-detects installed Chromium browsers, or pass --browser / --cookie / Copy as cURL)
gem login
gem login --browser arc --profile Default --slot 0
gem login --cookie "<Cookie header or Copy as cURL from gemini.google.com>"

# Run a single non-interactive prompt (streams output and auto-deletes the ephemeral chat)
gem -p -m gemini-neon -e high "Summarize the OAuth PKCE flow in 3 bullets"

# Check status, manage multiple standalone accounts, models, and live 5h/weekly quotas
gem status
gem accounts
gem accounts --default you@gmail.com
gem models
gem usage

# Update gem CLI to the latest version from GitHub
gem update

# Start the standalone OpenAI-compatible local gateway
gem gateway --port 18081 --key your-local-secret
```

## Library Usage (ESM)

```js
import {
  extractChromiumGoogleCookies,
  syncGeminiSessionState,
  streamGemTurn,
} from "@iolmoapp/gem";

const { cookie } = await extractChromiumGoogleCookies("chrome", "Default");
const state = await syncGeminiSessionState({ cookie, slot: "0" });
const result = await streamGemTurn({
  prompt: "Explain WebChannel framing in 2 sentences.",
  state,
  cookie,
  modelId: "gemini-neon",
  effort: "high",
  autoDelete: true,
  awaitDelete: true,
});
console.log(result.text);
```

## Development &amp; Tests

```bash
npm test
```

## License

MIT © 2026 [Olmo Pallaroni](https://github.com/iolmoapp). See [LICENSE](LICENSE).
