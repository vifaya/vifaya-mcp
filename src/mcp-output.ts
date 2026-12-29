/**
 * Unified MCP output redaction & error projection boundary.
 * Ensures raw device IDs, bearer tokens, pairing secrets, receipts,
 * accountRefs, and local credential paths never leak to the LLM.
 */

const STRIPPED_KEYS = new Set([
  'token',
  'rawToken',
  'accessToken',
  'refreshToken',
  'tokenId',
  'token_id',
  'authorization',
  'pollSecret',
  'poll_secret',
  'pairingSecret',
  'localCommandSecret',
  'local_command_secret',
  'receipt',
  'accountRef',
  'account_ref',
  'requestId',
  'request_id',
]);

const KNOWN_ERROR_MAP: ReadonlyArray<[string, string]> = [
  ['PAIRING_REQUIRED', 'No VIFAYA badge is paired yet. Call badge_connect_start to pair your badge with VIFAYA Desktop.'],
  ['NO_DEVICES_CONFIGURED', 'No VIFAYA badge is paired yet. Call badge_connect_start to pair your badge with VIFAYA Desktop.'],
  ['PROFILE_NOT_FOUND', 'Profile not found. Call badge_connect_start to pair your badge with VIFAYA Desktop.'],
  ['PAIRING_WINDOW_CLOSED', 'Open VIFAYA Desktop -> Device Settings -> Start Connecting AI to open the pairing window first.'],
  ['PAIRING_BUSY', 'Another pairing confirmation is already open in VIFAYA Desktop. Approve or cancel it first.'],
  ['VIFAYA_DESKTOP_OFFLINE', 'VIFAYA Desktop is not reachable on this machine. Open VIFAYA Desktop and sign in first.'],
  ['NO_PENDING_PAIRING', 'No pending pairing request found. Call badge_connect_start first.'],
  ['PENDING_RECOVERY_REQUIRED', 'A previously approved pairing is awaiting recovery. Call badge_connect_finish first.'],
  ['PAIR_ACK_FAILED', 'Could not confirm pairing acknowledgement with VIFAYA Desktop. Retry badge_connect_finish.'],
  ['PAIR_RECOVERY_UNAVAILABLE', 'Pairing recovery is waiting for the original signed-in VIFAYA Desktop session.'],
  ['PAIR_RECOVERY_INVALID_ENVELOPE', 'Desktop pairing recovery response failed validation. Retry or restart pairing.'],
  ['DEFAULT_DEVICE_UNAVAILABLE', 'Default badge is unavailable. Call badge_list_devices and specify an active device alias.'],
  ['INVALID_DEVICE_SELECTOR', 'Device selector must be a non-empty alias (e.g. "dev_1") or friendly badge name.'],
  ['AMBIGUOUS_DEVICE', 'Multiple badges share that name. Call badge_list_devices and pass the exact alias (e.g. "dev_1").'],
  ['DEVICE_NOT_FOUND', 'No paired badge matches that selector. Call badge_list_devices to view available badges.'],
  ['VOICE_DISABLED_ON_DEVICE', 'Voice listening is disabled for this badge in the current profile.'],
  ['TOKEN_REVOKED', 'Badge authorization was revoked. Re-pair the badge in VIFAYA Desktop.'],
  ['DEVICE_UNBOUND', 'Badge was unbound from this account. Re-pair the badge in VIFAYA Desktop.'],
  ['FORBIDDEN_SCOPE', 'Current badge authorization lacks the required permission scope for this action.'],
  ['FORBIDDEN', 'Current badge authorization lacks permission for this action.'],
  ['NO_HOST_ONLINE', 'No VIFAYA Desktop or mobile BLE host is currently online for this badge.'],
  ['HOST_OFFLINE', 'No VIFAYA Desktop or mobile BLE host is currently online for this badge.'],
  ['HOST_DISCONNECTED', 'The badge host disconnected while sending the command. Please retry.'],
  ['OTA_IN_PROGRESS', 'Badge firmware update (OTA) is currently in progress. Try again after the update completes.'],
  ['INTERACTION_BUSY', 'Another interactive choice or confirmation is already active on the badge.'],
  ['INTERACTION_ALREADY_PENDING', 'Another interactive choice or confirmation is already pending on the badge.'],
  ['CONNECTION_PROBE_SUPPRESSED', 'Do not send connection test text to the badge screen.'],
  ['UNSUPPORTED_REMOTE_URL', 'Remote image URLs are not supported; provide a local filePath or imageBase64.'],
  ['INVALID_MEDIA_SIZE', 'Image must be between 1 byte and 4 MB.'],
  ['INVALID_MEDIA', 'Provide a local filePath or imageBase64.'],
  ['INVALID_TEXT', 'Provide a non-empty text string to display.'],
  ['INVALID_DURATION', 'Reminder duration must be between 1 and 86400 seconds.'],
  ['INVALID_BOT_OPTIONS', 'Provide between 1 and 3 concise non-empty options.'],
  ['CREDENTIALS_CORRUPT', 'Local credentials store is corrupted. Repair or recreate it before continuing.'],
  ['CREDENTIALS_INVALID_SCHEMA', 'Local credentials store has an invalid format.'],
  ['INSECURE_CREDENTIALS_PERMISSIONS', 'Local credentials file must be owner-only (0600).'],
  ['LOCAL_COMMAND_UNAUTHORIZED', 'Local Desktop command authorization failed. Re-pair in VIFAYA Desktop if needed.'],
  ['ACCOUNT_MISMATCH', 'This profile belongs to a different VIFAYA account. Sign in to the matching account or use a separate profile.'],
  ['UNTRUSTED_API_BASE', 'Desktop reported an untrusted API endpoint for this environment.'],
  ['PAIRING_UNSUPPORTED_IN_TOKEN_MODE', 'Interactive pairing tools are only available in profile mode, not fixed single-token mode.'],
];

