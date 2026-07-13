import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildClaudeEnvironment,
  buildSessionSettings,
  isVersionAtLeast,
  normalizePersistedPickerAlias,
  parseLauncherArgs,
  rememberPickerAliases,
  resolveSelectedModel,
} from '../bin/gptcode.js';

const config = {
  home: path.resolve('C:/isolated/gptcode'),
  claudeHome: path.resolve('C:/isolated/gptcode/claude'),
  upstream: { timeoutMs: 1234 },
  models: {
    default: { model: 'gpt-5.6-sol' },
    picker: [
      { id: 'claude-gptcode-opus-4-7-sol', displayName: 'GPT-5.6 Sol via gptCode', model: 'gpt-5.6-sol', effort: 'high' },
      { id: 'claude-gptcode-sonnet-4-6-terra', displayName: 'GPT-5.6 Terra via gptCode', model: 'gpt-5.6-terra', effort: 'medium' },
    ],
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
    GPTCODE_MODEL: process.env.GPTCODE_MODEL,
    GPTCODE_EFFORT: process.env.GPTCODE_EFFORT,
  };
  process.env.OPENAI_API_KEY = 'ambient-openai-key';
  process.env.ANTHROPIC_API_KEY = 'ambient-anthropic-key';
  process.env.CODEX_ACCESS_TOKEN = 'must-not-reach-claude';
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'must-not-reach-claude';
  process.env.HTTPS_PROXY = 'https://proxy.example.test';
  process.env.CLAUDE_CONFIG_DIR = 'C:/normal/.claude';
  process.env.ANTHROPIC_SMALL_FAST_MODEL = 'ambient-claude-fast-model';
  process.env.GPTCODE_MODEL = 'ambient-forced-model';
  process.env.GPTCODE_EFFORT = 'medium';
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
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'gpt-5.6-sol@high');
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME, 'GPT-5.6 Sol via gptCode');
    assert.equal(env.ANTHROPIC_DEFAULT_FABLE_MODEL, 'gpt-5.6-terra');
    assert.equal(env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME, 'GPT-5.6 Terra via gptCode');
    assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'gpt-5.6-terra@medium');
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'gpt-5.6-terra@low');
    assert.match(env.ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES, /effort/);
    assert.match(env.ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES, /max_effort/);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.CODEX_ACCESS_TOKEN, undefined);
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(env.HTTPS_PROXY, undefined);
    assert.equal(env.ANTHROPIC_SMALL_FAST_MODEL, undefined);
    assert.equal(env.GPTCODE_MODEL, undefined);
    assert.equal(env.GPTCODE_EFFORT, undefined);
    assert.equal(env.SAFE_CUSTOM_VALUE, 'kept');
  } finally {
    restore('OPENAI_API_KEY', previous.OPENAI_API_KEY);
    restore('ANTHROPIC_API_KEY', previous.ANTHROPIC_API_KEY);
    restore('CODEX_ACCESS_TOKEN', previous.CODEX_ACCESS_TOKEN);
    restore('CLAUDE_CODE_OAUTH_TOKEN', previous.CLAUDE_CODE_OAUTH_TOKEN);
    restore('HTTPS_PROXY', previous.HTTPS_PROXY);
    restore('CLAUDE_CONFIG_DIR', previous.CLAUDE_CONFIG_DIR);
    restore('ANTHROPIC_SMALL_FAST_MODEL', previous.ANTHROPIC_SMALL_FAST_MODEL);
    restore('GPTCODE_MODEL', previous.GPTCODE_MODEL);
    restore('GPTCODE_EFFORT', previous.GPTCODE_EFFORT);
  }
});

test('session settings select the real GPT model and allow isolated user overrides', () => {
  const defaults = buildSessionSettings(config, null);
  assert.equal(defaults.model, 'gpt-5.6-sol');
  assert.deepEqual(defaults.availableModels, ['gpt-5.6-sol', 'gpt-5.6-terra', 'fable']);
  assert.equal(defaults.enforceAvailableModels, true);

  const settings = buildSessionSettings(config, {
    effortLevel: 'high',
    model: 'sonnet',
    availableModels: ['default'],
    enforceAvailableModels: false,
  });
  assert.deepEqual(settings.availableModels, ['gpt-5.6-terra', 'gpt-5.6-sol', 'fable']);
  assert.equal(settings.model, 'gpt-5.6-terra');
  assert.equal(settings.enforceAvailableModels, true);
  assert.equal(settings.effortLevel, 'high');
  assert.match(settings.statusLine.command, /statusline\.mjs/);
});

