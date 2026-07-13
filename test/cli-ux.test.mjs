import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'bin', 'gptcode.js');

test('shared Claude installation management is blocked before spawning Claude', () => {
  for (const args of [['update'], ['--verbose', 'upgrade'], ['--verbose', 'install', 'stable']]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /manages the shared Claude Code installation/);
  }
});

test('interactive Agent View is blocked while its read-only forms remain distinguishable', () => {
  for (const args of [['agents'], ['--verbose', 'agents']]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /detached workers/);
  }
});

test('detached worker modes fail clearly before OAuth or proxy startup', () => {
  for (const flag of ['--bg', '--background', '--tmux', '--tmux=classic']) {
    const result = spawnSync(process.execPath, [cli, flag], {
      encoding: 'utf8',
      env: { ...process.env, GPTCODE_CONFIG: path.join(root, 'gptcode.config.example.json') },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /session-local proxy/);
  }
});

test('plain status line is canonical and emits no ANSI escapes', () => {
  const statusline = path.join(root, 'src', 'statusline.mjs');
  const result = spawnSync(process.execPath, [statusline], {
    encoding: 'utf8',
    input: JSON.stringify({ model: { id: 'gpt-5.6-terra' }, effort: { level: 'max' }, cwd: 'C:/repo' }),
    env: { ...process.env, NO_COLOR: '1', GPTCODE_STATUS_AUTH: 'Codex OAuth' },
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.includes('\x1b'), false);
  assert.match(result.stdout, /^gptCode · gpt-5\.6-terra · max · Codex OAuth/);
});