const SECRET_TOKEN_RE = /\bvf_(?:agt|mcp|loc)_[A-Za-z0-9._-]+\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi;
const CRED_PATH_RE = /(?:\/[^\s"'`]+|[A-Za-z]:\\[^\s"'`]+)\.vifaya(?:[\\/][^\s"'`]*)?/g;

export interface RedactionContext {
  knownDeviceIds?: ReadonlyMap<string, string>;
  forbiddenSecrets?: readonly string[];
}

export function scrubSensitiveString(input: string, ctx?: RedactionContext): string {
  let out = input
    .replace(SECRET_TOKEN_RE, '[REDACTED_TOKEN]')
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(CRED_PATH_RE, '~/.vifaya/[REDACTED_PATH]');

  if (ctx?.knownDeviceIds) {
    for (const [rawId, alias] of ctx.knownDeviceIds) {
      if (rawId && rawId.length >= 4 && out.includes(rawId)) {
        out = out.split(rawId).join(alias || '[REDACTED_DEVICE]');
      }
    }
  }
  if (ctx?.forbiddenSecrets) {
    for (const secret of ctx.forbiddenSecrets) {
      if (secret && secret.length >= 4 && out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
  }
  return out;
}

export function sanitizeMcpPayload<T>(value: T, ctx?: RedactionContext): T {
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      return scrubSensitiveString(node, ctx);
    }
    if (Array.isArray(node)) {
      return node.map(walk);
    }
    if (node && typeof node === 'object') {
      const src = node as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(src)) {
        if (STRIPPED_KEYS.has(k)) {
          continue;
        }
        if (k === 'deviceId' || k === 'device_id') {
          if (typeof v === 'string' && ctx?.knownDeviceIds) {
            const alias = ctx.knownDeviceIds.get(v);
            if (alias && out.device === undefined) {
              out.device = alias;
            }
          }
          continue;
        }
        out[k] = walk(v);
      }
      return out;
    }
    return node;
  };
  return walk(value) as T;
}

export function toSafeMcpError(
  err: unknown,
  ctx?: RedactionContext
): { code: string; message: string } {
  const raw = err instanceof Error ? err.message : String(err ?? 'INTERNAL_ERROR');
  const trimmed = raw.trim();

  for (const [code, safeMessage] of KNOWN_ERROR_MAP) {
    if (
      trimmed === code ||
      trimmed.startsWith(`${code}:`) ||
      trimmed.startsWith(`${code} (`) ||
      trimmed.includes(`${code}:`)
    ) {
      return { code, message: `${code}: ${safeMessage}` };
    }
  }

  if (trimmed.startsWith('COMMAND_TIMEOUT')) {
    return { code: 'COMMAND_TIMEOUT', message: 'COMMAND_TIMEOUT: Badge command timed out waiting for acknowledgement.' };
  }
  if (trimmed.startsWith('RELAY_CONNECT') || trimmed.startsWith('RELAY_CLOSED') || trimmed === 'RELAY_NOT_CONNECTED') {
    return { code: 'RELAY_UNAVAILABLE', message: 'RELAY_UNAVAILABLE: Unable to reach VIFAYA Relay right now. Please retry.' };
  }
  if (trimmed.startsWith('WORKSPACE_HTTP_')) {
    const status = trimmed.slice('WORKSPACE_HTTP_'.length, 'WORKSPACE_HTTP_'.length + 3);
    return { code: 'WORKSPACE_ERROR', message: `WORKSPACE_ERROR: Workspace request failed (HTTP ${status}).` };
  }

  // Fallback: preserve safe validation errors without leaking secrets or filesystem paths
  if (
    trimmed.startsWith('Unknown tool:') ||
    trimmed.startsWith('Invalid state ') ||
    trimmed === 'message is required' ||
    trimmed === 'text is required'
  ) {
    return { code: 'INVALID_REQUEST', message: scrubSensitiveString(trimmed, ctx) };
  }

  return {
    code: 'INTERNAL_ERROR',
    message: 'INTERNAL_ERROR: Operation failed safely without exposing internal details.',
  };
}
