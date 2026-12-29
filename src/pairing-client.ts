import { createHash, randomBytes, randomInt } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import {
  deletePendingPairIfMatches,
  findOtherVoiceOwnerProfile,
  isValidVoiceDecision,
  isValidVoiceRoutingMode,
  loadPendingPair,
  normalizeClientKey,
  normalizeEnv,
  PAIRING_PORTS,
  type PendingPairRecord,
  profileNameFor,
  readCredentialsFile,
  savePendingPair,
  type StagedApprovalPayload,
  upsertPairedDeviceUnlocked,
  validateApiBaseForEnv,
  validatePairedDeviceMergeUnlocked,
  type VifayaEnv,
  type VoiceRoutingMode,
  withCredentialsLock,
} from './credentials-store.js';

export interface ConnectStartOptions {
  env: string;
  client: string;
  clientName?: string;
  storeDir?: string;
  portOverride?: number;
}

export interface ConnectStartResult {
  status: 'pending_approval';
  env: VifayaEnv;
  client: string;
  profileName: string;
  deviceName: string;
  confirmCode: string;
  expiresInSec: number;
  ackTtlSec: number;
}

export interface ConnectFinishOptions {
  env?: string;
  client?: string;
  storeDir?: string;
  portOverride?: number;
}

export type ConnectFinishResult =
  | {
      status: 'pending';
      env: VifayaEnv;
      client: string;
      profileName: string;
      message: string;
    }
  | {
      status: 'connected';
      env: VifayaEnv;
      client: string;
      profileName: string;
      alias: string;
      deviceName: string;
      isDefault: boolean;
      voiceEnabled: boolean;
      voiceRevokedOnRepair: boolean;
      voiceOwnerProfile: string | null;
      voiceAgentApproved: boolean;
      voiceRoutingMode: 'direct_ai' | 'wake_word' | null;
      acknowledged: true;
    }
  | {
      status: 'denied' | 'expired' | 'cancelled' | 'failed';
      env: VifayaEnv;
      client: string;
      profileName: string;
      message: string;
    };

interface LocalHttpJsonResponse {
  status: number;
  body: Record<string, unknown>;
}

interface ValidatedVoiceDecision {
  voiceAgentApproved: boolean;
  voiceOwner: boolean;
  effectiveVoiceEnabled: boolean;
  voiceRoutingMode: VoiceRoutingMode | null;
}

const TERMINAL_PAIR_ERRORS = new Set([
  'PAIR_EXPIRED',
  'PAIR_DENIED',
  'PAIR_CANCELLED',
  'PAIR_ACCOUNT_MISMATCH',
]);

