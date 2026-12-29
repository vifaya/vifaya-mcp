import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmod,
  cp,
  link,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  loadProfile,
  resolveStoreDir,
  type StoredDeviceEntry,
  type StoredProfile,
  type VifayaEnv,
} from './credentials-store.js';
import {
  type DaemonRunnerKind,
  probeRunner,
  VALID_DAEMON_RUNNERS,
  VifayaBotDaemon,
} from './daemon-runner.js';
import { DeviceRegistry } from './device-registry.js';
import { type RelayClientOptions, VifayaRelayClient } from './relay-client.js';
import { PACKAGE_VERSION } from './version.js';

const execFileAsync = promisify(execFile);
const LAUNCHCTL_BIN = '/bin/launchctl';
const PS_BIN = '/bin/ps';

export type AgentPersistedStatus = 'enabled' | 'stopped' | 'revoked' | 'unbound';

export interface AgentStateRecord {
  version: 1;
  instanceId: string;
  label: string;
  profileName: string;
  env: VifayaEnv;
  client: string;
  accountRef: string;
  alias: string;
  deviceName: string;
  runner: DaemonRunnerKind;
  runnerPath: string | null;
  /** Stored ONLY in 0600 state.json (never in plist) and ONLY when runner === 'cmd'. */
  customCmd?: string;
  nodePath: string;
  cliPath: string;
  workdir: string;
  sandbox: 'read-only' | 'workspace-write';
  tokenId: string;
  status: AgentPersistedStatus;
  updatedAt: string;
}

export interface RevokedTokenRecord {
  tokenId: string;
  reason: 'revoked' | 'unbound';
  revokedAt: string;
}

export interface AgentLockInfo {
  pid: number;
  owner: string;
  acquiredAt: number;
}

export interface AgentInstallResult {
  ok: boolean;
  status: 'running' | 'installed' | 'manual_required' | 'runner_missing' | 'revoked' | 'unsupported_platform';
  instanceId: string;
  label: string;
  profileName: string;
  device: string;
  deviceName: string;
  runner: DaemonRunnerKind;
  runnerPath: string | null;
  workdir: string;
  plistPath?: string;
  logPath: string;
  sandboxBlocked?: boolean;
  manualCommand?: string;
  message: string;
}

export interface AgentStatusResult {
  instanceId: string;
  label: string;
  profileName: string;
  device: string;
  deviceName: string;
  installed: boolean;
  running: boolean;
  pid: number | null;
  persistedStatus: AgentPersistedStatus | 'not_installed';
  revokedTokenId: string | null;
  runner: DaemonRunnerKind | null;
  runnerPath: string | null;
  runnerAvailable: boolean;
  workdir: string | null;
  plistPath: string;
  logPath: string;
  tokenMatchesCredentials: boolean;
}

export type ExecCommandFn = (
  file: string,
  args: string[]
) => Promise<{ stdout: string; stderr: string; code: number }>;

async function defaultExecCommand(
  file: string,
  args: string[]
): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const res = await execFileAsync(file, args, { timeout: 10_000 });
    return {
      stdout: String(res.stdout ?? ''),
      stderr: String(res.stderr ?? ''),
      code: 0,
    };
  } catch (err: any) {
    return {
      stdout: String(err?.stdout ?? ''),
      stderr: String(err?.stderr ?? err?.message ?? ''),
      code: typeof err?.code === 'number' ? err.code : 1,
    };
  }
}

export function agentInstanceId(
  env: VifayaEnv,
  accountRef: string,
  deviceId: string
): string {
  return createHash('sha256')
    .update(`${env}:${accountRef}:${deviceId}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

export function agentLaunchdLabel(instanceId: string): string {
  return `app.vifaya.agent.${instanceId}`;
}

export function agentsDir(storeDir?: string): string {
  return join(resolveStoreDir(storeDir), 'agents');
}

export function agentStatePath(instanceId: string, storeDir?: string): string {
  return join(agentsDir(storeDir), `${instanceId}.json`);
}

export function revokedTokensPath(storeDir?: string): string {
  return join(agentsDir(storeDir), 'revoked-tokens.json');
}

export function agentLockPath(instanceId: string, storeDir?: string): string {
  return join(agentsDir(storeDir), `lock-${instanceId}.lock`);
}

export function agentLogPath(instanceId: string, storeDir?: string): string {
  return join(resolveStoreDir(storeDir), 'logs', `agent-${instanceId}.log`);
}

export function defaultAgentWorkdir(profileName: string, storeDir?: string): string {
  return join(resolveStoreDir(storeDir), 'workspaces', profileName);
}

export function agentPlistPath(
  instanceId: string,
  launchAgentsDir?: string
): string {
  const dir = launchAgentsDir || join(homedir(), 'Library', 'LaunchAgents');
  return join(dir, `${agentLaunchdLabel(instanceId)}.plist`);
}

export function isSupportedVoiceRunnerForClient(
  client: string
): client is 'codex' | 'claude' | 'gemini' {
  return client === 'codex' || client === 'claude' || client === 'gemini';
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function isPidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await chmod(dir, 0o700);
  }
}

/**
 * H9: Never `chmod` an existing user-supplied `--workdir`!
 * Only manage `0700` permissions on default directories inside `~/.vifaya/workspaces/`.
 */
async function ensureWorkdirAccessible(
  workdir: string,
  isManagedDefault: boolean
): Promise<void> {
  if (isManagedDefault) {
    await ensurePrivateDir(workdir);
    return;
  }
  try {
    const st = await stat(workdir);
    if (typeof st.isDirectory === 'function' && !st.isDirectory()) {
      throw new Error(`INVALID_WORKDIR: "${workdir}" is not a directory`);
    }
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      await mkdir(workdir, { recursive: true });
      return;
    }
    throw err;
  }
}

async function writePrivateFileAtomic(
  filePath: string,
  content: string,
  opts?: { ensurePrivateParent?: boolean }
): Promise<void> {
  const dir = dirname(filePath);
  if (opts?.ensurePrivateParent !== false) {
    await ensurePrivateDir(dir);
  } else {
    await mkdir(dir, { recursive: true });
  }
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomBytes(8).toString('hex')}`);
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      await chmod(tmpPath, 0o600);
    }
    await rename(tmpPath, filePath);
    if (process.platform !== 'win32') {
      await chmod(filePath, 0o600);
    }
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function readLockInfo(lockFile: string): Promise<AgentLockInfo | null> {
  try {
    const raw = await readFile(lockFile, 'utf8');
    const parsed = JSON.parse(raw) as Partial<AgentLockInfo>;
    if (
      typeof parsed.pid === 'number' &&
      typeof parsed.owner === 'string' &&
      typeof parsed.acquiredAt === 'number'
    ) {
      return parsed as AgentLockInfo;
    }
    return null;
  } catch {
    return null;
  }
}

