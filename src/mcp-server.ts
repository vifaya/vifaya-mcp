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
    name: 'badge_show_image',
    description:
      'Use when the user asks to display a local PNG/JPEG/GIF image (via local filePath or imageBase64, <=4MB; remote URLs are rejected) on the 360x360 circular VIFAYA badge screen. Requires device:push_media scope.',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SELECTOR_PROP,
        filePath: {
          type: 'string',
          description: 'Absolute path to a local PNG/JPEG/GIF file.',
        },
        imageBase64: {
          type: 'string',
          description: 'Base64-encoded PNG/JPEG/GIF bytes (alternative to filePath).',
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

      case 'badge_show_image': {
        const target = this.registry.resolveDevice(deviceSelector);
        const ack = await target.relay.showImage({
          filePath: typeof args.filePath === 'string' ? args.filePath : undefined,
          imageBase64: typeof args.imageBase64 === 'string' ? args.imageBase64 : undefined,
          slotId: typeof args.slotId === 'number' ? args.slotId : undefined,
        });
        return {
          ok: true,
          device: target.alias,
          ...(ack.disposition ? { disposition: ack.disposition } : {}),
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
