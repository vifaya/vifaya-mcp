import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  dispatchLocalFirstCommand,
  isLocalDirectEligible,
  type LocalCommandConfig,
} from './local-command-client.js';
import {
  BOT_REPLY,
  BOT_STATE,
  type BotStateCode,
  decodeImaAdpcmChunk,
  encodeWav16kMono,
  MAX_REMINDER_SEC,
  NOTIFY_LEVEL,
  truncateUtf8,
  VOICE_ACK_STATUS,
  VOICE_PHASE,
} from './protocol.js';
import { classifyVoiceUtterance, isTrivialNoise } from './voice-parser.js';

export interface RelayPresenceState {
  connected: boolean;
  host: {
    clientId: string;
    platform: string;
    label: string;
    batteryPercent: number | null;
  } | null;
  connectedClients: number;
  processors: { remindReady: boolean; aibotReady: boolean };
}

export interface BadgeVoiceCommand {
  id: string;
  transcript: string;
  locale: string;
  pttSeq: number;
  confidence: number;
  source: string;
  receivedAt: string;
}

export interface BadgeChoiceResult {
  reqId: number;
  status: 'selected' | 'cancelled' | 'timeout';
  selectedIndex?: number;
  selectedOption?: string;
}

export interface BadgeConfirmResult {
  reqId: number;
  status: 'approved' | 'cancelled' | 'timeout';
}

export interface WorkspaceCapabilities {
  workspaceRead: boolean;
  workspaceWrite: boolean;
  probed: boolean;
}

export interface RelayClientOptions {
  apiBase: string;
  deviceId: string;
  token: string;
  /** Optional separate Core user Bearer or workspace-scoped token for Workspace tools. */
  workspaceToken?: string;
  clientId?: string;
  label?: string;
  capabilities?: Array<'aibot' | 'remind'>;
  locale?: string;
  /** Minimum ASR confidence threshold (default 0.62, matching Flutter and desk bridge). */
  minConfidence?: number;
  /**
   * Keep the Node.js event loop referenced while reconnecting / heartbeating.
   * Set `true` for long-running background daemons (`agent run`) so transient
   * network disconnects never cause the process to exit 0 prematurely.
   */
  keepProcessAlive?: boolean;
  /** Optional custom fetch override (used for deterministic auth-probe tests). */
  fetchFn?: typeof fetch;
  /** Optional callback invoked when Relay permanently closes with 4001 (revoked) or 4002 (unbound). */
  onPermanentClose?: (reason: 'revoked' | 'unbound', code: number) => void;
  /** Optional WebSocket constructor override for deterministic tests. */
  webSocketFactory?: (url: string, headers: Record<string, string>) => RelayWebSocketLike;
  /** Optional same-machine authenticated loopback command channel (local-first, Relay fallback). */
  localCommand?: LocalCommandConfig;
  /** Optional logger (defaults to stderr so stdout stays pure for MCP stdio). */
  log?: (msg: string) => void;
}

export interface RelayWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener?(type: string, listener: (event: any) => void): void;
}

export interface MetricCardDelta {
  value: number;
  unit: 'percent' | 'absolute';
  period?: string;
}

export interface MetricCardV1 {
  version?: 1;
  id: string;
  label: string;
  value: number;
  unit?: string;
  precision?: number;
  min?: number;
  max?: number;
  delta?: MetricCardDelta;
  history?: number[];
  status?: 'normal' | 'good' | 'warn' | 'critical';
  layout?: 'number' | 'ring' | 'sparkline';
  observedAt?: number;
  staleAfterSec?: number;
}

export interface UploadedMediaAsset {
  assetId: string;
  mimeType: string;
  sizeBytes: number;
  expiresAt: string;
}