async function createLockFileAtomic(
  dir: string,
  lockFile: string,
  info: AgentLockInfo
): Promise<void> {
  const payload = JSON.stringify(info);
  const tmpFile = join(dir, `.tmp-agent-lock-${info.owner}`);
  await writeFile(tmpFile, payload, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    await chmod(tmpFile, 0o600);
  }
  try {
    await link(tmpFile, lockFile);
  } catch (err: any) {
    if (err?.code === 'EEXIST') throw err;
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      handle = await open(lockFile, 'wx', 0o600);
      await handle.writeFile(payload);
      await handle.close();
      handle = null;
    } catch (openErr) {
      if (handle) {
        await handle.close().catch(() => {});
        await unlink(lockFile).catch(() => {});
      }
      throw openErr;
    }
  } finally {
    await unlink(tmpFile).catch(() => {});
  }
}

async function acquireLockOnceOrReclaim(
  dir: string,
  lockFile: string
): Promise<{ acquired: true; release: () => Promise<void> } | { acquired: false; holderPid: number | null }> {
  await ensurePrivateDir(dir);
  const owner = `${process.pid}-${randomBytes(12).toString('hex')}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await createLockFileAtomic(dir, lockFile, {
        pid: process.pid,
        owner,
        acquiredAt: Date.now(),
      });
      return {
        acquired: true,
        release: async () => {
          const cur = await readLockInfo(lockFile);
          if (cur && cur.owner === owner) {
            await unlink(lockFile).catch(() => {});
          }
        },
      };
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      const existing = await readLockInfo(lockFile);
      if (existing && isPidAlive(existing.pid)) {
        return { acquired: false, holderPid: existing.pid };
      }
      if (existing && /^[0-9]+-[0-9a-f]+$/.test(existing.owner)) {
        const reclaimFile = join(dir, `.reclaim-agent-${existing.owner}.lock`);
        const reclaimOwner = `${process.pid}-${randomBytes(8).toString('hex')}`;
        try {
          await createLockFileAtomic(dir, reclaimFile, {
            pid: process.pid,
            owner: reclaimOwner,
            acquiredAt: Date.now(),
          });
          try {
            const confirm = await readLockInfo(lockFile);
            if (confirm && confirm.owner === existing.owner && !isPidAlive(confirm.pid)) {
              await unlink(lockFile).catch(() => {});
            }
          } finally {
            const rc = await readLockInfo(reclaimFile);
            if (rc && rc.owner === reclaimOwner) {
              await unlink(reclaimFile).catch(() => {});
            }
          }
          continue;
        } catch {
          continue;
        }
      }
      return { acquired: false, holderPid: existing?.pid ?? null };
    }
  }
  const existing = await readLockInfo(lockFile);
  return { acquired: false, holderPid: existing?.pid ?? null };
}

/**
 * Short-lived metadata lock serializing `state.json` and `revoked-tokens.json`
 * mutations across `install`, `start`, `stop`, `uninstall`, and `run` (B2).
 */
async function withAgentMetaLock<T>(
  storeDir: string | undefined,
  fn: () => Promise<T>
): Promise<T> {
  const dir = agentsDir(storeDir);
  const lockFile = join(dir, '.agent-meta.lock');
  const deadline = Date.now() + 5000;
  while (true) {
    const res = await acquireLockOnceOrReclaim(dir, lockFile);
    if (res.acquired) {
      try {
        return await fn();
      } finally {
        await res.release();
      }
    }
    if (Date.now() >= deadline) {
      throw new Error('AGENT_META_LOCK_TIMEOUT');
    }
    await new Promise<void>(r => setTimeout(r, 30));
  }
}

async function readRevokedTokensMapUnlocked(
  storeDir?: string
): Promise<Record<string, RevokedTokenRecord>> {
  try {
    const raw = await readFile(revokedTokensPath(storeDir), 'utf8');
    const parsed = JSON.parse(raw) as { version?: number; revoked?: Record<string, RevokedTokenRecord> };
    if (parsed && parsed.version === 1 && parsed.revoked && typeof parsed.revoked === 'object') {
      return { ...parsed.revoked };
    }
    return {};
  } catch {
    return {};
  }
}

async function writeRevokedTokensMapUnlocked(
  map: Record<string, RevokedTokenRecord>,
  storeDir?: string
): Promise<void> {
  await writePrivateFileAtomic(
    revokedTokensPath(storeDir),
    `${JSON.stringify({ version: 1, revoked: map }, null, 2)}\n`
  );
}

/**
 * B2: Permanent revocation tombstones are persisted independently from `state.json`
 * so `install`, `start`, `stop`, and `uninstall` can NEVER erase or bypass a
 * revoked/unbound `tokenId`. Only a newly minted `tokenId` clears the old tombstone.
 */
export async function recordRevokedToken(
  instanceId: string,
  tokenId: string,
  reason: 'revoked' | 'unbound',
  storeDir?: string
): Promise<void> {
  if (!tokenId) return;
  await withAgentMetaLock(storeDir, async () => {
    const map = await readRevokedTokensMapUnlocked(storeDir);
    map[instanceId] = {
      tokenId,
      reason,
      revokedAt: new Date().toISOString(),
    };
    await writeRevokedTokensMapUnlocked(map, storeDir);
  });
}

export async function readRevokedToken(
  instanceId: string,
  storeDir?: string
): Promise<RevokedTokenRecord | null> {
  const map = await readRevokedTokensMapUnlocked(storeDir);
  return map[instanceId] ?? null;
}

export async function readAgentState(
  instanceId: string,
  storeDir?: string
): Promise<AgentStateRecord | null> {
  try {
    const raw = await readFile(agentStatePath(instanceId, storeDir), 'utf8');
    const parsed = JSON.parse(raw) as Partial<AgentStateRecord>;
    if (parsed && parsed.version === 1 && typeof parsed.instanceId === 'string') {
      return parsed as AgentStateRecord;
    }
    return null;
  } catch {
    return null;
  }
}

export async function writeAgentState(
  record: AgentStateRecord,
  storeDir?: string
): Promise<void> {
  await writePrivateFileAtomic(
    agentStatePath(record.instanceId, storeDir),
    `${JSON.stringify(record, null, 2)}\n`
  );
}

/**
 * Acquires a device-scoped single-instance lock (`env:accountRef:deviceId`)
 * so at most one background voice daemon per badge ever connects to Relay.
 */
export async function acquireAgentInstanceLock(
  instanceId: string,
  storeDir?: string
): Promise<{ acquired: true; release: () => Promise<void> } | { acquired: false; holderPid: number | null }> {
  return await acquireLockOnceOrReclaim(agentsDir(storeDir), agentLockPath(instanceId, storeDir));
}

/**
 * If invoked from an ephemeral `npx` cache (`/_npx/`), copies the self-contained
 * `dist/` + `package.json` into `~/.vifaya/runtime/v<version>/` so clearing npm's
 * `_npx` cache never breaks the installed LaunchAgent.
 */
export async function ensureStableCliEntry(
  currentCliPath: string,
  storeDir?: string
): Promise<string> {
  const absCli = resolve(currentCliPath);
  const isNpxCache = /[\\/]_npx[\\/]/.test(absCli);
  if (!isNpxCache) {
    return absCli;
  }
  const pkgRoot = resolve(dirname(absCli), '..');
  let version = PACKAGE_VERSION;
  try {
    const pkg = JSON.parse(await readFile(join(pkgRoot, 'package.json'), 'utf8')) as {
      version?: string;
    };
    if (typeof pkg.version === 'string' && /^[0-9A-Za-z._-]+$/.test(pkg.version)) {
      version = pkg.version;
    }
  } catch {
    // keep fallback
  }
  const runtimeRoot = join(resolveStoreDir(storeDir), 'runtime');
  await ensurePrivateDir(runtimeRoot);
  const targetDir = join(runtimeRoot, `v${version}`);
  const targetCli = join(targetDir, 'dist', 'cli.js');
  try {
    await stat(targetCli);
    return targetCli;
  } catch {
    const stageDir = join(runtimeRoot, `.stage-v${version}-${process.pid}-${randomBytes(4).toString('hex')}`);
    await mkdir(stageDir, { recursive: true, mode: 0o700 });
    try {
      await cp(join(pkgRoot, 'dist'), join(stageDir, 'dist'), { recursive: true });
      await cp(join(pkgRoot, 'package.json'), join(stageDir, 'package.json'));
      if (process.platform !== 'win32') {
        await chmod(join(stageDir, 'dist', 'cli.js'), 0o755);
      }
      try {
        await rename(stageDir, targetDir);
      } catch {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {});
        await stat(targetCli);
      }
      return targetCli;
    } catch (err) {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }
}

export function buildMinimalAgentPath(nodePath: string, runnerPath: string | null): string {
  const home = homedir();
  const candidates = [
    dirname(nodePath),
    ...(runnerPath ? [dirname(runnerPath)] : []),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(home, '.local', 'bin'),
    join(home, '.npm-global', 'bin'),
    '/usr/bin',
    '/bin',
  ];
  const seen = new Set<string>();
  return candidates
    .filter(d => {
      if (!d || seen.has(d)) return false;
      seen.add(d);
      return true;
    })
    .join(delimiter);
}

/**
 * Renders the macOS LaunchAgent plist XML.
 * Security invariants:
 * - ZERO tokens, ZERO raw deviceId, ZERO raw customCmd shell strings (H7).
 * - Absolute Node & CLI paths, minimal PATH, KeepAlive.SuccessfulExit=false.
 */
export function renderLaunchAgentPlist(params: {
  label: string;
  nodePath: string;
  cliPath: string;
  profileName: string;
  deviceAlias: string;
  runner: DaemonRunnerKind;
  workdir: string;
  sandbox: 'read-only' | 'workspace-write';
  logPath: string;
  envPath: string;
  homeDir?: string;
  storeDir?: string;
  stagingApiBase?: string;
  codexProject?: string;
  codexModel?: string;
  claudeModel?: string;
  geminiModel?: string;
}): string {
  const args = [
    params.nodePath,
    params.cliPath,
    'agent',
    'run',
    '--profile',
    params.profileName,
    '--device',
    params.deviceAlias,
    '--runner',
    params.runner,
    '--workdir',
    params.workdir,
    '--sandbox',
    params.sandbox,
  ];
  if (params.storeDir) {
    args.push('--store-dir', params.storeDir);
  }
  if (params.codexProject) {
    args.push('--codex-project', params.codexProject);
  }
  if (params.codexModel) {
    args.push('--codex-model', params.codexModel);
  }
  if (params.claudeModel) {
    args.push('--claude-model', params.claudeModel);
  }
  if (params.geminiModel) {
    args.push('--gemini-model', params.geminiModel);
  }

  const argsXml = args.map(a => `    <string>${escapeXml(a)}</string>`).join('\n');
  const home = params.homeDir || homedir();

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(params.label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    argsXml,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXml(params.workdir)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    `    <string>${escapeXml(params.envPath)}</string>`,
    '    <key>HOME</key>',
    `    <string>${escapeXml(home)}</string>`,
    ...(params.stagingApiBase
      ? [
          '    <key>VIFAYA_STAGING_API_BASE</key>',
          `    <string>${escapeXml(params.stagingApiBase)}</string>`,
        ]
      : []),
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>ThrottleInterval</key>',
    '  <integer>10</integer>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(params.logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(params.logPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function isSandboxOrPermissionError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'EPERM' || code === 'EACCES' || code === 'EROFS') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /operation not permitted|permission denied|read-only file system|bootstrap failed|domain does not support/i.test(
    msg
  );
}

async function resolveProfileTarget(
  profileName: string,
  deviceSelector: string | undefined,
  storeDir?: string
): Promise<{
  profile: StoredProfile;
  deviceId: string;
  entry: StoredDeviceEntry;
  instanceId: string;
}> {
  const { profile } = await loadProfile(profileName, { storeDir });
  const registry = await DeviceRegistry.fromProfile(profileName, {
    storeDir,
    watchIntervalMs: 0,
    registerVoiceOnConnect: false,
  });
  try {
    const target = registry.resolveDevice(deviceSelector, { allowInactive: true });
    const entry = profile.devices[target.deviceId];
    if (!entry) {
      throw new Error(`DEVICE_NOT_FOUND:${target.alias}`);
    }
    return {
      profile,
      deviceId: target.deviceId,
      entry,
      instanceId: agentInstanceId(profile.env, profile.accountRef, target.deviceId),
    };
  } finally {
    registry.close();
  }
}

async function verifyPidMatchesAgentProcess(
  pid: number,
  profileName: string,
  execCmd: ExecCommandFn
): Promise<boolean> {
  if (process.platform === 'win32') return false;
  const res = await execCmd(PS_BIN, ['-p', String(pid), '-o', 'command=']);
  if (res.code !== 0) return false;
  const cmd = res.stdout.trim();
  if (!cmd) return false;
  return (
    (cmd.includes('agent run') || cmd.includes('vifaya-mcp') || cmd.includes('cli.js')) &&
    cmd.includes(profileName)
  );
}

export async function installAgent(opts: {
  profileName: string;
  deviceSelector?: string;
  runner?: DaemonRunnerKind;
  workdir?: string;
  sandbox?: 'read-only' | 'workspace-write';
  customCmd?: string;
  codexProject?: string;
  codexModel?: string;
  claudeModel?: string;
  geminiModel?: string;
  cliPath: string;
  nodePath?: string;
  storeDir?: string;
  launchAgentsDir?: string;
  platform?: NodeJS.Platform;
  uid?: number;
  execCommand?: ExecCommandFn;
  executableOverrides?: Partial<Record<'codex' | 'claude' | 'gemini', string>>;
  /** Milliseconds to poll lockfile after `launchctl bootstrap` to distinguish `running` vs `installed`. */
  startupVerifyMs?: number;
}): Promise<AgentInstallResult> {
  const { profile, entry, instanceId } = await resolveProfileTarget(
    opts.profileName,
    opts.deviceSelector,
    opts.storeDir
  );

  if (!entry.voiceEnabled) {
    throw new Error(
      `VOICE_DISABLED_ON_DEVICE: "${entry.alias}" ("${entry.name}") has voiceEnabled=false in profile "${opts.profileName}".`
    );
  }

  const inferredRunner: DaemonRunnerKind =
    opts.runner ??
    (isSupportedVoiceRunnerForClient(profile.client) ? profile.client : 'demo');
  if (!VALID_DAEMON_RUNNERS.includes(inferredRunner)) {
    throw new Error(`INVALID_RUNNER:${String(inferredRunner)}`);
  }

  const sandbox = opts.sandbox === 'workspace-write' ? 'workspace-write' : 'read-only';
  const isCustomWorkdir = Boolean(opts.workdir?.trim());
  const workdir = isCustomWorkdir
    ? resolve(opts.workdir!.trim())
    : defaultAgentWorkdir(opts.profileName, opts.storeDir);
  const label = agentLaunchdLabel(instanceId);
  const logPath = agentLogPath(instanceId, opts.storeDir);
  const manualCommand = `npx -y @vifaya/mcp-server agent install --profile ${opts.profileName} --device ${entry.alias} --runner ${inferredRunner}`;

  // B2: Check persistent revocation tombstone BEFORE overwriting state or bootstrapping!
  const revokedRecord = await withAgentMetaLock(opts.storeDir, async () => {
    const map = await readRevokedTokensMapUnlocked(opts.storeDir);
    const existing = map[instanceId];
    if (existing && existing.tokenId === entry.tokenId) {
      return existing;
    }
    if (existing && existing.tokenId !== entry.tokenId) {
      delete map[instanceId];
      await writeRevokedTokensMapUnlocked(map, opts.storeDir);
    }
    return null;
  });
  if (revokedRecord) {
    return {
      ok: false,
      status: 'revoked',
      instanceId,
      label,
      profileName: opts.profileName,
      device: entry.alias,
      deviceName: entry.name,
      runner: inferredRunner,
      runnerPath: null,
      workdir,
      logPath,
      message: `TOKEN_PERMANENTLY_${revokedRecord.reason.toUpperCase()}: Authorization for "${entry.name}" (${entry.alias}) was permanently ${revokedRecord.reason}. Re-pair in VIFAYA Desktop first.`,
    };
  }

  // H7: Only accept customCmd when runner === 'cmd'
  const effectiveCustomCmd = inferredRunner === 'cmd' ? opts.customCmd?.trim() : undefined;

  // H8: Use trustedOnly realpath resolution for persistent LaunchAgent installs (unless test override given)
  const hasExplicitOverride = Boolean(
    inferredRunner !== 'demo' &&
      inferredRunner !== 'cmd' &&
      opts.executableOverrides?.[inferredRunner]
  );
  const probe = await probeRunner(inferredRunner, {
    customCmd: effectiveCustomCmd,
    trustedOnly: !hasExplicitOverride,
    executableOverrides: opts.executableOverrides,
  });
  if (!probe.ok) {
    return {
      ok: false,
      status: 'runner_missing',
      instanceId,
      label,
      profileName: opts.profileName,
      device: entry.alias,
      deviceName: entry.name,
      runner: inferredRunner,
      runnerPath: null,
      workdir,
      logPath,
      manualCommand,
      message: probe.error || `Runner "${inferredRunner}" was not found.`,
    };
  }

  // H9: Never chmod an existing user-supplied --workdir
  await ensureWorkdirAccessible(workdir, !isCustomWorkdir);
  await ensurePrivateDir(dirname(logPath));

  const nodePath = resolve(opts.nodePath || process.execPath);
  const stableCliPath = await ensureStableCliEntry(opts.cliPath, opts.storeDir);

  await withAgentMetaLock(opts.storeDir, async () => {
    const record: AgentStateRecord = {
      version: 1,
      instanceId,
      label,
      profileName: opts.profileName,
      env: profile.env,
      client: profile.client,
      accountRef: profile.accountRef,
      alias: entry.alias,
      deviceName: entry.name,
      runner: inferredRunner,
      runnerPath: probe.executablePath ?? null,
      ...(effectiveCustomCmd ? { customCmd: effectiveCustomCmd } : {}),
      nodePath,
      cliPath: stableCliPath,
      workdir,
      sandbox,
      tokenId: entry.tokenId,
      status: 'enabled',
      updatedAt: new Date().toISOString(),
    };
    await writeAgentState(record, opts.storeDir);
  });

  const platform = opts.platform ?? process.platform;
  if (platform !== 'darwin') {
    return {
      ok: false,
      status: 'unsupported_platform',
      instanceId,
      label,
      profileName: opts.profileName,
      device: entry.alias,
      deviceName: entry.name,
      runner: inferredRunner,
      runnerPath: probe.executablePath ?? null,
      workdir,
      logPath,
      manualCommand: `npx -y @vifaya/mcp-server agent run --profile ${opts.profileName} --device ${entry.alias} --runner ${inferredRunner}`,
      message:
        `Background auto-start service installation is currently built-in for macOS LaunchAgents. ` +
        `Run \`npx -y @vifaya/mcp-server agent run --profile ${opts.profileName} --device ${entry.alias} --runner ${inferredRunner}\` to start the voice agent.`,
    };
  }

  const plistPath = agentPlistPath(instanceId, opts.launchAgentsDir);
  const plistXml = renderLaunchAgentPlist({
    label,
    nodePath,
    cliPath: stableCliPath,
    profileName: opts.profileName,
    deviceAlias: entry.alias,
    runner: inferredRunner,
    workdir,
    sandbox,
    logPath,
    envPath: buildMinimalAgentPath(nodePath, probe.executablePath ?? null),
    storeDir: opts.storeDir,
    stagingApiBase: profile.env === 'staging' ? profile.apiBase : undefined,
    codexProject: opts.codexProject,
    codexModel: opts.codexModel,
    claudeModel: opts.claudeModel,
    geminiModel: opts.geminiModel,
  });

  const execCmd = opts.execCommand ?? defaultExecCommand;
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0);
  const domain = `gui/${uid}`;

  try {
    // H7: Atomic write with 0600 permissions (do not chmod ~/Library/LaunchAgents itself!)
    await writePrivateFileAtomic(plistPath, plistXml, { ensurePrivateParent: false });
    await execCmd(LAUNCHCTL_BIN, ['bootout', `${domain}/${label}`]);
    let boot = await execCmd(LAUNCHCTL_BIN, ['bootstrap', domain, plistPath]);
    // launchd can still be releasing the old label immediately after bootout.
    if (boot.code === 5 && /bootstrap failed: 5/i.test(boot.stderr)) {
      await new Promise<void>(r => setTimeout(r, 800));
      boot = await execCmd(LAUNCHCTL_BIN, ['bootstrap', domain, plistPath]);
    }
    if (boot.code !== 0) {
      const detail = (boot.stderr || boot.stdout || `exit ${boot.code}`).trim();
      return {
        ok: false,
        status: 'manual_required',
        instanceId,
        label,
        profileName: opts.profileName,
        device: entry.alias,
        deviceName: entry.name,
        runner: inferredRunner,
        runnerPath: probe.executablePath ?? null,
        workdir,
        plistPath,
        logPath,
        sandboxBlocked: true,
        manualCommand,
        message:
          `Could not register macOS LaunchAgent from this shell (${detail}). ` +
          `Badge control (AI -> Badge) is ready; run this one command in Terminal to enable K1 voice wake-up: ${manualCommand}`,
      };
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: 'manual_required',
      instanceId,
      label,
      profileName: opts.profileName,
      device: entry.alias,
      deviceName: entry.name,
      runner: inferredRunner,
      runnerPath: probe.executablePath ?? null,
      workdir,
      plistPath,
      logPath,
      sandboxBlocked: isSandboxOrPermissionError(err),
      manualCommand,
      message:
        `Could not write/load macOS LaunchAgent (${detail}). ` +
        `Badge control (AI -> Badge) is ready; run this one command in Terminal to enable K1 voice wake-up: ${manualCommand}`,
    };
  }

  // M5: Do NOT call `kickstart -k` immediately after `RunAtLoad` bootstrap; instead verify lockfile briefly.
  const verifyMs = opts.startupVerifyMs ?? 500;
  let verifiedRunning = false;
  if (verifyMs > 0) {
    const deadline = Date.now() + verifyMs;
    while (Date.now() < deadline) {
      const lock = await readLockInfo(agentLockPath(instanceId, opts.storeDir));
      if (lock && isPidAlive(lock.pid)) {
        verifiedRunning = true;
        break;
      }
      await new Promise<void>(r => setTimeout(r, 80));
    }
  }

  return {
    ok: true,
    status: verifiedRunning ? 'running' : 'installed',
    instanceId,
    label,
    profileName: opts.profileName,
    device: entry.alias,
    deviceName: entry.name,
    runner: inferredRunner,
    runnerPath: probe.executablePath ?? null,
    workdir,
    plistPath,
    logPath,
    message: verifiedRunning
      ? `Background voice agent (${inferredRunner}) installed and running for "${entry.name}" (${entry.alias}).`
      : `Background voice agent (${inferredRunner}) installed and starting via macOS LaunchAgent for "${entry.name}" (${entry.alias}).`,
  };
}

