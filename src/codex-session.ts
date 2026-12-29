import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

function validated(id: string) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) throw Error('INVALID_CODEX_THREAD');
  return id;
}

export async function resumeId(file: string) {
  try {
    return validated(await readFile(file, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

export async function rememberId(file: string, id: string) {
  const tmp = file + '.' + randomUUID();
  await writeFile(tmp, validated(id), { mode: 0o600 });
  await rename(tmp, file);
}

export function voiceTitle(text: string) {
  const clean = text.replace(/\s+/g, ' ').replace(/^(?:请帮我|帮我|请你|请)\s*/, '')
    .replace(/[，,。；; ]*(?:只回答|只回复|只输出|不使用工具|only (?:answer|reply|output)).*$/i, '')
    .replace(/[，,。；; ]+$/, '').trim();
  return Array.from(clean || '语音任务').slice(0, 24).join('');
}

function openMac(args: string[]) {
  return new Promise<void>((resolve, reject) => {
    execFile('/usr/bin/open', args, {timeout: 15000}, err => err ? reject(err) : resolve());
  });
}

export function revealThread(id: string) {
  return openMac(['-g', 'codex://threads/' + validated(id)]);
}

// Launch Services gives the optional helper its own Accessibility identity.
// Only one request may be in flight, and speech never appears in process arguments.
export async function submitDesktop(id: string, prompt: string, signal: AbortSignal) {
  if (signal.aborted) throw Error('DAEMON_STOPPED');
  const base = join(homedir(), '.vifaya', 'agents');
  const request = randomUUID();
  const dir = join(base, 'handoff-' + request);
  const input = join(dir,'input');
  const result = join(dir,'result');
  const app = join(homedir(),'Applications','VIFAYA Codex Relay.app');
  // The helper is launched outside our process group. Removing its request
  // file invalidates the handoff on stop, revocation, or app-server failure.
  const invalidate = () => { void rm(input, {force:true}).catch(() => {}); };
  await mkdir(dir, {mode:0o700});
  try {
    await writeFile(input, prompt, {mode:0o600});
    if (signal.aborted) throw Error('DAEMON_STOPPED');
    signal.addEventListener('abort', invalidate, {once:true});
    await openMac(['-W','-g','-n','--env','VIFAYA_HANDOFF_ID=' + request,
      '--stdin',input,'--stdout',result,app,'--args',validated(id)]).catch(() => {});
    if (signal.aborted) throw Error('DAEMON_STOPPED');
    const status = (await readFile(result,'utf8').catch(() => '')).trim();
    if (status !== 'SUBMITTED') throw Error(status === 'ACCESS_REQUIRED' || status === 'DESKTOP_BUSY' ? status : 'DESKTOP_NOT_SENT');
  } finally {
    signal.removeEventListener('abort', invalidate);
    await rm(dir,{recursive:true,force:true});
  }
}

interface Turn {
  id: string;
  status: string;
  items: Array<{type:string; text?:string; content?:Array<{text?:string}>}>;
}
export function desktopReceipt(turns: Turn[], previous: string, prompt: string) {
  for (const turn of turns) {
    if (turn.id === previous) break;
    const user = turn.items.find(i => i.type === 'userMessage');
    if (user?.content?.map(c => c.text).join('').trim() !== prompt.trim()) continue;
    if (turn.status === 'inProgress') return;
    const answer = turn.items.findLast(i => i.type === 'agentMessage')?.text;
    if (turn.status === 'failed' || turn.status === 'interrupted') throw Error('CODEX_TURN_FAILED');
    if (turn.status !== 'completed' || !answer) return;
    return answer;
  }
}
