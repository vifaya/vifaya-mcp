import { randomUUID } from 'node:crypto';

const COMMAND_SCOPE_MAP = {
  aibot_state: 'device:aibot',
  voice_ack: 'device:aibot',
  usb_notify: 'device:notify',
  remind_set: 'device:remind',
  push_text_card: 'device:push_text',
  push_media: 'device:push_media',
};

/**
 * Lightweight, self-contained in-memory Relay protocol simulator for standalone tests.
 * Exercises capability registration, scope checks, wireReqId translation, early-reply
 * routing, presence snapshots, and at-most-once voice transcript delivery.
 */
export class MockRelayCore {
  constructor(ctx) {
    this.ctx = ctx;
    this.nextWireReqId = 100;
    this.wireReqMap = new Map();
  }

  acceptUpgrade(req, ws) {
    const h = req.headers;
    let scopes = [];
    try {
      const parsed = JSON.parse(h.get('X-Relay-Scopes') || '[]');
      if (Array.isArray(parsed)) scopes = parsed.map(String);
    } catch {
      scopes = [];
    }
    const attachment = {
      clientId: h.get('X-Relay-Client-Id') || `client_${randomUUID().slice(0, 8)}`,
      userId: h.get('X-Relay-User-Id') || '',
      role: h.get('X-Relay-Role') || 'editor',
      platform: h.get('X-Relay-Platform') || 'mcp',
      label: h.get('X-Relay-Label') || 'Client',
      isAgent: h.get('X-Relay-Is-Agent') === '1',
      tokenId: h.get('X-Relay-Token-Id') || '',
      scopes,
      isHost: false,
      batteryPercent: null,
      capabilities: [],
    };
    ws.serializeAttachment(attachment);
    this.ctx.acceptWebSocket(ws);
    this.broadcastPresence();
    return null;
  }

  getPresence() {
    const sockets = this.ctx.getWebSockets();
    let host = null;
    let remindReady = false;
    let aibotReady = false;
    for (const s of sockets) {
      const att = s.deserializeAttachment?.();
      if (!att) continue;
      if (att.isHost) {
        host = {
          clientId: att.clientId,
          platform: att.platform,
          label: att.label,
          batteryPercent: att.batteryPercent,
        };
      }
      if (Array.isArray(att.capabilities)) {
        if (att.capabilities.includes('remind')) remindReady = true;
        if (att.capabilities.includes('aibot')) aibotReady = true;
      }
    }
    return {
      host,
      connectedClients: sockets.length,
      processors: { remindReady, aibotReady },
    };
  }

  broadcastPresence() {
    const payload = JSON.stringify({ type: 'presence', ...this.getPresence() });
    for (const s of this.ctx.getWebSockets()) {
      try {
        s.send(payload);
      } catch {}
    }
  }

  findHostSocket() {
    return this.ctx.getWebSockets().find(s => s.deserializeAttachment?.()?.isHost === true) ?? null;
  }

  findClientSocket(clientId) {
    return this.ctx.getWebSockets().find(s => s.deserializeAttachment?.()?.clientId === clientId) ?? null;
  }

  hasScope(att, scope) {
    if (!att.isAgent) return true;
    return att.scopes.includes('*') || att.scopes.includes(scope);
  }

  handleClose(ws) {
    if (ws.closed === null) {
      ws.close(1000, 'closed');
    }
    this.broadcastPresence();
  }