export interface LocalOperationRecord {
  operationId: string;
  commandType: string;
  status: 'pending' | 'applied' | 'deferred' | 'failed';
  disposition?: 'applied' | 'deferred';
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface RelayCommandAck {
  operationId?: string;
  disposition?: 'applied' | 'deferred';
}

interface PendingCommand {
  resolve: (ack: RelayCommandAck) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingBotReply {
  resolve: (reply: { action: number; selectedIndex: number } | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const WS_OPEN = 1;
const MAX_INBOX_SIZE = 32;

export interface VoiceAcceptor {
  canAccept: (cmd: BadgeVoiceCommand) => boolean;
  accept: (cmd: BadgeVoiceCommand) => void;
}

export class VifayaRelayClient {
  readonly apiBase: string;
  readonly deviceId: string;
  readonly token: string;
  readonly workspaceToken: string;
  readonly clientId: string;
  readonly label: string;
  private desiredCapabilities: Array<'aibot' | 'remind'>;
  private lastSentCapabilitiesKey: string | null = null;
  private capabilitiesDirty = false;
  readonly locale: string;
  readonly minConfidence: number;
  private readonly keepProcessAlive: boolean;
  private readonly fetchImpl: typeof fetch;

  private readonly wsFactory?: RelayClientOptions['webSocketFactory'];
  private readonly localCommand?: LocalCommandConfig;
  private readonly permanentCloseListeners = new Set<
    (reason: 'revoked' | 'unbound', code: number) => void
  >();
  private readonly log: (msg: string) => void;
  private permanentCloseState: 'revoked' | 'unbound' | null = null;
  private workspaceCaps: WorkspaceCapabilities = {
    workspaceRead: false,
    workspaceWrite: false,
    probed: false,
  };

  private ws: RelayWebSocketLike | null = null;
  private connectingWs: RelayWebSocketLike | null = null;
  private connectGen = 0;
  private closed = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private capHbTimer: ReturnType<typeof setInterval> | null = null;
  private connectPromise: Promise<void> | null = null;

  private nextBotReqId = 1;
  private readonly pendingCommands = new Map<string, PendingCommand>();
  private readonly pendingReplies = new Map<number, PendingBotReply>();
  private readonly operationHistory = new Map<string, LocalOperationRecord>();

  private readonly voiceInbox: BadgeVoiceCommand[] = [];
  private readonly voiceWaiters: Array<(cmd: BadgeVoiceCommand) => void> = [];
  private readonly voiceListeners = new Set<(cmd: BadgeVoiceCommand) => void>();
  private voiceAcceptor: VoiceAcceptor | null = null;
  private readonly seenDeliveryIds = new Set<string>();

  // Optional raw audio capture buffer (when device streams raw voice_ctrl/voice_chunk over Relay)
  private recActive = false;
  private recIntent = 0;
  private recPttSeq = 0;
  private recRateHz = 16000;
  private recPcmChunks: Uint8Array[] = [];

  private presenceReceived = false;
  private readonly presenceWaiters: Array<() => void> = [];
  private presence: RelayPresenceState = {
    connected: false,
    host: null,
    connectedClients: 0,
    processors: { remindReady: false, aibotReady: false },
  };

  constructor(opts: RelayClientOptions) {
    this.apiBase = opts.apiBase.replace(/\/+$/, '');
    this.deviceId = opts.deviceId;
    this.token = opts.token;
    this.workspaceToken = (opts.workspaceToken || opts.token).trim();
    this.clientId = opts.clientId || `vifaya_mcp_${randomUUID().slice(0, 8)}`;
    this.label = opts.label || 'VIFAYA MCP';
    this.desiredCapabilities = Array.from(new Set(opts.capabilities ?? []));
    this.locale = opts.locale || 'zh-CN';
    this.minConfidence = typeof opts.minConfidence === 'number' && Number.isFinite(opts.minConfidence)
      ? opts.minConfidence
      : 0.62;
    this.keepProcessAlive = opts.keepProcessAlive === true;
    this.fetchImpl = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.wsFactory = opts.webSocketFactory;
    this.localCommand = opts.localCommand;
    if (opts.onPermanentClose) {
      this.permanentCloseListeners.add(opts.onPermanentClose);
    }
    this.log = opts.log ?? (msg => process.stderr.write(`[vifaya-mcp] ${msg}\n`));
  }

  get capabilities(): Array<'aibot' | 'remind'> {
    return [...this.desiredCapabilities];
  }

  setCapabilities(next: Array<'aibot' | 'remind'>): void {
    const normalized = Array.from(new Set(next));
    if (this.closed || this.permanentCloseState !== null) {
      this.desiredCapabilities = [];
      return;
    }
    this.desiredCapabilities = normalized;
    this.sendCapabilities({ forceIfChanged: true });
  }

  setVoiceAcceptor(acceptor: VoiceAcceptor | null): void {
    this.voiceAcceptor = acceptor;
  }

  getPermanentCloseState(): 'revoked' | 'unbound' | null {
    return this.permanentCloseState;
  }

  onPermanentClose(
    listener: (reason: 'revoked' | 'unbound', code: number) => void
  ): () => void {
    this.permanentCloseListeners.add(listener);
    return () => {
      this.permanentCloseListeners.delete(listener);
    };
  }

  getWorkspaceCapabilities(): WorkspaceCapabilities {
    return { ...this.workspaceCaps };
  }

  async probeWorkspaceCapabilities(): Promise<WorkspaceCapabilities> {
    if (this.workspaceCaps.probed) return this.getWorkspaceCapabilities();
    try {
      const resp = await this.fetchImpl(`${this.apiBase}/api/devices/v1/workspace/capabilities`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${this.workspaceToken}` },
        signal: AbortSignal.timeout(5000),
      });
      if (resp.ok) {
        const data = (await resp.json().catch(() => ({}))) as {
          workspaceRead?: boolean;
          workspaceWrite?: boolean;
        };
        this.workspaceCaps = {
          workspaceRead: data.workspaceRead === true,
          workspaceWrite: data.workspaceWrite === true,
          probed: true,
        };
      } else {
        this.workspaceCaps = { workspaceRead: false, workspaceWrite: false, probed: true };
      }
    } catch {
      // Offline/test fallback: fail closed for vf_agt_* tokens, allow Core user tokens.
      const isAgent = this.workspaceToken.startsWith('vf_agt_');
      this.workspaceCaps = {
        workspaceRead: !isAgent,
        workspaceWrite: !isAgent,
        probed: false,
      };
    }
    return this.getWorkspaceCapabilities();
  }

  /**
   * Lightweight HTTP auth check against `/api/devices/v1/workspace/capabilities`
   * to distinguish permanent token revocation / device unbind (HTTP 401) from
   * transient network/server outages when a WebSocket upgrade fails with 1006.
   */
  async probeTokenAuthStatus(): Promise<'valid' | 'revoked' | 'transient_error'> {
    try {
      const resp = await this.fetchImpl(`${this.apiBase}/api/devices/v1/workspace/capabilities`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(5000),
      });
      if (resp.status === 401) {
        return 'revoked';
      }
      if (resp.ok) {
        return 'valid';
      }
      return 'transient_error';
    } catch {
      return 'transient_error';
    }
  }

  /** Triggers permanent revoked/unbound state externally (e.g. after HTTP 401 handshake probe). */
  markPermanentlyClosed(reason: 'revoked' | 'unbound', code = reason === 'revoked' ? 4001 : 4002): void {
    if (this.permanentCloseState !== null || this.closed) return;
    this.permanentCloseState = reason;
    this.desiredCapabilities = [];
    this.capabilitiesDirty = false;
    this.stopTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.rejectPendingCommands(new Error(reason === 'revoked' ? 'TOKEN_REVOKED' : 'DEVICE_UNBOUND'));
    if (this.ws) {
      const cur = this.ws;
      this.ws = null;
      try {
        cur.close(code, reason);
      } catch {}
    }
    this.presence.connected = false;
    for (const listener of this.permanentCloseListeners) {
      try {
        listener(reason, code);
      } catch {}
    }
  }

  getPresence(): RelayPresenceState {
    return {
      ...this.presence,
      processors: { ...this.presence.processors },
      host: this.presence.host ? { ...this.presence.host } : null,
    };
  }

  /** Connects and waits up to [timeoutMs] for the initial Relay `presence` snapshot. */
  async waitForInitialPresence(timeoutMs = 1500): Promise<RelayPresenceState> {
    await this.connect();
    if (this.presenceReceived) {
      return this.getPresence();
    }
    const ms = Math.max(50, Math.min(10_000, Math.round(timeoutMs)));
    await new Promise<void>(resolve => {
      let settled = false;
      const onPresence = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = this.presenceWaiters.indexOf(onPresence);
        if (idx >= 0) this.presenceWaiters.splice(idx, 1);
        resolve();
      }, ms);
      this.presenceWaiters.push(onPresence);
    });
    return this.getPresence();
  }

  peekVoiceInbox(): BadgeVoiceCommand[] {
    return this.voiceInbox.map(c => ({ ...c }));
  }

  onVoiceCommand(listener: (cmd: BadgeVoiceCommand) => void): () => void {
    this.voiceListeners.add(listener);
    return () => {
      this.voiceListeners.delete(listener);
    };
  }

  /** Pulls next buffered voice command immediately or blocks until one arrives, times out, or is aborted. */
  async waitForVoiceCommand(
    timeoutSec = 30,
    signal?: AbortSignal
  ): Promise<BadgeVoiceCommand | null> {
    if (signal?.aborted) return null;
    if (this.voiceInbox.length > 0) {
      return this.voiceInbox.shift() ?? null;
    }
    const ms = Math.max(100, Math.min(300_000, Math.round(timeoutSec * 1000)));
    return await new Promise<BadgeVoiceCommand | null>(resolve => {
      if (signal?.aborted) {
        resolve(null);
        return;
      }
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const idx = this.voiceWaiters.indexOf(onCmd);
        if (idx >= 0) this.voiceWaiters.splice(idx, 1);
      };
      const onCmd = (cmd: BadgeVoiceCommand) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(cmd);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(null);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(null);
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.voiceWaiters.push(onCmd);
    });
  }

  private buildWsUrl(): string {
    const wsBase = this.apiBase.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
    const q = new URLSearchParams({
      clientId: this.clientId,
      platform: 'mcp',
      label: this.label,
    });
    return `${wsBase}/api/devices/v1/devices/${encodeURIComponent(this.deviceId)}/relay?${q.toString()}`;
  }

  async connect(): Promise<void> {
    if (this.closed) throw new Error('RELAY_CLIENT_CLOSED');
    if (this.permanentCloseState === 'revoked') throw new Error('TOKEN_REVOKED');
    if (this.permanentCloseState === 'unbound') throw new Error('DEVICE_UNBOUND');
    if (this.ws && this.ws.readyState === WS_OPEN) return;
    if (this.connectPromise) return this.connectPromise;

    const gen = ++this.connectGen;
    const url = this.buildWsUrl();
    const headers = { Authorization: `Bearer ${this.token}` };
    let ws: RelayWebSocketLike;
    try {
      if (this.wsFactory) {
        ws = this.wsFactory(url, headers);
      } else {
        // Node 22+ native WebSocket (undici) supports { headers } in the second options argument.
        const WsCtor = globalThis.WebSocket as unknown as new (
          u: string,
          o?: { headers?: Record<string, string> }
        ) => RelayWebSocketLike;
        ws = new WsCtor(url, { headers });
      }
    } catch (err) {
      if (!this.closed && !this.permanentCloseState && gen === this.connectGen) {
        this.scheduleReconnect();
      }
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }

    this.connectingWs = ws;
    let promiseRef: Promise<void> | null = null;
    const clearPromiseIfCurrent = () => {
      if (promiseRef && this.connectPromise === promiseRef) {
        this.connectPromise = null;
      }
    };

    promiseRef = new Promise<void>((resolve, reject) => {
      let settled = false;
      const openTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          clearPromiseIfCurrent();
          if (this.connectingWs === ws) this.connectingWs = null;
          try {
            ws.close(1000, 'connect_timeout');
          } catch {}
          if (!this.closed && !this.permanentCloseState && gen === this.connectGen) {
            this.scheduleReconnect();
          }
          reject(new Error('RELAY_CONNECT_TIMEOUT'));
        }
      }, 10_000);

      ws.addEventListener('open', () => {
        clearTimeout(openTimer);
        if (this.connectingWs === ws) this.connectingWs = null;
        // Guard against late `open` firing after `close()` or a superseded connect generation.
        if (this.closed || this.permanentCloseState !== null || gen !== this.connectGen) {
          try {
            ws.close(1000, 'stale_connection');
          } catch {}
          if (!settled) {
            settled = true;
            clearPromiseIfCurrent();
            reject(new Error('RELAY_CLIENT_CLOSED'));
          }
          return;
        }
        this.ws = ws;
        this.presenceReceived = false;
        this.lastSentCapabilitiesKey = null;
        this.reconnectAttempts = 0;
        this.presence.connected = true;
        this.sendCapabilities({ onOpen: true });
        this.startTimers();
        if (!settled) {
          settled = true;
          clearPromiseIfCurrent();
          resolve();
        }
      });

      ws.addEventListener('message', ev => {
        if (this.closed || gen !== this.connectGen || this.ws !== ws) return;
        const raw = typeof ev?.data === 'string' ? ev.data : String(ev?.data ?? '');
        this.handleRawMessage(raw);
      });

      ws.addEventListener('close', ev => {
        clearTimeout(openTimer);
        if (this.connectingWs === ws) this.connectingWs = null;
        const code = typeof ev?.code === 'number' ? ev.code : 1006;
        const isCurrentGen = gen === this.connectGen;
        const wasCurrent = this.ws === ws;
        if (wasCurrent) {
          this.ws = null;
          this.presenceReceived = false;
          this.lastSentCapabilitiesKey = null;
          this.presence.connected = false;
          this.stopTimers();
          this.rejectPendingCommands(new Error(`RELAY_CLOSED_${code}`));
          while (this.presenceWaiters.length > 0) {
            this.presenceWaiters.shift()!();
          }
        }
        const isPermanent = code === 4001 || code === 4002;
        if (isPermanent && isCurrentGen && !this.permanentCloseState && !this.closed) {
          const reason: 'revoked' | 'unbound' = code === 4001 ? 'revoked' : 'unbound';
          this.permanentCloseState = reason;
          this.desiredCapabilities = [];
          if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
          }
          for (const listener of this.permanentCloseListeners) {
            try {
              listener(reason, code);
            } catch {
              // ignore listener error
            }
          }
        }
        if (!settled) {
          settled = true;
          clearPromiseIfCurrent();
          if (!this.closed && !isPermanent && isCurrentGen) {
            this.scheduleReconnect();
          }
          if (code === 4001) {
            reject(new Error('TOKEN_REVOKED'));
          } else if (code === 4002) {
            reject(new Error('DEVICE_UNBOUND'));
          } else {
            reject(new Error(`RELAY_CONNECT_CLOSED_${code}`));
          }
        } else if (!this.closed && !isPermanent && isCurrentGen) {
          this.scheduleReconnect();
        }
      });

      ws.addEventListener('error', () => {
        // Error events are followed by close; handled there.
      });
    });

    this.connectPromise = promiseRef;
    return promiseRef;
  }

  close(): void {
    this.closed = true;
    this.desiredCapabilities = [];
    this.lastSentCapabilitiesKey = null;
    this.connectGen++;
    this.stopTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.rejectPendingCommands(new Error('RELAY_CLIENT_CLOSED'));
    for (const [reqId, waiter] of this.pendingReplies) {
      clearTimeout(waiter.timer);
      waiter.resolve({ action: BOT_REPLY.CANCEL, selectedIndex: 0 });
      this.pendingReplies.delete(reqId);
    }
    if (this.connectingWs) {
      const pendingWs = this.connectingWs;
      this.connectingWs = null;
      try {
        pendingWs.close(1000, 'client_shutdown');
      } catch {}
    }
    if (this.ws) {
      const openWs = this.ws;
      this.ws = null;
      try {
        openWs.close(1000, 'client_shutdown');
      } catch {}
    }
    this.connectPromise = null;
    this.presenceReceived = false;
    this.presence.connected = false;
    while (this.presenceWaiters.length > 0) {
      this.presenceWaiters.shift()!();
    }
  }

  private startTimers(): void {
    this.stopTimers();
    this.pingTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WS_OPEN) {
        try {
          this.ws.send('ping');
        } catch {}
      }
    }, 25_000);
    if (!this.keepProcessAlive) {
      this.pingTimer.unref?.();
    }

    this.capHbTimer = setInterval(() => {
      this.sendCapabilities({ heartbeat: true });
    }, 20_000);
    if (!this.keepProcessAlive) {
      this.capHbTimer.unref?.();
    }
  }

  private stopTimers(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.capHbTimer) {
      clearInterval(this.capHbTimer);
      this.capHbTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.permanentCloseState || this.reconnectTimer) return;
    const delays = [1500, 3000, 6000, 12000, 25000];
    const delay = delays[Math.min(this.reconnectAttempts, delays.length - 1)];
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed || this.permanentCloseState) return;
      this.connect().catch(async err => {
        const msg = err instanceof Error ? err.message : String(err);
        this.log(`reconnect failed: ${msg}`);
        if (this.closed || this.permanentCloseState) return;
        if (this.keepProcessAlive && msg.startsWith('RELAY_CONNECT_CLOSED_1006')) {
          const authStatus = await this.probeTokenAuthStatus();
          if (authStatus === 'revoked') {
            this.markPermanentlyClosed('revoked', 4001);
            return;
          }
        }
        if (!this.closed && !this.permanentCloseState) {
          this.scheduleReconnect();
        }
      });
    }, delay);
    if (!this.keepProcessAlive) {
      this.reconnectTimer.unref?.();
    }
  }

  private sendCapabilities(opts?: {
    onOpen?: boolean;
    heartbeat?: boolean;
    forceIfChanged?: boolean;
  }): void {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return;
    const key = [...this.desiredCapabilities].sort().join(',');
    if (opts?.onOpen && this.desiredCapabilities.length === 0) {
      // Relay sockets start with empty capabilities; avoid sending redundant [] on fresh connect.
      this.lastSentCapabilitiesKey = '';
      this.capabilitiesDirty = false;
      return;
    }
    if (opts?.heartbeat && this.desiredCapabilities.length === 0 && !this.capabilitiesDirty) {
      // Idle passive clients do not need capability heartbeats when already synced.
      return;
    }
    if (opts?.forceIfChanged && !this.capabilitiesDirty && this.lastSentCapabilitiesKey === key) {
      return;
    }
    try {
      this.ws.send(
        JSON.stringify({
          type: 'register_capabilities',
          capabilities: this.desiredCapabilities,
        })
      );
      this.lastSentCapabilitiesKey = key;
      this.capabilitiesDirty = false;
    } catch {
      this.capabilitiesDirty = true;
      // If clearing capabilities to [] failed on a live socket, close the socket immediately
      // so Relay DO drops the attachment instead of staying stuck at aibotReady=true!
      if (this.desiredCapabilities.length === 0) {
        const brokenWs = this.ws;
        this.ws = null;
        this.lastSentCapabilitiesKey = null;
        this.presence.connected = false;
        this.stopTimers();
        try {
          brokenWs.close(1011, 'capability_sync_failed');
        } catch {}
      }
    }
  }

  private rejectPendingCommands(err: Error): void {
    for (const [id, pending] of this.pendingCommands) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pendingCommands.delete(id);
    }
  }

  private handleRawMessage(raw: string): void {
    if (!raw || raw === 'pong') return;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.type === 'presence') {
      const host = msg.host && typeof msg.host === 'object' ? (msg.host as RelayPresenceState['host']) : null;
      const proc = msg.processors && typeof msg.processors === 'object'
        ? (msg.processors as { remindReady?: boolean; aibotReady?: boolean })
        : {};
      this.presence = {
        connected: true,
        host,
        connectedClients: typeof msg.connectedClients === 'number' ? msg.connectedClients : 0,
        processors: {
          remindReady: proc.remindReady === true,
          aibotReady: proc.aibotReady === true,
        },
      };
      this.presenceReceived = true;
      while (this.presenceWaiters.length > 0) {
        this.presenceWaiters.shift()!();
      }
      return;
    }

    if (msg.type === 'command_result' && typeof msg.reqId === 'string') {
      const pending = this.pendingCommands.get(msg.reqId);
      if (pending) {
        this.pendingCommands.delete(msg.reqId);
        clearTimeout(pending.timer);
        if (msg.ok === true) {
          const disposition =
            msg.disposition === 'applied' || msg.disposition === 'deferred'
              ? msg.disposition
              : undefined;
          pending.resolve({ disposition });
        } else {
          pending.reject(new Error(typeof msg.error === 'string' ? msg.error : 'COMMAND_FAILED'));
        }
      }
      return;
    }

    if (msg.type === 'device_event') {
      this.handleDeviceEvent(msg);
    }
  }

  private handleDeviceEvent(msg: Record<string, unknown>): void {
    const eventType = msg.eventType;

    if (eventType === 'aibot_reply') {
      const payloadB64 = typeof msg.payloadB64 === 'string' ? msg.payloadB64 : '';
      const bytes = payloadB64 ? Buffer.from(payloadB64, 'base64') : null;
      if (!bytes || bytes.length < 4) return;
      const reqId = typeof msg.reqId === 'number' ? msg.reqId : bytes[0] | (bytes[1] << 8);
      const action = bytes[2];
      const selectedIndex = bytes[3];
      const waiter = this.pendingReplies.get(reqId);
      if (waiter) {
        this.pendingReplies.delete(reqId);
        clearTimeout(waiter.timer);
        waiter.resolve({ action, selectedIndex });
      }
      return;
    }

    if (eventType === 'voice_transcript') {
      let text = typeof msg.transcript === 'string' ? msg.transcript.trim() : '';
      let locale = typeof msg.locale === 'string' ? msg.locale : this.locale;
      let pttSeq = typeof msg.pttSeq === 'number' ? msg.pttSeq : 0;
      let confidence = typeof msg.confidence === 'number' ? msg.confidence : 0.9;
      let source = typeof msg.source === 'string' ? msg.source : 'client';
      if (!text && typeof msg.payloadB64 === 'string' && msg.payloadB64) {
        try {
          const decoded = JSON.parse(Buffer.from(msg.payloadB64, 'base64').toString('utf8')) as Record<string, unknown>;
          if (typeof decoded.text === 'string') text = decoded.text.trim();
          if (typeof decoded.locale === 'string') locale = decoded.locale;
          if (typeof decoded.pttSeq === 'number') pttSeq = decoded.pttSeq;
          if (typeof decoded.confidence === 'number') confidence = decoded.confidence;
          if (typeof decoded.source === 'string') source = decoded.source;
        } catch {}
      }
      if (!text) return;
      const deliveryId = typeof msg.deliveryId === 'string' && msg.deliveryId ? msg.deliveryId : null;
      const cmd: BadgeVoiceCommand = {
        id: deliveryId ? `vc_${deliveryId}` : `vc_${randomUUID().slice(0, 10)}`,
        transcript: text,
        locale,
        pttSeq,
        confidence,
        source,
        receivedAt: new Date().toISOString(),
      };

      const mode = this.resolveVoiceConsumerMode(cmd);
      // H4: Check active consumer BEFORE dedup/ACK so an idle client NEVER sends voice_delivery_ack,
      // even for a duplicate deliveryId that was seen during an earlier active session!
      if (mode === 'none') {
        this.log('ignoring voice_transcript because no active voice consumer is attached');
        return;
      }

      if (deliveryId && this.seenDeliveryIds.has(deliveryId)) {
        try {
          this.ws?.send(JSON.stringify({ type: 'voice_delivery_ack', deliveryId }));
        } catch {}
        return;
      }

      if (deliveryId) {
        try {
          this.ws?.send(JSON.stringify({ type: 'voice_delivery_ack', deliveryId }));
        } catch {
          return;
        }
        this.seenDeliveryIds.add(deliveryId);
        if (this.seenDeliveryIds.size > 256) {
          const first = this.seenDeliveryIds.values().next().value;
          if (first) this.seenDeliveryIds.delete(first);
        }
      }

      this.deliverAcceptedVoiceCommand(cmd, mode);
      return;
    }

    // Raw audio fallback (when a host relays raw IMA-ADPCM voice_ctrl/voice_chunk instead of voice_transcript)
    if (eventType === 'voice_ctrl' && typeof msg.payloadB64 === 'string') {
      const pay = Buffer.from(msg.payloadB64, 'base64');
      if (pay.length < 7) return;
      const phase = pay[0];
      const intent = pay[1];
      const rateHz = pay.readUInt16LE(2) || 16000;
      const pttSeq = pay.length >= 8 ? pay[7] : 0;
      if (phase === VOICE_PHASE.START) {
        this.recActive = true;
        this.recIntent = intent;
        this.recPttSeq = pttSeq;
        this.recRateHz = rateHz;
        this.recPcmChunks = [];
      } else if (phase === VOICE_PHASE.ABORT) {
        this.recActive = false;
        this.recPcmChunks = [];
      } else if (phase === VOICE_PHASE.STOP && this.recActive && intent === this.recIntent) {
        this.recActive = false;
        const seq = pttSeq || this.recPttSeq;
        const chunks = this.recPcmChunks;
        this.recPcmChunks = [];
        void this.transcribeRawAudioAndEnqueue(chunks, this.recRateHz, seq, intent);
      }
      return;
    }

    if (eventType === 'voice_chunk' && this.recActive && typeof msg.payloadB64 === 'string') {
      const pay = Buffer.from(msg.payloadB64, 'base64');
      if (pay.length <= 6) return;
      const pred = pay.readInt16LE(2);
      const stepIdx = pay[4];
      const intent = pay[5];
      if (intent === this.recIntent) {
        this.recPcmChunks.push(decodeImaAdpcmChunk(pred, stepIdx, pay.subarray(6)));
      }
    }
  }

  private async transcribeRawAudioAndEnqueue(
    chunks: Uint8Array[],
    rateHz: number,
    pttSeq: number,
    intent: number
  ): Promise<void> {
    const tracked = pttSeq > 0 && (intent === 1 || intent === 3);
    const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
    if (totalLen < 3200) {
      if (tracked) {
        await this.sendCommand('voice_ack', { pttSeq, status: VOICE_ACK_STATUS.REJECTED, extendMs: 0, message: 'Please repeat' }).catch(() => {});
      }
      return;
    }
    if (tracked) {
      // If Relay/badge already expired this PTT, abort before incurring Cloud ASR cost.
      try {
        await this.sendCommand('voice_ack', { pttSeq, status: VOICE_ACK_STATUS.PROCESSING, extendMs: 15_000, message: '' });
      } catch (err) {
        this.log(`voice_ack(PROCESSING) rejected for pttSeq=${pttSeq}: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }
    const pcm = new Uint8Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      pcm.set(c, offset);
      offset += c.length;
    }
    const wav = encodeWav16kMono(pcm, rateHz);
    try {
      const resp = await fetch(`${this.apiBase}/api/devices/v1/voice/asr`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          deviceId: this.deviceId,
          audioB64: Buffer.from(wav).toString('base64'),
          mimeType: 'audio/wav',
          locale: this.locale,
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) throw new Error(`ASR_HTTP_${resp.status}`);
      const data = (await resp.json()) as { text?: string; confidence?: number; provider?: string };
      const text = (data.text || '').trim();
      const confidence = typeof data.confidence === 'number' && Number.isFinite(data.confidence) ? data.confidence : 0.9;
      if (!text || confidence < this.minConfidence || isTrivialNoise(text)) {
        if (tracked) {
          await this.sendCommand('voice_ack', { pttSeq, status: VOICE_ACK_STATUS.REJECTED, extendMs: 0, message: 'Please repeat' }).catch(() => {});
        }
        return;
      }

      // Enforce shared four-language intent guardrails (reminders, cancellations, negations, 24h limit).
      const cls = classifyVoiceUtterance(text);
      if (cls.kind === 'cancelOrIgnore') {
        if (tracked) {
          if (cls.cancel) {
            await this.sendCommand('remind_set', { durationSec: 0, label: '', cancel: true, fromVoice: true, pttSeq }).catch(() => {});
          } else {
            await this.sendCommand('voice_ack', { pttSeq, status: VOICE_ACK_STATUS.CANCELLED, extendMs: 0, message: '' }).catch(() => {});
          }
        }
        return;
      }
      if (cls.kind === 'reminderOutOfRange') {
        if (tracked) {
          await this.sendCommand('voice_ack', { pttSeq, status: VOICE_ACK_STATUS.REJECTED, extendMs: 0, message: '24h timer/clock only' }).catch(() => {});
        }
        return;
      }
      if (cls.kind === 'reminder' && cls.reminder && (intent === 1 || intent === 3)) {
        await this.sendCommand('remind_set', {
          durationSec: cls.reminder.durationSec,
          label: cls.reminder.displayLabel,
          cancel: false,
          fromVoice: true,
          pttSeq,
        }).catch(err => {
          this.log(`remind_set failed for pttSeq=${pttSeq}: ${err instanceof Error ? err.message : String(err)}`);
        });
        return;
      }
      if (intent === 1) {
        if (tracked) {
          await this.sendCommand('voice_ack', { pttSeq, status: VOICE_ACK_STATUS.REJECTED, extendMs: 0, message: 'Please repeat' }).catch(() => {});
        }
        return;
      }

      const cmd: BadgeVoiceCommand = {
        id: `vc_${randomUUID().slice(0, 10)}`,
        transcript: text,
        locale: this.locale,
        pttSeq,
        confidence,
        source: data.provider || 'cloud_asr',
        receivedAt: new Date().toISOString(),
      };

      // H1: Verify an active consumer can accept BEFORE sending voice_ack(ROUTED_BOT),
      // and dispatch through the unified VoiceAcceptor / waiter / listener pipeline!
      const mode = this.resolveVoiceConsumerMode(cmd);
      if (mode === 'none') {
        if (tracked) {
          await this.sendCommand('voice_ack', {
            pttSeq,
            status: VOICE_ACK_STATUS.REJECTED,
            extendMs: 0,
            message: 'AI Bot busy',
          }).catch(() => {});
        }
        return;
      }

      // Require voice_ack(ROUTED_BOT) to succeed before delivering to daemon/Bot so stale/rejected PTTs never run.
      if (tracked) {
        try {
          await this.sendCommand('voice_ack', { pttSeq, status: VOICE_ACK_STATUS.ROUTED_BOT, extendMs: 0, message: '' });
        } catch (err) {
          this.log(`voice_ack(ROUTED_BOT) rejected for pttSeq=${pttSeq}: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
      }
      // Re-check consumer after async voice_ack in case daemon stopped / waiter cancelled mid-flight.
      const finalMode = this.resolveVoiceConsumerMode(cmd);
      if (finalMode === 'none') return;
      this.deliverAcceptedVoiceCommand(cmd, finalMode);
    } catch (err) {
      this.log(`raw audio ASR failed: ${err instanceof Error ? err.message : String(err)}`);
      if (tracked) {
        await this.sendCommand('voice_ack', { pttSeq, status: VOICE_ACK_STATUS.REJECTED, extendMs: 0, message: 'ASR failed' }).catch(() => {});
      }
    }
  }

  private resolveVoiceConsumerMode(
    cmd: BadgeVoiceCommand
  ): 'waiter' | 'acceptor' | 'listener' | 'none' {
    if (this.closed || this.permanentCloseState !== null) return 'none';
    if (this.voiceWaiters.length > 0) return 'waiter';
    if (this.voiceAcceptor !== null) {
      return this.voiceAcceptor.canAccept(cmd) ? 'acceptor' : 'none';
    }
    if (this.desiredCapabilities.includes('aibot') && this.voiceListeners.size > 0) {
      return 'listener';
    }
    return 'none';
  }

  private deliverAcceptedVoiceCommand(
    cmd: BadgeVoiceCommand,
    mode: 'waiter' | 'acceptor' | 'listener'
  ): void {
    if (mode === 'waiter') {
      this.enqueueVoiceCommand(cmd);
      return;
    }
    if (mode === 'acceptor' && this.voiceAcceptor) {
      this.voiceAcceptor.accept(cmd);
    }
    for (const listener of this.voiceListeners) {
      try {
        listener(cmd);
      } catch (err) {
        this.log(`voice listener error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private enqueueVoiceCommand(cmd: BadgeVoiceCommand): void {
    const waiter = this.voiceWaiters.shift();
    if (waiter) {
      waiter(cmd);
    } else {
      this.voiceInbox.push(cmd);
      while (this.voiceInbox.length > MAX_INBOX_SIZE) {
        this.voiceInbox.shift();
      }
    }
    for (const listener of this.voiceListeners) {
      try {
        listener(cmd);
      } catch (err) {
        this.log(`voice listener error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  allocBotReqId(): number {
    const id = this.nextBotReqId;
    this.nextBotReqId = (this.nextBotReqId % 60_000) + 1;
    return id;
  }

  getOperation(operationId: string): LocalOperationRecord | null {
    const rec = this.operationHistory.get(operationId);
    return rec ? { ...rec } : null;
  }

  private recordOperation(record: LocalOperationRecord): void {
    this.operationHistory.set(record.operationId, record);
    if (this.operationHistory.size > 128) {
      const oldest = this.operationHistory.keys().next().value;
      if (oldest) this.operationHistory.delete(oldest);
    }
  }

  async sendCommand(
    commandType: string,
    payload: Record<string, unknown>,
    timeoutMs = 15_000
  ): Promise<RelayCommandAck> {
    const operationId = `op_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const now = Date.now();
    this.recordOperation({
      operationId,
      commandType,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    });

    const markSuccess = (disposition?: 'applied' | 'deferred'): RelayCommandAck => {
      this.recordOperation({
        operationId,
        commandType,
        status: disposition === 'deferred' ? 'deferred' : 'applied',
        disposition,
        createdAt: now,
        updatedAt: Date.now(),
      });
      return { operationId, ...(disposition ? { disposition } : {}) };
    };

    const markFailed = (err: Error): never => {
      this.recordOperation({
        operationId,
        commandType,
        status: 'failed',
        error: err.message,
        createdAt: now,
        updatedAt: Date.now(),
      });
      throw err;
    };

    // Local-first same-machine direct execution with safe Cloud Relay fallback
    if (this.localCommand && isLocalDirectEligible(commandType, payload)) {
      const localRes = await dispatchLocalFirstCommand(this.localCommand, {
        operationId,
        commandType,
        payload,
      });
      if (localRes.kind === 'completed') {
        return markSuccess(localRes.disposition);
      }
      if (localRes.kind === 'terminal_error') {
        throw markFailed(new Error(localRes.code));
      }
      if (localRes.kind === 'unknown') {
        throw markFailed(new Error(`COMMAND_RESULT_UNKNOWN:${localRes.reason}`));
      }
      // localRes.kind === 'fallback' (confirmed NOT executed locally) -> fall through to Cloud Relay!
      this.log(`local direct skipped (${localRes.reason}); falling back to Cloud Relay`);
    }

    try {
      await this.connect();
    } catch (err) {
      throw markFailed(err instanceof Error ? err : new Error(String(err)));
    }
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN) {
      throw markFailed(new Error('RELAY_NOT_CONNECTED'));
    }
    const reqId = operationId;
    try {
      const res = await new Promise<RelayCommandAck>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingCommands.delete(reqId);
          reject(new Error(`COMMAND_TIMEOUT:${commandType}`));
        }, timeoutMs);
        this.pendingCommands.set(reqId, { resolve, reject, timer });
        try {
          ws.send(JSON.stringify({ type: 'command', reqId, commandType, payload }));
        } catch (err) {
          clearTimeout(timer);
          this.pendingCommands.delete(reqId);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
      return markSuccess(res.disposition);
    } catch (err) {
      return markFailed(err instanceof Error ? err : new Error(String(err)));
    }
  }

  async updateProgress(params: {
    state: BotStateCode;
    reqId?: number;
    progressPct?: number;
    title?: string;
    detail?: string;
    pushCard?: boolean;
    cancelInteraction?: boolean;
  }): Promise<{ reqId: number; disposition?: 'applied' | 'deferred' }> {
    const reqId = params.reqId ?? 0;
    const pct = Math.max(0, Math.min(100, Math.round(params.progressPct ?? (params.state === BOT_STATE.DONE ? 100 : 0))));
    const title = truncateUtf8(params.title ?? '', 60);
    const payload: Record<string, unknown> = {
      state: params.state,
      reqId,
      progressPct: pct,
      title,
      options: [],
    };
    if (params.cancelInteraction === true) {
      payload.cancelInteraction = true;
    }
    if (params.detail && params.detail.trim()) {
      payload.detail = params.detail.trim().slice(0, 2000);
    }
    const ack = await this.sendCommand('aibot_state', payload);

    // Optional circular readable card for rich completion summaries (>32 chars up to 160B)
    if (params.pushCard && params.detail && params.detail.trim()) {
      await this.sendNotify({
        source: 'AI BOT',
        body: truncateUtf8(params.detail.trim(), 156),
        level: NOTIFY_LEVEL.CHAT,
        ttlSec: 12,
      }).catch(() => {});
    }
    return { reqId, ...(ack.disposition ? { disposition: ack.disposition } : {}) };
  }

  // After dispatch, cancellation must release the specific low-level waiter too.
  // A cancellation received while awaiting the command ACK is checked on entry.
  private async waitForInteraction(
    reqId: number,
    reply: Promise<{ action: number; selectedIndex: number } | null>,
    signal?: AbortSignal
  ): Promise<{ action: number; selectedIndex: number } | null> {
    if (!signal) return reply;
    const cancel = () => {
      const pending = this.pendingReplies.get(reqId);
      if (!pending) return;
      this.pendingReplies.delete(reqId);
      clearTimeout(pending.timer);
      pending.resolve(null);
    };
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
    try {
      return await reply;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  async askChoice(params: {
    signal?: AbortSignal;
    title: string;
    options: string[];
    progressPct?: number;
    timeoutSec?: number;
    reqId?: number;
  }): Promise<BadgeChoiceResult> {
    const cleanOptions = params.options
      .map(o => truncateUtf8(String(o), 32))
      .filter(Boolean)
      .slice(0, 3);
    if (cleanOptions.length === 0) {
      throw new Error('INVALID_BOT_OPTIONS: provide 1..3 non-empty options');
    }
    const reqId = params.reqId && params.reqId >= 1 && params.reqId <= 0xffff
      ? params.reqId
      : this.allocBotReqId();
    if (params.signal?.aborted) return { reqId, status: 'cancelled' };
    if (this.pendingReplies.has(reqId)) throw new Error('INTERACTION_ALREADY_PENDING');
    const timeoutSec = Math.max(2, Math.min(180, Math.round(params.timeoutSec ?? 45)));
    const timeoutMs = timeoutSec * 1000;

    // Register reply waiter BEFORE sending command so an instant user tap (reply arriving before command_result) is NEVER missed!
    const replyPromise = new Promise<{ action: number; selectedIndex: number } | null>(resolve => {
      const timer = setTimeout(() => {
        this.pendingReplies.delete(reqId);
        resolve(null);
      }, timeoutMs);
      this.pendingReplies.set(reqId, { resolve, timer });
    });

    try {
      await this.sendCommand('aibot_state', {
        state: BOT_STATE.CHOICE,
        reqId,
        progressPct: Math.max(0, Math.min(100, Math.round(params.progressPct ?? 50))),
        title: truncateUtf8(params.title || 'Select Plan', 48),
        options: cleanOptions,
        timeoutSec,
      });
    } catch (err) {
      const pending = this.pendingReplies.get(reqId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingReplies.delete(reqId);
      }
      throw err;
    }

    const reply = await this.waitForInteraction(reqId, replyPromise, params.signal);
    if (!reply) {
      await this.sendCommand('aibot_state', {
        state: BOT_STATE.IDLE,
        reqId,
        cancelInteraction: true,
        progressPct: 0,
        title: '',
        options: [],
      }).catch(() => {});
      return { reqId, status: params.signal?.aborted ? 'cancelled' : 'timeout' };
    }
    if (reply.action === BOT_REPLY.CHOICE) {
      const idx = Math.max(0, Math.min(cleanOptions.length - 1, reply.selectedIndex));
      return {
        reqId,
        status: 'selected',
        selectedIndex: idx,
        selectedOption: cleanOptions[idx],
      };
    }
    return { reqId, status: 'cancelled' };
  }

  async askConfirm(params: {
    signal?: AbortSignal;
    title: string;
    progressPct?: number;
    timeoutSec?: number;
    reqId?: number;
  }): Promise<BadgeConfirmResult> {
    const reqId = params.reqId && params.reqId >= 1 && params.reqId <= 0xffff
      ? params.reqId
      : this.allocBotReqId();
    if (params.signal?.aborted) return { reqId, status: 'cancelled' };
    if (this.pendingReplies.has(reqId)) throw new Error('INTERACTION_ALREADY_PENDING');
    const timeoutSec = Math.max(2, Math.min(180, Math.round(params.timeoutSec ?? 45)));
    const timeoutMs = timeoutSec * 1000;

    const replyPromise = new Promise<{ action: number; selectedIndex: number } | null>(resolve => {
      const timer = setTimeout(() => {
        this.pendingReplies.delete(reqId);
        resolve(null);
      }, timeoutMs);
      this.pendingReplies.set(reqId, { resolve, timer });
    });

    try {
      await this.sendCommand('aibot_state', {
        state: BOT_STATE.CONFIRM,
        reqId,
        progressPct: Math.max(0, Math.min(100, Math.round(params.progressPct ?? 80))),
        title: truncateUtf8(params.title || 'Continue?', 48),
        options: [],
        timeoutSec,
      });
    } catch (err) {
      const pending = this.pendingReplies.get(reqId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingReplies.delete(reqId);
      }
      throw err;
    }

    const reply = await this.waitForInteraction(reqId, replyPromise, params.signal);
    if (!reply) {
      await this.sendCommand('aibot_state', {
        state: BOT_STATE.IDLE,
        reqId,
        cancelInteraction: true,
        progressPct: 0,
        title: '',
        options: [],
      }).catch(() => {});
      return { reqId, status: params.signal?.aborted ? 'cancelled' : 'timeout' };
    }
    return {
      reqId,
      status: reply.action === BOT_REPLY.APPROVE ? 'approved' : 'cancelled',
    };
  }

  async sendNotify(params: {
    source?: string;
    body: string;
    level?: number;
    ttlSec?: number;
  }): Promise<RelayCommandAck> {
    const level = Math.max(0, Math.min(3, Math.round(params.level ?? NOTIFY_LEVEL.INFO)));
    const ttlSec = Math.max(2, Math.min(30, Math.round(params.ttlSec ?? (level === NOTIFY_LEVEL.CHAT ? 12 : 6))));
    return await this.sendCommand('usb_notify', {
      source: truncateUtf8(params.source || 'AI BOT', 20),
      body: truncateUtf8(params.body, level === NOTIFY_LEVEL.CHAT ? 156 : 120),
      level,
      ttlSec,
    });
  }

  async showText(params: {
    text: string;
    textColor?: string;
    fontSize?: number;
    scrollSpeedPxPerSec?: number;
  }): Promise<RelayCommandAck> {
    const text = params.text.trim();
    if (!text) throw new Error('INVALID_TEXT: text is required');
    const payload: Record<string, unknown> = { text: text.slice(0, 240) };
    if (params.textColor && /^#?[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(params.textColor.trim())) {
      payload.textColor = params.textColor.trim();
    }
    if (typeof params.fontSize === 'number' && Number.isFinite(params.fontSize)) {
      payload.fontSize = Math.max(24, Math.min(120, Math.round(params.fontSize)));
    }
    if (typeof params.scrollSpeedPxPerSec === 'number' && Number.isFinite(params.scrollSpeedPxPerSec)) {
      payload.scrollSpeedPxPerSec = Math.max(40, Math.min(260, Math.round(params.scrollSpeedPxPerSec)));
    }
    return await this.sendCommand('push_text_card', payload, 25_000);
  }

  private detectSafeMediaMime(bytes: Buffer): { mimeType: string; kind: 'image' | 'gif' | 'video' } | null {
    if (bytes.length < 12) return null;
    // Reject SVG / HTML / XML text payloads explicitly
    const headAscii = bytes.subarray(0, Math.min(256, bytes.length)).toString('utf8').trimStart().toLowerCase();
    if (
      headAscii.startsWith('<svg') ||
      headAscii.startsWith('<?xml') ||
      headAscii.startsWith('<!doctype') ||
      headAscii.startsWith('<html')
    ) {
      return null;
    }
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      return { mimeType: 'image/png', kind: 'image' };
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return { mimeType: 'image/jpeg', kind: 'image' };
    }
    const sig6 = bytes.subarray(0, 6).toString('ascii');
    if (sig6 === 'GIF87a' || sig6 === 'GIF89a') {
      return { mimeType: 'image/gif', kind: 'gif' };
    }
    if (
      bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
      bytes.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return { mimeType: 'image/webp', kind: 'image' };
    }
    if (bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
      const brand = bytes.subarray(8, 12).toString('ascii');
      if (brand === 'qt  ') {
        return { mimeType: 'video/quicktime', kind: 'video' };
      }
      return { mimeType: 'video/mp4', kind: 'video' };
    }
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
      return { mimeType: 'video/webm', kind: 'video' };
    }
    return null;
  }

  async uploadMediaAsset(
    bytes: Buffer,
    contentType: string,
    opts?: { filename?: string; durationMs?: number }
  ): Promise<UploadedMediaAsset> {
    const qs = new URLSearchParams({ deviceId: this.deviceId });
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      'Content-Type': contentType,
    };
    if (opts?.filename) headers['X-Media-Filename'] = opts.filename.slice(0, 120);
    if (typeof opts?.durationMs === 'number' && Number.isFinite(opts.durationMs)) {
      headers['X-Media-Duration-Ms'] = String(Math.max(100, Math.round(opts.durationMs)));
    }
    const resp = await this.fetchImpl(`${this.apiBase}/api/devices/v1/mcp/media?${qs.toString()}`, {
      method: 'POST',
      headers,
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(30_000),
    });
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok || typeof data.assetId !== 'string') {
      throw new Error(`MEDIA_UPLOAD_FAILED_${resp.status}:${String(data.code ?? 'ERROR')}`);
    }
    return {
      assetId: data.assetId,
      mimeType: typeof data.mimeType === 'string' ? data.mimeType : contentType,
      sizeBytes: typeof data.sizeBytes === 'number' ? data.sizeBytes : bytes.length,
      expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : '',
    };
  }

  async showMedia(params: {
    filePath?: string;
    imageBase64?: string;
    mediaBase64?: string;
    assetId?: string;
    mediaKind?: 'image' | 'gif' | 'video';
    slotId?: number;
    fps?: number;
    durationSec?: number;
    fit?: 'cover' | 'contain';
    loop?: boolean;
  }): Promise<RelayCommandAck & { assetId?: string; mediaKind?: string }> {
    const slotId =
      typeof params.slotId === 'number' && Number.isInteger(params.slotId)
        ? Math.max(0, Math.min(15, params.slotId))
        : 0;
    const extra: Record<string, unknown> = { slotId };
    if (typeof params.fps === 'number' && Number.isFinite(params.fps)) {
      extra.fps = Math.max(6, Math.min(15, Math.round(params.fps)));
    }
    if (typeof params.durationSec === 'number' && Number.isFinite(params.durationSec)) {
      if (params.durationSec < 2 || params.durationSec > 6) {
        throw new Error('VIDEO_DURATION_OUT_OF_RANGE: durationSec must be between 2 and 6 seconds');
      }
      extra.durationSec = Number(params.durationSec.toFixed(2));
    }
    if (params.fit === 'cover' || params.fit === 'contain') {
      extra.fit = params.fit;
    }
    if (typeof params.loop === 'boolean') {
      extra.loop = params.loop;
    }

    if (params.assetId && params.assetId.trim()) {
      const assetId = params.assetId.trim();
      if (!/^[a-zA-Z0-9._-]{8,128}$/.test(assetId)) {
        throw new Error('INVALID_ASSET_ID: assetId format is invalid');
      }
      if (params.mediaKind) extra.mediaKind = params.mediaKind;
      const ack = await this.sendCommand('push_media', { ...extra, assetId }, 30_000);
      return { ...ack, assetId, mediaKind: params.mediaKind };
    }

    let rawBytes: Buffer;
    let filename: string | undefined;
    const base64Input = params.imageBase64?.trim() || params.mediaBase64?.trim() || '';
    if (params.filePath && params.filePath.trim()) {
      const target = params.filePath.trim();
      if (/^https?:\/\//i.test(target)) {
        throw new Error('UNSUPPORTED_REMOTE_URL: provide a local filePath, base64 payload, or assetId');
      }
      rawBytes = await readFile(target);
      filename = target.split(/[\\/]/).pop();
    } else if (base64Input) {
      const cleaned = base64Input.replace(/^data:[^;]+;base64,/i, '');
      rawBytes = Buffer.from(cleaned, 'base64');
    } else {
      throw new Error('INVALID_MEDIA: provide filePath, imageBase64, mediaBase64, or assetId');
    }

    const detected = this.detectSafeMediaMime(rawBytes);
    const kind = detected?.kind ?? params.mediaKind ?? 'image';
    const maxBytes = kind === 'video' ? 20 * 1024 * 1024 : 4 * 1024 * 1024;
    if (rawBytes.length === 0 || rawBytes.length > maxBytes) {
      throw new Error(
        kind === 'video'
          ? 'INVALID_MEDIA_SIZE: short video must be 1B..20MB'
          : 'INVALID_MEDIA_SIZE: image must be 1B..4MB'
      );
    }
    if (detected === null && rawBytes.length >= 12) {
      const head = rawBytes.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
      if (head.startsWith('<svg') || head.startsWith('<?xml') || head.startsWith('<html') || head.startsWith('<!doctype')) {
        throw new Error('UNSUPPORTED_MEDIA_TYPE: SVG/HTML/XML payloads are rejected');
      }
    }

    const INLINE_LIMIT_BYTES = 40 * 1024;
    if (kind === 'video' || rawBytes.length > INLINE_LIMIT_BYTES) {
      if (detected) {
        try {
          const uploaded = await this.uploadMediaAsset(rawBytes, detected.mimeType, {
            filename,
            durationMs:
              typeof params.durationSec === 'number' ? Math.round(params.durationSec * 1000) : undefined,
          });
          const ack = await this.sendCommand(
            'push_media',
            { ...extra, assetId: uploaded.assetId, mediaKind: kind },
            30_000
          );
          return { ...ack, assetId: uploaded.assetId, mediaKind: kind };
        } catch (err) {
          if (kind === 'video') {
            throw err;
          }
          // Non-video image fallback to inline base64 when temporary upload endpoint is unavailable
        }
      } else if (kind === 'video') {
        throw new Error('UNSUPPORTED_MEDIA_TYPE: short video must be MP4, MOV, or WebM');
      }
    }

    const ack = await this.sendCommand(
      'push_media',
      {
        ...extra,
        mediaKind: kind,
        imageB64: rawBytes.toString('base64'),
      },
      30_000
    );
    return { ...ack, mediaKind: kind };
  }

  async showImage(params: {
    filePath?: string;
    imageBase64?: string;
    slotId?: number;
  }): Promise<RelayCommandAck> {
    return await this.showMedia({
      filePath: params.filePath,
      imageBase64: params.imageBase64,
      slotId: params.slotId,
      mediaKind: 'image',
    });
  }

  private normalizeMetricCard(raw: MetricCardV1): MetricCardV1 {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('INVALID_METRIC: metric must be an object');
    }
    if (raw.version !== undefined && raw.version !== 1) {
      throw new Error('INVALID_METRIC_VERSION: only MetricCard version 1 is supported');
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    const label = typeof raw.label === 'string' ? raw.label.replace(/\s+/g, ' ').trim() : '';
    if (!id || !/^[A-Za-z0-9._:-]{1,48}$/.test(id)) {
      throw new Error('INVALID_METRIC_ID: id must be 1..48 alphanumeric/._:- characters');
    }
    if (!label || label.length > 24) {
      throw new Error('INVALID_METRIC_LABEL: label is required (1..24 chars)');
    }
    if (typeof raw.value !== 'number' || !Number.isFinite(raw.value)) {
      throw new Error('INVALID_METRIC_VALUE: value must be a finite number');
    }
    if (
      raw.observedAt !== undefined &&
      (typeof raw.observedAt !== 'number' || !Number.isFinite(raw.observedAt) || raw.observedAt <= 0)
    ) {
      throw new Error('INVALID_METRIC_OBSERVED_AT: observedAt must be a positive epoch ms number');
    }

    const out: MetricCardV1 = {
      version: 1,
      id,
      label,
      value: raw.value,
      observedAt: typeof raw.observedAt === 'number' ? Math.round(raw.observedAt) : Date.now(),
    };

    if (raw.unit !== undefined) {
      if (typeof raw.unit !== 'string' || !raw.unit.trim() || raw.unit.trim().length > 12) {
        throw new Error('INVALID_METRIC_UNIT: unit must be a 1..12 char string');
      }
      out.unit = raw.unit.trim();
    }
    if (raw.precision !== undefined) {
      if (typeof raw.precision !== 'number' || !Number.isInteger(raw.precision) || raw.precision < 0 || raw.precision > 6) {
        throw new Error('INVALID_METRIC_PRECISION: precision must be an integer 0..6');
      }
      out.precision = raw.precision;
    }
    if (raw.min !== undefined) {
      if (typeof raw.min !== 'number' || !Number.isFinite(raw.min)) {
        throw new Error('INVALID_METRIC_RANGE: min must be a finite number');
      }
      out.min = raw.min;
    }
    if (raw.max !== undefined) {
      if (typeof raw.max !== 'number' || !Number.isFinite(raw.max)) {
        throw new Error('INVALID_METRIC_RANGE: max must be a finite number');
      }
      out.max = raw.max;
    }
    if (out.min !== undefined && out.max !== undefined && !(out.max > out.min)) {
      throw new Error('INVALID_METRIC_RANGE: max must be greater than min');
    }
    if (raw.staleAfterSec !== undefined) {
      if (
        typeof raw.staleAfterSec !== 'number' ||
        !Number.isFinite(raw.staleAfterSec) ||
        raw.staleAfterSec < 10 ||
        raw.staleAfterSec > 86_400
      ) {
        throw new Error('INVALID_METRIC_STALE_SEC: staleAfterSec must be 10..86400');
      }
      out.staleAfterSec = Math.round(raw.staleAfterSec);
    }
    if (raw.status !== undefined) {
      if (raw.status !== 'normal' && raw.status !== 'good' && raw.status !== 'warn' && raw.status !== 'critical') {
        throw new Error('INVALID_METRIC_STATUS: status must be normal | good | warn | critical');
      }
      out.status = raw.status;
    }
    if (raw.layout !== undefined) {
      if (raw.layout !== 'number' && raw.layout !== 'ring' && raw.layout !== 'sparkline') {
        throw new Error('INVALID_METRIC_LAYOUT: layout must be number | ring | sparkline');
      }
      if (raw.layout === 'ring') {
        const min = out.min ?? 0;
        const max = out.max ?? 100;
        if (!(max > min)) {
          throw new Error('INVALID_METRIC_RANGE: ring layout requires max > min');
        }
        out.min = min;
        out.max = max;
      }
      out.layout = raw.layout;
    }
    if (raw.delta !== undefined) {
      if (
        !raw.delta ||
        typeof raw.delta !== 'object' ||
        typeof raw.delta.value !== 'number' ||
        !Number.isFinite(raw.delta.value) ||
        (raw.delta.unit !== 'percent' && raw.delta.unit !== 'absolute')
      ) {
        throw new Error('INVALID_METRIC_DELTA: delta requires finite value and unit percent | absolute');
      }
      out.delta = {
        value: raw.delta.value,
        unit: raw.delta.unit,
        ...(typeof raw.delta.period === 'string' && raw.delta.period.trim()
          ? { period: raw.delta.period.trim().slice(0, 12) }
          : {}),
      };
    }
    if (raw.history !== undefined) {
      if (
        !Array.isArray(raw.history) ||
        raw.history.length < 2 ||
        raw.history.length > 60 ||
        !raw.history.every(n => typeof n === 'number' && Number.isFinite(n))
      ) {
        throw new Error('INVALID_METRIC_HISTORY: history must be 2..60 finite numbers');
      }
      out.history = raw.history;
    }
    return out;
  }

  async showMetric(params: {
    metric?: MetricCardV1;
    symbol?: string;
  }): Promise<RelayCommandAck & { metric: MetricCardV1 }> {
    let metric: MetricCardV1;
    if (params.symbol && params.symbol.trim()) {
      const resp = await this.fetchImpl(
        `${this.apiBase}/api/devices/v1/metrics/quote?symbol=${encodeURIComponent(params.symbol.trim())}`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${this.workspaceToken}` },
          signal: AbortSignal.timeout(8000),
        }
      );
      const data = (await resp.json().catch(() => ({}))) as { metric?: MetricCardV1; code?: string };
      if (!resp.ok || !data.metric) {
        throw new Error(`METRIC_QUOTE_FAILED_${resp.status}:${String(data.code ?? 'ERROR')}`);
      }
      metric = this.normalizeMetricCard(data.metric);
    } else if (params.metric) {
      metric = this.normalizeMetricCard(params.metric);
    } else {
      throw new Error('INVALID_METRIC: provide metric object or symbol');
    }
    const ack = await this.sendCommand('push_metric', { metric }, 25_000);
    return { ...ack, metric };
  }

  async watchMetric(params: {
    symbol: string;
    intervalSec?: number;
  }): Promise<RelayCommandAck & { symbol: string; intervalSec: number }> {
    const rawSym = String(params.symbol ?? '').trim();
    if (!rawSym) {
      throw new Error('INVALID_METRIC_SYMBOL: symbol is required');
    }
    const symbol =
      rawSym.toLowerCase() === 'local:ai-usage'
        ? 'local:ai-usage'
        : rawSym.toUpperCase().slice(0, 24);
    const intervalSec = Math.max(30, Math.min(3600, Math.round(params.intervalSec ?? 60)));
    const ack = await this.sendCommand('watch_metric', { symbol, intervalSec }, 25_000);
    return { ...ack, symbol, intervalSec };
  }

  async stopMetric(symbol?: string): Promise<RelayCommandAck & { stopped: string }> {
    const cleaned = symbol?.trim() ? symbol.trim().slice(0, 32) : undefined;
    const ack = await this.sendCommand('stop_metric', cleaned ? { symbol: cleaned } : {}, 15_000);
    return { ...ack, stopped: cleaned ?? 'all' };
  }

  async setReminder(params: {
    durationSec?: number;
    label?: string;
    cancel?: boolean;
  }): Promise<void> {
    const cancel = params.cancel === true;
    const dur = Math.round(params.durationSec ?? 0);
    if (!cancel && (!Number.isInteger(dur) || dur < 1 || dur > MAX_REMINDER_SEC)) {
      throw new Error(`INVALID_DURATION: must be 1..${MAX_REMINDER_SEC}`);
    }
    await this.sendCommand('remind_set', {
      durationSec: cancel ? 0 : dur,
      label: cancel ? '' : truncateUtf8(params.label || 'TIMER', 44),
      cancel,
    });
  }

  async getWorkspaceTimeline(opts?: {
    date?: string;
    limitDays?: number;
  }): Promise<Record<string, unknown>> {
    const params = new URLSearchParams();
    if (opts?.date) params.set('date', opts.date);
    if (opts?.limitDays) params.set('limitDays', String(opts.limitDays));
    const qs = params.toString() ? `?${params.toString()}` : '';
    const resp = await fetch(`${this.apiBase}/api/devices/v1/workspace/timeline${qs}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${this.workspaceToken}` },
      signal: AbortSignal.timeout(8000),
    });
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok) {
      throw new Error(`WORKSPACE_HTTP_${resp.status}:${String(data.code ?? 'ERROR')}`);
    }
    return data;
  }
}
