import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, mkdir, realpath, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { loadManifestFile, type ProcessRunnerManifest } from './agents/manifest.js';
import { BOT_STATE, NOTIFY_LEVEL, truncateUtf8 } from './protocol.js';
import type { BadgeVoiceCommand, VifayaRelayClient } from './relay-client.js';

export type DaemonRunnerKind = 'demo' | 'process' | 'cmd';

export const VALID_DAEMON_RUNNERS: readonly DaemonRunnerKind[] = [
  'demo',
  'process',
  'cmd',
];

export interface RunnerProbeResult {
  ok: boolean;
  runner: DaemonRunnerKind;
  executablePath?: string;
  manifest?: ProcessRunnerManifest;
  error?: string;
}

const STANDARD_BIN_DIRS = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
];

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    await access(candidate, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    const st = await stat(candidate);
    if (typeof st.isFile === 'function' && !st.isFile()) return false;
    return true;
  } catch {
    return false;
  }
}

async function isTrustedExecutablePath(candidate: string): Promise<string | null> {
  if (!isAbsolute(candidate)) return null;
  if (!(await isExecutableFile(candidate))) return null;
  let resolved = candidate;
  try {
    resolved = await realpath(candidate);
  } catch {
    return null;
  }
  if (process.platform !== 'win32') {
    const normalized = resolved.replace(/\\/g, '/');
    if (
      normalized.startsWith('/tmp/') ||
      normalized.startsWith('/private/tmp/') ||
      normalized.startsWith('/var/tmp/') ||
      normalized.includes('/node_modules/.bin/')
    ) {
      return null;
    }
    try {
      const parentSt = await stat(dirname(resolved));
      if ((parentSt.mode & 0o002) !== 0) {
        return null;
      }
      const fileSt = await stat(resolved);
      if ((fileSt.mode & 0o002) !== 0) {
        return null;
      }
    } catch {
      return null;
    }
  }
  return resolved;
}

export async function resolveExecutablePath(
  name: string,
  override?: string,
  opts?: { trustedOnly?: boolean }
): Promise<string | null> {
  const target = (override || name).trim();
  if (!target) return null;
  const trustedOnly = opts?.trustedOnly === true;
  if (isAbsolute(target) || target.includes('/') || target.includes('\\')) {
    if (trustedOnly) {
      return await isTrustedExecutablePath(target);
    }
    if (!(await isExecutableFile(target))) return null;
    try {
      return await realpath(target);
    } catch {
      return target;
    }
  }
  const home = homedir();
  const pathDirs = (process.env.PATH || '')
    .split(delimiter)
    .filter(d => Boolean(d) && (!trustedOnly || isAbsolute(d)));
  const extraDirs =
    process.platform === 'win32'
      ? []
      : [
          ...STANDARD_BIN_DIRS,
          join(home, '.local', 'bin'),
          join(home, '.npm-global', 'bin'),
          join(home, '.nvm', 'current', 'bin'),
        ];
  const seen = new Set<string>();
  const dirs = (trustedOnly ? [...extraDirs, ...pathDirs] : [...pathDirs, ...extraDirs]).filter(d => {
    if (!d || seen.has(d)) return false;
    seen.add(d);
    return true;
  });
  const exts =
    process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = join(dir, `${target}${ext}`);
      if (trustedOnly) {
        const trusted = await isTrustedExecutablePath(full);
        if (trusted) return trusted;
      } else if (await isExecutableFile(full)) {
        try {
          return await realpath(full);
        } catch {
          return full;
        }
      }
    }
  }
  return null;
}

