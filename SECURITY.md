# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in `@vifaya/mcp-server`, please report it responsibly by emailing **security@vifaya.app** (or **developer@vifaya.app**) instead of opening a public issue.

Please include:
- Affected version and operating system
- Steps to reproduce or proof of concept
- Potential impact

We will acknowledge your report within 3 business days and coordinate a fix before public disclosure.

## Security Architecture

- **Zero third-party runtime dependencies**: Built exclusively on Node.js 22+ built-in APIs (`WebSocket`, `fetch`, `node:http`, `node:crypto`).
- **Local credential isolation**: Profile credentials in `~/.vifaya/credentials.json` are enforced owner-only (`0600`) with atomic writes and cross-process lockfiles.
- **No raw device IDs or tokens exposed to LLMs**: All MCP tool outputs use stable aliases (`dev_1`, `dev_2`, ...) and strip raw device identifiers and token fields.
- **Child process environment sanitization**: `VIFAYA_TOKEN`, `VIFAYA_WORKSPACE_TOKEN`, and `VIFAYA_DEVICE_ID` are stripped before spawning AI CLI subprocesses or custom `--runner cmd` hooks.
- **Fail-closed voice authorization**: Passive MCP sessions advertise empty capabilities while idle and never hijack badge K1 voice commands.
- **Loopback-only local pairing**: Pairing requests communicate strictly over `127.0.0.1` with proxy bypass (`agent: false`) and remote-address verification.
