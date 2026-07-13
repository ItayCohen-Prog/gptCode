import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('one-model catalog returns a valid empty discovery page', { timeout: 15_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gptcode-one-model-'));
  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const accessToken = `${b64({ alg: 'RS256' })}.${b64({ exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
  fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { access_token: accessToken },
  }));
  const configPath = path.join(home, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    models: {
      discovery: false,
      default: { model: 'gpt-only', effort: 'high' },
      picker: [{
        id: 'claude-gptcode-gpt-only', displayName: 'GPT Only',
        model: 'gpt-only', effort: 'high', supportedEfforts: ['low', 'high'],
      }],
      families: {
        opus: { model: 'gpt-only', effort: 'high' },
        sonnet: { model: 'gpt-only', effort: 'high' },
        haiku: { model: 'gpt-only', effort: 'low' },
      },
    },
  }));
  const catalog = [{
    id: 'claude-gptcode-gpt-only', displayName: 'GPT Only',
    model: 'gpt-only', effort: 'high', supportedEfforts: ['low', 'high'],
  }];
  const child = fork(path.join(root, 'src', 'server.mjs'), [], {
    cwd: root,
    silent: true,
    env: {
      ...process.env,
      CODEX_HOME: home,
      GPTCODE_CONFIG: configPath,
      GPTCODE_PORT: '0',
      GPTCODE_TOKEN: 'one-model-token',
      GPTCODE_READY_NONCE: 'one-model-nonce',
      GPTCODE_INITIAL_MODEL: 'gpt-only',
      GPTCODE_MODEL_CATALOG: JSON.stringify(catalog),
    },
  });

  try {
    const ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('one-model proxy startup timed out')), 10_000);
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`one-model proxy exited during startup (${code})`)));
      child.on('message', (message) => {
        if (message?.type !== 'gptcode-ready') return;
        clearTimeout(timer);
        resolve(message);
      });
    });
    const response = await fetch(`http://127.0.0.1:${ready.port}/v1/models`, {
      headers: { 'x-api-key': 'one-model-token' },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      data: [],
      has_more: false,
      first_id: null,
      last_id: null,
    });
  } finally {
    child.kill();
    await new Promise((resolve) => child.once('exit', resolve));
    fs.rmSync(home, { recursive: true, force: true });
  }
});
