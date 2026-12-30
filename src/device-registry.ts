import {
  loadProfile,
  normalizeClientKey,
  normalizeEnv,
  PAIRING_PORTS,
  type StoredDeviceEntry,
  type StoredProfile,
  type VifayaEnv,
} from './credentials-store.js';
import { type RedactionContext, sanitizeMcpPayload } from './mcp-output.js';
import {
  type BadgeVoiceCommand,
  type RelayClientOptions,
  type RelayPresenceState,
  VifayaRelayClient,
} from './relay-client.js';

export type ManagedDeviceStatus = 'active' | 'revoked' | 'unbound';

export interface RegistryVoiceCommand extends BadgeVoiceCommand {
  device: string;
  deviceName: string;
}

export type LocalVoiceTaskStatus = 'pending' | 'leased' | 'running' | 'completed' | 'failed' | 'expired';

export interface LocalVoiceTask {
  taskId: string;
  device: string;
  deviceName: string;
  transcript: string;
  locale: string;
  status: LocalVoiceTaskStatus;
  claimCount: number;
  createdAt: number;
  expiresAt: number;
  updatedAt: number;
  summary?: string;
  error?: string;
}

export interface PublicDeviceSummary {
  device: string;
  name: string;
  modelId: string;
  isDefault: boolean;
  online: boolean;
  relayConnected: boolean;
  voiceEnabled: boolean;
  status: ManagedDeviceStatus;
  batteryPercent: number | null;
}

export interface ManagedDevice {
  readonly deviceId: string;
  alias: string;
  name: string;
  modelId: string;
  tokenId: string;
  token: string;
  voiceEnabled: boolean;
  status: ManagedDeviceStatus;
  relay: VifayaRelayClient;
  unsubVoice: (() => void) | null;
  unsubPermanentClose: (() => void) | null;
}

export interface DeviceRegistryOptions {
  profileName?: string;
  storeDir?: string;
  label?: string;
  locale?: string;
  workspaceToken?: string;
  watchIntervalMs?: number;
  /**
   * Whether voice-enabled devices immediately register `capabilities: ['aibot']`
   * on Relay connect. MUST remain `false` for passive MCP servers and one-shot
   * `badge` CLI commands so idle clients never hijack K1 voice commands.
   * Set to `true` ONLY for active background voice daemons after runner checks pass.
   */
  registerVoiceOnConnect?: boolean;
  /** Optional pairing metadata overrides for in-MCP pairing tools (`badge_connect_start` / `badge_connect_finish`). */
  pairingEnv?: VifayaEnv;
  pairingClient?: string;
  pairingPortOverride?: number;
  webSocketFactory?: RelayClientOptions['webSocketFactory'];
  log?: (msg: string) => void;
}

export interface PairingContext {
  profileName: string;
  env: VifayaEnv;
  client: string;
  storeDir?: string;
  portOverride?: number;
}

interface VoiceWaiter {
  deviceAlias: string | null;
  resolve: (cmd: RegistryVoiceCommand | null) => void;
  cleanup: () => void;
}

const MAX_UNIFIED_INBOX = 32;
const RESERVED_ALIAS_PATTERN = /^dev_\d+$/i;

/**
 * Manages one or more independent `VifayaRelayClient` connections for a single
 * AI client profile (Option A + M1).
 *
 * Guarantees:
 * - Zero raw `deviceId` or `token` exposure in public summaries, workspace outputs, or errors.
 * - Independent reconnect & permanent revocation (`4001`/`4002`) isolation per device.
 * - Never silently falls back to another badge when `defaultDeviceId` is unavailable.
 * - Reserves `dev_N` alias namespace so an unknown `dev_N` never falls back to a friendly name.
 * - Unified FIFO voice queue across `voiceEnabled` devices without `Promise.race` leaks.
 * - Serialized snapshot-compared hot-reload watcher that cleans up deleted/revoked devices cleanly.
 */
export class DeviceRegistry {
  readonly profileName: string | null;
  private readonly storeDir?: string;
  private readonly label: string;
  private readonly locale: string;
  private readonly workspaceToken?: string;
  private readonly watchIntervalMs: number;
  private readonly registerVoiceOnConnect: boolean;
  private readonly pairingEnv?: VifayaEnv;
  private readonly pairingClient?: string;
  private readonly pairingPortOverride?: number;
  private readonly wsFactory?: RelayClientOptions['webSocketFactory'];
  private readonly log: (msg: string) => void;

