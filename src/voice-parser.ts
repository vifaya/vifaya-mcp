import { MAX_REMINDER_SEC } from './protocol.js';

export type VoiceUtteranceKind =
  | 'ambiguous'
  | 'reminder'
  | 'reminderOutOfRange'
  | 'cancelOrIgnore'
  | 'aibot';

export interface ParsedVoiceReminder {
  durationSec: number;
  displayLabel: string;
  language: string;
}

export interface VoiceClassification {
  kind: VoiceUtteranceKind;
  transcript: string;
  reminder?: ParsedVoiceReminder;
  cancel: boolean;
}

const CJK_DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  영: 0, 일: 1, 이: 2, 삼: 3, 사: 4, 오: 5, 육: 6, 륙: 6, 칠: 7, 팔: 8, 구: 9,
  한: 1, 두: 2, 세: 3, 네: 4, 다섯: 5, 여섯: 6, 열: 10,
};

const EN_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, 'forty-five': 45,
  fifty: 50, sixty: 60,
};

const NEGATION_RE =
  /不用|不要|不必|别|不设|不需要|算了|しないで|やめて|いらない|하지\s*마|필요\s*없|\b(don['’]t|do\s+not|never|no\s+(?:timer|alarm|reminder|countdown))\b/i;

const CANCEL_RE =
  /^(?:(?:请\s*)?取消\s*(?:当前\s*)?(?:倒计时|计时器?|提醒|闹钟)|(?:please\s+)?(?:cancel|stop|clear)\s+(?:(?:the|my|this)\s+)?(?:timer|countdown|reminder|alarm)|(?:タイマー|カウントダウン|リマインド|アラーム)(?:を)?(?:キャンセル|停止)(?:して(?:ください)?)?|(?:타이머|카운트다운|알림|알람)(?:를|을)?\s*(?:취소|중지)(?:해\s*(?:줘|주세요))?)[\s，。！？,.!?]*$/i;

const BOT_RE =
  /^(?:(?:请\s*|帮我\s*|请帮我\s*)?(?:检查|查看|分析|审查|审阅|总结|重构|修复|运行|生成|创建|写|解释|搜索|构建|更新|执行)\s*\S|(?:please\s+|help me\s+|can you\s+)?(?:review|check|inspect|analy[sz]e|summari[sz]e|refactor|fix|run|build|generate|create|write|explain|search|update|test)\s+\S|.+(?:確認|解析|修正|実行|作成|要約|レビュー)(?:して|してください)[。！!]*$|.+(?:확인|분석|수정|실행|생성|요약|검토)\s*해\s*(?:줘|주세요)[.!]*$)/i;

const REMINDER_CUES_RE =
  /倒计时|计时|闹钟|提醒|叫我|\b(?:timer|countdown|alarm|remind|wake)\b|タイマー|カウントダウン|リマインド|アラーム|通知|타이머|카운트다운|알람|알림|알려/i;

const NOISE_FILLER_RE =
  /^(?:嗯+|啊+|哦+|喔+|唔+|呃+|哎+|哈+|uh+|um+|ah+|oh+|hmm+|er+|あ+|え+|ん+|음+|어+|아+)[\s，。！？,.!?]*$/i;

const NUM_TOKEN =
  '([0-9]+|[零〇一二两兩三四五六七八九十百]+|[영일이삼사오육칠팔구십백]+|열(?:한|두|세|네)?|한|두|세|네|다섯|여섯|forty-five|fifteen|twenty|thirty|forty|fifty|sixty|twelve|eleven|seven|three|eight|four|five|nine|one|two|six|ten)';

const DURATION_TERMS: Array<[RegExp, number]> = [
  [new RegExp(`${NUM_TOKEN}\\s*(?:天|days?\\b|日(?=\\s*後)|일(?=\\s*(?:뒤|후)))`, 'gi'), 86400],
  [new RegExp(`${NUM_TOKEN}\\s*(?:(?:个\\s*)?(?:小时|小時|時間|시간|hours?\\b|hrs?\\b|h\\b))`, 'gi'), 3600],
  [new RegExp(`${NUM_TOKEN}\\s*(?:分钟|分鐘|分|분|minutes?\\b|mins?\\b|m\\b)`, 'gi'), 60],
  [new RegExp(`${NUM_TOKEN}\\s*(?:秒钟|秒鐘|秒|초|seconds?\\b|secs?\\b|s\\b)`, 'gi'), 1],
];

function parseCjkInt(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^[0-9]+$/.test(s)) {
    const digits = s.replace(/^0+/, '');
    return digits.length > 6 ? 1000000 : Number.parseInt(digits || '0', 10);
  }
  if (s in CJK_DIGITS) return CJK_DIGITS[s];
  if (s.startsWith('열') && s.slice(1) in CJK_DIGITS) {
    return 10 + CJK_DIGITS[s.slice(1)];
  }
  const low = s.toLowerCase();
  if (low in EN_WORDS) return EN_WORDS[low];

  let total = 0;
  let current = 0;
  let matched = false;
  for (const ch of s) {
    if (ch in CJK_DIGITS) {
      current = CJK_DIGITS[ch];
      matched = true;
    } else if (ch === '十' || ch === '십') {
      total += (current === 0 ? 1 : current) * 10;
      current = 0;
      matched = true;
    } else if (ch === '百' || ch === '백') {
      total += (current === 0 ? 1 : current) * 100;
      current = 0;
      matched = true;
    } else {
      return null;
    }
  }
  return matched ? total + current : null;
}

function sanitizeLabel(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/\s+/g, ' ')
    .replace(/^[ ，。！？,.!?]+|[ ，。！？,.!?]+$/g, '');
  if (!cleaned || /[가-힣]/.test(cleaned)) return fallback;
  return [...cleaned].slice(0, 22).join('');
}

