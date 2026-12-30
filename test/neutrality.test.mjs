import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const FORBIDDEN_VENDOR_PATTERN =
  /\b(codex|claude|gemini|cursor|workbuddy|grok|hermes|antigravity|openclaw|chatgpt|openai|anthropic|xai|nous|deepseek|perplexity)\b/i;

async function collectFiles(dir) {
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

test('open-source repository & built dist/ stay 100% vendor-neutral with zero stale vendor artifacts', async () => {
  // Explicitly verify deleted vendor artifacts never survive into publishable dist/
  for (const forbiddenArtifact of ['dist/codex-session.js', 'dist/codex-session.d.ts']) {
    let exists = false;
    try {
      await access(join(REPO_ROOT, forbiddenArtifact));
      exists = true;
    } catch {
      exists = false;
    }
    assert.equal(exists, false, `Stale vendor artifact must not exist: ${forbiddenArtifact}`);
  }

  const targets = [
    ...(await collectFiles(join(REPO_ROOT, 'src'))),
    ...(await collectFiles(join(REPO_ROOT, 'dist'))),
    join(REPO_ROOT, 'package.json'),
    join(REPO_ROOT, 'README.md'),
    join(REPO_ROOT, 'SECURITY.md'),
  ];

  const violations = [];
  for (const file of targets) {
    const content = await readFile(file, 'utf8');
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(FORBIDDEN_VENDOR_PATTERN);
      if (m) {
        violations.push(`${file}:${i + 1} matched "${m[0]}"`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found commercial AI vendor references in open-source package/dist:\n${violations.join('\n')}`
  );
});