function validateAcknowledgedEnvelope(
  body: Record<string, unknown>,
  pending: PendingPairRecord,
  staged: StagedApprovalPayload
): { ok: true; decision: ValidatedVoiceDecision } | { ok: false; error: string } {
  if (body.ok !== true) {
    return { ok: false, error: 'ACK_INVALID_OK' };
  }
  if (body.status !== 'acknowledged') {
    return { ok: false, error: 'ACK_INVALID_STATUS' };
  }
  if (body.token !== undefined) {
    return { ok: false, error: 'ACK_UNEXPECTED_TOKEN' };
  }
  if (body.requestId !== pending.requestId) {
    return { ok: false, error: 'ACK_REQUEST_ID_MISMATCH' };
  }
  if (body.env !== pending.env) {
    return { ok: false, error: 'ACK_ENV_MISMATCH' };
  }
  if (body.client !== pending.client) {
    return { ok: false, error: 'ACK_CLIENT_MISMATCH' };
  }
  if (body.accountRef !== staged.accountRef) {
    return { ok: false, error: 'ACK_ACCOUNT_MISMATCH' };
  }
  if (body.deviceId !== staged.deviceId) {
    return { ok: false, error: 'ACK_DEVICE_ID_MISMATCH' };
  }
  if (body.tokenId !== staged.tokenId) {
    return { ok: false, error: 'ACK_TOKEN_ID_MISMATCH' };
  }
  if (typeof body.voiceAgentApproved !== 'boolean') {
    return { ok: false, error: 'ACK_INVALID_VOICE_AGENT_APPROVED' };
  }
  if (typeof body.voiceOwner !== 'boolean') {
    return { ok: false, error: 'ACK_INVALID_VOICE_OWNER' };
  }
  if (typeof body.effectiveVoiceEnabled !== 'boolean') {
    return { ok: false, error: 'ACK_INVALID_EFFECTIVE_VOICE_ENABLED' };
  }
  if (body.voiceRoutingMode !== null && !isValidVoiceRoutingMode(body.voiceRoutingMode)) {
    return { ok: false, error: 'ACK_INVALID_VOICE_ROUTING_MODE' };
  }
  if (
    !isValidVoiceDecision({
      voiceAgentApproved: body.voiceAgentApproved,
      voiceOwner: body.voiceOwner,
      effectiveVoiceEnabled: body.effectiveVoiceEnabled,
      voiceRoutingMode: body.voiceRoutingMode,
    })
  ) {
    return { ok: false, error: 'ACK_INVALID_VOICE_DECISION_INVARIANT' };
  }

  // Never elevate authorization above staged decision.
  if (!staged.voiceAgentApproved && body.voiceAgentApproved) {
    return { ok: false, error: 'ACK_VOICE_APPROVAL_ELEVATION' };
  }
  if (!staged.voiceOwner && body.voiceOwner) {
    return { ok: false, error: 'ACK_VOICE_OWNER_ELEVATION' };
  }
  if (!staged.effectiveVoiceEnabled && body.effectiveVoiceEnabled) {
    return { ok: false, error: 'ACK_VOICE_ENABLED_ELEVATION' };
  }
  if (body.effectiveVoiceEnabled && body.voiceRoutingMode !== staged.voiceRoutingMode) {
    return { ok: false, error: 'ACK_VOICE_ROUTING_MODE_MISMATCH' };
  }

  // Intersect staged and server decisions: never elevate if server returned false.
  const voiceAgentApproved = staged.voiceAgentApproved && body.voiceAgentApproved;
  const voiceOwner = voiceAgentApproved && staged.voiceOwner && body.voiceOwner;
  const effectiveVoiceEnabled =
    voiceAgentApproved &&
    voiceOwner &&
    staged.effectiveVoiceEnabled &&
    body.effectiveVoiceEnabled;
  const voiceRoutingMode: VoiceRoutingMode | null = effectiveVoiceEnabled
    ? (body.voiceRoutingMode as VoiceRoutingMode)
    : null;

  return {
    ok: true,
    decision: {
      voiceAgentApproved,
      voiceOwner,
      effectiveVoiceEnabled,
      voiceRoutingMode,
    },
  };
}

function defaultDisplayNameForClient(clientKey: string): string {
  switch (clientKey) {
    case 'codex':
      return 'Codex';
    case 'claude':
      return 'Claude Code';
    case 'gemini':
      return 'Gemini CLI';
    case 'cursor':
      return 'Cursor';
    default:
      return clientKey;
  }
}

/**
 * Direct IPv4 loopback HTTP POST helper using `node:http` with `agent: false`:
 * - Explicitly bypasses `http.globalAgent` and `NODE_USE_ENV_PROXY=1` / `HTTP_PROXY`.
 * - Never follows HTTP redirects.
 * - Verifies socket remoteAddress is IPv4 loopback (`127.0.0.1` / `::ffff:127.0.0.1`).
 */
