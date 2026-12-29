/**
 * BadgeLink v3.1 & VIFAYA Relay protocol constants and binary/audio helpers.
 * Matches VIFAYA smart badge firmware, desktop/mobile clients, and Relay protocol.
 */

export const BOT_STATE = {
  IDLE: 0,
  THINKING: 1,
  RUNNING: 2,
  DONE: 3,
  ERROR: 4,
  CHOICE: 5,
  CONFIRM: 6,
} as const;

export type BotStateCode = (typeof BOT_STATE)[keyof typeof BOT_STATE];

export const BOT_STATE_FROM_NAME: Record<string, BotStateCode> = {
  idle: BOT_STATE.IDLE,
  thinking: BOT_STATE.THINKING,
  running: BOT_STATE.RUNNING,
  done: BOT_STATE.DONE,
  error: BOT_STATE.ERROR,
  choice: BOT_STATE.CHOICE,
  confirm: BOT_STATE.CONFIRM,
};

export const BOT_REPLY = {
  CANCEL: 0,
  CHOICE: 1,
  APPROVE: 2,
} as const;

export const NOTIFY_LEVEL = {
  INFO: 0,
  WARN: 1,
  URGENT: 2,
  CHAT: 3,
} as const;

export const NOTIFY_LEVEL_FROM_NAME: Record<string, number> = {
  info: NOTIFY_LEVEL.INFO,
  warn: NOTIFY_LEVEL.WARN,
  urgent: NOTIFY_LEVEL.URGENT,
  chat: NOTIFY_LEVEL.CHAT,
};

export const VOICE_PHASE = {
  STOP: 0,
  START: 1,
  ABORT: 2,
} as const;

export const VOICE_ACK_STATUS = {
  PROCESSING: 0,
  ROUTED_BOT: 1,
  REJECTED: 2,
  CANCELLED: 3,
  ANSWERED: 4,
} as const;

export const MAX_REMINDER_SEC = 86400;

export function truncateUtf8(input: string, maxBytes: number): string {
  const cleaned = input.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const enc = new TextEncoder();
  if (enc.encode(cleaned).length <= maxBytes) return cleaned;
  let out = '';
  let used = 0;
  for (const ch of cleaned) {
    const len = enc.encode(ch).length;
    if (used + len > maxBytes - 3) return out.trimEnd() + '...';
    out += ch;
    used += len;
  }
  return out;
}

const IMA_INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];
const IMA_STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
  253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
  1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
  3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442,
  11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
  32767,
];

export function decodeImaAdpcmChunk(pred: number, stepIdx: number, data: Uint8Array): Uint8Array {
  let predictor = pred;
  let index = Math.max(0, Math.min(88, stepIdx));
  const out = new Uint8Array(data.length * 4);
  const view = new DataView(out.buffer);
  let outPos = 0;

  for (let i = 0; i < data.length; i++) {
    const byte = data[i];
    for (let nibbleIdx = 0; nibbleIdx < 2; nibbleIdx++) {
      const code = nibbleIdx === 0 ? byte & 0x0f : (byte >> 4) & 0x0f;
      const step = IMA_STEP_TABLE[index];
      let diff = step >> 3;
      if (code & 1) diff += step >> 2;
      if (code & 2) diff += step >> 1;
      if (code & 4) diff += step;
      predictor += code & 8 ? -diff : diff;
      if (predictor > 32767) predictor = 32767;
      if (predictor < -32768) predictor = -32768;
      index = Math.max(0, Math.min(88, index + IMA_INDEX_TABLE[code]));
      view.setInt16(outPos, predictor, true);
      outPos += 2;
    }
  }
  return out;
}

export function encodeWav16kMono(pcm: Uint8Array, sampleRate = 16000): Uint8Array {
  const wav = new Uint8Array(44 + pcm.length);
  const view = new DataView(wav.buffer);
  const writeTag = (off: number, tag: string) => {
    for (let i = 0; i < 4; i++) wav[off + i] = tag.charCodeAt(i);
  };
  writeTag(0, 'RIFF');
  view.setUint32(4, 36 + pcm.length, true);
  writeTag(8, 'WAVE');
  writeTag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeTag(36, 'data');
  view.setUint32(40, pcm.length, true);
  wav.set(pcm, 44);
  return wav;
}
