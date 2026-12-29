import { randomBytes } from 'node:crypto';
import {
  chmod,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export type VifayaEnv = 'production' | 'staging' | 'local';

export const VALID_VIFAYA_ENVS: readonly VifayaEnv[] = [
  'production',
  'staging',
  'local',
];

export const PAIRING_PORTS: Record<VifayaEnv, number> = {
  production: 47632,
  staging: 47633,
  local: 47634,
};

export const ALLOWED_PROD_API_BASE = 'https://vifaya.app';

/**
 * Returns the configured HTTPS origin for the `staging` environment from
 * `VIFAYA_STAGING_API_BASE`, or `null` when unset/invalid (fail-closed).
 */
export function getAllowedStagingApiBase(): string | null {
  const raw = (process.env.VIFAYA_STAGING_API_BASE || '').trim().replace(/\/+$/, '');
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      (parsed.pathname && parsed.pathname !== '/')
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

const ALIAS_PATTERN = /^dev_([1-9]\d*)$/;

export type VoiceRoutingMode = 'direct_ai' | 'wake_word';

export function isValidVoiceRoutingMode(value: unknown): value is VoiceRoutingMode {
  return value === 'direct_ai' || value === 'wake_word';
}

export function isValidVoiceDecision(decision: {
  voiceAgentApproved: unknown;
  voiceOwner: unknown;
  effectiveVoiceEnabled: unknown;
  voiceRoutingMode: unknown;
}): boolean {
  if (
    typeof decision.voiceAgentApproved !== 'boolean' ||
    typeof decision.voiceOwner !== 'boolean' ||
    typeof decision.effectiveVoiceEnabled !== 'boolean'
  ) {
    return false;
  }
  if (decision.voiceOwner && !decision.voiceAgentApproved) {
    return false;
  }
  if (decision.effectiveVoiceEnabled) {
    return (
      decision.voiceAgentApproved === true &&
      decision.voiceOwner === true &&
      isValidVoiceRoutingMode(decision.voiceRoutingMode)
    );
  }
  return decision.voiceRoutingMode === null;
}

export interface StoredDeviceEntry {
  alias: string;
  name: string;
  modelId: string;
  tokenId: string;
  token: string;
  addedAt: string;
  voiceEnabled: boolean;
  voiceRoutingMode?: VoiceRoutingMode | null;
  localCredentialId?: string;
  localCommandSecret?: string;
}

export type PairedDeviceEntry = StoredDeviceEntry;

export interface StoredProfile {
  env: VifayaEnv;
  client: string;
  apiBase: string;
  accountRef: string;
  defaultDeviceId: string | null;
  nextAliasNum: number;
  devices: Record<string, StoredDeviceEntry>;
}

export interface CredentialsFileV1 {
  version: 1;
  profiles: Record<string, StoredProfile>;
}

export interface StagedApprovalPayload {
  apiBase: string;
  accountRef: string;
  deviceId: string;
  deviceName: string;
  modelId: string;
  tokenId: string;
  token: string;
  setAsDefault: boolean;
  voiceAgentApproved: boolean;
  voiceOwner: boolean;
  effectiveVoiceEnabled: boolean;
  voiceRoutingMode: VoiceRoutingMode | null;
  localCredentialId?: string;
  localCommandSecret?: string;
}

export interface PendingPairRecord {
  requestId: string;
  pollSecret: string;
  env: VifayaEnv;
  client: string;
  clientName: string;
  port: number;
  expiresAt: string;
  stagedApproval?: StagedApprovalPayload;
}

export interface UpsertPairedDeviceInput {
  storeDir?: string;
  env: VifayaEnv;
  client: string;
  apiBase: string;
  accountRef: string;
  deviceId: string;
  deviceName: string;
  modelId: string;
  tokenId: string;
  token: string;
  setAsDefault: boolean;
  /**
   * Explicit user authorization for K1 voice consumption on this device/profile.
   * Fail-closed: MUST be `true` to enable voice; `false` or `undefined` NEVER
   * enables voice and releases any prior ownership.
   */
  voiceAuthorized?: boolean;
  /**
   * Authoritative effective voice enablement decision from ACK/recovery.
   * When `false`, voice is ALWAYS disabled regardless of `voiceAuthorized` or ownership.
   */
  effectiveVoiceEnabled?: boolean;
  /**
   * Negotiated voice routing mode (`'direct_ai' | 'wake_word' | null`).
   * Forced to `null` whenever resulting `voiceEnabled` is `false`.
   */
  voiceRoutingMode?: VoiceRoutingMode | null;
  localCredentialId?: string;
  localCommandSecret?: string;
}

export interface UpsertPairedDeviceResult {
  profileName: string;
  alias: string;
  deviceName: string;
  isDefault: boolean;
  voiceEnabled: boolean;
  voiceRoutingMode: VoiceRoutingMode | null;
  previousVoiceEnabled: boolean;
  voiceOwnerProfile: string | null;
  previousTokenId: string | null;
}

export function resolveStoreDir(storeDir?: string): string {
  const custom = storeDir || process.env.VIFAYA_HOME;
  if (custom && custom.trim()) return custom.trim();
  return join(homedir(), '.vifaya');
}

export function credentialsPath(storeDir?: string): string {
  return join(resolveStoreDir(storeDir), 'credentials.json');
}

export function pendingPairPath(
  opts?: { storeDir?: string; env?: VifayaEnv; client?: string }
): string {
  const dir = resolveStoreDir(opts?.storeDir);
  if (opts?.env && opts?.client) {
    return join(dir, `pending-pair.${profileNameFor(opts.env, opts.client)}.json`);
  }
  return join(dir, 'pending-pair.json');
}

export function normalizeEnv(raw: string): VifayaEnv {
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === 'prod' || cleaned === 'production') return 'production';
  if (cleaned === 'staging' || cleaned === 'stage') return 'staging';
  if (cleaned === 'local' || cleaned === 'dev') return 'local';
  throw new Error(`INVALID_ENV: "${raw}". Expected production, staging, or local.`);
}

export function normalizeClientKey(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) {
    throw new Error('INVALID_CLIENT: client identifier must be non-empty (e.g. codex, claude, gemini, cursor).');
  }
  return cleaned.slice(0, 24);
}