function postLocalLoopback(
  port: number,
  path: string,
  payload: Record<string, unknown>,
  timeoutMs = 8000
): Promise<LocalHttpJsonResponse> {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8');
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        family: 4,
        port,
        path,
        method: 'POST',
        agent: false,
        headers: {
          Host: `127.0.0.1:${port}`,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(encoded.length),
          'X-Vifaya-Local-Pair': '1',
        },
        timeout: timeoutMs,
      },
      res => {
        const remote = res.socket?.remoteAddress;
        if (remote && remote !== '127.0.0.1' && remote !== '::ffff:127.0.0.1') {
          req.destroy(new Error(`LOCAL_PAIR_NON_LOOPBACK_PEER:${remote}`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', chunk => {
          total += chunk.length;
          if (total > 64 * 1024) {
            req.destroy(new Error('LOCAL_PAIR_RESPONSE_TOO_LARGE'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').trim();
          let body: Record<string, unknown> = {};
          if (text) {
            try {
              const parsed = JSON.parse(text);
              if (parsed && typeof parsed === 'object') {
                body = parsed as Record<string, unknown>;
              }
            } catch {
              // keep empty body
            }
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('LOCAL_PAIR_TIMEOUT'));
    });
    req.on('error', err => {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ECONNREFUSED' || code === 'ECONNRESET') {
        reject(
          new Error(
            `VIFAYA_DESKTOP_OFFLINE: Could not reach VIFAYA Desktop app on 127.0.0.1:${port}. ` +
              'Make sure VIFAYA Desktop is open, signed in, and the pairing window was started.'
          )
        );
        return;
      }
      reject(err);
    });
    req.write(encoded);
    req.end();
  });
}

export async function connectStart(
  opts: ConnectStartOptions
): Promise<ConnectStartResult> {
  const env = normalizeEnv(opts.env);
  const client = normalizeClientKey(opts.client);
  const clientName = (opts.clientName?.trim() || defaultDisplayNameForClient(client)).slice(0, 48);
  const port = opts.portOverride ?? PAIRING_PORTS[env];
  const profileName = profileNameFor(env, client);

  // Guard against overwriting an unrecovered stagedApproval from a lost ACK response.
  await withCredentialsLock(opts.storeDir, async () => {
    const existing = await loadPendingPair({ storeDir: opts.storeDir, env, client });
    if (existing?.record.stagedApproval) {
      throw new Error(
        `PENDING_RECOVERY_REQUIRED: A previously approved pairing for ${profileName} is awaiting recovery. ` +
          `Run \`connect finish --env ${env} --client ${client}\` first.`
      );
    }
  });

  const confirmCode = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const pollSecret = randomBytes(32).toString('hex');
  const pollSecretHash = createHash('sha256').update(pollSecret, 'utf8').digest('hex');

  const resp = await postLocalLoopback(port, '/v1/pair/request', {
    client,
    clientName,
    confirmCode,
    pollSecretHash,
    requestedFeatures: {
      badgeControl: true,
      voiceAgent: client === 'codex' || client === 'claude' || client === 'gemini',
    },
  });

  if (resp.status !== 200) {
    const errCode = String(resp.body.error ?? `HTTP_${resp.status}`);
    if (errCode === 'PAIRING_WINDOW_CLOSED') {
      throw new Error(
        'PAIRING_WINDOW_CLOSED: Please click "开始连接 AI（复制指令）" / "Start Connecting AI" in VIFAYA Desktop first to open the 5-minute pairing window.'
      );
    }
    if (errCode === 'PAIRING_BUSY') {
      throw new Error(
        'PAIRING_BUSY: Another pairing confirmation is already waiting in VIFAYA Desktop. Approve or cancel it first.'
      );
    }
    throw new Error(`PAIR_START_FAILED:${errCode}`);
  }

  const requestId = typeof resp.body.requestId === 'string' ? resp.body.requestId : '';
  const deviceName = typeof resp.body.deviceName === 'string' ? resp.body.deviceName : 'VIFAYA Badge';
  const expiresInSec =
    typeof resp.body.expiresInSec === 'number' && Number.isFinite(resp.body.expiresInSec)
      ? Math.max(10, Math.round(resp.body.expiresInSec))
      : 90;
  if (!requestId) {
    throw new Error('PAIR_START_FAILED:MISSING_REQUEST_ID');
  }

  const expiresAt = new Date(Date.now() + expiresInSec * 1000).toISOString();
  await withCredentialsLock(opts.storeDir, async () => {
    const existing = await loadPendingPair({ storeDir: opts.storeDir, env, client });
    if (existing?.record.stagedApproval) {
      throw new Error(
        `PENDING_RECOVERY_REQUIRED: A previously approved pairing for ${profileName} is awaiting recovery. ` +
          `Run \`connect finish --env ${env} --client ${client}\` first.`
      );
    }
    await savePendingPair(
      {
        requestId,
        pollSecret,
        env,
        client,
        clientName,
        port,
        expiresAt,
      },
      opts.storeDir
    );
  });

  return {
    status: 'pending_approval',
    env,
    client,
    profileName,
    deviceName,
    confirmCode,
    expiresInSec,
    ackTtlSec: Number(resp.body.ackTtlSec) || 45,
  };
}

/** Stage credentials under the profile lock, then commit only after Desktop confirms ACK. */
export async function connectFinish(
  opts: ConnectFinishOptions = {}
): Promise<ConnectFinishResult> {
  const filterEnv = opts.env ? normalizeEnv(opts.env) : undefined;
  const filterClient = opts.client ? normalizeClientKey(opts.client) : undefined;

  return await withCredentialsLock(opts.storeDir, async () => {
    const loaded = await loadPendingPair({
      storeDir: opts.storeDir,
      env: filterEnv,
      client: filterClient,
    });
    if (!loaded) {
      throw new Error(
        'NO_PENDING_PAIRING: No active pairing request found. Run `vifaya-mcp connect start --env <env> --client <client>` first.'
      );
    }
    const { path: pendingFilePath, record: pending } = loaded;
    const profileName = profileNameFor(pending.env, pending.client);

    const port = opts.portOverride ?? pending.port;
    const poll = await postLocalLoopback(port, '/v1/pair/poll', {
      requestId: pending.requestId,
      pollSecret: pending.pollSecret,
      ...(pending.stagedApproval
        ? {
            recovery: {
              client: pending.client,
              accountRef: pending.stagedApproval.accountRef,
              deviceId: pending.stagedApproval.deviceId,
              tokenId: pending.stagedApproval.tokenId,
            },
          }
        : {}),
    });

    if (poll.status !== 200) {
      const pollErr =
        typeof poll.body.error === 'string' && poll.body.error.trim()
          ? poll.body.error.trim()
          : `HTTP_${poll.status}`;
      if (TERMINAL_PAIR_ERRORS.has(pollErr)) {
        await deletePendingPairIfMatches(pendingFilePath, pending.requestId);
        const terminalStatus =
          pollErr === 'PAIR_EXPIRED'
            ? 'expired'
            : pollErr === 'PAIR_DENIED'
              ? 'denied'
              : pollErr === 'PAIR_CANCELLED'
                ? 'cancelled'
                : 'failed';
        return {
          status: terminalStatus,
          env: pending.env,
          client: pending.client,
          profileName,
          message: `Pairing rejected by VIFAYA Desktop (${pollErr}).`,
        };
      }
      if (poll.status === 404 && pending.stagedApproval) {
        throw new Error(
          'PAIR_RECOVERY_UNAVAILABLE: retry with the original signed-in Desktop; staged credentials retained.'
        );
      }
      if (poll.status === 404) {
        await deletePendingPairIfMatches(pendingFilePath, pending.requestId);
        return {
          status: 'expired',
          env: pending.env,
          client: pending.client,
          profileName,
          message: 'Pairing session is no longer active in VIFAYA Desktop. Please start again.',
        };
      }
      throw new Error(`PAIR_POLL_FAILED:${pollErr}`);
    }

    const status = String(poll.body.status ?? '');
    if (status === 'pending' || status === 'issuing') {
      return {
        status: 'pending',
        env: pending.env,
        client: pending.client,
        profileName,
        message: 'Waiting for you to click "Allow Connection" in the VIFAYA Desktop dialog.',
      };
    }
    if (status === 'denied' || status === 'expired' || status === 'cancelled') {
      await deletePendingPairIfMatches(pendingFilePath, pending.requestId);
      return {
        status,
        env: pending.env,
        client: pending.client,
        profileName,
        message: `Pairing ${status} in VIFAYA Desktop.`,
      };
    }
    if (status === 'failed') {
      const failErr =
        typeof poll.body.error === 'string' && poll.body.error.trim()
          ? poll.body.error.trim()
          : '';
      if (!pending.stagedApproval || TERMINAL_PAIR_ERRORS.has(failErr)) {
        await deletePendingPairIfMatches(pendingFilePath, pending.requestId);
      }
      return {
        status: 'failed',
        env: pending.env,
        client: pending.client,
        profileName,
        message: failErr
          ? `Pairing failed in VIFAYA Desktop (${failErr}).`
          : 'Pairing failed in VIFAYA Desktop.',
      };
    }

    // Recovery path: Desktop already accepted our earlier ACK (whose HTTP response
    // was lost or Desktop restarted) while our 0600 pending file preserved the full
    // 12-field `stagedApproval`. Strictly validate the authoritative envelope first.
    if (status === 'acknowledged') {
      if (!pending.stagedApproval) {
        await deletePendingPairIfMatches(pendingFilePath, pending.requestId);
        return {
          status: 'failed',
          env: pending.env,
          client: pending.client,
          profileName,
          message:
            'Pairing was already acknowledged earlier and no local staged payload remains. Start pairing again in VIFAYA Desktop.',
        };
      }
      const staged = pending.stagedApproval;
      const validated = validateAcknowledgedEnvelope(poll.body, pending, staged);
      if (!validated.ok) {
        throw new Error(
          `PAIR_RECOVERY_INVALID_ENVELOPE (${validated.error}): Desktop recovery response failed validation; staged credentials retained.`
        );
      }
      const decision = validated.decision;
      const recovered = await upsertPairedDeviceUnlocked({
        storeDir: opts.storeDir,
        env: pending.env,
        client: pending.client,
        apiBase: staged.apiBase,
        accountRef: staged.accountRef,
        deviceId: staged.deviceId,
        deviceName: staged.deviceName,
        modelId: staged.modelId,
        tokenId: staged.tokenId,
        token: staged.token,
        setAsDefault: staged.setAsDefault,
        voiceAuthorized: decision.voiceAgentApproved,
        effectiveVoiceEnabled: decision.effectiveVoiceEnabled,
        voiceRoutingMode: decision.voiceRoutingMode,
        localCredentialId: staged.localCredentialId,
        localCommandSecret: staged.localCommandSecret,
      });
      await deletePendingPairIfMatches(pendingFilePath, pending.requestId);
      return {
        status: 'connected',
        env: pending.env,
        client: pending.client,
        profileName: recovered.profileName,
        alias: recovered.alias,
        deviceName: recovered.deviceName,
        isDefault: recovered.isDefault,
        voiceEnabled: recovered.voiceEnabled,
        voiceRevokedOnRepair: recovered.previousVoiceEnabled && !recovered.voiceEnabled,
        voiceOwnerProfile: recovered.voiceOwnerProfile,
        voiceAgentApproved: decision.voiceAgentApproved,
        voiceRoutingMode: recovered.voiceRoutingMode,
        acknowledged: true,
      };
    }

    if (status !== 'approved') {
      throw new Error(`PAIR_POLL_UNEXPECTED_STATUS:${status}`);
    }

    // Strict validation of approved poll payload (fail-closed consent, non-empty modelId).
    const pollRequestId = typeof poll.body.requestId === 'string' ? poll.body.requestId.trim() : '';
    if (pollRequestId && pollRequestId !== pending.requestId) {
      throw new Error('INVALID_PAIRING_PAYLOAD: poll requestId mismatch');
    }
    const pollEnv = typeof poll.body.env === 'string' ? poll.body.env.trim() : '';
    if (!pollEnv || pollEnv !== pending.env) {
      throw new Error('INVALID_PAIRING_PAYLOAD: poll env mismatch');
    }
    const rawApiBase = typeof poll.body.apiBase === 'string' ? poll.body.apiBase.trim() : '';
    const accountRef = typeof poll.body.accountRef === 'string' ? poll.body.accountRef.trim() : '';
    const deviceId = typeof poll.body.deviceId === 'string' ? poll.body.deviceId.trim() : '';
    const deviceName = typeof poll.body.deviceName === 'string' ? poll.body.deviceName.trim() : '';
    const modelId = typeof poll.body.modelId === 'string' ? poll.body.modelId.trim() : '';
    const tokenId = typeof poll.body.tokenId === 'string' ? poll.body.tokenId.trim() : '';
    const token = typeof poll.body.token === 'string' ? poll.body.token.trim() : '';
    if (
      !rawApiBase ||
      !accountRef ||
      !deviceId ||
      !deviceName ||
      !modelId ||
      !tokenId ||
      !token ||
      typeof poll.body.setAsDefault !== 'boolean'
    ) {
      throw new Error('INVALID_PAIRING_PAYLOAD: missing or invalid approved pairing fields');
    }
    if (typeof poll.body.voiceAgentApproved !== 'boolean') {
      throw new Error('INVALID_PAIRING_PAYLOAD: explicit boolean voiceAgentApproved is required');
    }
    const voiceAgentApproved = poll.body.voiceAgentApproved;
    let pollVoiceRoutingMode: VoiceRoutingMode | null;
    if (voiceAgentApproved) {
      if (!isValidVoiceRoutingMode(poll.body.voiceRoutingMode)) {
        throw new Error(
          'INVALID_PAIRING_PAYLOAD: valid voiceRoutingMode ("direct_ai" | "wake_word") is required when voiceAgentApproved is true'
        );
      }
      pollVoiceRoutingMode = poll.body.voiceRoutingMode;
    } else {
      if (poll.body.voiceRoutingMode !== null) {
        throw new Error(
          'INVALID_PAIRING_PAYLOAD: voiceRoutingMode must be null when voiceAgentApproved is false'
        );
      }
      pollVoiceRoutingMode = null;
    }

    const apiBase = validateApiBaseForEnv(pending.env, rawApiBase);
    const file = await readCredentialsFile(opts.storeDir);
    const otherVoiceOwner = findOtherVoiceOwnerProfile(file, {
      env: pending.env,
      accountRef,
      deviceId,
      excludeProfileName: profileName,
    });
    const voiceOwner = voiceAgentApproved === true && otherVoiceOwner === null;
    const effectiveVoiceEnabled =
      voiceAgentApproved === true &&
      voiceOwner === true &&
      isValidVoiceRoutingMode(pollVoiceRoutingMode);
    const stagedVoiceRoutingMode: VoiceRoutingMode | null = effectiveVoiceEnabled
      ? pollVoiceRoutingMode
      : null;

    const localCredentialId =
      typeof poll.body.localCredentialId === 'string' && poll.body.localCredentialId.trim()
        ? poll.body.localCredentialId.trim()
        : undefined;
    const localCommandSecret =
      typeof poll.body.localCommandSecret === 'string' && poll.body.localCommandSecret.trim()
        ? poll.body.localCommandSecret.trim()
        : undefined;

    const stagedApproval: StagedApprovalPayload = {
      apiBase,
      accountRef,
      deviceId,
      deviceName,
      modelId,
      tokenId,
      token,
      setAsDefault: poll.body.setAsDefault,
      voiceAgentApproved,
      voiceOwner,
      effectiveVoiceEnabled,
      voiceRoutingMode: stagedVoiceRoutingMode,
      ...(localCredentialId && localCommandSecret
        ? { localCredentialId, localCommandSecret }
        : {}),
    };

    // Two-phase zero-window commit:
    // 1. Validate merge WITHOUT touching `credentials.json` (fails before staging/ACK on ACCOUNT_MISMATCH / UNTRUSTED_API_BASE).
    await validatePairedDeviceMergeUnlocked({
      storeDir: opts.storeDir,
      env: pending.env,
      client: pending.client,
      apiBase: stagedApproval.apiBase,
      accountRef: stagedApproval.accountRef,
      deviceId: stagedApproval.deviceId,
      deviceName: stagedApproval.deviceName,
      modelId: stagedApproval.modelId,
      tokenId: stagedApproval.tokenId,
      token: stagedApproval.token,
      setAsDefault: stagedApproval.setAsDefault,
      voiceAuthorized: stagedApproval.voiceAgentApproved,
      effectiveVoiceEnabled: stagedApproval.effectiveVoiceEnabled,
      voiceRoutingMode: stagedApproval.voiceRoutingMode,
    });
    // 2. Persist full 12-field `stagedApproval` in the 0600 pending file BEFORE sending ACK (`credentials.json` untouched!).
    await savePendingPair({ ...pending, stagedApproval }, opts.storeDir);

    // 3. Send idempotent ACK carrying full voice decision & strictly validate the returned envelope.
    let acknowledgedDecision: ValidatedVoiceDecision | null = null;
    let lastAckErr = 'ACK_REJECTED';
    let terminalRejection = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const ack = await postLocalLoopback(port, '/v1/pair/ack', {
          requestId: pending.requestId,
          pollSecret: pending.pollSecret,
          tokenId: stagedApproval.tokenId,
          voiceOwner: stagedApproval.voiceOwner,
          effectiveVoiceEnabled: stagedApproval.effectiveVoiceEnabled,
          voiceRoutingMode: stagedApproval.voiceRoutingMode,
        });
        if (ack.status === 200) {
          const validated = validateAcknowledgedEnvelope(ack.body, pending, stagedApproval);
          if (validated.ok) {
            acknowledgedDecision = validated.decision;
            break;
          }
          lastAckErr = validated.error;
          break;
        }
        lastAckErr =
          typeof ack.body.error === 'string' && ack.body.error.trim()
            ? ack.body.error.trim()
            : `HTTP_${ack.status}`;
        if (TERMINAL_PAIR_ERRORS.has(lastAckErr)) {
          terminalRejection = true;
          break;
        }
        if (ack.status === 404 || ack.status === 409) {
          break;
        }
      } catch (err) {
        lastAckErr = err instanceof Error ? err.message : String(err);
      }
    }

    if (!acknowledgedDecision) {
      // `credentials.json` was NEVER modified.
      // Preserve pending file on ambiguous ACK failures (timeout, 5xx, 404, PAIR_NOT_READY, etc.)
      // and delete ONLY on explicit terminal rejection.
      if (terminalRejection) {
        await deletePendingPairIfMatches(pendingFilePath, pending.requestId);
      }
      return {
        status: 'failed',
        env: pending.env,
        client: pending.client,
        profileName,
        message:
          `PAIR_ACK_FAILED (${lastAckErr}): Could not confirm pairing acknowledgement with VIFAYA Desktop. ` +
          'Previous credentials were untouched; retry `connect finish` or start pairing again.',
      };
    }

    // 4. ACK confirmed! Now atomically commit `credentials.json` (if this step crashes,
    // `stagedApproval` remains in pending file and retrying `connect finish` recovers via `status === 'acknowledged'`).
    const saved = await upsertPairedDeviceUnlocked({
      storeDir: opts.storeDir,
      env: pending.env,
      client: pending.client,
      apiBase: stagedApproval.apiBase,
      accountRef: stagedApproval.accountRef,
      deviceId: stagedApproval.deviceId,
      deviceName: stagedApproval.deviceName,
      modelId: stagedApproval.modelId,
      tokenId: stagedApproval.tokenId,
      token: stagedApproval.token,
      setAsDefault: stagedApproval.setAsDefault,
      voiceAuthorized: acknowledgedDecision.voiceAgentApproved,
      effectiveVoiceEnabled: acknowledgedDecision.effectiveVoiceEnabled,
      voiceRoutingMode: acknowledgedDecision.voiceRoutingMode,
      localCredentialId: stagedApproval.localCredentialId,
      localCommandSecret: stagedApproval.localCommandSecret,
    });

    await deletePendingPairIfMatches(pendingFilePath, pending.requestId);

    return {
      status: 'connected',
      env: pending.env,
      client: pending.client,
      profileName: saved.profileName,
      alias: saved.alias,
      deviceName: saved.deviceName,
      isDefault: saved.isDefault,
      voiceEnabled: saved.voiceEnabled,
      voiceRevokedOnRepair: saved.previousVoiceEnabled && !saved.voiceEnabled,
      voiceOwnerProfile: saved.voiceOwnerProfile,
      voiceAgentApproved: acknowledgedDecision.voiceAgentApproved,
      voiceRoutingMode: saved.voiceRoutingMode,
      acknowledged: true,
    };
  });
}