  private apiBase = '';
  private accountRef = '';
  private defaultDeviceId: string | null = null;
  private readonly devicesById = new Map<string, ManagedDevice>();

  private readonly voiceInbox: RegistryVoiceCommand[] = [];
  private readonly voiceTasks = new Map<string, LocalVoiceTask>();
  private readonly voiceWaiters: VoiceWaiter[] = [];
  private readonly voiceListeners = new Set<(cmd: RegistryVoiceCommand) => void>();

  private watchTimer: ReturnType<typeof setInterval> | null = null;
  private lastProfileDigest = '';
  private reloadChain: Promise<void> = Promise.resolve();
  private closed = false;

  private constructor(opts: DeviceRegistryOptions) {
    this.profileName = opts.profileName ?? null;
    this.storeDir = opts.storeDir;
    this.label = opts.label || (opts.profileName ? `VIFAYA MCP (${opts.profileName})` : 'VIFAYA MCP');
    this.locale = opts.locale || 'zh-CN';
    this.workspaceToken = opts.workspaceToken;
    this.watchIntervalMs = opts.watchIntervalMs ?? 2000;
    this.registerVoiceOnConnect = opts.registerVoiceOnConnect === true;
    this.pairingEnv = opts.pairingEnv;
    this.pairingClient = opts.pairingClient;
    this.pairingPortOverride = opts.pairingPortOverride;
    this.wsFactory = opts.webSocketFactory;
    this.log = opts.log ?? (msg => process.stderr.write(`[vifaya-mcp] ${msg}\n`));
  }

  static async fromProfile(
    profileName: string,
    opts: Omit<DeviceRegistryOptions, 'profileName'> = {}
  ): Promise<DeviceRegistry> {
    return await DeviceRegistry.openProfile(profileName, { ...opts, allowMissing: false });
  }

  /**
   * Opens a profile-backed registry. When `allowMissing` is `true`, a missing profile
   * (or missing `~/.vifaya/credentials.json`) starts cleanly in unpaired state so
   * `badge_connect_start` / `badge_connect_finish` can pair without restarting MCP.
   * Corrupt files or insecure permissions still fail closed.
   */
  static async openProfile(
    profileName: string,
    opts: Omit<DeviceRegistryOptions, 'profileName'> & { allowMissing?: boolean } = {}
  ): Promise<DeviceRegistry> {
    let profile: StoredProfile | null = null;
    try {
      const loaded = await loadProfile(profileName, { storeDir: opts.storeDir });
      profile = loaded.profile;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (opts.allowMissing && msg.startsWith('PROFILE_NOT_FOUND:')) {
        profile = null;
      } else {
        throw err;
      }
    }
    const registry = new DeviceRegistry({ ...opts, profileName });
    if (profile) {
      registry.lastProfileDigest = JSON.stringify(profile);
      registry.applyProfileSnapshot(profile, { connectNew: false });
    }
    return registry;
  }

  static fromSingleClient(
    relay: VifayaRelayClient,
    meta?: {
      alias?: string;
      name?: string;
      modelId?: string;
      voiceEnabled?: boolean;
      registerVoiceOnConnect?: boolean;
    }
  ): DeviceRegistry {
    const registerVoiceOnConnect =
      meta?.registerVoiceOnConnect ?? relay.capabilities.includes('aibot');
    const registry = new DeviceRegistry({ registerVoiceOnConnect });
    registry.apiBase = relay.apiBase;
    registry.defaultDeviceId = relay.deviceId;
    const alias = meta?.alias || 'dev_1';
    const name = meta?.name || 'VIFAYA Badge';
    const managed: ManagedDevice = {
      deviceId: relay.deviceId,
      alias,
      name,
      modelId: meta?.modelId || 'vifaya-badge',
      tokenId: '',
      token: relay.token,
      voiceEnabled: meta?.voiceEnabled ?? true,
      status: relay.getPermanentCloseState() ?? 'active',
      relay,
      unsubVoice: null,
      unsubPermanentClose: null,
    };
    registry.attachDeviceSubscriptions(managed);
    registry.devicesById.set(relay.deviceId, managed);
    return registry;
  }