export async function probeRunner(
  runner: DaemonRunnerKind,
  opts?: {
    customCmd?: string;
    manifest?: ProcessRunnerManifest;
    manifestPath?: string;
    executable?: string;
    trustedOnly?: boolean;
  }
): Promise<RunnerProbeResult> {
  if (runner === 'demo') {
    return { ok: true, runner };
  }
  if (runner === 'cmd') {
    if (!opts?.customCmd?.trim()) {
      return { ok: false, runner, error: 'CUSTOM_CMD_REQUIRED: --cmd is required for --runner cmd' };
    }
    return { ok: true, runner };
  }
  if (runner === 'process') {
    let manifest = opts?.manifest;
    if (!manifest && opts?.manifestPath?.trim()) {
      try {
        manifest = await loadManifestFile(opts.manifestPath.trim());
      } catch (err) {
        return {
          ok: false,
          runner,
          error: `MANIFEST_LOAD_FAILED: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    const targetExecutable = (opts?.executable || manifest?.executable || '').trim();
    if (!targetExecutable) {
      return {
        ok: false,
        runner,
        error: 'RUNNER_EXECUTABLE_REQUIRED: pass --manifest <file> or --exec <binary> for --runner process',
      };
    }
    const resolved = await resolveExecutablePath(targetExecutable, undefined, {
      trustedOnly: opts?.trustedOnly,
    });
    if (!resolved) {
      return {
        ok: false,
        runner,
        error: `RUNNER_NOT_FOUND: could not find executable "${targetExecutable}"`,
      };
    }
    return { ok: true, runner, executablePath: resolved, ...(manifest ? { manifest } : {}) };
  }
  return { ok: false, runner, error: `UNKNOWN_RUNNER:${String(runner)}` };
}

export interface DaemonOptions {
  runner: DaemonRunnerKind;
  workdir?: string;
  customCmd?: string;
  manifest?: ProcessRunnerManifest;
  manifestPath?: string;
  executable?: string;
  runnerArgs?: string[];
  runnerInput?: 'stdin' | 'arg';
  runnerTimeoutMs?: number;
  trustedOnly?: boolean;
  choiceTimeoutSec?: number;
  confirmTimeoutSec?: number;
  /** Grace window before escalating POSIX process-group SIGTERM -> SIGKILL on stop/timeout. */
  killGraceMs?: number;
  /** Non-secret device alias/label used in logs (avoids printing raw deviceId). */
  deviceLabel?: string;
  /** Invoked after child teardown when Relay permanently closes with 4001 (revoked) or 4002 (unbound). */
  onPermanentRevoked?: (reason: 'revoked' | 'unbound', code: number) => void | Promise<void>;
  log?: (msg: string) => void;
}

export interface DaemonTaskResult {
  commandId: string;
  transcript: string;
  status: 'done' | 'cancelled' | 'error';
  selectedOption?: string;
  summary: string;
  detail?: string;
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let len = 0;
    req.on('data', chunk => {
      len += chunk.length;
      if (len > 64 * 1024) {
        reject(new Error('BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function writeJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Ephemeral localhost-only HTTP bridge exposed to `--runner process` and `--runner cmd`
 * subprocesses so any external agent or script (Python/Node/shell) can drive the
 * physical badge interactively (`POST /progress`, `/choice`, `/confirm`, `/notify`, `/done`, `/error`).
 */
export class LocalBadgeActionBridge {
  private server: Server | null = null;
  private token = '';
  private port = 0;

  constructor(
    private readonly relay: VifayaRelayClient,
    private readonly defaultTimeoutSec = 45
  ) {}

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get bearerToken(): string {
    return this.token;
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.token = randomBytes(24).toString('hex');
    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          this.port = addr.port;
        }
        resolve();
      });
    });
    this.server = server;
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    if (!srv) return;
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }

  private isAuthorized(req: IncomingMessage): boolean {
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer ')) return false;
    const provided = Buffer.from(auth.slice(7));
    const expected = Buffer.from(this.token);
    if (provided.length !== expected.length) return false;
    return timingSafeEqual(provided, expected);
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.isAuthorized(req)) {
      writeJson(res, 401, { error: 'UNAUTHORIZED' });
      return;
    }
    if (req.method !== 'POST') {
      writeJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      return;
    }
    try {
      const body = await readJsonBody(req);
      switch (req.url) {
        case '/progress': {
          await this.relay.updateProgress({
            state: body.state === 'thinking' ? BOT_STATE.THINKING : BOT_STATE.RUNNING,
            progressPct: typeof body.progressPct === 'number' ? body.progressPct : 40,
            title: typeof body.title === 'string' ? body.title : 'Running...',
            detail: typeof body.detail === 'string' ? body.detail : undefined,
          });
          writeJson(res, 200, { ok: true });
          return;
        }
        case '/choice': {
          const result = await this.relay.askChoice({
            title: typeof body.title === 'string' ? body.title : 'Select Plan',
            options: Array.isArray(body.options) ? body.options.map(String) : [],
            progressPct: typeof body.progressPct === 'number' ? body.progressPct : 50,
            timeoutSec: typeof body.timeoutSec === 'number' ? body.timeoutSec : this.defaultTimeoutSec,
          });
          writeJson(res, 200, result);
          return;
        }
        case '/confirm': {
          const result = await this.relay.askConfirm({
            title: typeof body.title === 'string' ? body.title : 'Continue?',
            progressPct: typeof body.progressPct === 'number' ? body.progressPct : 80,
            timeoutSec: typeof body.timeoutSec === 'number' ? body.timeoutSec : this.defaultTimeoutSec,
          });
          writeJson(res, 200, result);
          return;
        }
        case '/notify': {
          await this.relay.sendNotify({
            source: typeof body.source === 'string' ? body.source : 'AI BOT',
            body: typeof body.message === 'string' ? body.message : String(body.body ?? ''),
            level: typeof body.level === 'number' ? body.level : NOTIFY_LEVEL.CHAT,
          });
          writeJson(res, 200, { ok: true });
          return;
        }
        case '/done': {
          await this.relay.updateProgress({
            state: BOT_STATE.DONE,
            progressPct: 100,
            title: typeof body.title === 'string' ? body.title : 'Done',
            detail: typeof body.detail === 'string' ? body.detail : undefined,
            pushCard: body.pushCard === true,
          });
          writeJson(res, 200, { ok: true });
          return;
        }
        case '/error': {
          await this.relay.updateProgress({
            state: BOT_STATE.ERROR,
            progressPct: 0,
            title: typeof body.title === 'string' ? body.title : 'Error',
            detail: typeof body.detail === 'string' ? body.detail : undefined,
          });
          writeJson(res, 200, { ok: true });
          return;
        }
        default:
          writeJson(res, 404, { error: 'NOT_FOUND' });
      }
    } catch (err) {
      writeJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }
}

function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function terminateProcessTree(
  child: ChildProcess,
  graceMs = 1500,
  opts?: { keepTimerRef?: boolean }
): () => void {
  const pid = child.pid;
  const isPosix = process.platform !== 'win32';
  const sendSignal = (sig: 'SIGTERM' | 'SIGKILL') => {
    if (isPosix && typeof pid === 'number' && pid > 0) {
      try {
        process.kill(-pid, sig);
        return;
      } catch {
        // Fall back to direct child kill if process group no longer exists.
      }
    }
    if (child.exitCode === null || child.exitCode === undefined) {
      try {
        child.kill(sig);
      } catch {}
    }
  };

  sendSignal('SIGTERM');
  const killTimer = setTimeout(() => {
    if (isPosix && typeof pid === 'number' && pid > 0) {
      if (isProcessGroupAlive(pid)) {
        sendSignal('SIGKILL');
      }
      return;
    }
    if (child.exitCode === null || child.exitCode === undefined) {
      sendSignal('SIGKILL');
    }
  }, graceMs);
  if (!opts?.keepTimerRef) {
    killTimer.unref?.();
  }
  return () => clearTimeout(killTimer);
}

async function terminateProcessGroupAndWait(
  pid: number | undefined,
  child: ChildProcess | null,
  graceMs = 1500
): Promise<void> {
  const isPosix = process.platform !== 'win32';
  const signalGroup = (sig: 'SIGTERM' | 'SIGKILL') => {
    if (isPosix && typeof pid === 'number' && pid > 0) {
      try {
        process.kill(-pid, sig);
        return;
      } catch {}
    }
    if (child && (child.exitCode === null || child.exitCode === undefined)) {
      try {
        child.kill(sig);
      } catch {}
    }
  };

  const isAlive = (): boolean => {
    if (isPosix && typeof pid === 'number' && pid > 0) {
      if (isProcessGroupAlive(pid)) return true;
    }
    if (child && (child.exitCode === null || child.exitCode === undefined)) {
      return true;
    }
    return false;
  };

  if (!isAlive()) return;
  signalGroup('SIGTERM');
  const sigkillAt = Date.now() + graceMs;
  const hardDeadline = sigkillAt + 600;
  let sentKill = false;
  while (isAlive()) {
    const now = Date.now();
    if (!sentKill && now >= sigkillAt) {
      sentKill = true;
      signalGroup('SIGKILL');
    }
    if (now >= hardDeadline) break;
    await new Promise<void>(r => setTimeout(r, 40));
  }
}

const SENSITIVE_ENV_NAMES = new Set([
  'vifaya_token',
  'vifaya_workspace_token',
  'vifaya_device_id',
]);

function buildSanitizedChildEnv(
  base: NodeJS.ProcessEnv,
  overrides?: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (SENSITIVE_ENV_NAMES.has(k.toLowerCase())) continue;
    clean[k] = v;
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (SENSITIVE_ENV_NAMES.has(k.toLowerCase())) continue;
      clean[k] = v;
    }
  }
  return clean;
}

function runSubprocess(
  command: string,
  args: string[],
  opts: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    stdinText?: string;
    shell?: boolean;
    timeoutMs?: number;
    shouldAbortSpawn?: () => boolean;
    onSpawn?: (child: ChildProcess) => void;
    onExit?: (child: ChildProcess) => void;
  }
): Promise<{ code: number; stdout: string; stderr: string }> {
  if (opts.shouldAbortSpawn?.()) {
    return Promise.reject(new Error('DAEMON_STOPPED'));
  }
  return new Promise((resolve, reject) => {
    if (opts.shouldAbortSpawn?.()) {
      reject(new Error('DAEMON_STOPPED'));
      return;
    }
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: buildSanitizedChildEnv(opts.env ?? process.env),
      shell: opts.shell ?? false,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    opts.onSpawn?.(child);
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      terminateProcessTree(child);
      if (!settled) {
        settled = true;
        reject(new Error('BOT_EXEC_TIMEOUT'));
      }
    }, opts.timeoutMs ?? 180_000);

    child.stdout.on('data', d => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', d => {
      stderr += d.toString('utf8');
    });
    child.on('error', err => {
      clearTimeout(timer);
      opts.onExit?.(child);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.on('close', code => {
      clearTimeout(timer);
      opts.onExit?.(child);
      if (!settled) {
        settled = true;
        resolve({ code: code ?? 1, stdout, stderr });
      }
    });
    if (opts.stdinText !== undefined) {
      child.stdin.write(opts.stdinText);
    }
    child.stdin.end();
  });
}

/**
 * Autonomous Voice-to-AI-Agent Daemon:
 * Keeps a persistent Relay session (`aibotReady=true`) and routes K1 voice commands
 * into a built-in interactive demo, a manifest-driven process runner (`--runner process`),
 * or a custom shell command (`--runner cmd`) with an ephemeral localhost action bridge.
 */
export class VifayaBotDaemon {
  private readonly log: (msg: string) => void;
  private taskChain: Promise<void> = Promise.resolve();
  private unsub: (() => void) | null = null;
  private unsubPermanentClose: (() => void) | null = null;
  private resolvedExecutable: string | null = null;
  private resolvedManifest: ProcessRunnerManifest | null = null;
  private readonly activeChildren = new Set<ChildProcess>();
  private readonly activePgids = new Set<number>();
  private pendingTaskCount = 0;
  private readonly maxQueuedTasks = 2;
  private stopped = false;
  private permanentCloseHandled = false;

  constructor(
    private readonly relay: VifayaRelayClient,
    private readonly opts: DaemonOptions
  ) {
    this.log = opts.log ?? (msg => process.stderr.write(`[vifaya-daemon] ${msg}\n`));
  }

  async start(): Promise<void> {
    const probe = await probeRunner(this.opts.runner, {
      customCmd: this.opts.customCmd,
      manifest: this.opts.manifest,
      manifestPath: this.opts.manifestPath,
      executable: this.opts.executable,
      trustedOnly: this.opts.trustedOnly,
    });
    if (!probe.ok) {
      throw new Error(probe.error || `RUNNER_UNAVAILABLE:${this.opts.runner}`);
    }
    this.resolvedExecutable = probe.executablePath ?? null;
    this.resolvedManifest = probe.manifest ?? this.opts.manifest ?? null;

    if (this.opts.workdir) {
      await mkdir(this.opts.workdir, { recursive: true, mode: 0o700 });
    }

    this.unsubPermanentClose = this.relay.onPermanentClose((reason, code) => {
      void this.handlePermanentClose(reason, code);
    });

    this.relay.setVoiceAcceptor({
      canAccept: () => !this.stopped && this.pendingTaskCount < this.maxQueuedTasks,
      accept: cmd => {
        this.enqueueVoiceTask(cmd);
      },
    });
    this.unsub = () => {
      this.relay.setVoiceAcceptor(null);
    };

    await this.relay.connect();
    if (this.stopped) {
      this.relay.setCapabilities([]);
      return;
    }

    this.relay.setCapabilities(['aibot']);
    this.log(
      `online as runner=${this.opts.runner}${this.resolvedExecutable ? ` (${this.resolvedExecutable})` : ''} (device=${this.opts.deviceLabel || 'badge'})`
    );
  }

  async startManaged(): Promise<void> {
    const probe = await probeRunner(this.opts.runner, {
      customCmd: this.opts.customCmd,
      manifest: this.opts.manifest,
      manifestPath: this.opts.manifestPath,
      executable: this.opts.executable,
      trustedOnly: this.opts.trustedOnly,
    });
    if (!probe.ok) {
      throw new Error(probe.error || `RUNNER_UNAVAILABLE:${this.opts.runner}`);
    }
    this.resolvedExecutable = probe.executablePath ?? null;
    this.resolvedManifest = probe.manifest ?? this.opts.manifest ?? null;

    this.unsubPermanentClose = this.relay.onPermanentClose((reason, code) => {
      void this.handlePermanentClose(reason, code);
    });
    this.relay.setVoiceAcceptor({
      canAccept: () => !this.stopped && this.pendingTaskCount < this.maxQueuedTasks,
      accept: cmd => {
        this.enqueueVoiceTask(cmd);
      },
    });
    this.unsub = () => {
      this.relay.setVoiceAcceptor(null);
    };
    this.relay.setCapabilities(['aibot']);
    try {
      await this.relay.connect();
    } catch (err) {
      if (this.stopped || this.relay.getPermanentCloseState() !== null) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('RELAY_CONNECT_CLOSED_1006')) {
        const authStatus = await this.relay.probeTokenAuthStatus();
        if (authStatus === 'revoked') {
          this.relay.markPermanentlyClosed('revoked', 4001);
          throw new Error('TOKEN_REVOKED');
        }
      }
      this.log(`initial relay offline (${msg}); staying alive to reconnect automatically`);
      return;
    }
    if (this.stopped) {
      this.relay.setCapabilities([]);
      return;
    }
    this.relay.setCapabilities(['aibot']);
    this.log(
      `online as runner=${this.opts.runner}${this.resolvedExecutable ? ` (${this.resolvedExecutable})` : ''} (device=${this.opts.deviceLabel || 'badge'})`
    );
  }

  private enqueueVoiceTask(cmd: BadgeVoiceCommand): void {
    this.pendingTaskCount++;
    this.taskChain = this.taskChain.then(async () => {
      try {
        if (this.stopped) return;
        const result = await this.handleVoiceCommand(cmd);
        this.log('voice task ' + result.status);
      } catch (err) {
        this.log(`task error: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        this.pendingTaskCount = Math.max(0, this.pendingTaskCount - 1);
      }
    });
  }

  private async handlePermanentClose(reason: 'revoked' | 'unbound', code: number): Promise<void> {
    if (this.permanentCloseHandled) return;
    this.permanentCloseHandled = true;
    this.log(`device permanently closed (${reason}, code=${code}); stopping daemon cleanly`);
    await this.stopAndWait();
    try {
      await this.opts.onPermanentRevoked?.(reason, code);
    } catch (err) {
      this.log(`onPermanentRevoked error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  stop(): void {
    this.stopped = true;
    this.unsub?.();
    this.unsub = null;
    this.unsubPermanentClose?.();
    this.unsubPermanentClose = null;
    try {
      this.relay.setCapabilities([]);
    } catch {}
    const graceMs = this.opts.killGraceMs ?? 1500;
    for (const child of Array.from(this.activeChildren)) {
      terminateProcessTree(child, graceMs);
    }
    this.relay.close();
  }

  async stopAndWait(): Promise<void> {
    this.stopped = true;
    this.unsub?.();
    this.unsub = null;
    this.unsubPermanentClose?.();
    this.unsubPermanentClose = null;
    try {
      this.relay.setCapabilities([]);
    } catch {}
    const graceMs = this.opts.killGraceMs ?? 1500;
    this.relay.close();

    const childByPid = new Map<number, ChildProcess>();
    for (const child of Array.from(this.activeChildren)) {
      if (typeof child.pid === 'number' && child.pid > 0) {
        childByPid.set(child.pid, child);
      }
    }
    const allPgids = new Set<number>([...this.activePgids, ...childByPid.keys()]);
    const waits: Array<Promise<void>> = [];
    for (const pgid of allPgids) {
      waits.push(terminateProcessGroupAndWait(pgid, childByPid.get(pgid) ?? null, graceMs));
    }
    for (const child of Array.from(this.activeChildren)) {
      if (typeof child.pid !== 'number' || child.pid <= 0) {
        waits.push(terminateProcessGroupAndWait(undefined, child, graceMs));
      }
    }
    await Promise.all(waits);
    this.activePgids.clear();
    await this.taskChain.catch(() => {});
  }

  private trackChild(child: ChildProcess): void {
    this.activeChildren.add(child);
    if (typeof child.pid === 'number' && child.pid > 0) {
      this.activePgids.add(child.pid);
    }
    if (this.stopped) {
      terminateProcessTree(child, this.opts.killGraceMs ?? 1500, { keepTimerRef: true });
    }
  }

  private untrackChild(child: ChildProcess): void {
    this.activeChildren.delete(child);
    if (
      typeof child.pid === 'number' &&
      child.pid > 0 &&
      (process.platform === 'win32' || !isProcessGroupAlive(child.pid))
    ) {
      this.activePgids.delete(child.pid);
    }
  }

  async handleVoiceCommand(cmd: BadgeVoiceCommand): Promise<DaemonTaskResult> {
    if (this.stopped) {
      return {
        commandId: cmd.id,
        transcript: cmd.transcript,
        status: 'cancelled',
        summary: 'Daemon stopped',
      };
    }
    const reqId = this.relay.allocBotReqId();
    this.log(`voice #${reqId} received (id=${cmd.id}, len=${cmd.transcript.length})`);

    await this.relay.updateProgress({
      state: BOT_STATE.THINKING,
      reqId,
      progressPct: 8,
      title: truncateUtf8(cmd.transcript, 32) || 'Thinking...',
    });

    try {
      if (this.opts.runner === 'cmd') {
        return await this.runCustomCmd(cmd, reqId);
      }
      if (this.opts.runner === 'process') {
        return await this.runProcessRunner(cmd, reqId);
      }
      if (this.opts.runner === 'demo') {
        return await this.runDemoInteractiveLoop(cmd, reqId);
      }
      throw new Error(`UNKNOWN_RUNNER:${String(this.opts.runner)}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log('voice failure ' + (/^[A-Z_]{3,48}$/.test(msg) ? msg : 'RUNNER_ERROR'));
      const safeTitle = msg.includes('TIMEOUT')
        ? 'AI Timeout'
        : msg === 'DAEMON_STOPPED'
          ? 'Cancelled'
          : `${this.resolvedManifest?.displayName || this.opts.runner} error`;
      await this.relay.updateProgress({
        state: BOT_STATE.ERROR,
        reqId,
        progressPct: 0,
        title: truncateUtf8(safeTitle, 32),
      }).catch(() => {});
      return {
        commandId: cmd.id,
        transcript: cmd.transcript,
        status: 'error',
        summary: safeTitle,
      };
    }
  }

  private async runDemoInteractiveLoop(cmd: BadgeVoiceCommand, reqId: number): Promise<DaemonTaskResult> {
    await this.relay.updateProgress({
      state: BOT_STATE.RUNNING,
      reqId,
      progressPct: 30,
      title: 'Analyzing request...',
    });

    const options = ['Fast Fix', 'Full Refactor', 'Tests Only'];
    const choiceReqId = this.relay.allocBotReqId();
    const choice = await this.relay.askChoice({
      reqId: choiceReqId,
      title: 'Select Plan',
      options,
      progressPct: 50,
      timeoutSec: this.opts.choiceTimeoutSec ?? 45,
    });
    if (choice.status !== 'selected' || !choice.selectedOption) {
      await this.relay.updateProgress({
        state: BOT_STATE.IDLE,
        reqId: choiceReqId,
        cancelInteraction: choice.status === 'timeout',
        progressPct: 0,
        title: '',
      });
      return {
        commandId: cmd.id,
        transcript: cmd.transcript,
        status: 'cancelled',
        summary: `Choice ${choice.status}`,
      };
    }

    await this.relay.updateProgress({
      state: BOT_STATE.RUNNING,
      reqId,
      progressPct: 70,
      title: truncateUtf8(`Plan: ${choice.selectedOption}`, 32),
    });

    const confirmReqId = this.relay.allocBotReqId();
    const confirm = await this.relay.askConfirm({
      reqId: confirmReqId,
      title: truncateUtf8(`Apply ${choice.selectedOption}?`, 32),
      progressPct: 85,
      timeoutSec: this.opts.confirmTimeoutSec ?? 45,
    });
    if (confirm.status !== 'approved') {
      await this.relay.updateProgress({
        state: BOT_STATE.IDLE,
        reqId: confirmReqId,
        cancelInteraction: confirm.status === 'timeout',
        progressPct: 0,
        title: '',
      });
      return {
        commandId: cmd.id,
        transcript: cmd.transcript,
        status: 'cancelled',
        selectedOption: choice.selectedOption,
        summary: `Confirm ${confirm.status}`,
      };
    }

    const summary = `${choice.selectedOption} Done`;
    const detail = `Completed "${cmd.transcript}" using plan "${choice.selectedOption}".`;
    await this.relay.updateProgress({
      state: BOT_STATE.DONE,
      reqId,
      progressPct: 100,
      title: truncateUtf8(summary, 32),
      detail,
      pushCard: true,
    });
    return {
      commandId: cmd.id,
      transcript: cmd.transcript,
      status: 'done',
      selectedOption: choice.selectedOption,
      summary,
      detail,
    };
  }

  private async runProcessRunner(cmd: BadgeVoiceCommand, reqId: number): Promise<DaemonTaskResult> {
    const manifest = this.resolvedManifest;
    const executable = this.resolvedExecutable || this.opts.executable || manifest?.executable || '';
    if (!executable) {
      throw new Error('RUNNER_EXECUTABLE_REQUIRED');
    }
    const baseArgs = this.opts.runnerArgs ?? manifest?.args ?? [];
    const inputMode = this.opts.runnerInput ?? manifest?.input ?? 'stdin';
    const args = inputMode === 'arg' ? [...baseArgs, cmd.transcript] : [...baseArgs];
    const timeoutMs = this.opts.runnerTimeoutMs ?? manifest?.timeoutMs ?? 180_000;
    const displayName = manifest?.displayName || 'Agent';

    const bridge = new LocalBadgeActionBridge(this.relay, this.opts.choiceTimeoutSec ?? 45);
    await bridge.start();
    try {
      await this.relay.updateProgress({
        state: BOT_STATE.RUNNING,
        reqId,
        progressPct: 25,
        title: truncateUtf8(`${displayName} running...`, 32),
      });
      const proc = await runSubprocess(executable, args, {
        cwd: this.opts.workdir || process.cwd(),
        shell: false,
        stdinText: inputMode === 'stdin' ? cmd.transcript : undefined,
        timeoutMs,
        shouldAbortSpawn: () => this.stopped,
        onSpawn: c => this.trackChild(c),
        onExit: c => this.untrackChild(c),
        env: buildSanitizedChildEnv(process.env, {
          VIFAYA_PROMPT: cmd.transcript,
          VIFAYA_LOCALE: cmd.locale,
          VIFAYA_PTT_SEQ: String(cmd.pttSeq),
          VIFAYA_BADGE_BRIDGE_URL: bridge.url,
          VIFAYA_BADGE_BRIDGE_TOKEN: bridge.bearerToken,
        }),
      });
      if (proc.code !== 0) {
        throw new Error('PROCESS_RUNNER_FAILED');
      }
      const lines = proc.stdout
        .split('\n')
        .map(l => l.replace(/[#*`]+/g, '').trim())
        .filter(Boolean);
      const summary = truncateUtf8(lines.at(-1) || `${displayName} Done`, 32);
      const detail = lines.slice(-6).join('\n').slice(0, 1500) || summary;
      await this.relay.updateProgress({
        state: BOT_STATE.DONE,
        reqId,
        progressPct: 100,
        title: summary,
        detail,
        pushCard: true,
      });
      return {
        commandId: cmd.id,
        transcript: cmd.transcript,
        status: 'done',
        summary,
        detail,
      };
    } finally {
      await bridge.stop();
    }
  }

  private async runCustomCmd(cmd: BadgeVoiceCommand, reqId: number): Promise<DaemonTaskResult> {
    if (!this.opts.customCmd?.trim()) {
      throw new Error('CUSTOM_CMD_REQUIRED');
    }
    const bridge = new LocalBadgeActionBridge(this.relay, this.opts.choiceTimeoutSec ?? 45);
    await bridge.start();
    try {
      await this.relay.updateProgress({
        state: BOT_STATE.RUNNING,
        reqId,
        progressPct: 25,
        title: 'Running Bot...',
      });
      const proc = await runSubprocess(this.opts.customCmd, [], {
        cwd: this.opts.workdir || process.cwd(),
        shell: true,
        stdinText: cmd.transcript,
        timeoutMs: 180_000,
        shouldAbortSpawn: () => this.stopped,
        onSpawn: c => this.trackChild(c),
        onExit: c => this.untrackChild(c),
        env: buildSanitizedChildEnv(process.env, {
          VIFAYA_PROMPT: cmd.transcript,
          VIFAYA_LOCALE: cmd.locale,
          VIFAYA_PTT_SEQ: String(cmd.pttSeq),
          VIFAYA_BADGE_BRIDGE_URL: bridge.url,
          VIFAYA_BADGE_BRIDGE_TOKEN: bridge.bearerToken,
        }),
      });
      if (proc.code !== 0) {
        const err = proc.stderr.trim().split('\n').at(-1) || `Exit ${proc.code}`;
        throw new Error(err);
      }
      const lines = proc.stdout.split('\n').map(l => l.trim()).filter(Boolean);
      const summary = truncateUtf8(lines.at(-1) || 'Done', 32);
      const detail = lines.slice(-6).join('\n').slice(0, 1500) || summary;
      await this.relay.updateProgress({
        state: BOT_STATE.DONE,
        reqId,
        progressPct: 100,
        title: summary,
        detail,
        pushCard: detail.length > 32,
      });
      return {
        commandId: cmd.id,
        transcript: cmd.transcript,
        status: 'done',
        summary,
        detail,
      };
    } finally {
      await bridge.stop();
    }
  }
}