export function profileNameFor(env: VifayaEnv, client: string): string {
  return `${env}-${normalizeClientKey(client)}`;
}

export function validateApiBaseForEnv(env: VifayaEnv, rawApiBase: string): string {
  const trimmed = rawApiBase.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`UNTRUSTED_API_BASE: invalid URL for env=${env}`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`UNTRUSTED_API_BASE: unexpected URL components for env=${env}`);
  }
  if (parsed.pathname && parsed.pathname !== '/') {
    throw new Error(`UNTRUSTED_API_BASE: unexpected path for env=${env}`);
  }
  const normalized = parsed.origin;
  if (env === 'production') {
    if (normalized !== ALLOWED_PROD_API_BASE) {
      throw new Error(`UNTRUSTED_API_BASE: production requires ${ALLOWED_PROD_API_BASE}`);
    }
    return normalized;
  }
  if (env === 'staging') {
    const allowedStaging = getAllowedStagingApiBase();
    if (!allowedStaging) {
      throw new Error(
        'UNTRUSTED_API_BASE: staging requires VIFAYA_STAGING_API_BASE to be configured with an HTTPS origin'
      );
    }
    if (normalized !== allowedStaging) {
      throw new Error(`UNTRUSTED_API_BASE: staging requires ${allowedStaging}`);
    }
    return normalized;
  }
  if (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
  ) {
    return normalized;
  }
  throw new Error(`UNTRUSTED_API_BASE: local environment only allows localhost or 127.0.0.1`);
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await chmod(dir, 0o700);
  }
}

async function assertPrivateFilePermissions(filePath: string): Promise<void> {
  if (process.platform === 'win32') return;
  const st = await stat(filePath);
  if ((st.mode & 0o077) !== 0) {
    throw new Error(
      `INSECURE_CREDENTIALS_PERMISSIONS: "${filePath}" must be owner-only (0600). Run \`chmod 600 ${filePath}\`.`
    );
  }
}

async function writePrivateFileAtomic(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath);
  await ensurePrivateDir(dir);
  const tmpPath = join(
    dir,
    `.tmp-${process.pid}-${randomBytes(8).toString('hex')}`
  );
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

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isPidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM means process exists but owned by another user; ESRCH means dead.
    return err?.code === 'EPERM';
  }
}

interface LockMetadata {
  pid: number;
  owner: string;
  acquiredAt: number;
  expiresAt: number;
}