function detectLanguage(s: string): string {
  if (/[\uAC00-\uD7AF]/.test(s)) return 'ko';
  if (/[\u3040-\u30FF]/.test(s)) return 'ja';
  if (/[\u4E00-\u9FFF]/.test(s)) return 'zh';
  return 'en';
}

function tryParseCountdownSeconds(text: string): number | null {
  if (/[0-9]\s*[.,．]\s*[0-9]/.test(text)) return null;
  let seconds = /半(?:个)?小时|半時間|반\s*시간|\bhalf\s+(?:an?\s+)?hour\b/i.test(text) ? 1800 : 0;
  let matched = seconds > 0;
  for (const [pattern, multiplier] of DURATION_TERMS) {
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(text)) !== null) {
      const value = parseCjkInt(m[1]);
      if (value !== null) {
        matched = true;
        seconds += value * multiplier;
        if (multiplier === 3600 && /^\s*(?:半|반)/.test(text.slice(m.index + m[0].length))) {
          seconds += 1800;
        }
      }
    }
  }
  if (matched) return seconds;
  const bare = /\b(?:countdown|timer)\s+([0-9]+)[\s.!?]*$/i.exec(text);
  if (!bare) return null;
  const n = parseCjkInt(bare[1]);
  return n === null ? null : n * 60;
}

