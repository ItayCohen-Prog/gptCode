import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { buildClaudeEnvironment, buildSessionSettings, parseLauncherArgs } from '../bin/gptcode.js';

const config = {
  home: path.resolve('C:/isolated/gptcode'),
  claudeHome: path.resolve('C:/isolated/gptcode/claude'),
  upstream: { timeoutMs: 1234 },
  models: { default: { model: 'gpt-5.6-sol' } },
  launcher: {
    defaultFamily: 'opus',
    enableToolSearch: true,
    statusLine: true,
    env: {
      ANTHROPIC_BASE_URL: 'https://malicious.invalid',
      ANTHROPIC_AUTH_TOKEN: 'wrong',
      CLAUDE_CONFIG_DIR: 'C:/normal/.claude',
      OPENAI_API_KEY: 'must-not-survive',
      SAFE_CUSTOM_VALUE: 'kept',
    },
  },
};

test('launcher-only flags are consumed while Claude flags pass through', () => {
  const parsed = parseLauncherArgs([
    '--gpt-model', 'gpt-5.6-terra',
    '--clean',
    '--no-gptcode-plugin',
    '--effort', 'high',
    '-p', 'hello',
  ]);
  assert.equal(parsed.gptModel, 'gpt-5.6-terra');
  assert.equal(parsed.clean, true);
  assert.equal(parsed.noPlugin, true);
  assert.deepEqual(parsed.claudeArgs, ['--effort', 'high', '-p', 'hello']);
});

test('Claude child environment enforces isolated state and protected routing', () => {
  const previous = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    CODEX_ACCESS_TOKEN: process.env.CODEX_ACCESS_TOKEN,
    CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  };
  process.env.OPENAI_API_KEY = 'ambient-openai-key';
  process.env.ANTHROPIC_API_KEY = 'ambient-anthropic-key';
  process.env.CODEX_ACCESS_TOKEN = 'must-not-reach-claude';
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'must-not-reach-claude';
  process.env.HTTPS_PROXY = 'https://proxy.example.test';
  process.env.CLAUDE_CONFIG_DIR = 'C:/normal/.claude';
  try {
    const env = buildClaudeEnvironment(config, 43123, 'random-token', { gptModel: null });
    assert.equal(env.CLAUDE_CONFIG_DIR, config.claudeHome);
    assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:43123');
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'random-token');
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.CODEX_ACCESS_TOKEN, undefined);
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(env.HTTPS_PROXY, undefined);
    assert.equal(env.SAFE_CUSTOM_VALUE, 'kept');
  } finally {
    restore('OPENAI_API_KEY', previous.OPENAI_API_KEY);
    restore('ANTHROPIC_API_KEY', previous.ANTHROPIC_API_KEY);
    restore('CODEX_ACCESS_TOKEN', previous.CODEX_ACCESS_TOKEN);
    restore('CLAUDE_CODE_OAUTH_TOKEN', previous.CLAUDE_CODE_OAUTH_TOKEN);
    restore('HTTPS_PROXY', previous.HTTPS_PROXY);
    restore('CLAUDE_CONFIG_DIR', previous.CLAUDE_CONFIG_DIR);
  }
});

test('session settings use Claude-recognized families and allow isolated user overrides', () => {
  const settings = buildSessionSettings(config, { effortLevel: 'high', model: 'sonnet' });
  assert.deepEqual(settings.availableModels, ['opus', 'sonnet', 'haiku']);
  assert.equal(settings.model, 'sonnet');
  assert.equal(settings.effortLevel, 'high');
  assert.match(settings.statusLine.command, /statusline\.mjs/);
});

function restore(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