test('GPT model override also becomes the visible Claude session model', () => {
  const settings = buildSessionSettings(config, null, 'gpt-5.6-terra');
  const env = buildClaudeEnvironment(config, 43123, 'random-token', { gptModel: 'gpt-5.6-terra' });
  assert.equal(settings.model, 'gpt-5.6-terra');
  assert.deepEqual(settings.availableModels, ['gpt-5.6-terra', 'gpt-5.6-sol', 'fable']);
  assert.equal(env.ANTHROPIC_MODEL, 'gpt-5.6-terra');
  assert.equal(env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME, 'GPT-5.6 Terra via gptCode');
});

test('both native picker rows honor configured display names', () => {
  const custom = {
    ...config,
    models: {
      ...config.models,
      picker: [
        { ...config.models.picker[0], displayName: 'My Sol' },
        { ...config.models.picker[1], displayName: 'My Terra' },
      ],
    },
  };
  const env = buildClaudeEnvironment(custom, 43123, 'random-token', { gptModel: 'gpt-5.6-terra' });
  assert.equal(env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME, 'My Terra');
  assert.equal(env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME, 'My Sol');
});

test('native family selections normalize to their truthful GPT IDs', () => {
  assert.equal(resolveSelectedModel(config, { claudeModel: 'opus' }), 'gpt-5.6-sol');
  assert.equal(resolveSelectedModel(config, { claudeModel: 'sonnet' }), 'gpt-5.6-terra');
  assert.equal(resolveSelectedModel(config, { userSettings: { model: 'haiku' } }), 'gpt-5.6-terra');
  assert.equal(resolveSelectedModel(config, { claudeModel: 'gpt-custom' }), 'gpt-custom');
  assert.throws(() => resolveSelectedModel(config, { claudeModel: 'fable' }), /internal dynamic picker alias/);
});

test('isolated native /model default persists across gptCode launches', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gptcode-home-'));
  const claudeHome = path.join(home, 'claude');
  fs.mkdirSync(claudeHome);
  const isolated = { ...config, home, claudeHome };
  fs.writeFileSync(path.join(claudeHome, 'settings.json'), JSON.stringify({ model: 'gpt-5.6-sol' }));
  try {
    // A Sol session exposes Terra through Fable; Claude persists the alias.
    rememberPickerAliases(isolated, 'gpt-5.6-sol');
    fs.writeFileSync(path.join(claudeHome, 'settings.json'), JSON.stringify({ model: 'fable', theme: 'dark' }));
    const restored = resolveSelectedModel(isolated, {});
    assert.equal(restored, 'gpt-5.6-terra');
    normalizePersistedPickerAlias(isolated);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(claudeHome, 'settings.json'), 'utf8')), {
      model: 'gpt-5.6-terra',
      theme: 'dark',
    });
    // A one-session CLI override selects Sol without replacing saved Terra.
    assert.equal(resolveSelectedModel(isolated, { claudeModel: 'opus' }), 'gpt-5.6-sol');
    assert.equal(JSON.parse(fs.readFileSync(path.join(claudeHome, 'settings.json'), 'utf8')).model, 'gpt-5.6-terra');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Claude native-menu minimum version comparison is lexicographic', () => {
  assert.equal(isVersionAtLeast('2.1.203', '2.1.203'), true);
  assert.equal(isVersionAtLeast('2.1.207', '2.1.203'), true);
  assert.equal(isVersionAtLeast('2.0.999', '2.1.203'), false);
  assert.equal(isVersionAtLeast('1.99.999', '2.1.203'), false);
  assert.equal(isVersionAtLeast('3.0.0', '2.1.203'), true);
});

function restore(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
