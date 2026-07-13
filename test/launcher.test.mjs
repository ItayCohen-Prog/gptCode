import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { buildClaudeEnvironment, buildSessionSettings, parseLauncherArgs, resolveSelectedModel } from '../bin/gptcode.js';

const config = {
  home: path.resolve('C:/isolated/gptcode'),
  claudeHome: path.resolve('C:/isolated/gptcode/claude'),
  upstream: { timeoutMs: 1234 },
  models: {
    default: { model: 'gpt-5.6-sol' },
    families: {
      opus: { model: 'gpt-5.6-sol', effort: 'high' },
      sonnet: { model: 'gpt-5.6-terra', effort: 'medium' },
      haiku: { model: 'gpt-5.6-terra', effort: 'low' },
    },
  },
  subagent: { model: 'gpt-5.6-sol', effort: 'medium' },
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
    '--model', 'sonnet',
    '--effort', 'high',
    '-p', 'hello',
  ]);
  assert.equal(parsed.gptModel, 'gpt-5.6-terra');
  assert.equal(parsed.clean, true);
  assert.equal(parsed.noPlugin, true);
  assert.equal(parsed.claudeModel, 'sonnet');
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
    ANTHROPIC_SMALL_FAST_MODEL: process.env.ANTHROPIC_SMALL_FAST_MODEL,
  };
  process.env.OPENAI_API_KEY = 'ambient-openai-key';
  process.env.ANTHROPIC_API_KEY = 'ambient-anthropic-key';
  process.env.CODEX_ACCESS_TOKEN = 'must-not-reach-claude';
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'must-not-reach-claude';
  process.env.HTTPS_PROXY = 'https://proxy.example.test';
  process.env.CLAUDE_CONFIG_DIR = 'C:/normal/.claude';
  process.env.ANTHROPIC_SMALL_FAST_MODEL = 'ambient-claude-fast-model';
  try {
    const env = buildClaudeEnvironment(config, 43123, 'random-token', { gptModel: null });
    assert.equal(env.CLAUDE_CONFIG_DIR, config.claudeHome);
    assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:43123');
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'random-token');
    assert.equal(env.ANTHROPIC_MODEL, 'gpt-5.6-sol');
    assert.equal(env.ANTHROPIC_CUSTOM_MODEL_OPTION, 'gpt-5.6-sol');
    assert.equal(env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME, 'GPT-5.6 Sol via gptCode');
    assert.match(env.ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES, /thinking/);
    assert.equal(env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY, undefined);
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'gpt-5.6-sol');
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME, 'GPT-5.6 Sol via gptCode');
    assert.match(env.ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES, /effort/);
    assert.match(env.ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES, /max_effort/);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.CODEX_ACCESS_TOKEN, undefined);
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(env.HTTPS_PROXY, undefined);
    assert.equal(env.ANTHROPIC_SMALL_FAST_MODEL, undefined);
    assert.equal(env.SAFE_CUSTOM_VALUE, 'kept');
  } finally {
    restore('OPENAI_API_KEY', previous.OPENAI_API_KEY);
    restore('ANTHROPIC_API_KEY', previous.ANTHROPIC_API_KEY);
    restore('CODEX_ACCESS_TOKEN', previous.CODEX_ACCESS_TOKEN);
    restore('CLAUDE_CODE_OAUTH_TOKEN', previous.CLAUDE_CODE_OAUTH_TOKEN);
    restore('HTTPS_PROXY', previous.HTTPS_PROXY);
    restore('CLAUDE_CONFIG_DIR', previous.CLAUDE_CONFIG_DIR);
    restore('ANTHROPIC_SMALL_FAST_MODEL', previous.ANTHROPIC_SMALL_FAST_MODEL);
  }
});

test('session settings select the real GPT model and allow isolated user overrides', () => {
  const defaults = buildSessionSettings(config, null);
  assert.equal(defaults.model, 'gpt-5.6-sol');
  assert.deepEqual(defaults.availableModels, ['gpt-5.6-sol', 'gpt-5.6-terra', 'opus', 'sonnet', 'haiku']);
  assert.equal(defaults.enforceAvailableModels, true);

  const settings = buildSessionSettings(config, {
    effortLevel: 'high',
    model: 'sonnet',
    availableModels: ['default'],
    enforceAvailableModels: false,
  });
  assert.deepEqual(settings.availableModels, ['gpt-5.6-terra', 'gpt-5.6-sol', 'opus', 'sonnet', 'haiku']);
  assert.equal(settings.model, 'gpt-5.6-terra');
  assert.equal(settings.enforceAvailableModels, true);
  assert.equal(settings.effortLevel, 'high');
  assert.match(settings.statusLine.command, /statusline\.mjs/);
});

test('GPT model override also becomes the visible Claude session model', () => {
  const settings = buildSessionSettings(config, null, 'gpt-5.6-terra');
  const env = buildClaudeEnvironment(config, 43123, 'random-token', { gptModel: 'gpt-5.6-terra' });
  assert.equal(settings.model, 'gpt-5.6-terra');
  assert.deepEqual(settings.availableModels.slice(0, 2), ['gpt-5.6-terra', 'gpt-5.6-sol']);
  assert.equal(env.ANTHROPIC_MODEL, 'gpt-5.6-terra');
  assert.equal(env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME, 'GPT-5.6 Terra via gptCode');
});

test('native family selections normalize to their truthful GPT IDs', () => {
  assert.equal(resolveSelectedModel(config, { claudeModel: 'opus' }), 'gpt-5.6-sol');
  assert.equal(resolveSelectedModel(config, { claudeModel: 'sonnet' }), 'gpt-5.6-terra');
  assert.equal(resolveSelectedModel(config, { userSettings: { model: 'haiku' } }), 'gpt-5.6-terra');
  assert.equal(resolveSelectedModel(config, { claudeModel: 'gpt-custom' }), 'gpt-custom');
});

function restore(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
