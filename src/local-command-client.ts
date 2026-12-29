import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { request as httpRequest } from 'node:http';

export interface LocalCommandConfig {
  port: number;
  credentialId: string;
  secret: string;
  timeoutMs?: number;
}

export type LocalDispatchResult =
  | { kind: 'completed'; disposition: 'applied' | 'deferred' }
  | { kind: 'fallback'; reason: string }
  | { kind: 'terminal_error'; code: string }
  | { kind: 'unknown'; operationId: string; reason: string };

const LOCAL_DIRECT_COMMANDS = new Set(['usb_notify', 'remind_set', 'aibot_state']);

export function isLocalDirectEligible(
  commandType: string,
  payload: Record<string, unknown>
): boolean {
  if (!LOCAL_DIRECT_COMMANDS.has(commandType)) return false;
  if (commandType === 'aibot_state') {
    const state = Number(payload.state);
    // Interactive CHOICE(5)/CONFIRM(6) require async aibot_reply over Relay
    if (state === 5 || state === 6) return false;
  }
  return true;
}

export function signLocalRequest(params: {
  secret: string;
  method: string;
  path: string;
  bodySha256Hex: string;
  timestampMs: string;
  nonce: string;
  operationId: string;
}): string {
  const canonical = `${params.method.toUpperCase()}\n${params.path}\n${params.bodySha256Hex}\n${params.timestampMs}\n${params.nonce}\n${params.operationId}`;
  return createHmac('sha256', params.secret).update(canonical, 'utf8').digest('hex');
}