  /** Eagerly connects all active devices in background and starts credentials hot-reload watcher. */
  startBackground(): void {
    if (this.closed) return;
    for (const dev of this.devicesById.values()) {
      if (dev.status === 'active') {
        void dev.relay.connect().catch(err => {
          this.log(`initial relay connect warning (${dev.alias}): ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    }
    if (this.profileName && this.watchIntervalMs > 0 && !this.watchTimer) {
      this.watchTimer = setInterval(() => {
        void this.reloadFromDisk({ ignoreTransientErrors: true });
      }, this.watchIntervalMs);
      this.watchTimer.unref?.();
    }
  }

  close(): void {
    this.closed = true;
    if (this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = null;
    }
    this.voiceInbox.length = 0;
    while (this.voiceWaiters.length > 0) {
      const w = this.voiceWaiters.shift()!;
      w.cleanup();
      w.resolve(null);
    }
    for (const dev of this.devicesById.values()) {
      dev.relay.setVoiceAcceptor(null);
      dev.unsubVoice?.();
      dev.unsubVoice = null;
      dev.unsubPermanentClose?.();
      dev.unsubPermanentClose = null;
      dev.relay.close();
    }
    this.devicesById.clear();
  }

  private purgeDeviceVoiceState(alias: string): void {
    for (let i = this.voiceInbox.length - 1; i >= 0; i--) {
      if (this.voiceInbox[i].device === alias) {
        this.voiceInbox.splice(i, 1);
      }
    }
    for (const [taskId, task] of Array.from(this.voiceTasks.entries())) {
      if (task.device === alias) {
        this.voiceTasks.delete(taskId);
      }
    }
    for (let i = this.voiceWaiters.length - 1; i >= 0; i--) {
      if (this.voiceWaiters[i].deviceAlias === alias) {
        const [waiter] = this.voiceWaiters.splice(i, 1);
        waiter.cleanup();
        waiter.resolve(null);
      }
    }
  }

  private teardownAllDevices(): void {
    for (const dev of this.devicesById.values()) {
      dev.relay.setVoiceAcceptor(null);
      dev.unsubVoice?.();
      dev.unsubVoice = null;
      dev.unsubPermanentClose?.();
      dev.unsubPermanentClose = null;
      dev.relay.close();
      this.purgeDeviceVoiceState(dev.alias);
    }
    this.devicesById.clear();
    this.defaultDeviceId = null;
  }

  /** Serialized snapshot reload from disk (detects edits, re-pairs, and profile deletion). */
  reloadFromDisk(opts?: { ignoreTransientErrors?: boolean }): Promise<void> {
    if (this.closed || !this.profileName) return Promise.resolve();
    const run = async () => {
      if (this.closed || !this.profileName) return;
      try {
        const { profile } = await loadProfile(this.profileName, { storeDir: this.storeDir });
        if (this.closed) return;
        const digest = JSON.stringify(profile);
        if (digest === this.lastProfileDigest) return;
        this.lastProfileDigest = digest;
        this.applyProfileSnapshot(profile, { connectNew: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // If the profile was explicitly removed from credentials.json, close stale devices!
        if (msg.startsWith('PROFILE_NOT_FOUND:')) {
          this.lastProfileDigest = '';
          this.teardownAllDevices();
          return;
        }
        if (!opts?.ignoreTransientErrors) {
          throw err;
        }
      }
    };
    this.reloadChain = this.reloadChain.then(run, run);
    return this.reloadChain;
  }

  private applyProfileSnapshot(
    profile: StoredProfile,
    opts: { connectNew: boolean }
  ): void {
    this.apiBase = profile.apiBase;
    this.accountRef = profile.accountRef;
    this.defaultDeviceId = profile.defaultDeviceId;

    const incomingIds = new Set(Object.keys(profile.devices));

    // Close devices removed from profile and purge their buffered voice state
    for (const [id, existing] of Array.from(this.devicesById.entries())) {
      if (!incomingIds.has(id)) {
        existing.relay.setVoiceAcceptor(null);
        existing.unsubVoice?.();
        existing.unsubVoice = null;
        existing.unsubPermanentClose?.();
        existing.unsubPermanentClose = null;
        existing.relay.close();
        this.purgeDeviceVoiceState(existing.alias);
        this.devicesById.delete(id);
      }
    }

    // Add or update devices
    for (const [deviceId, entry] of Object.entries(profile.devices)) {
      const existing = this.devicesById.get(deviceId);
      const needsRebuild =
        !existing ||
        existing.token !== entry.token ||
        existing.voiceEnabled !== entry.voiceEnabled ||
        existing.relay.apiBase !== profile.apiBase;

      if (existing && !needsRebuild) {
        existing.alias = entry.alias;
        existing.name = entry.name;
        existing.modelId = entry.modelId;
        existing.tokenId = entry.tokenId;
        continue;
      }

      if (existing) {
        existing.relay.setVoiceAcceptor(null);
        existing.unsubVoice?.();
        existing.unsubVoice = null;
        existing.unsubPermanentClose?.();
        existing.unsubPermanentClose = null;
        existing.relay.close();
        if (!entry.voiceEnabled) {
          this.purgeDeviceVoiceState(existing.alias);
        }
        this.devicesById.delete(deviceId);
      }

      const managed = this.createManagedDevice(deviceId, entry, profile.apiBase, profile.env);
      this.devicesById.set(deviceId, managed);
      // H3: Re-apply active waiter capabilities onto freshly rebuilt ManagedDevice!
      this.syncDeviceVoiceCapability(managed);
      if (opts.connectNew) {
        void managed.relay.connect().catch(err => {
          this.log(`hot-reload connect warning (${managed.alias}): ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    }
    this.syncAllVoiceCapabilities();
  }

  private createManagedDevice(
    deviceId: string,
    entry: StoredDeviceEntry,
    apiBase: string,
    env?: VifayaEnv
  ): ManagedDevice {
    const localPort = this.pairingPortOverride ?? (env ? PAIRING_PORTS[env] : undefined);
    const localCommand =
      localPort && entry.localCredentialId && entry.localCommandSecret
        ? {
            port: localPort,
            credentialId: entry.localCredentialId,
            secret: entry.localCommandSecret,
          }
        : undefined;
    const relay = new VifayaRelayClient({
      apiBase,
      deviceId,
      token: entry.token,
      workspaceToken: this.workspaceToken,
      label: this.label,
      locale: this.locale,
      capabilities: this.registerVoiceOnConnect && entry.voiceEnabled ? ['aibot'] : [],
      localCommand,
      webSocketFactory: this.wsFactory,
      log: this.log,
    });
    const managed: ManagedDevice = {
      deviceId,
      alias: entry.alias,
      name: entry.name,
      modelId: entry.modelId,
      tokenId: entry.tokenId,
      token: entry.token,
      voiceEnabled: entry.voiceEnabled,
      status: 'active',
      relay,
      unsubVoice: null,
      unsubPermanentClose: null,
    };
    this.attachDeviceSubscriptions(managed);
    return managed;
  }

  private hasActiveWaiterFor(alias: string): boolean {
    return this.voiceWaiters.some(w => w.deviceAlias === null || w.deviceAlias === alias);
  }

  private syncDeviceVoiceCapability(managed: ManagedDevice): void {
    if (this.devicesById.get(managed.deviceId) !== managed) return;
    if (this.closed || managed.status !== 'active' || !managed.voiceEnabled) {
      managed.relay.setCapabilities([]);
      return;
    }
    const shouldAdvertise = this.registerVoiceOnConnect || this.hasActiveWaiterFor(managed.alias);
    managed.relay.setCapabilities(shouldAdvertise ? ['aibot'] : []);
  }

  private syncAllVoiceCapabilities(): void {
    for (const dev of this.devicesById.values()) {
      this.syncDeviceVoiceCapability(dev);
    }
  }

  private attachDeviceSubscriptions(managed: ManagedDevice): void {
    managed.unsubVoice?.();
    managed.unsubPermanentClose?.();
    managed.relay.setVoiceAcceptor(null);
    managed.unsubPermanentClose = managed.relay.onPermanentClose(reason => {
      managed.status = reason;
      managed.relay.setVoiceAcceptor(null);
      managed.unsubVoice?.();
      managed.unsubVoice = null;
      this.purgeDeviceVoiceState(managed.alias);
      this.log(
        `device ${managed.alias} ("${managed.name}") permanently closed: ${reason}. Re-pair in VIFAYA Desktop to restore.`
      );
    });
    if (!managed.voiceEnabled || managed.status !== 'active') {
      managed.unsubVoice = null;
      return;
    }
    managed.relay.setVoiceAcceptor({
      canAccept: () => {
        if (this.closed || managed.status !== 'active' || !managed.voiceEnabled) {
          return false;
        }
        const hasMatchingWaiter = this.voiceWaiters.some(
          w => w.deviceAlias === null || w.deviceAlias === managed.alias
        );
        return hasMatchingWaiter || this.registerVoiceOnConnect;
      },
      accept: cmd => {
        if (this.closed || managed.status !== 'active') return;
        const tagged: RegistryVoiceCommand = {
          ...cmd,
          device: managed.alias,
          deviceName: managed.name,
        };
        this.enqueueUnifiedVoice(tagged);
      },
    });
    managed.unsubVoice = () => {
      managed.relay.setVoiceAcceptor(null);
    };
  }

  private trackVoiceTask(cmd: RegistryVoiceCommand, initialStatus: 'pending' | 'leased'): LocalVoiceTask {
    const now = Date.now();
    const task: LocalVoiceTask = {
      taskId: cmd.id,
      device: cmd.device,
      deviceName: cmd.deviceName,
      transcript: cmd.transcript,
      locale: cmd.locale,
      status: initialStatus,
      claimCount: initialStatus === 'leased' ? 1 : 0,
      createdAt: now,
      expiresAt: now + 10 * 60 * 1000,
      updatedAt: now,
    };
    this.voiceTasks.set(task.taskId, task);
    if (this.voiceTasks.size > 64) {
      for (const [id, existing] of this.voiceTasks) {
        if (existing.status === 'completed' || existing.status === 'failed' || existing.status === 'expired') {
          this.voiceTasks.delete(id);
          if (this.voiceTasks.size <= 64) break;
        }
      }
    }
    return task;
  }

  private enqueueUnifiedVoice(cmd: RegistryVoiceCommand): void {
    if (this.closed) return;
    const waiterIdx = this.voiceWaiters.findIndex(
      w => w.deviceAlias === null || w.deviceAlias === cmd.device
    );
    if (waiterIdx >= 0) {
      this.trackVoiceTask(cmd, 'leased');
      const [waiter] = this.voiceWaiters.splice(waiterIdx, 1);
      waiter.cleanup();
      waiter.resolve(cmd);
    } else if (this.registerVoiceOnConnect) {
      this.trackVoiceTask(cmd, 'pending');
      this.voiceInbox.push(cmd);
      while (this.voiceInbox.length > MAX_UNIFIED_INBOX) {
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

  listVoiceTasks(deviceSelector?: string): LocalVoiceTask[] {
    const now = Date.now();
    const filterAlias =
      deviceSelector !== undefined ? this.resolveDevice(deviceSelector, { allowInactive: true }).alias : null;
    const out: LocalVoiceTask[] = [];
    for (const task of this.voiceTasks.values()) {
      if (
        task.expiresAt <= now &&
        (task.status === 'pending' || task.status === 'leased' || task.status === 'running')
      ) {
        task.status = task.status === 'running' ? 'failed' : 'expired';
        if (task.status === 'failed') task.error = 'INTERRUPTED_CONFIRM_REQUIRED';
        task.updatedAt = now;
        this.removeVoiceInboxTask(task.taskId);
      }
      if (filterAlias && task.device !== filterAlias) continue;
      if (task.status === 'pending' || task.status === 'leased' || task.status === 'running') {
        out.push({ ...task });
      }
    }
    return out;
  }

  private removeVoiceInboxTask(taskId: string): void {
    for (let i = this.voiceInbox.length - 1; i >= 0; i--) {
      if (this.voiceInbox[i].id === taskId) {
        this.voiceInbox.splice(i, 1);
      }
    }
  }

  ackVoiceTask(input: {
    taskId: string;
    device?: string;
    status: 'running' | 'completed' | 'failed';
    summary?: string;
    error?: string;
  }): LocalVoiceTask {
    const taskId = input.taskId.trim();
    const task = this.voiceTasks.get(taskId);
    if (!task) {
      throw new Error(`VOICE_TASK_NOT_FOUND: No local voice task matches "${taskId}".`);
    }
    if (input.device !== undefined) {
      const resolved = this.resolveDevice(input.device, { allowInactive: true });
      if (task.device !== resolved.alias) {
        throw new Error(`VOICE_TASK_DEVICE_MISMATCH: Task "${taskId}" belongs to "${task.device}".`);
      }
    }
    const now = Date.now();
    if (
      task.expiresAt <= now &&
      (task.status === 'pending' || task.status === 'leased' || task.status === 'running')
    ) {
      task.status = task.status === 'running' ? 'failed' : 'expired';
      if (task.status === 'failed') task.error = 'INTERRUPTED_CONFIRM_REQUIRED';
      task.updatedAt = now;
      this.removeVoiceInboxTask(task.taskId);
    }
    if (task.status === 'pending') {
      throw new Error(`VOICE_TASK_NOT_CLAIMED: Task "${taskId}" must be claimed via badge_wait_voice_command first.`);
    }
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'expired') {
      throw new Error(`VOICE_TASK_TERMINAL: Task "${taskId}" is already ${task.status}.`);
    }
    task.status = input.status;
    task.updatedAt = now;
    if (input.summary) task.summary = input.summary.slice(0, 2000);
    if (input.error) task.error = input.error.slice(0, 200);
    if (input.status === 'completed' || input.status === 'failed') {
      this.removeVoiceInboxTask(task.taskId);
    }
    return { ...task };
  }

  onVoiceCommand(listener: (cmd: RegistryVoiceCommand) => void): () => void {
    this.voiceListeners.add(listener);
    return () => {
      this.voiceListeners.delete(listener);
    };
  }

  peekVoiceInbox(deviceSelector?: string): RegistryVoiceCommand[] {
    if (deviceSelector !== undefined) {
      const target = this.resolveDevice(deviceSelector, { allowInactive: true });
      return this.voiceInbox
        .filter(c => c.device === target.alias)
        .map(c => ({ ...c }));
    }
    return this.voiceInbox.map(c => ({ ...c }));
  }

  async waitForVoiceCommand(opts?: {
    device?: string;
    timeoutSec?: number;
    signal?: AbortSignal;
  }): Promise<RegistryVoiceCommand | null> {
    if (this.closed) {
      throw new Error('REGISTRY_CLOSED');
    }
    if (opts?.signal?.aborted) {
      return null;
    }
    let filterAlias: string | null = null;
    let waitTargets: ManagedDevice[];
    if (opts?.device !== undefined) {
      const target = this.resolveDevice(opts.device);
      if (!target.voiceEnabled) {
        throw new Error(
          `VOICE_DISABLED_ON_DEVICE: "${target.alias}" ("${target.name}") is configured as control-only in this profile.`
        );
      }
      filterAlias = target.alias;
      waitTargets = [target];
    } else {
      waitTargets = Array.from(this.devicesById.values()).filter(
        d => d.status === 'active' && d.voiceEnabled
      );
    }

    const now = Date.now();
    for (let i = 0; i < this.voiceInbox.length; ) {
      const candidate = this.voiceInbox[i];
      if (filterAlias !== null && candidate.device !== filterAlias) {
        i++;
        continue;
      }
      this.voiceInbox.splice(i, 1);
      const tracked = this.voiceTasks.get(candidate.id);
      if (tracked) {
        if (tracked.expiresAt <= now && tracked.status === 'pending') {
          tracked.status = 'expired';
          tracked.updatedAt = now;
        }
        if (tracked.status !== 'pending') {
          // Never resurrect already leased, running, completed, failed, or expired tasks!
          continue;
        }
        tracked.status = 'leased';
        tracked.claimCount += 1;
        tracked.updatedAt = now;
      } else {
        this.trackVoiceTask(candidate, 'leased');
      }
      return candidate;
    }

    const timeoutSec = typeof opts?.timeoutSec === 'number' ? opts.timeoutSec : 30;
    const ms = Math.max(100, Math.min(300_000, Math.round(timeoutSec * 1000)));
    const signal = opts?.signal;

    try {
      return await new Promise<RegistryVoiceCommand | null>(resolve => {
        if (this.closed || signal?.aborted) {
          resolve(null);
          return;
        }
        let settled = false;
        const finish = (value: RegistryVoiceCommand | null) => {
          if (settled) return;
          settled = true;
          waiter.cleanup();
          resolve(value);
        };
        const onAbort = () => {
          const idx = this.voiceWaiters.indexOf(waiter);
          if (idx >= 0) this.voiceWaiters.splice(idx, 1);
          finish(null);
        };
        const timer = setTimeout(() => {
          const idx = this.voiceWaiters.indexOf(waiter);
          if (idx >= 0) this.voiceWaiters.splice(idx, 1);
          finish(null);
        }, ms);
        const waiter: VoiceWaiter = {
          deviceAlias: filterAlias,
          resolve: finish,
          cleanup: () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
          },
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        // Register waiter BEFORE advertising `['aibot']` so an immediate utterance is never missed!
        this.voiceWaiters.push(waiter);
        this.syncAllVoiceCapabilities();
        for (const t of waitTargets) {
          void t.relay.connect().catch(() => {});
        }
      });
    } finally {
      this.syncAllVoiceCapabilities();
    }
  }

  listDevices(): PublicDeviceSummary[] {
    const list: PublicDeviceSummary[] = [];
    for (const dev of this.devicesById.values()) {
      const permanent = dev.relay.getPermanentCloseState();
      if (permanent) dev.status = permanent;
      const presence = dev.relay.getPresence();
      list.push({
        device: dev.alias,
        name: dev.name,
        modelId: dev.modelId,
        isDefault: this.defaultDeviceId === dev.deviceId,
        online: dev.status === 'active' && presence.connected && presence.host !== null,
        relayConnected: dev.status === 'active' && presence.connected,
        voiceEnabled: dev.voiceEnabled,
        status: dev.status,
        batteryPercent: presence.host?.batteryPercent ?? null,
      });
    }
    list.sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.device.localeCompare(b.device, undefined, { numeric: true });
    });
    return list;
  }

  getDefaultAlias(): string | null {
    if (!this.defaultDeviceId) return null;
    return this.devicesById.get(this.defaultDeviceId)?.alias ?? null;
  }

  getPairingContext(): PairingContext | null {
    if (!this.profileName) return null;
    if (this.pairingEnv && this.pairingClient) {
      return {
        profileName: this.profileName,
        env: this.pairingEnv,
        client: this.pairingClient,
        storeDir: this.storeDir,
        portOverride: this.pairingPortOverride,
      };
    }
    const dash = this.profileName.indexOf('-');
    if (dash <= 0 || dash >= this.profileName.length - 1) return null;
    try {
      const env = normalizeEnv(this.profileName.slice(0, dash));
      const client = normalizeClientKey(this.profileName.slice(dash + 1));
      return {
        profileName: this.profileName,
        env,
        client,
        storeDir: this.storeDir,
        portOverride: this.pairingPortOverride,
      };
    } catch {
      return null;
    }
  }

  getRedactionContext(): RedactionContext {
    const knownDeviceIds = new Map<string, string>();
    const forbiddenSecrets: string[] = [];
    if (this.accountRef) forbiddenSecrets.push(this.accountRef);
    for (const dev of this.devicesById.values()) {
      knownDeviceIds.set(dev.deviceId, dev.alias);
      if (dev.token) forbiddenSecrets.push(dev.token);
      if (dev.tokenId) forbiddenSecrets.push(dev.tokenId);
      if (dev.relay.workspaceToken && dev.relay.workspaceToken !== dev.token) {
        forbiddenSecrets.push(dev.relay.workspaceToken);
      }
    }
    return { knownDeviceIds, forbiddenSecrets };
  }

  isPaired(): boolean {
    return this.devicesById.size > 0;
  }

  getAllManagedDevices(): ManagedDevice[] {
    return Array.from(this.devicesById.values());
  }

  /**
   * Resolves an optional `device` parameter (`dev_1` alias or unique friendly name).
   * - `undefined` => `defaultDeviceId` (throws `DEFAULT_DEVICE_UNAVAILABLE` if unset or revoked/unbound — NEVER falls back to another badge).
   * - Explicit empty/whitespace string => throws `INVALID_DEVICE_SELECTOR`.
   * - Reserved `dev_N` namespace => matches alias ONLY (throws `DEVICE_NOT_FOUND` if missing, never matches another device's friendly name).
   * - Other strings => exact alias first, then unique case-insensitive friendly name (throws `AMBIGUOUS_DEVICE` on duplicates).
   */
  resolveDevice(
    selector?: string,
    opts?: { allowInactive?: boolean }
  ): ManagedDevice {
    if (this.devicesById.size === 0) {
      throw new Error(
        'PAIRING_REQUIRED: No badges are paired in this profile yet. Call badge_connect_start to pair via VIFAYA Desktop.'
      );
    }

    let matched: ManagedDevice | undefined;

    if (selector === undefined) {
      matched = this.defaultDeviceId ? this.devicesById.get(this.defaultDeviceId) : undefined;
      if (!matched) {
        const available = this.listDevices()
          .filter(d => d.status === 'active')
          .map(d => `${d.device} (${d.name})`)
          .join(', ');
        throw new Error(
          `DEFAULT_DEVICE_UNAVAILABLE: No default badge is active. ` +
            (available
              ? `Specify device explicitly (${available}) or set a default badge.`
              : 'Re-pair a badge in VIFAYA Desktop.')
        );
      }
      const permanent = matched.relay.getPermanentCloseState();
      if (permanent) matched.status = permanent;
      if (!opts?.allowInactive && matched.status !== 'active') {
        const available = this.listDevices()
          .filter(d => d.status === 'active')
          .map(d => `${d.device} (${d.name})`)
          .join(', ');
        throw new Error(
          `DEFAULT_DEVICE_UNAVAILABLE: Default badge "${matched.alias}" ("${matched.name}") is ${matched.status}. ` +
            (available
              ? `Other active badges: ${available}. Specify device explicitly or re-pair in VIFAYA Desktop.`
              : 'Re-pair in VIFAYA Desktop to restore connection.')
        );
      }
      return matched;
    }

    const raw = selector.trim();
    if (!raw) {
      throw new Error(
        'INVALID_DEVICE_SELECTOR: device must be a non-empty alias (e.g. "dev_1") or device name.'
      );
    }

    const lower = raw.toLowerCase();
    // 1. Exact alias match
    for (const dev of this.devicesById.values()) {
      if (dev.alias.toLowerCase() === lower) {
        matched = dev;
        break;
      }
    }

    // 2. Reserve `dev_N` namespace: never fall through to friendly name matching
    if (!matched && !RESERVED_ALIAS_PATTERN.test(raw)) {
      const nameMatches = Array.from(this.devicesById.values()).filter(
        d => d.name.trim().toLowerCase() === lower
      );
      if (nameMatches.length === 1) {
        matched = nameMatches[0];
      } else if (nameMatches.length > 1) {
        const candidates = nameMatches.map(d => `${d.alias} ("${d.name}")`).join(', ');
        throw new Error(
          `AMBIGUOUS_DEVICE: Multiple badges match "${raw}": ${candidates}. Pass the exact alias (e.g. "${nameMatches[0].alias}").`
        );
      }
    }

    if (!matched) {
      const available = this.listDevices()
        .map(d => `${d.device} ("${d.name}")`)
        .join(', ');
      throw new Error(
        `DEVICE_NOT_FOUND: No badge matches "${raw}". Available badges: ${available}.`
      );
    }

    const permanent = matched.relay.getPermanentCloseState();
    if (permanent) matched.status = permanent;
    if (!opts?.allowInactive && matched.status !== 'active') {
      throw new Error(
        matched.status === 'revoked'
          ? `TOKEN_REVOKED: Authorization for "${matched.alias}" ("${matched.name}") was revoked. Re-pair in VIFAYA Desktop.`
          : `DEVICE_UNBOUND: Badge "${matched.alias}" ("${matched.name}") was unbound. Re-pair in VIFAYA Desktop.`
      );
    }
    return matched;
  }

  /**
   * Sanitizes arbitrary backend JSON (such as `workspace_get_timeline`) at the
   * MCP output boundary: maps any known `deviceId` / `device_id` to its stable
   * `device` alias (`dev_N`), removes unknown raw device IDs, and strips any
   * raw token fields.
   */
  sanitizeWorkspacePayload<T>(value: T): T {
    return sanitizeMcpPayload(value, this.getRedactionContext());
  }

  getDeviceStatus(selector?: string): {
    device: string;
    deviceName: string;
    modelId: string;
    isDefault: boolean;
    voiceEnabled: boolean;
    status: ManagedDeviceStatus;
    presence: RelayPresenceState;
    pendingVoiceCount: number;
  } {
    const dev = this.resolveDevice(selector, { allowInactive: true });
    const permanent = dev.relay.getPermanentCloseState();
    if (permanent) dev.status = permanent;
    return {
      device: dev.alias,
      deviceName: dev.name,
      modelId: dev.modelId,
      isDefault: this.defaultDeviceId === dev.deviceId,
      voiceEnabled: dev.voiceEnabled,
      status: dev.status,
      presence: dev.relay.getPresence(),
      pendingVoiceCount: this.voiceInbox.filter(c => c.device === dev.alias).length,
    };
  }

  async probeWorkspaceCapabilities(): Promise<{
    workspaceRead: boolean;
    workspaceWrite: boolean;
    probed: boolean;
  }> {
    const preferred =
      (this.defaultDeviceId ? this.devicesById.get(this.defaultDeviceId) : undefined) ??
      Array.from(this.devicesById.values()).find(d => d.status === 'active');
    if (!preferred) {
      return { workspaceRead: false, workspaceWrite: false, probed: false };
    }
    return await preferred.relay.probeWorkspaceCapabilities();
  }
}
