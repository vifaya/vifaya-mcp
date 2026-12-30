# `@vifaya/mcp-server`

Official open-source, vendor-neutral **MCP Server (stdio)** and **Voice-to-Agent CLI** for [VIFAYA](https://vifaya.app) circular smart badges — zero third-party runtime dependencies (Node.js 22+ native `WebSocket` & `fetch`).

## Cloud Remote MCP (Zero-Install OAuth 2.1 · Recommended)

For AI clients that support **Streamable HTTP MCP** and **OAuth 2.1**, connect directly without installing Node.js or managing local credentials:

```
https://vifaya.app/mcp
```

See [vifaya.app/ai](https://vifaya.app/ai) for setup guides across MCP-compatible clients.

---

## Local MCP & K1 Voice Wake-Up (Zero-Config In-MCP Pairing)

Use `@vifaya/mcp-server` locally when you want **local-first direct loopback routing** (HMAC-SHA256 authenticated), custom local runners, or **K1 hardware voice wake-up**:

1. Register the secret-free MCP server once in your MCP client config (no restart needed after pairing):
   ```json
   {
     "mcpServers": {
       "vifaya": {
         "command": "npx",
         "args": ["-y", "@vifaya/mcp-server", "mcp", "--profile", "production-default"]
       }
     }
   }
   ```
2. Open **VIFAYA Desktop** (macOS / Windows) → **Device Settings → Connect AI Assistant**, then tell your AI: *"Connect my VIFAYA badge"*.
3. Your AI calls `badge_connect_start` and displays a 6-digit code. Verify it in VIFAYA Desktop and click **Allow Connection**.
4. Confirm in chat; your AI calls `badge_connect_finish`, stores credentials in `~/.vifaya/credentials.json` (`0600`), and hot-reloads your badge immediately.

CLI setup (`connect start` / `connect finish`) and immediate `badge <cmd>` subcommands are also fully supported.

---

## Available MCP Tools & Resources

| Tool / Resource | Purpose |
| --- | --- |
| `badge_list_devices` | List all paired badges with stable aliases (`dev_1`, `dev_2`, …), online status, battery, and voice capability |
| `badge_get_status` / `vifaya://badge/status` | Live online presence, BLE host, battery, and active processors |
| `badge_show_text` | Display persistent text, full-screen single emoji, or auto-scrolling marquee on the 360×360 circular screen |
| `badge_show_media` | Display a local image (PNG/JPEG/WebP), animated GIF, or 2–6s short video clip (MP4/MOV/WebM) via `filePath`, base64, or temporary `assetId` |
| `badge_show_image` | Compatibility alias for `badge_show_media` |
| `badge_show_metric` | Render a circular metric card (`number \| ring \| sparkline`) for live market quotes, token usage, or custom KPIs |
| `badge_watch_metric` | Keep refreshing a live metric at a Flash-safe interval (`>= 30s`, e.g. `BTC-USD`, local AI usage, or custom card) |
| `badge_stop_metric` | Stop the active live metric watch |
| `badge_update_progress` | Animate the outer circular progress ring (`idle \| thinking \| running \| done \| error`) and optional result card |
| `badge_ask_choice` | Present 1–3 concise options on the badge and wait for K1/K2/touch selection |
| `badge_ask_confirm` | Request physical K1 Approve / K2 Cancel confirmation on the badge |
| `badge_notify` | Push a circular notification or readable message card |
| `badge_set_reminder` | Set or cancel a 1s–24h countdown timer on the badge |
| `badge_wait_voice_command` / `vifaya://badge/inbox` | Wait for K1 long-press voice commands (with MCP `notifications/message` push) |
| `badge_list_voice_commands` | Non-blocking list of unread K1 voice commands in the inbox |
| `badge_ack_voice_command` | Acknowledge a claimed K1 voice command (`running \| completed \| failed`) |
| `badge_reply_voice_command` | Send the final answer/status card for a K1 voice command back to the badge |
| `workspace_get_timeline` | Dynamically exposed only when the active credential has `workspace:read` scope |

---

## Multi-Device Support

One profile can manage multiple badges under the same VIFAYA account. Each paired badge receives a stable alias (`dev_1`, `dev_2`, …) without exposing raw device IDs or tokens to the LLM:

- Every `badge_*` tool accepts an optional `device` parameter (`"dev_1"` or unique friendly name); omit it to target the default badge.
- Pairing a new badge hot-reloads into the running MCP server automatically.

---

## Background K1 Voice Agent (`agent`)

Passive MCP server sessions never claim `aibot` capability while idle, so multiple windows never hijack K1 voice commands. For reliable **Badge K1 Voice → Local Agent**, run a manifest-driven process runner, custom command, or built-in demo:

```bash
# Built-in interactive demo (Plan -> Choice -> Confirm -> Done)
npx -y @vifaya/mcp-server agent run --profile production-default --runner demo

# Manifest-driven process runner (no shell interpolation; transcript delivered via stdin or final arg)
npx -y @vifaya/mcp-server agent install --profile production-default --runner process --manifest ~/.vifaya/runner.json

# Custom script (receives ephemeral localhost bridge via VIFAYA_BADGE_BRIDGE_URL / VIFAYA_BADGE_BRIDGE_TOKEN)
npx -y @vifaya/mcp-server agent run --profile production-default --runner cmd --cmd "python3 my_bot.py"

# Manage macOS LaunchAgent lifecycle
npx -y @vifaya/mcp-server agent status --profile production-default
npx -y @vifaya/mcp-server agent doctor --profile production-default
npx -y @vifaya/mcp-server agent stop --profile production-default
npx -y @vifaya/mcp-server agent uninstall --profile production-default
```

### Runner Manifest Schema (`~/.vifaya/runner.json`)

```json
{
  "schemaVersion": 1,
  "id": "my-local-agent",
  "displayName": "My Local Agent",
  "executable": "/usr/local/bin/my-agent-cli",
  "args": ["--non-interactive"],
  "input": "stdin",
  "timeoutMs": 120000
}
```

---

## Development

```bash
npm install
npm run check  # TypeScript typecheck
npm run build  # Compile src/ -> dist/
npm test       # Run full test suite (MCP, pairing, agent, redaction, neutrality)
```

> **Staging environment**: `--env staging` is fail-closed unless `VIFAYA_STAGING_API_BASE` is explicitly set to an HTTPS origin.

## Requirements

- Node.js `>= 22.0.0`
- VIFAYA badge + VIFAYA Desktop / App

## Security & License

See [SECURITY.md](SECURITY.md) for our security model and vulnerability reporting policy.

MIT © VIFAYA