export async function stopAgent(opts: {
  profileName: string;
  deviceSelector?: string;
  storeDir?: string;
  launchAgentsDir?: string;
  platform?: NodeJS.Platform;
  uid?: number;
  execCommand?: ExecCommandFn;
}): Promise<{ ok: true; instanceId: string; label: string; stoppedPid: number | null }> {
  const { instanceId, entry } = await resolveProfileTarget(
    opts.profileName, opts.deviceSelector, opts.storeDir
  );
  const label = agentLaunchdLabel(instanceId);
  const state = await readAgentState(instanceId, opts.storeDir);
  if (state ? state.profileName !== opts.profileName : !entry.voiceEnabled) {
    throw new Error('AGENT_PROFILE_MISMATCH: manage this agent from its owning profile.');
  }
  const execCmd = opts.execCommand ?? defaultExecCommand;
  const platform = opts.platform ?? process.platform;
  if (platform === 'darwin') {
    const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0);
    const service = `gui/${uid}/${label}`;
    const result = await execCmd(LAUNCHCTL_BIN, ['bootout', service]);
    if (result.code !== 0 && result.code !== 3 && result.code !== 113 &&
        !/could not find service|no such process/i.test(result.stderr)) {
      throw new Error('AGENT_BOOTOUT_FAILED: unable to confirm service removal.');
    }
  }
  const lockFile = agentLockPath(instanceId, opts.storeDir);
  const lock = await readLockInfo(lockFile);
  let stoppedPid: number | null = null;
  if (lock && isPidAlive(lock.pid) && lock.pid !== process.pid) {
    // H6: Verify PID actually belongs to a VIFAYA agent process for this profile before SIGTERM!
    const verified = await verifyPidMatchesAgentProcess(lock.pid, opts.profileName, execCmd);
    if (verified) {
      try {
        process.kill(lock.pid, 'SIGTERM');
        stoppedPid = lock.pid;
      } catch {}
    }
  }
  // Wait briefly for instance lock release
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    const cur = await readLockInfo(lockFile);
    if (!cur || !isPidAlive(cur.pid)) break;
    await new Promise<void>(r => setTimeout(r, 50));
  }
  const remaining = await readLockInfo(lockFile);
  if (remaining && isPidAlive(remaining.pid)) {
    throw new Error(platform === 'win32' ? 'AGENT_STOP_UNSUPPORTED_ON_WINDOWS' : 'AGENT_STILL_RUNNING');
  }
  await withAgentMetaLock(opts.storeDir, async () => {
    const current = await readAgentState(instanceId, opts.storeDir);
    if (current && current.profileName !== opts.profileName) throw new Error('AGENT_PROFILE_MISMATCH');
    if (current?.status === 'enabled') {
      await writeAgentState({ ...current, status: 'stopped', updatedAt: new Date().toISOString() }, opts.storeDir);
    }
  });
  return { ok: true, instanceId, label, stoppedPid };
}