export function verifyLocalResponseSignature(params: {
  secret: string;
  statusCode: number;
  operationId: string;
  rawBody: string;
  providedSig: string | undefined;
}): boolean {
  if (!params.providedSig || !/^[a-f0-9]{64}$/i.test(params.providedSig.trim())) {
    return false;
  }
  const bodyHash = createHash('sha256').update(params.rawBody, 'utf8').digest('hex');
  const canonical = `${params.statusCode}\n${params.operationId}\n${bodyHash}`;
  const expected = createHmac('sha256', params.secret).update(canonical, 'utf8').digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(params.providedSig.trim().toLowerCase(), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

interface RawLocalHttpResponse {
  status: number;
  rawBody: string;
  body: Record<string, unknown>;
  responseSig: string | undefined;
}

function postSignedLocal(
  cfg: LocalCommandConfig,
  path: string,
  operationId: string,
  payload: Record<string, unknown>,
  timeoutMs: number
): Promise<RawLocalHttpResponse> {
  const rawBody = JSON.stringify(payload);
  const encoded = Buffer.from(rawBody, 'utf8');
  const bodyHash = createHash('sha256').update(encoded).digest('hex');
  const timestampMs = String(Date.now());
  const nonce = randomBytes(16).toString('hex');
  const sig = signLocalRequest({
    secret: cfg.secret,
    method: 'POST',
    path,
    bodySha256Hex: bodyHash,
    timestampMs,
    nonce,
    operationId,
  });

  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        family: 4,
        port: cfg.port,
        path,
        method: 'POST',
        agent: false,
        headers: {
          Host: `127.0.0.1:${cfg.port}`,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(encoded.length),
          'X-Vifaya-Local-Command': '1',
          'X-Vifaya-Local-Credential': cfg.credentialId,
          'X-Vifaya-Local-Timestamp': timestampMs,
          'X-Vifaya-Local-Nonce': nonce,
          'X-Vifaya-Local-Operation-Id': operationId,
          'X-Vifaya-Local-Signature': sig,
        },
        timeout: timeoutMs,
      },
      res => {
        const remote = res.socket?.remoteAddress;
        if (remote && remote !== '127.0.0.1' && remote !== '::ffff:127.0.0.1') {
          req.destroy(new Error('LOCAL_NON_LOOPBACK_PEER'));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', chunk => {
          total += chunk.length;
          if (total > 64 * 1024) {
            req.destroy(new Error('LOCAL_RESPONSE_TOO_LARGE'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: Record<string, unknown> = {};
          try {
            const obj = JSON.parse(text);
            if (obj && typeof obj === 'object') parsed = obj as Record<string, unknown>;
          } catch {}
          resolve({
            status: res.statusCode ?? 0,
            rawBody: text,
            body: parsed,
            responseSig: res.headers['x-vifaya-local-response-sig'],
          });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('LOCAL_TIMEOUT'));
    });
    req.on('error', reject);
    req.write(encoded);
    req.end();
  });
}

/**
 * Attempts direct same-machine badge execution over authenticated `127.0.0.1` loopback.
 * - Falls back to Cloud Relay ONLY when confirmed not executed (Desktop offline / badge not connected locally).
 * - Queries `/v1/local/operation` on ambiguous transport drops so ACK loss never causes duplicate execution.
 * - Verifies `X-Vifaya-Local-Response-Sig` to defend against rogue loopback listeners.
 */
export async function dispatchLocalFirstCommand(
  cfg: LocalCommandConfig,
  params: {
    operationId: string;
    commandType: string;
    payload: Record<string, unknown>;
  }
): Promise<LocalDispatchResult> {
  const timeoutMs = cfg.timeoutMs ?? 4500;
  try {
    const resp = await postSignedLocal(
      cfg,
      '/v1/local/command',
      params.operationId,
      {
        operationId: params.operationId,
        commandType: params.commandType,
        payload: params.payload,
      },
      timeoutMs
    );

    const errCode = typeof resp.body.error === 'string' ? resp.body.error : '';

    // Explicit unauthenticated / policy rejections NEVER fall back to Relay
    if (resp.status === 401 || resp.status === 403) {
      return { kind: 'terminal_error', code: errCode || 'LOCAL_COMMAND_UNAUTHORIZED' };
    }
    if (resp.status === 404 && errCode === 'LOCAL_COMMAND_DISABLED') {
      return { kind: 'fallback', reason: 'LOCAL_COMMAND_DISABLED' };
    }

    // Verify authentic Desktop signature on all signed command responses
    const sigOk = verifyLocalResponseSignature({
      secret: cfg.secret,
      statusCode: resp.status,
      operationId: params.operationId,
      rawBody: resp.rawBody,
      providedSig: resp.responseSig,
    });
    if (!sigOk) {
      return { kind: 'terminal_error', code: 'LOCAL_RESPONSE_SIGNATURE_INVALID' };
    }

    if (resp.status === 200 && resp.body.ok === true) {
      const disp = resp.body.disposition === 'deferred' || resp.body.status === 'deferred'
        ? 'deferred'
        : 'applied';
      return { kind: 'completed', disposition: disp };
    }

    if (resp.status === 503 && resp.body.status === 'failedBeforeExecution') {
      return { kind: 'fallback', reason: errCode || 'HOST_DISCONNECTED' };
    }
    if (errCode === 'LOCAL_COMMAND_UNSUPPORTED') {
      return { kind: 'fallback', reason: 'LOCAL_COMMAND_UNSUPPORTED' };
    }
    if (resp.status === 409) {
      return { kind: 'terminal_error', code: errCode || 'LOCAL_COMMAND_REJECTED' };
    }
    return { kind: 'unknown', operationId: params.operationId, reason: errCode || `HTTP_${resp.status}` };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // Connection refused before request bytes could be delivered -> safe to fall back to Relay!
    if (code === 'ECONNREFUSED') {
      return { kind: 'fallback', reason: 'DESKTOP_OFFLINE' };
    }

    // Ambiguous failure after request may have been written (timeout / ECONNRESET):
    // query `/v1/local/operation` once before deciding; NEVER blindly duplicate on Relay!
    try {
      const check = await postSignedLocal(
        cfg,
        '/v1/local/operation',
        params.operationId,
        { operationId: params.operationId },
        2000
      );
      const sigOk = verifyLocalResponseSignature({
        secret: cfg.secret,
        statusCode: check.status,
        operationId: params.operationId,
        rawBody: check.rawBody,
        providedSig: check.responseSig,
      });
      if (sigOk) {
        if (check.status === 200 && check.body.ok === true) {
          const disp = check.body.disposition === 'deferred' || check.body.status === 'deferred'
            ? 'deferred'
            : 'applied';
          return { kind: 'completed', disposition: disp };
        }
        if (check.status === 404 && check.body.error === 'OPERATION_NOT_FOUND') {
          return { kind: 'fallback', reason: 'OPERATION_NOT_RECEIVED_LOCALLY' };
        }
        if (check.status === 200 && check.body.status === 'failedBeforeExecution') {
          return { kind: 'fallback', reason: 'FAILED_BEFORE_EXECUTION' };
        }
      }
    } catch {
      // keep unknown
    }

    return {
      kind: 'unknown',
      operationId: params.operationId,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