  handleMessage(ws, raw) {
    if (raw === 'ping') {
      ws.send('pong');
      return;
    }
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const att = ws.deserializeAttachment?.();
    if (!att || !msg || typeof msg !== 'object') return;

    if (msg.type === 'host_state') {
      att.isHost = msg.isHost === true;
      if (typeof msg.batteryPercent === 'number') {
        att.batteryPercent = msg.batteryPercent;
      }
      ws.serializeAttachment(att);
      this.broadcastPresence();
      return;
    }

    if (msg.type === 'register_capabilities') {
      const incoming = Array.isArray(msg.capabilities) ? msg.capabilities.map(String) : [];
      const filtered = incoming.filter(cap => {
        if (cap === 'aibot') return this.hasScope(att, 'device:aibot');
        if (cap === 'remind') return this.hasScope(att, 'device:remind');
        return false;
      });
      att.capabilities = Array.from(new Set(filtered));
      ws.serializeAttachment(att);
      this.broadcastPresence();
      return;
    }

    if (msg.type === 'command') {
      const commandType = String(msg.commandType || '');
      const reqId = String(msg.reqId || '');
      const requiredScope = COMMAND_SCOPE_MAP[commandType];
      if (requiredScope && !this.hasScope(att, requiredScope)) {
        ws.send(JSON.stringify({ type: 'command_result', reqId, ok: false, error: 'FORBIDDEN_SCOPE' }));
        return;
      }
      const hostWs = this.findHostSocket();
      if (!hostWs) {
        ws.send(JSON.stringify({ type: 'command_result', reqId, ok: false, error: 'HOST_OFFLINE' }));
        return;
      }
      const payload = { ...(msg.payload && typeof msg.payload === 'object' ? msg.payload : {}) };
      if (commandType === 'aibot_state' && typeof payload.reqId === 'number' && payload.reqId > 0) {
        const wireReqId = this.nextWireReqId;
        this.nextWireReqId = (this.nextWireReqId % 59_000) + 100;
        this.wireReqMap.set(wireReqId, { fromClientId: att.clientId, origReqId: payload.reqId });
        payload.reqId = wireReqId;
      }
      hostWs.send(
        JSON.stringify({
          type: 'forward_command',
          reqId,
          fromClientId: att.clientId,
          commandType,
          payload,
        })
      );
      return;
    }

    if (msg.type === 'command_result') {
      const target = this.findClientSocket(String(msg.toClientId || ''));
      if (!target) return;
      target.send(
        JSON.stringify({
          type: 'command_result',
          reqId: msg.reqId,
          ok: msg.ok === true,
          ...(msg.disposition ? { disposition: msg.disposition } : {}),
          ...(msg.error ? { error: msg.error } : {}),
        })
      );
      return;
    }

    if (msg.type === 'device_event') {
      const eventType = msg.eventType;
      if (eventType === 'aibot_reply' && typeof msg.payloadB64 === 'string') {
        const bytes = Buffer.from(msg.payloadB64, 'base64');
        if (bytes.length < 4) return;
        const wireReqId = bytes[0] | (bytes[1] << 8);
        const mapped = this.wireReqMap.get(wireReqId);
        if (!mapped) return;
        this.wireReqMap.delete(wireReqId);
        const target = this.findClientSocket(mapped.fromClientId);
        if (!target) return;
        const out = Buffer.from(bytes);
        out[0] = mapped.origReqId & 0xff;
        out[1] = (mapped.origReqId >> 8) & 0xff;
        target.send(
          JSON.stringify({
            type: 'device_event',
            eventType: 'aibot_reply',
            reqId: mapped.origReqId,
            payloadB64: out.toString('base64'),
          })
        );
        return;
      }

      if (eventType === 'voice_transcript') {
        const consumers = this.ctx
          .getWebSockets()
          .filter(s => {
            const a = s.deserializeAttachment?.();
            return a && !a.isHost && Array.isArray(a.capabilities) && a.capabilities.includes('aibot');
          });
        const target = consumers[0];
        if (!target) return;
        const deliveryId = typeof msg.deliveryId === 'string' && msg.deliveryId ? msg.deliveryId : randomUUID().slice(0, 12);
        target.send(JSON.stringify({ ...msg, deliveryId }));
        return;
      }

      if (eventType === 'voice_ctrl' || eventType === 'voice_chunk') {
        for (const s of this.ctx.getWebSockets()) {
          const a = s.deserializeAttachment?.();
          if (
            a &&
            !a.isHost &&
            Array.isArray(a.capabilities) &&
            (a.capabilities.includes('aibot') || a.capabilities.includes('remind'))
          ) {
            s.send(JSON.stringify(msg));
          }
        }
      }
    }
  }
}