function tryParseClockReminder(text: string, ref: Date, lang: string): VoiceClassification | null {
  let dayOffset = 0;
  if (/后天|後天|day after tomorrow|明後日|あさって|모레/i.test(text)) {
    dayOffset = 2;
  } else if (/明天|明日|あした|tomorrow|내일/i.test(text)) {
    dayOffset = 1;
  }

  let hour: number | null = null;
  let minute = 0;

  // 1) Colon time: HH:MM (optional AM/PM)
  const colonMatch = /\b([0-9]{1,3})\s*[:：]\s*([0-9]{2})(?![0-9])\s*(am|pm)?/i.exec(text);
  if (colonMatch) {
    hour = Number.parseInt(colonMatch[1], 10);
    minute = Number.parseInt(colonMatch[2], 10);
    const ap = colonMatch[3]?.toLowerCase();
    if (ap === 'pm' && hour < 12) hour += 12;
    if (ap === 'am' && hour === 12) hour = 0;
  }

  // 2) CJK / Korean clock
  if (hour === null) {
    const cjkClock =
      /(\d{1,2}|[零〇一二两兩三四五六七八九十]+|열(?:한|두)?|한|두|세|네)\s*(?:点钟|点|點|時(?!間)|시(?!간))\s*(?:(半|반|一刻|三刻|정각)|(\d{1,2}|[零〇一二两兩三四五六七八九十]+|[영일이삼사오육칠팔구십]+)\s*(?:分|분))?/.exec(
        text
      );
    if (cjkClock) {
      hour = parseCjkInt(cjkClock[1]);
      if (cjkClock[2]) {
        minute = cjkClock[2] === '一刻' ? 15 : cjkClock[2] === '三刻' ? 45 : cjkClock[2] === '정각' ? 0 : 30;
      } else if (cjkClock[3]) {
        minute = parseCjkInt(cjkClock[3]) ?? 0;
      }
    }
  }

  // 3) English "at 12 o'clock" / "at 8 pm" / "at 9 am"
  if (hour === null) {
    const enClock =
      /\bat\s+([0-9]+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?:\s*o['’]?clock)?(?:\s*(am|pm))?\b/i.exec(
        text
      );
    if (enClock) {
      hour = parseCjkInt(enClock[1]);
      const full = enClock[0].toLowerCase();
      if (hour !== null && full.includes('pm') && hour < 12) hour += 12;
      if (hour !== null && full.includes('am') && hour === 12) hour = 0;
    }
  }

  if (hour === null) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return { kind: 'ambiguous', transcript: text, cancel: false };
  }

  const isPmWord = /下午|晚上|傍晚|今晚|午後|夜|오후|저녁|밤/.test(text);
  if (isPmWord && hour >= 1 && hour < 12) hour += 12;

  const isAmWord = /早上|上午|凌晨|午前|朝|오전|아침|\bam\b/i.test(text);
  const hasMeridiem = isPmWord || isAmWord || /\bpm\b/i.test(text);
  if (isAmWord && hour === 12) hour = 0;

  const at = (day: number, h: number) =>
    new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() + day, h, minute, 0, 0);
  let target = at(dayOffset, hour);
  if (dayOffset === 0 && target.getTime() <= ref.getTime()) {
    const alt = at(0, hour + 12);
    target = !hasMeridiem && hour >= 1 && hour <= 11 && alt.getTime() > ref.getTime() ? alt : at(1, hour);
  }

  const diffSec = Math.floor((target.getTime() - ref.getTime()) / 1000);
  if (diffSec < 1 || diffSec > MAX_REMINDER_SEC) {
    return { kind: 'reminderOutOfRange', transcript: text, cancel: false };
  }

  let action = '';
  const zhAct = /提醒我?\s*(.+)$/.exec(text);
  const enAct = /\bto\s+([a-zA-Z0-9 ,.'_-]+)$/i.exec(text);
  const jaAct = /(?:時|分)に\s*(.+?)\s*(?:をリマインド|を教えて|リマインド|アラーム|通知)[。！!]*$/.exec(text);
  const koAct = /시에\s*(.+?)\s*(?:알림|알려)/.exec(text);
  if (zhAct) action = zhAct[1].trim();
  else if (enAct) action = enAct[1].trim();
  else if (jaAct) action = jaAct[1].trim();
  else if (koAct) action = koAct[1].trim();

  const hh = String(target.getHours()).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  const disp = action ? `${hh}:${mm} ${action}` : `${hh}:${mm}`;

  return {
    kind: 'reminder',
    transcript: text,
    cancel: false,
    reminder: {
      durationSec: diffSec,
      displayLabel: sanitizeLabel(disp, `${hh}:${mm}`),
      language: lang,
    },
  };
}

export function classifyVoiceUtterance(rawText: string, now?: Date): VoiceClassification {
  const text = rawText.trim();
  if (NEGATION_RE.test(text)) {
    return { kind: 'cancelOrIgnore', transcript: text, cancel: false };
  }
  if (CANCEL_RE.test(text)) {
    return { kind: 'cancelOrIgnore', transcript: text, cancel: true };
  }
  if (/(取消|キャンセル|취소)|\bcancel\b/i.test(text)) {
    return { kind: 'ambiguous', transcript: text, cancel: false };
  }
  if (!REMINDER_CUES_RE.test(text)) {
    return { kind: BOT_RE.test(text) ? 'aibot' : 'ambiguous', transcript: text, cancel: false };
  }

  const ref = now ?? new Date();
  const lang = detectLanguage(text);
  const clock = tryParseClockReminder(text, ref, lang);
  if (clock) return clock;

  const cdSec = tryParseCountdownSeconds(text);
  if (cdSec !== null) {
    if (cdSec < 1 || cdSec > MAX_REMINDER_SEC) {
      return { kind: 'reminderOutOfRange', transcript: text, cancel: false };
    }
    const label =
      cdSec < 60
        ? `TIMER ${cdSec}s`
        : cdSec % 60 === 0
          ? `TIMER ${Math.floor(cdSec / 60)}m`
          : `TIMER ${Math.floor(cdSec / 60)}m${cdSec % 60}s`;
    return {
      kind: 'reminder',
      transcript: text,
      cancel: false,
      reminder: { durationSec: cdSec, displayLabel: label, language: lang },
    };
  }

  return { kind: 'ambiguous', transcript: text, cancel: false };
}

export function isTrivialNoise(rawText: string): boolean {
  const t = rawText.trim();
  return !t || NOISE_FILLER_RE.test(t);
}
