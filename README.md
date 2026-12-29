# `@vifaya/mcp-server`

Official open-source **MCP Server (stdio)** and **Voice-to-AI Agent CLI** for [VIFAYA](https://vifaya.app) circular smart badges — zero third-party runtime dependencies (Node.js 22+ native `WebSocket` & `fetch`).

## Cloud Remote MCP (Zero-Install OAuth 2.1 · Recommended)

For most AI clients that support **Streamable HTTP MCP** and **OAuth 2.1**, you do not need to install Node.js or manage local tokens — connect directly to the official endpoint:

```
https://vifaya.app/mcp
```

See [vifaya.app/ai](https://vifaya.app/ai) for one-click setup guides across Claude, Codex, Antigravity, Cursor, and other MCP-compatible clients.

---

## Local MCP & K1 Voice Wake-Up (Zero-Config In-MCP Pairing)

Use `@vifaya/mcp-server` locally when you want **local-first direct loopback routing** (HMAC-SHA256 authenticated), custom local scripts, or **K1 hardware voice wake-up** for local AI CLIs:

1. Register the secret-free MCP server once (works even before pairing — no restart needed after pairing!):
   ```bash
   # Codex
   codex mcp add vifaya -- npx -y @vifaya/mcp-server mcp --profile production-codex

   # Claude Code
   claude mcp add vifaya -- npx -y @vifaya/mcp-server mcp --profile production-claude

   # Gemini CLI
   gemini mcp add vifaya npx -y @vifaya/mcp-server mcp --profile production-gemini
   ```
2. Open **VIFAYA Desktop** (macOS / Windows) → **Device Settings → Connect AI Assistant → Local K1 voice wake-up**, then tell your AI: *"Connect my VIFAYA badge"*.
3. The AI calls `badge_connect_start` and shows a 6-digit code. Verify it in VIFAYA Desktop and click **Allow Connection**.
4. Tell your AI you approved it. It calls `badge_connect_finish`, saves credentials locally to `~/.vifaya/credentials.json` (`0600`), and hot-reloads your badge immediately — with **local-first direct loopback routing** and automatic Cloud Relay fallback.

Prefer CLI-driven setup? `connect start` / `connect finish` and `badge <cmd>` remain fully supported.

---

## Available MCP Tools & Resources

| Tool / Resource | Purpose |
| --- | --- |
| `badge_list_devices` | List all paired badges with stable aliases (`dev_1`, `dev_2`, …), online status, battery, and voice capability |
| `badge_get_status` / `vifaya://badge/status` | Live online presence, BLE host, battery, and active processors |
| `badge_wait_voice_command` / `vifaya://badge/inbox` | Wait for K1 long-press voice commands (with MCP `notifications/message` push) |
| `badge_show_text` | Display persistent text, full-screen single emoji, or auto-scrolling marquee on the 360×360 circular screen |
| `badge_show_image` | Push a local PNG/JPEG/GIF (`<= 4MB`, no remote URLs) to the badge |
| `badge_update_progress` | Animate the outer circular progress ring (`idle \| thinking \| running \| done \| error`) and optional result card |
| `badge_ask_choice` | Present 1–3 concise options on the badge and wait for K1/K2/touch selection |
| `badge_ask_confirm` | Request physical K1 Approve / K2 Cancel confirmation on the badge |
| `badge_notify` | Push a circular notification or readable message card |
| `badge_set_reminder` | Set or cancel a 1s–24h countdown timer on the badge |
| `workspace_get_timeline` | Dynamically exposed only when the active credential has `workspace:read` scope |

---

## Multi-Device Support

One profile can manage multiple badges under the same VIFAYA account. Each paired badge receives a stable alias (`dev_1`, `dev_2`, …) without exposing raw device IDs or tokens to the LLM:

- Every `badge_*` tool accepts an optional `device` parameter (`"dev_1"` or unique friendly name); omit it to target the default badge.
- Pairing a new badge hot-reloads into the running MCP server automatically.

---

## Background K1 Voice Agent (`agent`)

Passive MCP server sessions never claim `aibot` capability while idle, so multiple IDE/chat windows never hijack K1 voice commands. For reliable **Badge K1 Voice → Local AI**, manage the dedicated background voice agent:

```bash
# Install & auto-start macOS LaunchAgent (default isolated workdir: ~/.vifaya/workspaces/<profile>)
npx -y @vifaya/mcp-server agent install --profile production-codex --runner codex

# Check status / health, stop, or uninstall
npx -y @vifaya/mcp-server agent status --profile production-codex
npx -y @vifaya/mcp-server agent doctor --profile production-codex
npx -y @vifaya/mcp-server agent stop --profile production-codex
npx -y @vifaya/mcp-server agent uninstall --profile production-codex
```

Run in the foreground (macOS / Linux / Windows) or drive any custom script:

```bash
# Built-in interactive demo (Plan -> Choice -> Confirm -> Done)
npx -y @vifaya/mcp-server agent run --profile production-codex --runner demo

# Drive Codex / Claude Code / Gemini CLI
npx -y @vifaya/mcp-server agent run --profile production-codex --runner codex --workdir /path/to/repo --sandbox workspace-write
npx -y @vifaya/mcp-server agent run --profile production-claude --runner claude --workdir /path/to/repo
npx -y @vifaya/mcp-server agent run --profile production-gemini --runner gemini --workdir /path/to/repo

# Drive any custom script (receives ephemeral localhost bridge via VIFAYA_BADGE_BRIDGE_URL / VIFAYA_BADGE_BRIDGE_TOKEN)
npx -y @vifaya/mcp-server agent run --profile production-codex --runner cmd --cmd "python3 my_bot.py"
```

### Experimental: macOS Codex Desktop Thread Relay (`macos/`)

> **Experimental & opt-in only.** Requires explicit macOS Accessibility permission and depends on Codex Desktop UI shortcuts/structure.

When running `--runner codex` on macOS, the agent persists one Codex App Server thread per `(grant, workdir)` under `~/.vifaya/agents`. You can optionally pass `--codex-project "<Project Name>"` (or `VIFAYA_CODEX_PROJECT`) to match a specific sidebar project name; otherwise threads match by working directory root.

If a thread is already open in Codex Desktop, you may optionally compile and install the helper (`bash macos/install-codex-relay.sh`) and grant Accessibility access to **VIFAYA Codex Relay** only. The helper verifies the target thread deep link via clipboard (restoring clipboard contents afterward) and submits the badge-approved prompt only when the composer is focused and empty.

---

## Development

```bash
npm install
npm run check  # TypeScript typecheck
npm run build  # Compile src/ -> dist/
npm test       # Run full test suite (MCP, pairing, agent, redaction)
```

> **Staging environment**: `--env staging` is fail-closed unless `VIFAYA_STAGING_API_BASE` is explicitly set to an HTTPS origin.

## Requirements

- Node.js `>= 22.0.0`
- VIFAYA badge + VIFAYA Desktop / App

## Security & License

See [SECURITY.md](SECURITY.md) for our security model and vulnerability reporting policy.

MIT © VIFAYA
