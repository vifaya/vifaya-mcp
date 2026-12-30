import { createInterface } from 'node:readline';
import {
  DeviceRegistry,
  type RegistryVoiceCommand,
} from './device-registry.js';
import { sanitizeMcpPayload, toSafeMcpError } from './mcp-output.js';
import { connectFinish, connectStart } from './pairing-client.js';
import {
  BOT_STATE_FROM_NAME,
  NOTIFY_LEVEL_FROM_NAME,
} from './protocol.js';
import { VifayaRelayClient } from './relay-client.js';
import { PACKAGE_VERSION } from './version.js';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const PROTOCOL_VERSION = '2025-03-26';

const DEVICE_SELECTOR_PROP = {
  type: 'string',
  description:
    'Optional badge alias (e.g. "dev_1") or friendly device name. Omit to use the default badge.',
};

export const MCP_TOOLS = [
  {
    name: 'badge_connect_start',
    description:
      'Use when no VIFAYA badge is paired yet or the user asks to connect/pair a badge with VIFAYA Desktop. Starts a zero-secret local loopback approval handshake and returns a 6-digit confirmation code to verify in VIFAYA Desktop.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'badge_connect_finish',
    description:
      'Use immediately after the user clicks "Allow Connection" in VIFAYA Desktop following badge_connect_start. Completes the local handshake, stores credentials locally (0600), and hot-reloads the paired badge without restarting MCP.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'badge_list_devices',
    description:
      'Use when you need to discover paired VIFAYA badges, check which badge is default, or find aliases (e.g. dev_1) before calling other badge tools. Lists stable aliases, friendly names, online status, battery, and voice capability.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'badge_get_status',
    description:
      'Use when the user asks whether their VIFAYA badge is online, its battery percentage, host connection status, or unread voice inbox count.',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SELECTOR_PROP,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'badge_wait_voice_command',
    description:
      'Use when explicitly asked to listen for or fetch the next K1 long-press voice command spoken on a voice-enabled VIFAYA badge. Returns immediately if an unread voice command is queued; otherwise blocks up to timeoutSec.',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SELECTOR_PROP,
        timeoutSec: {
          type: 'number',
          description: 'Seconds to wait before returning received=false (default 30, max 300).',
          default: 30,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'badge_list_voice_commands',
    description:
      'Use when you want a non-blocking snapshot of active (pending/leased/running) K1 voice commands in the badge voice inbox.',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SELECTOR_PROP,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'badge_ack_voice_command',
    description:
      'Use after claiming a voice command to transition its task lifecycle (running, completed, or failed). Fails closed if the taskId does not exist or is already terminal.',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SELECTOR_PROP,
        taskId: {
          type: 'string',
          description: 'Voice command taskId returned by badge_wait_voice_command or badge_list_voice_commands.',
        },
        status: {
          type: 'string',
          enum: ['running', 'completed', 'failed'],
          description: 'Canonical voice task status transition.',
        },
        summary: {
          type: 'string',
          description: 'Optional concise status label or summary.',
        },
        error: {
          type: 'string',
          description: 'Optional error code/message when status=failed.',
        },
      },
      required: ['taskId', 'status'],
      additionalProperties: false,
    },
  },
  {
    name: 'badge_reply_voice_command',
    description:
      'Use when finished handling a K1 voice command to mark the task completed/failed and send the final answer/status card back to the badge.',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SELECTOR_PROP,
        taskId: {
          type: 'string',
          description: 'Voice command taskId being completed.',
        },
        state: {
          type: 'string',
          enum: ['done', 'error'],
          default: 'done',
        },
        title: {
          type: 'string',
          description: 'Concise final badge title (<=32 chars recommended).',
        },
        detail: {
          type: 'string',
          description: 'Optional full reply text displayed in the companion app and optional badge card.',
        },
        pushCard: {
          type: 'boolean',
          default: true,
        },
      },
      required: ['taskId', 'title'],
      additionalProperties: false,
    },
  },
  {
    name: 'badge_update_progress',
    description:
      'Use during multi-step tasks to animate the VIFAYA badge outer circular progress ring and status card. Call with state=thinking/running during execution, state=done with title+detail when finished, state=error on failure, or state=idle to clear.',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SELECTOR_PROP,
        state: {
          type: 'string',
          enum: ['idle', 'thinking', 'running', 'done', 'error'],
          description: 'Badge AI Bot ring state.',
        },
        progressPct: {
          type: 'number',
          description: 'Outer ring percentage 0..100.',
        },
        title: {
          type: 'string',
          description: 'Concise status title shown on the 360px circular screen (<=32 chars recommended).',
        },
        detail: {
          type: 'string',
          description: 'Optional longer execution report displayed in the VIFAYA App (and optionally pushed as a readable badge card when pushCard=true).',
        },
        pushCard: {
          type: 'boolean',
          description: 'If true and detail is provided, also pop a 12s readable circular card (<=156B UTF-8) on the badge.',
          default: false,
        },
        reqId: {
          type: 'number',
          description: 'Optional correlation reqId (0..60000).',
        },
      },
      required: ['state'],
      additionalProperties: false,
    },
  },
  {
    name: 'badge_ask_choice',
    description:
      'Use when the user needs to pick between 1 to 3 concise options directly on the VIFAYA badge hardware (K2 cycles, K1 confirms, or touch). Blocks until the user selects an option, cancels, or times out.',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SELECTOR_PROP,
        title: {
          type: 'string',
          description: 'Short prompt header (<=28 chars recommended, e.g. "Select Plan").',
        },
        options: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 3,
          description: '1 to 3 concise options (<=18 chars each recommended).',
        },
        progressPct: {
          type: 'number',
          description: 'Optional outer progress ring percentage (default 50).',
          default: 50,
        },
        timeoutSec: {
          type: 'number',
          description: 'Seconds to wait for user choice on badge (default 45, max 180).',
          default: 45,
        },
      },
      required: ['title', 'options'],
      additionalProperties: false,
    },
  },
  {
    name: 'badge_ask_confirm',
    description:
      'Use before executing important, irreversible, or deployment steps when you want physical Approve (K1) / Cancel (K2) confirmation on the VIFAYA badge. Blocks until replied or timed out.',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SELECTOR_PROP,
        title: {
          type: 'string',
          description: 'Short confirmation prompt (e.g. "Deploy to production?").',
        },
        progressPct: {
          type: 'number',
          description: 'Optional outer progress ring percentage (default 80).',
          default: 80,
        },
        timeoutSec: {
          type: 'number',
          description: 'Seconds to wait for approval (default 45, max 180).',
          default: 45,
        },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'badge_notify',
    description:
      'Use when the user asks to send a temporary notification, alert, or short readable message card to their VIFAYA badge (auto-dismisses after ttlSec).',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SELECTOR_PROP,
        source: {
          type: 'string',
          description: 'Short source tag (e.g. "AI", "CI", "Git").',
          default: 'AI BOT',
        },
        message: {
          type: 'string',
          description: 'Notification body text (up to 156B UTF-8 for level=chat, 120B otherwise).',
        },
        level: {
          type: 'string',
          enum: ['info', 'warn', 'urgent', 'chat'],
          default: 'info',
        },
        ttlSec: {
          type: 'number',
          description: 'Auto-dismiss seconds (2..30).',
        },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
  {
    name: 'badge_show_text',
    description:
      'Use when the user asks to display persistent text, a status slogan, or a full-screen single emoji on the 360x360 circular VIFAYA badge screen (auto right-to-left marquee if text overflows). Requires device:push_text scope.',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SELECTOR_PROP,
        text: {
          type: 'string',
          description: 'Text or single emoji to display on the circular screen.',
        },
        textColor: {
          type: 'string',
          description: 'Optional hex color such as "#ACFF00" or "#FFFFFF".',
        },
        fontSize: {
          type: 'number',
          description: 'Optional font size in 360px canvas coordinates (24..120, default 52).',
        },
        scrollSpeedPxPerSec: {
          type: 'number',
          description: 'Optional marquee speed in px/sec when text overflows (40..260, default 120).',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'badge_show_media',
    description:
      'Use when the user asks to display a local image (PNG/JPEG/WebP), animated GIF, or 2-6s short video clip (MP4/MOV/WebM) on the 360x360 circular VIFAYA badge screen via local filePath, base64, or uploaded assetId. Remote URLs and SVG/HTML are rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SELECTOR_PROP,
        filePath: {
          type: 'string',
          description: 'Absolute path to a local PNG/JPEG/GIF/WebP image or MP4/MOV/WebM short video.',
        },
        imageBase64: {
          type: 'string',
          description: 'Base64-encoded image/GIF bytes (alternative to filePath or assetId).',
        },
        mediaBase64: {
          type: 'string',
          description: 'Base64-encoded media bytes (alternative to filePath or assetId).',
        },
        assetId: {
          type: 'string',
          description: 'Private temporary R2 assetId returned by /api/devices/v1/mcp/media.',
        },
        mediaKind: {
          type: 'string',
          enum: ['image', 'gif', 'video'],
        },
        slotId: {
          type: 'number',
          description: 'Optional badge media slot index (0..15, default 0).',
        },
        fps: {
          type: 'number',
          description: 'Optional target FPS for GIF/short video transcode (6..15, default 10).',
        },
        durationSec: {
          type: 'number',
          description: 'Optional max clip duration in seconds (1..6).',
        },
        fit: {
          type: 'string',
          enum: ['cover', 'contain'],
          default: 'cover',
        },
        loop: {
          type: 'boolean',
          default: true,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'badge_show_image',
    description:
      'Compatibility alias for badge_show_media. Displays a local PNG/JPEG/GIF/WebP image (via local filePath, imageBase64, or assetId, <=4MB; remote URLs are rejected) on the 360x360 circular VIFAYA badge screen.',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SELECTOR_PROP,
        filePath: {
          type: 'string',
          description: 'Absolute path to a local PNG/JPEG/GIF/WebP file.',
        },
        imageBase64: {
          type: 'string',
          description: 'Base64-encoded PNG/JPEG/GIF/WebP bytes (alternative to filePath).',
        },
        assetId: {
          type: 'string',
          description: 'Optional temporary media assetId.',
        },
        slotId: {
          type: 'number',
          description: 'Optional badge media slot index (0..15, default 0).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'badge_show_metric',
    description:
      'Use when the user asks to render a canonical MetricCardV1 circular data card on the VIFAYA badge (or display a built-in zero-API-key market quote symbol such as BTC-USD, ETH-USD, SOL-USD, DOGE-USD).',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SELECTOR_PROP,
        symbol: {
          type: 'string',
          description: 'Optional built-in market quote symbol (BTC-USD, ETH-USD, SOL-USD, DOGE-USD).',
        },
        metric: {
          type: 'object',
          description: 'Canonical MetricCardV1 object when symbol is not used.',
          properties: {
            version: { type: 'number', enum: [1] },
            id: { type: 'string' },
            label: { type: 'string' },
            value: { type: 'number' },
            unit: { type: 'string' },
            precision: { type: 'number' },
            min: { type: 'number' },
            max: { type: 'number' },
            delta: {
              type: 'object',
              properties: {
                value: { type: 'number' },
                unit: { type: 'string', enum: ['percent', 'absolute'] },
                period: { type: 'string' },
              },
              required: ['value', 'unit'],
            },
            history: { type: 'array', items: { type: 'number' } },
            status: { type: 'string', enum: ['normal', 'good', 'warn', 'critical'] },
            layout: { type: 'string', enum: ['number', 'ring', 'sparkline'] },
            observedAt: { type: 'number' },
            staleAfterSec: { type: 'number' },
          },
          required: ['id', 'label', 'value'],
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'badge_watch_metric',
    description:
      'Use when the user wants the VIFAYA badge to keep refreshing a live metric at a Flash-safe interval (>=30s, default 60s), such as BTC-USD/ETH-USD/SOL-USD/DOGE-USD or local:ai-usage.',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SELECTOR_PROP,
        symbol: {
          type: 'string',
          description: 'Built-in metric source (BTC-USD, ETH-USD, SOL-USD, DOGE-USD, or local:ai-usage).',
        },
        intervalSec: {
          type: 'number',
          description: 'Refresh interval in seconds (clamped to 30..3600 to protect Flash wear, default 60).',
          default: 60,
        },
      },
      required: ['symbol'],
      additionalProperties: false,
    },
  },
  {
    name: 'badge_stop_metric',
    description:
      'Use when the user asks to stop an active live metric watch on their VIFAYA badge.',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SELECTOR_PROP,
        symbol: {
          type: 'string',
          description: 'Optional symbol to stop; omit to stop all metric watches on the badge.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'badge_get_operation',
    description:
      'Use to inspect the status of a previously dispatched badge operation by operationId.',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SELECTOR_PROP,
        operationId: {
          type: 'string',
          description: 'Operation ID returned by a prior badge command.',
        },
      },
      required: ['operationId'],
      additionalProperties: false,
    },
  },
  {
    name: 'badge_set_reminder',
    description:
      'Use when the user asks to start a countdown timer (1s..24h, e.g. Pomodoro or tea timer) on their VIFAYA badge, or to cancel the active timer (cancel=true).',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SELECTOR_PROP,
        durationSec: {
          type: 'number',
          description: 'Countdown seconds (1..86400). Required unless cancel=true.',
        },
        label: {
          type: 'string',
          description: 'Short reminder label displayed on the badge HUD.',
        },
        cancel: {
          type: 'boolean',
          description: 'Set true to cancel the active timer.',
          default: false,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'workspace_get_timeline',
    description:
      'Use when the user asks to review their VIFAYA voice notes, daily Markdown logs, or AI summaries for a date (YYYY-MM-DD) or recent days. Exposed only when the active token has workspace:read scope.',
    inputSchema: {
      type: 'object',
      properties: {
        date: {
          type: 'string',
          description: 'Optional YYYY-MM-DD local date.',
        },
        limitDays: {
          type: 'number',
          description: 'Max days to return when date is omitted (default 10).',
        },
      },
      additionalProperties: false,
    },
  },
] as const;

export const MCP_RESOURCES = [
  {
    uri: 'vifaya://badge/status',
    name: 'VIFAYA Badge Status',
    description: 'Live connection, BLE host, battery, and processor readiness across paired badges.',
    mimeType: 'application/json',
  },
  {
    uri: 'vifaya://badge/inbox',
    name: 'VIFAYA Badge Voice Inbox',
    description: 'Unread voice commands captured from badge K1 long-press.',
    mimeType: 'application/json',
  },
] as const;

export class VifayaMcpServer {
  private readonly registry: DeviceRegistry;
  private readonly writeOut: (line: string) => void;
  private readonly activeRequests = new Map<string, AbortController>();
  private unsubVoice: (() => void) | null = null;

  constructor(
    target: DeviceRegistry | VifayaRelayClient,
    opts?: { writeOut?: (line: string) => void }
  ) {
    this.registry =
      target instanceof VifayaRelayClient
        ? DeviceRegistry.fromSingleClient(target)
        : target;
    this.writeOut = opts?.writeOut ?? (line => process.stdout.write(`${line}\n`));
  }

  private static requestKey(id: unknown): string | null {
    if (typeof id === 'string') return `s:${id}`;
    if (typeof id === 'number' && Number.isFinite(id)) return `n:${id}`;
    return null;
  }

  private emitNotification(method: string, params: Record<string, unknown>): void {
    const safeParams = sanitizeMcpPayload(params, this.registry.getRedactionContext());
    this.writeOut(JSON.stringify({ jsonrpc: '2.0', method, params: safeParams }));
  }

  private attachVoiceNotifications(): void {
    if (this.unsubVoice) return;
    this.unsubVoice = this.registry.onVoiceCommand((cmd: RegistryVoiceCommand) => {
      this.emitNotification('notifications/resources/updated', { uri: 'vifaya://badge/inbox' });
      this.emitNotification('notifications/message', {
        level: 'info',
        logger: 'vifaya-badge',
        data: {
          event: 'badge_voice_command',
          device: cmd.device,
          deviceName: cmd.deviceName,
          id: cmd.id,
          transcript: cmd.transcript,
          locale: cmd.locale,
          pttSeq: cmd.pttSeq,
          receivedAt: cmd.receivedAt,
        },
      });
    });
  }

  async startStdio(): Promise<void> {
    this.attachVoiceNotifications();
    // Connect Relay eagerly in background with passive capabilities ([]) so badge control tools
    // execute with zero cold-start latency without hijacking K1 voice commands while idle.
    this.registry.startBackground();

    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      void this.handleRawLine(trimmed);
    });
    await new Promise<void>(resolve => {
      rl.on('close', () => {
        for (const controller of this.activeRequests.values()) {
          controller.abort();
        }
        this.activeRequests.clear();
        this.unsubVoice?.();
        this.registry.close();
        resolve();
      });
    });
  }

  private async handleRawLine(line: string): Promise<void> {
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(line) as JsonRpcRequest;
    } catch {
      this.writeOut(JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      }));
      return;
    }
    const resp = await this.handleJsonRpcMessage(parsed);
    if (resp) {
      this.writeOut(JSON.stringify(resp));
    }
  }

  async handleJsonRpcMessage(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const hasId = req.id !== undefined;
    const id = req.id ?? null;

    if (req.method === 'notifications/initialized') {
      return null;
    }
    if (req.method === 'notifications/cancelled') {
      const key = VifayaMcpServer.requestKey(req.params?.requestId);
      if (key) {
        const controller = this.activeRequests.get(key);
        if (controller) {
          controller.abort();
          this.activeRequests.delete(key);
        }
      }
      return null;
    }

    try {
      if (req.method === 'initialize') {
        this.attachVoiceNotifications();
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {
              tools: {},
              resources: { subscribe: true },
              logging: {},
            },
            serverInfo: {
              name: '@vifaya/mcp-server',
              version: PACKAGE_VERSION,
            },
            instructions:
              'Connected to one or more physical VIFAYA 360px circular smart badges. ' +
              'Call badge_list_devices to see paired badges and aliases (dev_1, dev_2). Pass `device` to target a specific badge, or omit it to use the default badge. ' +
              'When executing a user request from a badge: ' +
              '(1) call badge_update_progress(state="thinking"|"running") to animate the outer ring, ' +
              '(2) call badge_ask_choice for 2-3 strategy options and badge_ask_confirm before destructive/deploy steps, ' +
              '(3) finish with badge_update_progress(state="done", progressPct=100, title="<=32 chars", detail="summary", pushCard=true).',
          },
        };
      }

      if (req.method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (req.method === 'tools/list') {
        const caps = await this.registry.probeWorkspaceCapabilities();
        const hasPairing = this.registry.getPairingContext() !== null;
        const visibleTools = MCP_TOOLS.filter(t => {
          if (t.name === 'workspace_get_timeline') return caps.workspaceRead;
          if (t.name === 'badge_connect_start' || t.name === 'badge_connect_finish') return hasPairing;
          return true;
        });
        return { jsonrpc: '2.0', id, result: { tools: visibleTools } };
      }

      if (req.method === 'resources/list') {
        return { jsonrpc: '2.0', id, result: { resources: MCP_RESOURCES } };
      }

      if (req.method === 'resources/read') {
        const uri = String(req.params?.uri ?? '');
        if (uri === 'vifaya://badge/status') {
          const devices = this.registry.listDevices();
          let defaultStatus: Record<string, unknown> | null = null;
          try {
            defaultStatus = this.registry.getDeviceStatus();
          } catch {
            defaultStatus = null;
          }
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'application/json',
                  text: JSON.stringify(
                    sanitizeMcpPayload(
                      {
                        paired: this.registry.isPaired(),
                        defaultDevice: this.registry.getDefaultAlias(),
                        ...(defaultStatus ? { presence: defaultStatus.presence } : {}),
                        devices,
                        pendingVoiceCount: this.registry.peekVoiceInbox().length,
                      },
                      this.registry.getRedactionContext()
                    ),
                    null,
                    2
                  ),
                },
              ],
            },
          };
        }
        if (uri === 'vifaya://badge/inbox') {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'application/json',
                  text: JSON.stringify(
                    sanitizeMcpPayload(
                      { commands: this.registry.peekVoiceInbox() },
                      this.registry.getRedactionContext()
                    ),
                    null,
                    2
                  ),
                },
              ],
            },
          };
        }
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown resource URI: ${uri}` },
        };
      }

      if (req.method === 'tools/call') {
        const name = String(req.params?.name ?? '');
        const args = (req.params?.arguments && typeof req.params.arguments === 'object'
          ? req.params.arguments
          : {}) as Record<string, unknown>;
        const reqKey = VifayaMcpServer.requestKey(req.id);
        const controller = new AbortController();
        if (reqKey) {
          this.activeRequests.set(reqKey, controller);
        }
        try {
          const toolResult = await this.executeTool(name, args, controller.signal);
          if (controller.signal.aborted) {
            return null;
          }
          const safeResult = sanitizeMcpPayload(toolResult, this.registry.getRedactionContext());
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(safeResult) }],
              structuredContent: safeResult,
            },
          };
        } finally {
          if (reqKey && this.activeRequests.get(reqKey) === controller) {
            this.activeRequests.delete(reqKey);
          }
        }
      }

      if (!hasId) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      };
    } catch (err) {
      if (!hasId) return null;
      const safe = toSafeMcpError(err, this.registry.getRedactionContext());
      if (req.method === 'tools/call') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: safe.message }],
            structuredContent: { ok: false, error: safe.code, message: safe.message },
          },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: safe.message },
      };
    }
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const canonical =
      name === 'show_text'
        ? 'badge_show_text'
        : name === 'show_image'
          ? 'badge_show_image'
          : name === 'set_timer'
            ? 'badge_set_reminder'
            : name === 'notify'
              ? 'badge_notify'
              : name === 'report_progress'
                ? 'badge_update_progress'
                : name === 'request_approval'
                  ? 'badge_ask_confirm'
                  : name;

    let deviceSelector: string | undefined;
    if (args.device !== undefined) {
      if (typeof args.device !== 'string' || !args.device.trim()) {
        throw new Error(
          'INVALID_DEVICE_SELECTOR: `device` must be a non-empty string alias (e.g. "dev_1") or device name.'
        );
      }
      deviceSelector = args.device.trim();
    }

    switch (canonical) {
      case 'badge_connect_start': {
        const ctx = this.registry.getPairingContext();
        if (!ctx) {
          throw new Error('PAIRING_UNSUPPORTED_IN_TOKEN_MODE');
        }
        const started = await connectStart({
          env: ctx.env,
          client: ctx.client,
          storeDir: ctx.storeDir,
          portOverride: ctx.portOverride,
        });
        // Explicit public DTO projection (never forward raw requestId or secrets)
        return {
          status: started.status,
          deviceName: started.deviceName,
          confirmCode: started.confirmCode,
          expiresInSec: started.expiresInSec,
          ackTtlSec: started.ackTtlSec,
          message: `Verify confirmation code ${started.confirmCode} in VIFAYA Desktop and click "Allow Connection", then call badge_connect_finish.`,
        };
      }

      case 'badge_connect_finish': {
        const ctx = this.registry.getPairingContext();
        if (!ctx) {
          throw new Error('PAIRING_UNSUPPORTED_IN_TOKEN_MODE');
        }
        const finished = await connectFinish({
          env: ctx.env,
          client: ctx.client,
          storeDir: ctx.storeDir,
          portOverride: ctx.portOverride,
        });
        if (finished.status !== 'connected') {
          return {
            status: finished.status,
            message: finished.message,
          };
        }
        // Hot-reload newly paired badge immediately in passive mode (capabilities: [])
        await this.registry.reloadFromDisk();
        return {
          status: 'connected',
          device: finished.alias,
          name: finished.deviceName,
          isDefault: finished.isDefault,
          voiceEnabled: finished.voiceEnabled,
          message: `Connected "${finished.deviceName}" as ${finished.alias}. You can control this badge right away without restarting MCP.`,
        };
      }

      case 'badge_list_devices': {
        return {
          paired: this.registry.isPaired(),
          defaultDevice: this.registry.getDefaultAlias(),
          devices: this.registry.listDevices(),
        };
      }

      case 'badge_get_status': {
        if (!this.registry.isPaired() && deviceSelector === undefined) {
          return {
            paired: false,
            defaultDevice: null,
            devices: [],
            pendingVoiceCount: 0,
            message: 'No VIFAYA badge is paired yet. Call badge_connect_start to pair via VIFAYA Desktop.',
          };
        }
        return this.registry.getDeviceStatus(deviceSelector);
      }

      case 'badge_wait_voice_command': {
        const timeoutSec = typeof args.timeoutSec === 'number' ? args.timeoutSec : 30;
        const cmd = await this.registry.waitForVoiceCommand({
          device: deviceSelector,
          timeoutSec,
          signal,
        });
        return cmd ? { received: true, command: cmd } : { received: false, command: null };
      }

      case 'badge_list_voice_commands': {
        const tasks = this.registry.listVoiceTasks(deviceSelector);
        return {
          device: deviceSelector ?? this.registry.getDefaultAlias(),
          tasks,
        };
      }

      case 'badge_ack_voice_command': {
        const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
        const status =
          args.status === 'running' || args.status === 'completed' || args.status === 'failed'
            ? args.status
            : null;
        if (!taskId || !status) {
          throw new Error('INVALID_VOICE_ACK: taskId and valid status (running|completed|failed) are required');
        }
        const updated = this.registry.ackVoiceTask({
          taskId,
          device: deviceSelector,
          status,
          summary: typeof args.summary === 'string' ? args.summary : undefined,
          error: typeof args.error === 'string' ? args.error : undefined,
        });
        return {
          ok: true,
          device: updated.device,
          taskId: updated.taskId,
          status: updated.status,
        };
      }

      case 'badge_reply_voice_command': {
        const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
        const title = typeof args.title === 'string' ? args.title.trim() : '';
        if (!taskId || !title) {
          throw new Error('INVALID_VOICE_REPLY: taskId and title are required');
        }
        const replyState = args.state === 'error' ? 'error' : 'done';
        const detail = typeof args.detail === 'string' ? args.detail : undefined;
        // Transition the tracked task FIRST; fails closed if taskId is unknown or already terminal!
        const updated = this.registry.ackVoiceTask({
          taskId,
          device: deviceSelector,
          status: replyState === 'error' ? 'failed' : 'completed',
          summary: detail ?? title,
          ...(replyState === 'error' ? { error: title } : {}),
        });
        const target = this.registry.resolveDevice(updated.device);
        await target.relay.updateProgress({
          state: replyState === 'error' ? BOT_STATE_FROM_NAME.error : BOT_STATE_FROM_NAME.done,
          progressPct: replyState === 'error' ? 0 : 100,
          title,
          detail,
          pushCard: args.pushCard !== false && Boolean(detail?.trim()),
        });
        return {
          ok: true,
          device: target.alias,
          taskId: updated.taskId,
          status: updated.status,
          state: replyState,
        };
      }

      case 'badge_update_progress': {
        const target = this.registry.resolveDevice(deviceSelector);
        const stateName = String(args.state ?? '').toLowerCase();
        const state = BOT_STATE_FROM_NAME[stateName];
        if (state === undefined || state === 5 || state === 6) {
          throw new Error(`Invalid state "${stateName}". Use idle|thinking|running|done|error.`);
        }
        const res = await target.relay.updateProgress({
          state,
          reqId: typeof args.reqId === 'number' ? args.reqId : 0,
          progressPct: typeof args.progressPct === 'number' ? args.progressPct : undefined,
          title: typeof args.title === 'string' ? args.title : '',
          detail: typeof args.detail === 'string' ? args.detail : undefined,
          pushCard: args.pushCard === true,
        });
        return { ok: true, device: target.alias, state: stateName, ...res };
      }

      case 'badge_ask_choice': {
        const target = this.registry.resolveDevice(deviceSelector);
        const title = typeof args.title === 'string' ? args.title : 'Select Plan';
        const options = Array.isArray(args.options) ? args.options.map(String) : [];
        const res = await target.relay.askChoice({
          signal,
          title,
          options,
          progressPct: typeof args.progressPct === 'number' ? args.progressPct : 50,
          timeoutSec: typeof args.timeoutSec === 'number' ? args.timeoutSec : 45,
        });
        return { device: target.alias, ...res };
      }

      case 'badge_ask_confirm': {
        const target = this.registry.resolveDevice(deviceSelector);
        const title = typeof args.title === 'string' ? args.title : 'Continue?';
        const res = await target.relay.askConfirm({
          signal,
          title,
          progressPct: typeof args.progressPct === 'number' ? args.progressPct : 80,
          timeoutSec: typeof args.timeoutSec === 'number' ? args.timeoutSec : 45,
        });
        return { device: target.alias, ...res };
      }

      case 'badge_notify': {
        const target = this.registry.resolveDevice(deviceSelector);
        const message = typeof args.message === 'string' ? args.message.trim() : '';
        if (!message) throw new Error('message is required');
        const levelName = typeof args.level === 'string' ? args.level.toLowerCase() : 'info';
        const level = NOTIFY_LEVEL_FROM_NAME[levelName] ?? 0;
        const ack = await target.relay.sendNotify({
          source: typeof args.source === 'string' ? args.source : 'AI BOT',
          body: message,
          level,
          ttlSec: typeof args.ttlSec === 'number' ? args.ttlSec : undefined,
        });
        return {
          ok: true,
          device: target.alias,
          ...(ack.disposition ? { disposition: ack.disposition } : {}),
        };
      }

      case 'badge_show_text': {
        const target = this.registry.resolveDevice(deviceSelector);
        const text = typeof args.text === 'string' ? args.text.trim() : '';
        if (!text) throw new Error('text is required');
        const ack = await target.relay.showText({
          text,
          textColor: typeof args.textColor === 'string' ? args.textColor : undefined,
          fontSize: typeof args.fontSize === 'number' ? args.fontSize : undefined,
          scrollSpeedPxPerSec:
            typeof args.scrollSpeedPxPerSec === 'number' ? args.scrollSpeedPxPerSec : undefined,
        });
        return {
          ok: true,
          device: target.alias,
          ...(ack.disposition ? { disposition: ack.disposition } : {}),
        };
      }

      case 'badge_show_media':
      case 'badge_show_image': {
        const target = this.registry.resolveDevice(deviceSelector);
        const ack = await target.relay.showMedia({
          filePath: typeof args.filePath === 'string' ? args.filePath : undefined,
          imageBase64: typeof args.imageBase64 === 'string' ? args.imageBase64 : undefined,
          mediaBase64: typeof args.mediaBase64 === 'string' ? args.mediaBase64 : undefined,
          assetId: typeof args.assetId === 'string' ? args.assetId : undefined,
          mediaKind:
            args.mediaKind === 'image' || args.mediaKind === 'gif' || args.mediaKind === 'video'
              ? args.mediaKind
              : undefined,
          slotId: typeof args.slotId === 'number' ? args.slotId : undefined,
          fps: typeof args.fps === 'number' ? args.fps : undefined,
          durationSec: typeof args.durationSec === 'number' ? args.durationSec : undefined,
          fit: args.fit === 'cover' || args.fit === 'contain' ? args.fit : undefined,
          loop: typeof args.loop === 'boolean' ? args.loop : undefined,
        });
        return {
          ok: true,
          device: target.alias,
          ...(ack.assetId ? { assetId: ack.assetId } : {}),
          ...(ack.mediaKind ? { mediaKind: ack.mediaKind } : {}),
          ...(ack.disposition ? { disposition: ack.disposition } : {}),
        };
      }

      case 'badge_show_metric': {
        const target = this.registry.resolveDevice(deviceSelector);
        const ack = await target.relay.showMetric({
          symbol: typeof args.symbol === 'string' ? args.symbol : undefined,
          metric:
            args.metric && typeof args.metric === 'object'
              ? (args.metric as unknown as import('./relay-client.js').MetricCardV1)
              : undefined,
        });
        return {
          ok: true,
          device: target.alias,
          metric: ack.metric,
          ...(ack.operationId ? { operationId: ack.operationId } : {}),
          ...(ack.disposition ? { disposition: ack.disposition } : {}),
        };
      }

      case 'badge_watch_metric': {
        const target = this.registry.resolveDevice(deviceSelector);
        const symbol = typeof args.symbol === 'string' ? args.symbol.trim() : '';
        if (!symbol) {
          throw new Error('INVALID_METRIC_SYMBOL: symbol is required');
        }
        const ack = await target.relay.watchMetric({
          symbol,
          intervalSec: typeof args.intervalSec === 'number' ? args.intervalSec : undefined,
        });
        return {
          ok: true,
          device: target.alias,
          symbol: ack.symbol,
          intervalSec: ack.intervalSec,
          ...(ack.operationId ? { operationId: ack.operationId } : {}),
          ...(ack.disposition ? { disposition: ack.disposition } : {}),
        };
      }

      case 'badge_stop_metric': {
        const target = this.registry.resolveDevice(deviceSelector);
        const ack = await target.relay.stopMetric(
          typeof args.symbol === 'string' ? args.symbol : undefined
        );
        return {
          ok: true,
          device: target.alias,
          stopped: ack.stopped,
          ...(ack.operationId ? { operationId: ack.operationId } : {}),
          ...(ack.disposition ? { disposition: ack.disposition } : {}),
        };
      }

      case 'badge_get_operation': {
        const target = this.registry.resolveDevice(deviceSelector);
        const opId = typeof args.operationId === 'string' ? args.operationId.trim() : '';
        if (!opId) throw new Error('INVALID_OPERATION_ID: operationId is required');
        const op = target.relay.getOperation(opId);
        if (!op) throw new Error(`OPERATION_NOT_FOUND:${opId}`);
        return {
          device: target.alias,
          operation: op,
        };
      }

      case 'badge_set_reminder': {
        const target = this.registry.resolveDevice(deviceSelector);
        await target.relay.setReminder({
          durationSec: typeof args.durationSec === 'number' ? args.durationSec : 0,
          label: typeof args.label === 'string' ? args.label : undefined,
          cancel: args.cancel === true,
        });
        return { ok: true, device: target.alias };
      }

      case 'workspace_get_timeline': {
        const target = this.registry.resolveDevice(deviceSelector);
        const caps = await target.relay.probeWorkspaceCapabilities();
        if (!caps.workspaceRead) {
          throw new Error(
            'FORBIDDEN_SCOPE: current token lacks workspace:read. Grant workspace:read on the Agent Token or pass --workspace-token.'
          );
        }
        const raw = await target.relay.getWorkspaceTimeline({
          date: typeof args.date === 'string' ? args.date : undefined,
          limitDays: typeof args.limitDays === 'number' ? args.limitDays : undefined,
        });
        return this.registry.sanitizeWorkspacePayload(raw);
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }
}
