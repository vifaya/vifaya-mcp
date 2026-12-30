import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveStoreDir } from '../credentials-store.js';

export interface ProcessRunnerManifest {
  schemaVersion: 1;
  id: string;
  displayName: string;
  executable: string;
  args: string[];
  input: 'stdin' | 'arg';
  timeoutMs?: number;
}

const VALID_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

export function parseRunnerManifest(raw: unknown): ProcessRunnerManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('INVALID_MANIFEST: manifest must be a JSON object.');
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  const displayName = typeof obj.displayName === 'string' ? obj.displayName.trim().slice(0, 32) : id;
  const executable = typeof obj.executable === 'string' ? obj.executable.trim() : '';
  if (!VALID_ID_RE.test(id)) {
    throw new Error('INVALID_MANIFEST: id must match /^[a-z0-9][a-z0-9_-]{1,31}$/.');
  }
  if (!executable || /[\r\n\0]/.test(executable)) {
    throw new Error('INVALID_MANIFEST: executable is required.');
  }
  const args = Array.isArray(obj.args)
    ? obj.args.filter((a): a is string => typeof a === 'string')
    : [];
  const input = obj.input === 'arg' ? 'arg' : 'stdin';
  const timeoutMs =
    typeof obj.timeoutMs === 'number' && Number.isFinite(obj.timeoutMs)
      ? Math.max(5_000, Math.min(300_000, Math.round(obj.timeoutMs)))
      : undefined;
  return {
    schemaVersion: 1,
    id,
    displayName: displayName || id,
    executable,
    args,
    input,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

export async function loadManifestFile(filePath: string): Promise<ProcessRunnerManifest> {
  const raw = JSON.parse(await readFile(filePath, 'utf8')) as unknown;
  return parseRunnerManifest(raw);
}

export async function loadLocalRunnerManifests(storeDir?: string): Promise<ProcessRunnerManifest[]> {
  const path = join(resolveStoreDir(storeDir), 'runners.json');
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch {
    return [];
  }
  const items = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).runners)
      ? ((raw as Record<string, unknown>).runners as unknown[])
      : [];
  const out: ProcessRunnerManifest[] = [];
  for (const item of items) {
    try {
      out.push(parseRunnerManifest(item));
    } catch {
      // Ignore malformed individual entries cleanly
    }
  }
  return out;
}