export async function uninstallAgent(opts: {
  profileName: string;
  deviceSelector?: string;
  storeDir?: string;
  launchAgentsDir?: string;
  platform?: NodeJS.Platform;
  uid?: number;
  execCommand?: ExecCommandFn;
}): Promise<{ ok: true; instanceId: string; label: string }> {
  const res = await stopAgent(opts);
  const plist = agentPlistPath(res.instanceId, opts.launchAgentsDir);
  await withAgentMetaLock(opts.storeDir, async () => {
    const current = await readAgentState(res.instanceId, opts.storeDir);
    if (current && current.profileName !== opts.profileName) throw new Error('AGENT_PROFILE_MISMATCH');
    const lock = await readLockInfo(agentLockPath(res.instanceId, opts.storeDir));
    if (lock && isPidAlive(lock.pid)) throw new Error('AGENT_STILL_RUNNING');
    await rm(plist, { force: true });
    await rm(agentStatePath(res.instanceId, opts.storeDir), { force: true });
    // B2: Intentionally preserve `revoked-tokens.json` tombstones across uninstall!
  });
  return { ok: true, instanceId: res.instanceId, label: res.label };
}

export async function getAgentStatus(opts: {
  profileName: string;
  deviceSelector?: string;
  storeDir?: string;
  launchAgentsDir?: string;
  executableOverrides?: Partial<Record<'codex' | 'claude' | 'gemini', string>>;
}): Promise<AgentStatusResult> {
  const { entry, instanceId } = await resolveProfileTarget(
    opts.profileName,
    opts.deviceSelector,
    opts.storeDir
  );
  const label = agentLaunchdLabel(instanceId);
  const state = await readAgentState(instanceId, opts.storeDir);
  const revoked = await readRevokedToken(instanceId, opts.storeDir);
  const plist = agentPlistPath(instanceId, opts.launchAgentsDir);
  const logPath = agentLogPath(instanceId, opts.storeDir);

  let plistExists = false;
  try {
    await stat(plist);
    plistExists = true;
  } catch {}

  const lock = await readLockInfo(agentLockPath(instanceId, opts.storeDir));
  const running = Boolean(lock && isPidAlive(lock.pid));
  const pid = running && lock ? lock.pid : null;

  let runnerAvailable = false;
  if (state?.runner) {
    const overrides =
      opts.executableOverrides ??
      (state.runnerPath && state.runner !== 'demo' && state.runner !== 'cmd'
        ? { [state.runner]: state.runnerPath }
        : undefined);
    const probe = await probeRunner(state.runner, {
      customCmd: state.customCmd,
      executableOverrides: overrides,
    });
    runnerAvailable = probe.ok;
  }

  const effectiveStatus: AgentPersistedStatus | 'not_installed' =
    revoked && revoked.tokenId === entry.tokenId
      ? revoked.reason
      : state
        ? state.status
        : 'not_installed';

  return {
    instanceId,
    label,
    profileName: opts.profileName,
    device: entry.alias,
    deviceName: entry.name,
    installed: Boolean(state) || plistExists,
    running,
    pid,
    persistedStatus: effectiveStatus,
    revokedTokenId: revoked && revoked.tokenId === entry.tokenId ? revoked.tokenId : null,
    runner: state?.runner ?? null,
    runnerPath: state?.runnerPath ?? null,
    runnerAvailable,
    workdir: state?.workdir ?? null,
    plistPath: plist,
    logPath,
    tokenMatchesCredentials: Boolean(state && state.tokenId === entry.tokenId),
  };
}