async function readLockMetadata(lockFile: string): Promise<LockMetadata | null> {
  try {
    const raw = await readFile(lockFile, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LockMetadata>;
    if (
      typeof parsed.pid === 'number' &&
      typeof parsed.owner === 'string' &&
      typeof parsed.acquiredAt === 'number' &&
      typeof parsed.expiresAt === 'number'
    ) {
      return parsed as LockMetadata;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Zero-TOCTOU cross-process lockfile protocol:
 * 1. Lock metadata is written completely to a private temp file FIRST, then
 *    atomically placed at `.credentials.lock` via POSIX `link()` (`EEXIST` on
 *    contention, fallback `open('wx')` if hardlinks are unsupported), so the
 *    lockfile is never observed empty/partial.
 * 2. Live holder PIDs are NEVER preempted by wall-clock time; unreadable or
 *    unverified metadata is NEVER preempted either.
 * 3. Dead-PID lock reclamation is scoped to the dead lock's exact unique
 *    `owner` ID via `open('.reclaim-<deadOwner>.lock', 'wx')`: by kernel
 *    O_CREAT|O_EXCL atomicity, at most ONE contender can ever win reclamation
 *    for `<deadOwner>`, and contenders never unlink another process's reclaim
 *    lock. Stale `.reclaim-*.lock` files are garbage-collected ONLY while
 *    exclusively holding `.credentials.lock`.
 * 4. Releasing in `finally` verifies `current.owner === owner` before unlink.
 */
async function acquireLockFileAtomic(
  dir: string,
  lockFile: string,
  meta: LockMetadata
): Promise<void> {
  const payload = JSON.stringify(meta);
  const tmpLock = join(dir, `.tmp-lock-${meta.owner}`);
  await writeFile(tmpLock, payload, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    await chmod(tmpLock, 0o600);
  }
  try {
    await link(tmpLock, lockFile);
  } catch (err: any) {
    if (err?.code === 'EEXIST') throw err;
    // Fallback for filesystems without hardlink support (e.g. certain virtual FS)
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
    await unlink(tmpLock).catch(() => {});
  }
}

async function tryReclaimDeadOwnerLock(
  dir: string,
  lockFile: string,
  depth = 0
): Promise<boolean> {
  if (depth > 2) return false;
  const existing = await readLockMetadata(lockFile);
  if (!existing) {
    // Only on a nested `.reclaim-*.lock` (depth > 0): if a non-hardlink fallback
    // crashed after `open('wx')` before writing metadata (0-byte file older than 5s),
    // clean it up so reclamation never permanently deadlocks.
    if (depth > 0) {
      try {
        const st = await stat(lockFile);
        if (st.size === 0 && Date.now() - st.mtimeMs > 5000) {
          await unlink(lockFile).catch(() => {});
          return true;
        }
      } catch {
        // ignore
      }
    }
    return false;
  }
  // Fail closed: NEVER preempt a lock whose owner format is invalid or whose PID is alive.
  if (!/^[0-9]+-[0-9a-f]+$/.test(existing.owner)) {
    return false;
  }
  if (isPidAlive(existing.pid)) {
    return false;
  }

  // Scoped strictly to `existing.owner`: at most ONE process can ever win atomic
  // link/wx creation for this dead owner. If a previous reclaimer crashed leaving
  // a dead `.reclaim-<deadOwner>.lock`, reclaim THAT dead lock recursively (max depth 2)
  // so no permanent deadlock can occur!
  const reclaimLock = join(dir, `.reclaim-${existing.owner}.lock`);
  const reclaimOwner = `${process.pid}-${randomBytes(12).toString('hex')}`;
  try {
    const now = Date.now();
    await acquireLockFileAtomic(dir, reclaimLock, {
      pid: process.pid,
      owner: reclaimOwner,
      acquiredAt: now,
      expiresAt: now + 5000,
    });
  } catch (err: any) {
    if (err?.code === 'EEXIST') {
      await tryReclaimDeadOwnerLock(dir, reclaimLock, depth + 1);
    }
    return false;
  }

  // Sole winner for `existing.owner`: re-verify lockFile STILL belongs to `existing.owner`.
  try {
    const confirm = await readLockMetadata(lockFile);
    if (confirm && confirm.owner === existing.owner && !isPidAlive(confirm.pid)) {
      await unlink(lockFile).catch(() => {});
      return true;
    }
    return false;
  } finally {
    const cur = await readLockMetadata(reclaimLock);
    if (cur && cur.owner === reclaimOwner) {
      await unlink(reclaimLock).catch(() => {});
    }
  }
}

async function gcStaleReclaimLocks(dir: string): Promise<void> {
  // Called ONLY while holding the exclusive `.credentials.lock`.
  try {
    const names = await readdir(dir);
    for (const name of names) {
      if (name.startsWith('.reclaim-') && name.endsWith('.lock')) {
        const full = join(dir, name);
        try {
          const raw = await readFile(full, 'utf8');
          const parsed = JSON.parse(raw) as { pid?: number };
          if (!isPidAlive(parsed.pid)) {
            await unlink(full).catch(() => {});
          }
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
}

export async function withCredentialsLock<T>(
  storeDir: string | undefined,
  fn: () => Promise<T>,
  opts?: { timeoutMs?: number; staleMs?: number }
): Promise<T> {
  const dir = resolveStoreDir(storeDir);
  await ensurePrivateDir(dir);
  const lockFile = join(dir, '.credentials.lock');
  const timeoutMs = opts?.timeoutMs ?? 8000;
  const staleMs = opts?.staleMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;
  const owner = `${process.pid}-${randomBytes(12).toString('hex')}`;

  let acquired = false;
  while (true) {
    try {
      const now = Date.now();
      await acquireLockFileAtomic(dir, lockFile, {
        pid: process.pid,
        owner,
        acquiredAt: now,
        expiresAt: now + staleMs,
      });
      acquired = true;
      break;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      const reclaimed = await tryReclaimDeadOwnerLock(dir, lockFile);
      if (reclaimed) continue;
      if (Date.now() >= deadline) {
        throw new Error('CREDENTIALS_LOCK_TIMEOUT: another vifaya-mcp process is updating credentials');
      }
      await sleep(50);
    }
  }

  try {
    await gcStaleReclaimLocks(dir);
    return await fn();
  } finally {
    if (acquired) {
      const current = await readLockMetadata(lockFile);
      if (current && current.owner === owner) {
        await unlink(lockFile).catch(() => {});
      }
    }
  }
}

function validateCredentialsSchema(parsed: unknown): CredentialsFileV1 {
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    (parsed as any).version !== 1 ||
    !(parsed as any).profiles ||
    typeof (parsed as any).profiles !== 'object' ||
    Array.isArray((parsed as any).profiles)
  ) {
    throw new Error('CREDENTIALS_INVALID_SCHEMA: unsupported ~/.vifaya/credentials.json format');
  }

  const rawProfiles = (parsed as any).profiles as Record<string, unknown>;
  const validatedProfiles: Record<string, StoredProfile> = {};
  const voiceOwners = new Map<string, string>();

  for (const [profileName, rawProfile] of Object.entries(rawProfiles)) {
    if (!rawProfile || typeof rawProfile !== 'object' || Array.isArray(rawProfile)) {
      throw new Error(`CREDENTIALS_INVALID_SCHEMA: invalid profile "${profileName}"`);
    }
    const p = rawProfile as Record<string, unknown>;
    if (typeof p.env !== 'string' || typeof p.client !== 'string' || typeof p.apiBase !== 'string') {
      throw new Error(`CREDENTIALS_INVALID_SCHEMA: profile "${profileName}" missing env/client/apiBase`);
    }
    const env = normalizeEnv(p.env);
    const client = normalizeClientKey(p.client);
    const expectedName = profileNameFor(env, client);
    if (profileName !== expectedName) {
      throw new Error(
        `CREDENTIALS_INVALID_SCHEMA: profile key "${profileName}" does not match env/client "${expectedName}"`
      );
    }
    const apiBase = validateApiBaseForEnv(env, p.apiBase);
    const accountRef = typeof p.accountRef === 'string' ? p.accountRef.trim() : '';

    if (!p.devices || typeof p.devices !== 'object' || Array.isArray(p.devices)) {
      throw new Error(`CREDENTIALS_INVALID_SCHEMA: profile "${profileName}" devices must be an object`);
    }
    const rawDevices = p.devices as Record<string, unknown>;
    const deviceIds = Object.keys(rawDevices);
    if (deviceIds.length > 0 && !accountRef) {
      throw new Error(
        `CREDENTIALS_INVALID_SCHEMA: profile "${profileName}" has devices but missing accountRef`
      );
    }

    const validatedDevices: Record<string, StoredDeviceEntry> = {};
    const seenAliases = new Set<string>();
    let maxAliasNum = 0;

    for (const [deviceId, rawDev] of Object.entries(rawDevices)) {
      if (!deviceId.trim() || !rawDev || typeof rawDev !== 'object' || Array.isArray(rawDev)) {
        throw new Error(`CREDENTIALS_INVALID_SCHEMA: invalid device entry in "${profileName}"`);
      }
      const d = rawDev as Record<string, unknown>;
      if (
        typeof d.alias !== 'string' ||
        typeof d.name !== 'string' ||
        typeof d.modelId !== 'string' ||
        typeof d.tokenId !== 'string' ||
        typeof d.token !== 'string' ||
        typeof d.addedAt !== 'string' ||
        typeof d.voiceEnabled !== 'boolean'
      ) {
        throw new Error(`CREDENTIALS_INVALID_SCHEMA: incomplete device entry in "${profileName}"`);
      }
      const aliasMatch = ALIAS_PATTERN.exec(d.alias.trim());
      if (!aliasMatch) {
        throw new Error(`CREDENTIALS_INVALID_SCHEMA: invalid alias "${d.alias}" in "${profileName}"`);
      }
      const alias = d.alias.trim();
      if (seenAliases.has(alias)) {
        throw new Error(`CREDENTIALS_INVALID_SCHEMA: duplicate alias "${alias}" in "${profileName}"`);
      }
      seenAliases.add(alias);
      const aliasNum = Number(aliasMatch[1]);
      if (aliasNum > maxAliasNum) maxAliasNum = aliasNum;

      if (!d.token.trim() || !d.tokenId.trim()) {
        throw new Error(`CREDENTIALS_INVALID_SCHEMA: empty token/tokenId for "${alias}" in "${profileName}"`);
      }
      const modelId = d.modelId.trim();
      if (!modelId) {
        throw new Error(`CREDENTIALS_INVALID_SCHEMA: empty modelId for "${alias}" in "${profileName}"`);
      }

      let voiceRoutingMode: VoiceRoutingMode | null | undefined;
      if (d.voiceRoutingMode !== undefined) {
        if (d.voiceRoutingMode !== null && !isValidVoiceRoutingMode(d.voiceRoutingMode)) {
          throw new Error(
            `CREDENTIALS_INVALID_SCHEMA: invalid voiceRoutingMode for "${alias}" in "${profileName}"`
          );
        }
        if (!d.voiceEnabled && d.voiceRoutingMode !== null) {
          throw new Error(
            `CREDENTIALS_INVALID_SCHEMA: voiceRoutingMode must be null when voiceEnabled is false for "${alias}" in "${profileName}"`
          );
        }
        if (d.voiceEnabled && d.voiceRoutingMode === null) {
          throw new Error(
            `CREDENTIALS_INVALID_SCHEMA: voiceRoutingMode cannot be null when voiceEnabled is true for "${alias}" in "${profileName}"`
          );
        }
        voiceRoutingMode = d.voiceRoutingMode;
      }

      if (d.voiceEnabled) {
        const voiceKey = `${env}::${accountRef}::${deviceId}`;
        const existingOwner = voiceOwners.get(voiceKey);
        if (existingOwner && existingOwner !== profileName) {
          throw new Error(
            `CREDENTIALS_INVALID_SCHEMA: multiple voiceEnabled owners ("${existingOwner}", "${profileName}") for the same badge`
          );
        }
        voiceOwners.set(voiceKey, profileName);
      }

      validatedDevices[deviceId] = {
        alias,
        name: d.name.trim() || alias,
        modelId,
        tokenId: d.tokenId.trim(),
        token: d.token.trim(),
        addedAt: d.addedAt,
        voiceEnabled: d.voiceEnabled,
        ...(voiceRoutingMode !== undefined ? { voiceRoutingMode } : {}),
        ...(typeof d.localCredentialId === 'string' && d.localCredentialId.trim()
          ? { localCredentialId: d.localCredentialId.trim() }
          : {}),
        ...(typeof d.localCommandSecret === 'string' && d.localCommandSecret.trim()
          ? { localCommandSecret: d.localCommandSecret.trim() }
          : {}),
      };
    }

    const nextAliasNum = p.nextAliasNum;
    if (
      typeof nextAliasNum !== 'number' ||
      !Number.isInteger(nextAliasNum) ||
      nextAliasNum < maxAliasNum + 1
    ) {
      throw new Error(`CREDENTIALS_INVALID_SCHEMA: invalid nextAliasNum in "${profileName}"`);
    }

    const defaultDeviceId =
      p.defaultDeviceId === null || p.defaultDeviceId === undefined
        ? null
        : typeof p.defaultDeviceId === 'string'
          ? p.defaultDeviceId
          : (() => {
              throw new Error(`CREDENTIALS_INVALID_SCHEMA: invalid defaultDeviceId in "${profileName}"`);
            })();
    if (defaultDeviceId !== null && !validatedDevices[defaultDeviceId]) {
      throw new Error(`CREDENTIALS_INVALID_SCHEMA: defaultDeviceId does not exist in "${profileName}"`);
    }

    validatedProfiles[profileName] = {
      env,
      client,
      apiBase,
      accountRef,
      defaultDeviceId,
      nextAliasNum,
      devices: validatedDevices,
    };
  }

  return { version: 1, profiles: validatedProfiles };
}

export async function readCredentialsFile(storeDir?: string): Promise<CredentialsFileV1> {
  const path = credentialsPath(storeDir);
  let raw: string;
  try {
    await assertPrivateFilePermissions(path);
    raw = await readFile(path, 'utf8');
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      return { version: 1, profiles: {} };
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('CREDENTIALS_CORRUPT: ~/.vifaya/credentials.json is not valid JSON');
  }
  return validateCredentialsSchema(parsed);
}

export async function readRawCredentialsSnapshot(storeDir?: string): Promise<string | null> {
  const path = credentialsPath(storeDir);
  try {
    await assertPrivateFilePermissions(path);
    return await readFile(path, 'utf8');
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

export async function restoreRawCredentialsSnapshot(
  raw: string | null,
  storeDir?: string
): Promise<void> {
  const path = credentialsPath(storeDir);
  if (raw === null) {
    await unlink(path).catch(() => {});
  } else {
    await writePrivateFileAtomic(path, raw);
  }
}

export async function loadProfile(
  profileName: string,
  opts?: { storeDir?: string }
): Promise<{ profileName: string; profile: StoredProfile }> {
  const file = await readCredentialsFile(opts?.storeDir);
  const profile = file.profiles[profileName];
  if (!profile) {
    const available = Object.keys(file.profiles);
    const hint = available.length > 0 ? ` Available profiles: ${available.join(', ')}.` : '';
    throw new Error(`PROFILE_NOT_FOUND: "${profileName}" does not exist in credentials store.${hint}`);
  }
  return {
    profileName,
    profile: {
      ...profile,
      devices: { ...profile.devices },
    },
  };
}

export function findOtherVoiceOwnerProfile(
  file: CredentialsFileV1,
  opts: {
    env: VifayaEnv;
    accountRef: string;
    deviceId: string;
    excludeProfileName: string;
  }
): string | null {
  for (const [otherName, otherProfile] of Object.entries(file.profiles)) {
    if (otherName === opts.excludeProfileName) continue;
    if (otherProfile.env !== opts.env || otherProfile.accountRef !== opts.accountRef) continue;
    if (otherProfile.devices[opts.deviceId]?.voiceEnabled === true) {
      return otherName;
    }
  }
  return null;
}

function validateUpsertVoiceInput(input: UpsertPairedDeviceInput): void {
  if (
    input.voiceRoutingMode !== undefined &&
    input.voiceRoutingMode !== null &&
    !isValidVoiceRoutingMode(input.voiceRoutingMode)
  ) {
    throw new Error('INVALID_PAIRING_PAYLOAD: invalid voiceRoutingMode');
  }
  if (
    input.effectiveVoiceEnabled === false &&
    input.voiceRoutingMode !== undefined &&
    input.voiceRoutingMode !== null
  ) {
    throw new Error(
      'INVALID_PAIRING_PAYLOAD: voiceRoutingMode must be null when effectiveVoiceEnabled is false'
    );
  }
  if (input.effectiveVoiceEnabled === true) {
    if (input.voiceAuthorized !== true) {
      throw new Error(
        'INVALID_PAIRING_PAYLOAD: effectiveVoiceEnabled cannot be true without voiceAuthorized=true'
      );
    }
    if (input.voiceRoutingMode === null) {
      throw new Error(
        'INVALID_PAIRING_PAYLOAD: voiceRoutingMode cannot be null when effectiveVoiceEnabled is true'
      );
    }
  }
}

/**
 * Pure read-only validation of merging a newly approved device into `credentials.json`.
 * Throws `UNTRUSTED_API_BASE`, `ACCOUNT_MISMATCH`, `PROFILE_ENV_MISMATCH`, or
 * `INVALID_PAIRING_PAYLOAD` BEFORE sending ACK, without mutating `credentials.json`.
 */
export async function validatePairedDeviceMergeUnlocked(
  input: UpsertPairedDeviceInput
): Promise<void> {
  const env = normalizeEnv(input.env);
  const client = normalizeClientKey(input.client);
  const apiBase = validateApiBaseForEnv(env, input.apiBase);
  const profileName = profileNameFor(env, client);
  const accountRef = typeof input.accountRef === 'string' ? input.accountRef.trim() : '';
  const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim() : '';
  const modelId = typeof input.modelId === 'string' ? input.modelId.trim() : '';
  const tokenId = typeof input.tokenId === 'string' ? input.tokenId.trim() : '';
  const token = typeof input.token === 'string' ? input.token.trim() : '';

  if (!accountRef || !deviceId || !modelId || !tokenId || !token) {
    throw new Error('INVALID_PAIRING_PAYLOAD: missing required credential fields');
  }
  validateUpsertVoiceInput(input);

  const file = await readCredentialsFile(input.storeDir);
  const profile = file.profiles[profileName];
  if (profile) {
    const hasExistingDevices = Object.keys(profile.devices).length > 0;
    if (profile.env !== env) {
      throw new Error(`PROFILE_ENV_MISMATCH: profile "${profileName}" is bound to env=${profile.env}`);
    }
    if (hasExistingDevices && profile.accountRef !== accountRef) {
      throw new Error(
        `ACCOUNT_MISMATCH: profile "${profileName}" already belongs to a different VIFAYA account. ` +
          'Refusing to merge devices across accounts.'
      );
    }
  }
  void apiBase;
}

/**
 * Merges a newly approved device into `credentials.json`. Caller MUST hold
 * `withCredentialsLock` when calling `upsertPairedDeviceUnlocked`.
 */
export async function upsertPairedDeviceUnlocked(
  input: UpsertPairedDeviceInput
): Promise<UpsertPairedDeviceResult> {
  const env = normalizeEnv(input.env);
  const client = normalizeClientKey(input.client);
  const apiBase = validateApiBaseForEnv(env, input.apiBase);
  const profileName = profileNameFor(env, client);
  const accountRef = typeof input.accountRef === 'string' ? input.accountRef.trim() : '';
  const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim() : '';
  const modelId = typeof input.modelId === 'string' ? input.modelId.trim() : '';
  const tokenId = typeof input.tokenId === 'string' ? input.tokenId.trim() : '';
  const token = typeof input.token === 'string' ? input.token.trim() : '';

  if (!accountRef || !deviceId || !modelId || !tokenId || !token) {
    throw new Error('INVALID_PAIRING_PAYLOAD: missing required credential fields');
  }
  validateUpsertVoiceInput(input);

  const file = await readCredentialsFile(input.storeDir);
  let profile = file.profiles[profileName];

  if (profile) {
    const hasExistingDevices = Object.keys(profile.devices).length > 0;
    if (profile.env !== env) {
      throw new Error(`PROFILE_ENV_MISMATCH: profile "${profileName}" is bound to env=${profile.env}`);
    }
    if (hasExistingDevices && profile.accountRef !== accountRef) {
      throw new Error(
        `ACCOUNT_MISMATCH: profile "${profileName}" already belongs to a different VIFAYA account. ` +
          'Refusing to merge devices across accounts.'
      );
    }
  } else {
    profile = {
      env,
      client,
      apiBase,
      accountRef,
      defaultDeviceId: null,
      nextAliasNum: 1,
      devices: {},
    };
    file.profiles[profileName] = profile;
  }

  profile.apiBase = apiBase;
  profile.accountRef = accountRef;

  const existingEntry = profile.devices[deviceId];
  const previousTokenId =
    existingEntry && existingEntry.tokenId && existingEntry.tokenId !== tokenId
      ? existingEntry.tokenId
      : null;

  let alias: string;
  if (existingEntry?.alias) {
    alias = existingEntry.alias;
  } else {
    const usedAliases = new Set(Object.values(profile.devices).map(d => d.alias));
    let nextNum = profile.nextAliasNum;
    while (usedAliases.has(`dev_${nextNum}`)) {
      nextNum++;
    }
    alias = `dev_${nextNum}`;
    profile.nextAliasNum = nextNum + 1;
  }

  // Strict fail-closed voice consent & local mutual exclusion per (env, accountRef, deviceId).
  // Never default `undefined` to enabled and never inherit `previousVoiceEnabled`.
  const voiceOwnerProfile = findOtherVoiceOwnerProfile(file, {
    env,
    accountRef,
    deviceId,
    excludeProfileName: profileName,
  });
  const previousVoiceEnabled = existingEntry?.voiceEnabled === true;
  const voiceEnabled =
    input.effectiveVoiceEnabled === false
      ? false
      : input.voiceAuthorized === true &&
        input.voiceRoutingMode !== null &&
        voiceOwnerProfile === null;
  const persistedVoiceRoutingMode: VoiceRoutingMode | null | undefined = voiceEnabled
    ? input.voiceRoutingMode
    : null;

  const cleanName = input.deviceName.trim() || alias;
  profile.devices[deviceId] = {
    alias,
    name: cleanName,
    modelId,
    tokenId,
    token,
    addedAt: existingEntry?.addedAt || new Date().toISOString(),
    voiceEnabled,
    ...(persistedVoiceRoutingMode !== undefined
      ? { voiceRoutingMode: persistedVoiceRoutingMode }
      : {}),
    ...(input.localCredentialId?.trim() && input.localCommandSecret?.trim()
      ? {
          localCredentialId: input.localCredentialId.trim(),
          localCommandSecret: input.localCommandSecret.trim(),
        }
      : {}),
  };

  const currentDefaultValid =
    Boolean(profile.defaultDeviceId) &&
    Boolean(profile.devices[profile.defaultDeviceId!]);
  if (!currentDefaultValid || input.setAsDefault) {
    profile.defaultDeviceId = deviceId;
  }

  // Re-validate full file before writing
  validateCredentialsSchema(file);
  await writePrivateFileAtomic(
    credentialsPath(input.storeDir),
    `${JSON.stringify(file, null, 2)}\n`
  );

  return {
    profileName,
    alias,
    deviceName: cleanName,
    isDefault: profile.defaultDeviceId === deviceId,
    voiceEnabled,
    voiceRoutingMode: persistedVoiceRoutingMode ?? null,
    previousVoiceEnabled,
    voiceOwnerProfile,
    previousTokenId,
  };
}

export async function upsertPairedDevice(
  input: UpsertPairedDeviceInput
): Promise<UpsertPairedDeviceResult> {
  return await withCredentialsLock(input.storeDir, () =>
    upsertPairedDeviceUnlocked(input)
  );
}

function validateStagedApproval(raw: unknown, env: VifayaEnv): StagedApprovalPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('PENDING_PAIR_INVALID: stagedApproval must be a JSON object');
  }
  const s = raw as Record<string, unknown>;
  if (
    typeof s.apiBase !== 'string' ||
    typeof s.accountRef !== 'string' ||
    typeof s.deviceId !== 'string' ||
    typeof s.deviceName !== 'string' ||
    typeof s.modelId !== 'string' ||
    typeof s.tokenId !== 'string' ||
    typeof s.token !== 'string' ||
    typeof s.setAsDefault !== 'boolean'
  ) {
    throw new Error('PENDING_PAIR_INVALID: stagedApproval missing or invalid core fields');
  }
  const apiBase = validateApiBaseForEnv(env, s.apiBase);
  const accountRef = s.accountRef.trim();
  const deviceId = s.deviceId.trim();
  const deviceName = s.deviceName.trim();
  const modelId = s.modelId.trim();
  const tokenId = s.tokenId.trim();
  const token = s.token.trim();
  if (!accountRef || !deviceId || !deviceName || !modelId || !tokenId || !token) {
    throw new Error('PENDING_PAIR_INVALID: stagedApproval has empty required string fields');
  }
  if (
    typeof s.voiceAgentApproved !== 'boolean' ||
    typeof s.voiceOwner !== 'boolean' ||
    typeof s.effectiveVoiceEnabled !== 'boolean'
  ) {
    throw new Error('PENDING_PAIR_INVALID: stagedApproval missing explicit boolean voice fields');
  }
  if (s.voiceRoutingMode !== null && !isValidVoiceRoutingMode(s.voiceRoutingMode)) {
    throw new Error('PENDING_PAIR_INVALID: stagedApproval has invalid voiceRoutingMode');
  }
  if (
    !isValidVoiceDecision({
      voiceAgentApproved: s.voiceAgentApproved,
      voiceOwner: s.voiceOwner,
      effectiveVoiceEnabled: s.effectiveVoiceEnabled,
      voiceRoutingMode: s.voiceRoutingMode,
    })
  ) {
    throw new Error('PENDING_PAIR_INVALID: stagedApproval violates voice decision invariant');
  }

  return {
    apiBase,
    accountRef,
    deviceId,
    deviceName,
    modelId,
    tokenId,
    token,
    setAsDefault: s.setAsDefault,
    voiceAgentApproved: s.voiceAgentApproved,
    voiceOwner: s.voiceOwner,
    effectiveVoiceEnabled: s.effectiveVoiceEnabled,
    voiceRoutingMode: s.voiceRoutingMode,
    ...(typeof s.localCredentialId === 'string' && s.localCredentialId.trim()
      ? { localCredentialId: s.localCredentialId.trim() }
      : {}),
    ...(typeof s.localCommandSecret === 'string' && s.localCommandSecret.trim()
      ? { localCommandSecret: s.localCommandSecret.trim() }
      : {}),
  };
}

function validatePendingRecordObject(raw: unknown): PendingPairRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('PENDING_PAIR_INVALID: pending pair record must be a JSON object');
  }
  const parsed = raw as Record<string, unknown>;
  if (
    typeof parsed.requestId !== 'string' ||
    typeof parsed.pollSecret !== 'string' ||
    typeof parsed.env !== 'string' ||
    typeof parsed.client !== 'string' ||
    typeof parsed.clientName !== 'string' ||
    typeof parsed.port !== 'number' ||
    typeof parsed.expiresAt !== 'string'
  ) {
    throw new Error('PENDING_PAIR_INVALID: missing or invalid pending pair outer fields');
  }
  const requestId = parsed.requestId.trim();
  const pollSecret = parsed.pollSecret.trim();
  const clientName = parsed.clientName.trim();
  const expiresAt = parsed.expiresAt.trim();
  if (!requestId || !pollSecret || !clientName || !expiresAt || Number.isNaN(Date.parse(expiresAt))) {
    throw new Error('PENDING_PAIR_INVALID: empty or invalid pending pair metadata');
  }
  if (!VALID_VIFAYA_ENVS.includes(parsed.env as VifayaEnv)) {
    throw new Error(`PENDING_PAIR_INVALID: invalid env "${parsed.env}"`);
  }
  const env = parsed.env as VifayaEnv;
  const normalizedClient = normalizeClientKey(parsed.client);
  if (parsed.client !== normalizedClient) {
    throw new Error(`PENDING_PAIR_INVALID: non-canonical client "${parsed.client}"`);
  }
  if (!Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535) {
    throw new Error(`PENDING_PAIR_INVALID: invalid port ${parsed.port}`);
  }

  let stagedApproval: StagedApprovalPayload | undefined;
  if ('stagedApproval' in parsed && parsed.stagedApproval !== undefined) {
    stagedApproval = validateStagedApproval(parsed.stagedApproval, env);
  }

  return {
    requestId,
    pollSecret,
    env,
    client: normalizedClient,
    clientName,
    port: parsed.port,
    expiresAt,
    ...(stagedApproval ? { stagedApproval } : {}),
  };
}

export async function savePendingPair(
  record: PendingPairRecord,
  storeDir?: string
): Promise<void> {
  const validated = validatePendingRecordObject(record);
  const path = pendingPairPath({
    storeDir,
    env: validated.env,
    client: validated.client,
  });
  await writePrivateFileAtomic(path, `${JSON.stringify(validated, null, 2)}\n`);
}

export function parsePendingRecord(raw: string): PendingPairRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('PENDING_PAIR_INVALID: pending pair file is not valid JSON');
  }
  return validatePendingRecordObject(parsed);
}

export async function loadPendingPair(
  opts?: { storeDir?: string; env?: VifayaEnv; client?: string }
): Promise<{ path: string; record: PendingPairRecord } | null> {
  const expectedEnv = opts?.env ? normalizeEnv(opts.env) : undefined;
  const expectedClient = opts?.client ? normalizeClientKey(opts.client) : undefined;

  if (expectedEnv && expectedClient) {
    const exactPath = pendingPairPath({
      storeDir: opts?.storeDir,
      env: expectedEnv,
      client: expectedClient,
    });
    let raw: string;
    try {
      await assertPrivateFilePermissions(exactPath);
      raw = await readFile(exactPath, 'utf8');
    } catch (err: any) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
    const record = parsePendingRecord(raw);
    if (record.env !== expectedEnv || record.client !== expectedClient) {
      throw new Error(
        `PENDING_PAIR_INVALID: file "${exactPath}" contains env=${record.env}, client=${record.client}, expected env=${expectedEnv}, client=${expectedClient}`
      );
    }
    return { path: exactPath, record };
  }

  const dir = resolveStoreDir(opts?.storeDir);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  const candidates = names.filter(
    n => n === 'pending-pair.json' || (n.startsWith('pending-pair.') && n.endsWith('.json'))
  );
  const matches: Array<{ path: string; record: PendingPairRecord }> = [];
  for (const name of candidates) {
    const embeddedProfile =
      name.startsWith('pending-pair.') && name.endsWith('.json')
        ? name.slice('pending-pair.'.length, -'.json'.length)
        : null;
    if (embeddedProfile) {
      const dashIdx = embeddedProfile.indexOf('-');
      if (dashIdx > 0) {
        const nameEnv = embeddedProfile.slice(0, dashIdx);
        const nameClient = embeddedProfile.slice(dashIdx + 1);
        if (
          expectedEnv &&
          VALID_VIFAYA_ENVS.includes(nameEnv as VifayaEnv) &&
          nameEnv !== expectedEnv
        ) {
          continue;
        }
        if (
          expectedClient &&
          VALID_VIFAYA_ENVS.includes(nameEnv as VifayaEnv) &&
          nameClient !== expectedClient
        ) {
          continue;
        }
      }
    }

    const full = join(dir, name);
    await assertPrivateFilePermissions(full);
    const rec = parsePendingRecord(await readFile(full, 'utf8'));
    if (embeddedProfile && profileNameFor(rec.env, rec.client) !== embeddedProfile) {
      throw new Error(
        `PENDING_PAIR_INVALID: file "${full}" embeds env=${rec.env}, client=${rec.client} which mismatches filename "${name}"`
      );
    }
    if (expectedEnv && rec.env !== expectedEnv) continue;
    if (expectedClient && rec.client !== expectedClient) continue;
    matches.push({ path: full, record: rec });
  }
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    const profiles = matches.map(m => profileNameFor(m.record.env, m.record.client)).join(', ');
    throw new Error(
      `AMBIGUOUS_PENDING_PAIRING: Multiple pending pairings found (${profiles}). Pass --env and --client explicitly.`
    );
  }
  return matches[0];
}

export async function deletePendingPairIfMatches(
  filePath: string,
  expectedRequestId: string
): Promise<void> {
  try {
    const raw = await readFile(filePath, 'utf8');
    const rec = parsePendingRecord(raw);
    if (rec.requestId === expectedRequestId) {
      await unlink(filePath).catch(() => {});
    }
  } catch {
    // already deleted or malformed
  }
}