/**
 * Runs a single managed background voice agent with:
 * - Device-scoped single-instance lock acquired FIRST (B2 race elimination)
 * - Persistent `revoked-tokens.json` tombstone check under meta lock (exits 0 if same tokenId was revoked)
 * - `keepProcessAlive: true` so transient network 1006 never causes Node to exit 0 (B4)
 * - HTTP 401 auth probe on handshake 1006 so offline revocation triggers clean permanent stop (B3)
 * - Verified pinned runnerPath from state.json (H8) & private customCmd from 0600 state.json (H7)
 * - Full process-group teardown + tombstone persistence + `/bin/launchctl bootout` + exit 0 on 4001/4002 (H2)
 */
export async function runManagedAgent(opts: {
  profileName: string;
  deviceSelector?: string;
  runner?: DaemonRunnerKind;
  workdir?: string;
  sandbox?: 'read-only' | 'workspace-write';
  customCmd?: string;
  codexProject?: string;
  codexModel?: string;
  claudeModel?: string;
  geminiModel?: string;
  label?: string;
  locale?: string;
  storeDir?: string;
  platform?: NodeJS.Platform;
  uid?: number;
  execCommand?: ExecCommandFn;
  webSocketFactory?: RelayClientOptions['webSocketFactory'];
  fetchFn?: RelayClientOptions['fetchFn'];
  executableOverrides?: Partial<Record<'codex' | 'claude' | 'gemini', string>>;
  killGraceMs?: number;
  log?: (msg: string) => void;
  stopSignal?: AbortSignal;
}): Promise<{ exitCode: number; reason: string }> {
  const log = opts.log ?? (msg => process.stderr.write(`[vifaya-agent] ${msg}\n`));
  const { profile, deviceId, entry, instanceId } = await resolveProfileTarget(
    opts.profileName,
    opts.deviceSelector,
    opts.storeDir
  );

  if (!entry.voiceEnabled) {
    throw new Error(
      `VOICE_DISABLED_ON_DEVICE: "${entry.alias}" ("${entry.name}") has voiceEnabled=false in profile "${opts.profileName}".`
    );
  }

  // B2: Acquire running-instance lock FIRST before inspecting revocation tombstones / state!
  const lock = await acquireAgentInstanceLock(instanceId, opts.storeDir);
  if (!lock.acquired) {
    log(
      `another voice agent is already running for ${entry.alias} ("${entry.name}") (pid=${lock.holderPid ?? 'unknown'}); exiting cleanly (0).`
    );
    return { exitCode: 0, reason: 'already_running' };
  }

  let finishedCleanly = false;
  try {
    const { existingState, blockedByTombstone } = await withAgentMetaLock(opts.storeDir, async () => {
      const state = await readAgentState(instanceId, opts.storeDir);
      const map = await readRevokedTokensMapUnlocked(opts.storeDir);
      const tombstone = map[instanceId];
      if (tombstone && tombstone.tokenId === entry.tokenId) {
        return { existingState: state, blockedByTombstone: tombstone };
      }
      if (tombstone && tombstone.tokenId !== entry.tokenId) {
        delete map[instanceId];
        await writeRevokedTokensMapUnlocked(map, opts.storeDir);
      }
      if (
        state &&
        (state.status === 'revoked' || state.status === 'unbound') &&
        state.tokenId === entry.tokenId
      ) {
        return {
          existingState: state,
          blockedByTombstone: {
            tokenId: state.tokenId,
            reason: state.status,
            revokedAt: state.updatedAt,
          } as RevokedTokenRecord,
        };
      }
      return { existingState: state, blockedByTombstone: null };
    });

    if (blockedByTombstone) {
      log(
        `device ${entry.alias} ("${entry.name}") token was previously ${blockedByTombstone.reason}; exiting cleanly (0) without respawning. Re-pair in VIFAYA Desktop to resume.`
      );
      finishedCleanly = true;
      return { exitCode: 0, reason: `previously_${blockedByTombstone.reason}` };
    }

    const runner: DaemonRunnerKind =
      opts.runner ??
      existingState?.runner ??
      (isSupportedVoiceRunnerForClient(profile.client) ? profile.client : 'demo');
    if (!VALID_DAEMON_RUNNERS.includes(runner)) {
      throw new Error(`INVALID_RUNNER:${String(runner)}`);
    }

    const isCustomWorkdir = Boolean(opts.workdir?.trim());
    const workdir = isCustomWorkdir
      ? resolve(opts.workdir!.trim())
      : existingState?.workdir || defaultAgentWorkdir(opts.profileName, opts.storeDir);
    await ensureWorkdirAccessible(workdir, !isCustomWorkdir && !existingState?.workdir);

    // H8: Reuse verified pinned runnerPath from state.json when available
    const effectiveOverrides = {
      ...(existingState?.runnerPath &&
      runner !== 'demo' &&
      runner !== 'cmd' &&
      existingState.runner === runner
        ? { [runner]: existingState.runnerPath }
        : {}),
      ...(opts.executableOverrides ?? {}),
    };
    // H7: Load customCmd from 0600 state.json when runner === 'cmd'
    const effectiveCustomCmd =
      runner === 'cmd' ? opts.customCmd || existingState?.customCmd : undefined;

    const relay = new VifayaRelayClient({
      apiBase: profile.apiBase,
      deviceId,
      token: entry.token,
      label: opts.label || `VIFAYA Agent (${opts.profileName})`,
      locale: opts.locale || 'zh-CN',
      capabilities: [],
      keepProcessAlive: true,
      webSocketFactory: opts.webSocketFactory,
      fetchFn: opts.fetchFn,
      log,
    });

    let finishRun!: (result: { exitCode: number; reason: string }) => void;
    const runDone = new Promise<{ exitCode: number; reason: string }>(resolvePromise => {
      finishRun = resolvePromise;
    });

    const launchdLabel = agentLaunchdLabel(instanceId);
    const persistPermanentRevocation = async (reason: 'revoked' | 'unbound') => {
      await recordRevokedToken(instanceId, entry.tokenId, reason, opts.storeDir).catch(() => {});
      await withAgentMetaLock(opts.storeDir, async () => {
        const prev = await readAgentState(instanceId, opts.storeDir);
        await writeAgentState(
          {
            version: 1,
            instanceId,
            label: launchdLabel,
            profileName: opts.profileName,
            env: profile.env,
            client: profile.client,
            accountRef: profile.accountRef,
            alias: entry.alias,
            deviceName: entry.name,
            runner,
            runnerPath: prev?.runnerPath ?? null,
            ...(effectiveCustomCmd ? { customCmd: effectiveCustomCmd } : {}),
            nodePath: prev?.nodePath ?? process.execPath,
            cliPath: prev?.cliPath ?? '',
            workdir,
            sandbox: opts.sandbox === 'workspace-write' ? 'workspace-write' : 'read-only',
            tokenId: entry.tokenId,
            status: reason,
            updatedAt: new Date().toISOString(),
          },
          opts.storeDir
        );
      }).catch(() => {});

      const platform = opts.platform ?? process.platform;
      if (platform === 'darwin') {
        const execCmd = opts.execCommand ?? defaultExecCommand;
        const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0);
        await execCmd(LAUNCHCTL_BIN, ['bootout', `gui/${uid}/${launchdLabel}`]).catch(() => {});
      }
    };

    // Only the local runner needs the resume ID. Scope it to this grant and project.
    const scope = createHash('sha256').update(JSON.stringify([instanceId, entry.tokenId, workdir])).digest('hex');
    const threadFile = runner === 'codex' && process.platform === 'darwin'
      ? join(resolveStoreDir(opts.storeDir), 'agents', scope + '.thread')
      : undefined;
    const daemon = new VifayaBotDaemon(relay, {
      threadFile,
      runner,
      workdir,
      customCmd: effectiveCustomCmd,
      codexSandbox: opts.sandbox === 'workspace-write' ? 'workspace-write' : 'read-only',
      codexProject: opts.codexProject,
      codexModel: opts.codexModel,
      claudeModel: opts.claudeModel,
      geminiModel: opts.geminiModel,
      executableOverrides: effectiveOverrides,
      killGraceMs: opts.killGraceMs,
      deviceLabel: `${entry.alias} (${entry.name})`,
      log,
      onPermanentRevoked: async reason => {
        await persistPermanentRevocation(reason);
        finishRun({ exitCode: 0, reason });
      },
    });

    const handleStopSignal = () => {
      void daemon.stopAndWait().finally(() => {
        finishRun({ exitCode: 0, reason: 'stopped' });
      });
    };

    if (opts.stopSignal) {
      if (opts.stopSignal.aborted) {
        finishedCleanly = true;
        return { exitCode: 0, reason: 'stopped' };
      }
      opts.stopSignal.addEventListener('abort', handleStopSignal, { once: true });
    } else {
      process.once('SIGINT', handleStopSignal);
      process.once('SIGTERM', handleStopSignal);
    }

    try {
      try {
        await daemon.startManaged();
      } catch (err) {
        const permanent = relay.getPermanentCloseState();
        if (permanent) {
          await daemon.stopAndWait().catch(() => {});
          await persistPermanentRevocation(permanent);
          finishedCleanly = true;
          return { exitCode: 0, reason: permanent };
        }
        throw err;
      }

      if (existingState && existingState.status !== 'enabled') {
        await withAgentMetaLock(opts.storeDir, async () => {
          const cur = await readAgentState(instanceId, opts.storeDir);
          if (cur && cur.tokenId !== entry.tokenId) {
            await writeAgentState(
              {
                ...cur,
                tokenId: entry.tokenId,
                status: 'enabled',
                updatedAt: new Date().toISOString(),
              },
              opts.storeDir
            );
          } else if (cur && cur.status === 'stopped') {
            await writeAgentState(
              {
                ...cur,
                status: 'enabled',
                updatedAt: new Date().toISOString(),
              },
              opts.storeDir
            );
          }
        }).catch(() => {});
      }

      const result = await runDone;
      finishedCleanly = true;
      return result;
    } finally {
      if (opts.stopSignal) {
        opts.stopSignal.removeEventListener('abort', handleStopSignal);
      } else {
        process.off('SIGINT', handleStopSignal);
        process.off('SIGTERM', handleStopSignal);
      }
      await daemon.stopAndWait().catch(() => {});
    }
  } finally {
    void finishedCleanly;
    await lock.release();
  }
}
