import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildClaudeEnvironment,
  buildSessionSettings,
  familyEffort,
  isServeRequest,
  isVersionAtLeast,
  normalizePersistedPickerAlias,
  parseLauncherArgs,
  rememberPickerAliases,
  resolveSelectedModel,
  scavengeRuntimeSettings,
  scrubLauncherProviderEnvironment,
  sessionModelForResume,
  shouldPreserveResumedModel,
} from '../bin/gptcode.js';

const config = {
  home: path.resolve('C:/isolated/gptcode'),
  claudeHome: path.resolve('C:/isolated/gptcode/claude'),
  upstream: { timeoutMs: 1234 },
  models: {
    discovery: true,
    default: { model: 'gpt-5.6-sol' },
    picker: [
      { id: 'claude-gptcode-gpt-5.6-sol', displayName: 'GPT-5.6 Sol via gptCode', model: 'gpt-5.6-sol', effort: 'high', contextWindow: 272000 },
      { id: 'claude-gptcode-gpt-5.6-terra', displayName: 'GPT-5.6 Terra via gptCode', model: 'gpt-5.6-terra', effort: 'medium', contextWindow: 272000 },
      { id: 'claude-gptcode-gpt-5.6-luna', displayName: 'GPT-5.6 Luna via gptCode', model: 'gpt-5.6-luna', effort: 'medium', contextWindow: 128000 },
    ],
    families: {
      opus: { model: 'gpt-5.6-sol', effort: 'high' },
      sonnet: { model: 'gpt-5.6-terra', effort: 'medium' },
      haiku: { model: 'gpt-5.6-luna', effort: 'low' },
    },
  },
  subagent: { model: 'gpt-5.6-sol', effort: 'medium', force: false },
  launcher: {
    defaultFamily: 'opus',
    enableToolSearch: true,
    statusLine: true,
    env: {
      ANTHROPIC_BASE_URL: 'https://malicious.invalid',
      ANTHROPIC_AUTH_TOKEN: 'wrong',
      CLAUDE_CONFIG_DIR: 'C:/normal/.claude',
      OPENAI_API_KEY: 'must-not-survive',
      GPTCODE_ACTIVE: 'config-value-must-not-win',
      SAFE_CUSTOM_VALUE: 'kept',
    },
  },
};

test('launcher drops ambient API-billing credentials but preserves Codex OAuth', () => {
  const env = {
    OPENAI_API_KEY: 'must-not-survive',
    OPENAI_BASE_URL: 'https://api.openai.invalid',
    ANTHROPIC_API_KEY: 'must-not-survive',
    ANTHROPIC_AUTH_TOKEN: 'must-not-survive',
    ANTHROPIC_BASE_URL: 'https://api.anthropic.invalid',
    CLAUDE_CODE_OAUTH_TOKEN: 'must-not-survive',
    CODEX_ACCESS_TOKEN: 'codex-oauth-token',
    CODEX_HOME: 'C:/isolated/codex',
    SAFE_CUSTOM_VALUE: 'kept',
  };

  assert.equal(scrubLauncherProviderEnvironment(env), env);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.OPENAI_BASE_URL, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(env.CODEX_ACCESS_TOKEN, 'codex-oauth-token');
  assert.equal(env.CODEX_HOME, 'C:/isolated/codex');
  assert.equal(env.SAFE_CUSTOM_VALUE, 'kept');
});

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
  assert.equal(parsed.claudeModel, null);
  assert.equal(parsed.hasEffort, true);
  assert.deepEqual(parsed.claudeArgs, ['--effort', 'high', '-p', 'hello']);
});

test('conflicting model selectors fail and -- stops gptCode option parsing', () => {
  assert.throws(
    () => parseLauncherArgs(['--model', 'sonnet', '--gpt-model', 'gpt-5.6-sol']),
    /mutually exclusive/,
  );
  const literal = parseLauncherArgs(['--', '--model', 'sonnet', '--clean']);
  assert.deepEqual(literal.claudeArgs, ['--', '--model', 'sonnet', '--clean']);
  assert.equal(literal.claudeModel, null);
  assert.equal(literal.clean, false);
  assert.equal(isServeRequest(['--', '--serve']), false);
  assert.equal(isServeRequest(['--serve']), true);
  assert.equal(isServeRequest(['serve', '--port=0']), true);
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
    CLAUDE_CODE_SUBAGENT_MODEL: process.env.CLAUDE_CODE_SUBAGENT_MODEL,
    CLAUDE_CODE_EFFORT_LEVEL: process.env.CLAUDE_CODE_EFFORT_LEVEL,
    CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING: process.env.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING,
    MAX_THINKING_TOKENS: process.env.MAX_THINKING_TOKENS,
    CLAUDE_CODE_DISABLE_AGENT_VIEW: process.env.CLAUDE_CODE_DISABLE_AGENT_VIEW,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC,
    DISABLE_AUTOUPDATER: process.env.DISABLE_AUTOUPDATER,
    GPTCODE_ACTIVE: process.env.GPTCODE_ACTIVE,
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW,
    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE,
    DISABLE_AUTO_COMPACT: process.env.DISABLE_AUTO_COMPACT,
    DISABLE_COMPACT: process.env.DISABLE_COMPACT,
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
  process.env.CLAUDE_CODE_SUBAGENT_MODEL = 'ambient-worker';
  process.env.CLAUDE_CODE_EFFORT_LEVEL = 'max';
  process.env.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING = '1';
  process.env.MAX_THINKING_TOKENS = '0';
  process.env.CLAUDE_CODE_DISABLE_AGENT_VIEW = '0';
  process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  process.env.DISABLE_AUTOUPDATER = '0';
  process.env.GPTCODE_ACTIVE = 'ambient-value-must-not-win';
  process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '999999';
  process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = '99';
  process.env.DISABLE_AUTO_COMPACT = '1';
  process.env.DISABLE_COMPACT = '1';
  try {
    const env = buildClaudeEnvironment(config, 43123, 'random-token', { gptModel: null });
    assert.equal(env.CLAUDE_CONFIG_DIR, config.claudeHome);
    assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:43123');
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'random-token');
    assert.equal(env.ANTHROPIC_MODEL, undefined);
    assert.equal(env.ANTHROPIC_CUSTOM_MODEL_OPTION, 'gpt-5.6-sol');
    assert.equal(env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME, 'GPT-5.6 Sol via gptCode');
    assert.equal(env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY, '1');
    assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '270000');
    assert.equal(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, undefined);
    assert.equal(env.DISABLE_AUTO_COMPACT, undefined);
    assert.equal(env.DISABLE_COMPACT, undefined);
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'gpt-5.6-sol@high');
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME, 'GPT-5.6 Sol via gptCode');
    assert.equal(env.ANTHROPIC_DEFAULT_FABLE_MODEL, undefined);
    assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'gpt-5.6-terra@medium');
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'gpt-5.6-luna@low');
    assert.equal(JSON.parse(env.GPTCODE_MODEL_ALIASES)['claude-gptcode-gpt-5.6-luna'], 'gpt-5.6-luna');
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
    assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, undefined);
    assert.equal(env.CLAUDE_CODE_EFFORT_LEVEL, undefined);
    assert.equal(env.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING, undefined);
    assert.equal(env.MAX_THINKING_TOKENS, undefined);
    assert.equal(env.CLAUDE_CODE_DISABLE_AGENT_VIEW, '1');
    assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, undefined);
    assert.equal(env.DISABLE_AUTOUPDATER, '1');
    assert.equal(env.GPTCODE_ACTIVE, '1');
    assert.equal(env.SAFE_CUSTOM_VALUE, 'kept');
  } finally {
    restore('OPENAI_API_KEY', previous.OPENAI_API_KEY);
    restore('ANTHROPIC_API_KEY', previous.ANTHROPIC_API_KEY);
    restore('CODEX_ACCESS_TOKEN', previous.CODEX_ACCESS_TOKEN);
    restore('CLAUDE_CODE_OAUTH_TOKEN', previous.CLAUDE_CODE_OAUTH_TOKEN);
    restore('HTTPS_PROXY', previous.HTTPS_PROXY);
    restore('CLAUDE_CONFIG_DIR', previous.CLAUDE_CONFIG_DIR);
    restore('GPTCODE_ACTIVE', previous.GPTCODE_ACTIVE);
    restore('ANTHROPIC_SMALL_FAST_MODEL', previous.ANTHROPIC_SMALL_FAST_MODEL);
    restore('GPTCODE_MODEL', previous.GPTCODE_MODEL);
    restore('GPTCODE_EFFORT', previous.GPTCODE_EFFORT);
    restore('CLAUDE_CODE_SUBAGENT_MODEL', previous.CLAUDE_CODE_SUBAGENT_MODEL);
    restore('CLAUDE_CODE_EFFORT_LEVEL', previous.CLAUDE_CODE_EFFORT_LEVEL);
    restore('CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING', previous.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING);
    restore('MAX_THINKING_TOKENS', previous.MAX_THINKING_TOKENS);
    restore('CLAUDE_CODE_DISABLE_AGENT_VIEW', previous.CLAUDE_CODE_DISABLE_AGENT_VIEW);
    restore('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', previous.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC);
    restore('DISABLE_AUTOUPDATER', previous.DISABLE_AUTOUPDATER);
    restore('CLAUDE_CODE_AUTO_COMPACT_WINDOW', previous.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
    restore('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', previous.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE);
    restore('DISABLE_AUTO_COMPACT', previous.DISABLE_AUTO_COMPACT);
    restore('DISABLE_COMPACT', previous.DISABLE_COMPACT);
  }
});

test('explicit fixed subagent policy exports a truthful native worker model', () => {
  const fixed = { ...config, subagent: { model: 'gpt-5.6-sol', effort: 'medium', force: true } };
  const env = buildClaudeEnvironment(fixed, 43123, 'random-token', {});
  assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, 'gpt-5.6-sol');
});

test('family model flags imply their configured effort unless --effort was explicit', () => {
  assert.equal(familyEffort(config, parseLauncherArgs(['--model', 'opus'])), 'high');
  assert.equal(familyEffort(config, parseLauncherArgs(['--model', 'sonnet'])), 'medium');
  assert.equal(familyEffort(config, parseLauncherArgs(['--model', 'haiku'])), 'low');
  assert.equal(parseLauncherArgs(['--model', 'haiku', '--effort', 'xhigh']).hasEffort, true);
  const direct = parseLauncherArgs(['--gpt-model', 'gpt-5.6-terra@low']);
  assert.equal(resolveSelectedModel(config, direct), 'gpt-5.6-terra');
  assert.equal(familyEffort(config, direct), 'low');
});

test('session settings select the real GPT model and allow isolated user overrides', () => {
  const defaults = buildSessionSettings(config, null);
  assert.equal(defaults.model, 'gpt-5.6-sol');
  assert.deepEqual(defaults.availableModels, [
    'gpt-5.6-sol',
    'claude-gptcode-gpt-5.6-terra',
    'claude-gptcode-gpt-5.6-luna',
  ]);
  assert.equal(defaults.enforceAvailableModels, true);
  assert.equal(defaults.skillOverrides['claude-api'], 'user-invocable-only');

  const settings = buildSessionSettings(config, {
    effortLevel: 'high',
    model: 'sonnet',
    availableModels: ['default'],
    enforceAvailableModels: false,
  });
  assert.deepEqual(settings.availableModels, [
    'gpt-5.6-terra',
    'claude-gptcode-gpt-5.6-sol',
    'claude-gptcode-gpt-5.6-luna',
  ]);
  assert.equal(settings.model, 'gpt-5.6-terra');
  assert.equal(settings.enforceAvailableModels, true);
  assert.equal(settings.effortLevel, 'high');
  assert.match(settings.statusLine.command, /statusline\.mjs/);
  assert.equal(settings.skillOverrides['claude-api'], 'user-invocable-only');
});

test('resume and continue launches do not replace the model stored in the session', () => {
  for (const args of [['--resume', 'id'], ['--resume=id'], ['-r', 'id'], ['--continue'], ['-c']]) {
    const parsed = parseLauncherArgs(args);
    assert.equal(shouldPreserveResumedModel(parsed), true);
    const settings = buildSessionSettings(config, null, 'gpt-5.6-terra', true);
    assert.equal(settings.model, undefined);
    assert.deepEqual(settings.availableModels, [
      'gpt-5.6-terra',
      'claude-gptcode-gpt-5.6-sol',
      'claude-gptcode-gpt-5.6-luna',
    ]);
  }
  assert.equal(shouldPreserveResumedModel(parseLauncherArgs(['--resume', 'id', '--model', 'opus'])), false);
});

test('resume routing recovers the last backend model from the isolated session transcript', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gptcode-resume-'));
  const claudeHome = path.join(home, 'claude');
  const cwd = path.join(home, 'repo');
  const key = path.resolve(cwd).replace(/:/g, '-').replace(/[\\/]/g, '-');
  const projectDir = path.join(claudeHome, 'projects', key);
  const sessionId = '11111111-2222-4333-8444-555555555555';
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, `${sessionId}.jsonl`), [
    JSON.stringify({ message: { role: 'assistant', model: 'claude-opus-4-7' } }),
    JSON.stringify({ message: { role: 'assistant', model: 'gpt-5.6-sol' } }),
    JSON.stringify({ type: 'last-prompt' }),
  ].join('\n'));
  try {
    const isolated = { ...config, claudeHome };
    assert.equal(sessionModelForResume(isolated, parseLauncherArgs(['--resume', sessionId]), cwd), 'gpt-5.6-sol');
    assert.equal(sessionModelForResume(isolated, parseLauncherArgs(['--continue']), cwd), 'gpt-5.6-sol');
    assert.equal(sessionModelForResume(isolated, parseLauncherArgs(['--resume', sessionId, '--model', 'sonnet']), cwd), null);
    const env = buildClaudeEnvironment(isolated, 43123, 'random-token', {
      ...parseLauncherArgs(['--resume', sessionId]),
      resumedModel: 'gpt-5.6-sol',
      resolvedModel: 'gpt-5.6-sol',
    });
    assert.equal(env.ANTHROPIC_MODEL, 'gpt-5.6-sol');
    assert.equal(env.ANTHROPIC_CUSTOM_MODEL_OPTION, 'gpt-5.6-sol');

    const legacyId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    fs.writeFileSync(path.join(projectDir, `${legacyId}.jsonl`),
      `${JSON.stringify({ message: { role: 'assistant', model: 'claude-opus-4-7' } })}\n`);
    assert.equal(sessionModelForResume(isolated, parseLauncherArgs(['--resume', legacyId]), cwd), 'gpt-5.6-sol');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('resume routing skips malformed records, chooses the latest model, and preserves stale GPT compatibility IDs', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gptcode-resume-edge-'));
  const claudeHome = path.join(home, 'claude');
  const cwd = path.join(home, 'repo');
  const key = path.resolve(cwd).replace(/:/g, '-').replace(/[\\/]/g, '-');
  const projectDir = path.join(claudeHome, 'projects', key);
  const sessionId = '22222222-3333-4444-8555-666666666666';
  const staleId = '33333333-4444-4555-8666-777777777777';
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, `${sessionId}.jsonl`), [
    JSON.stringify({ message: { role: 'assistant', model: 'gpt-5.6-sol' } }),
    '{"partially-written":',
    JSON.stringify({ message: { role: 'assistant', model: 'gpt-5.6-terra' } }),
    '{"truncated":',
  ].join('\n'));
  fs.writeFileSync(path.join(projectDir, `${staleId}.jsonl`),
    `${JSON.stringify({ message: { role: 'assistant', model: 'claude-gptcode-gpt-5.5' } })}\n`);

  try {
    const isolated = { ...config, claudeHome };
    assert.equal(
      sessionModelForResume(isolated, parseLauncherArgs(['--resume', sessionId]), cwd),
      'gpt-5.6-terra',
    );
    assert.equal(
      sessionModelForResume(isolated, parseLauncherArgs(['--resume', staleId]), cwd),
      'gpt-5.5',
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('GPT model override also becomes the visible Claude session model', () => {
  const settings = buildSessionSettings(config, null, 'gpt-5.6-terra');
  const env = buildClaudeEnvironment(config, 43123, 'random-token', { gptModel: 'gpt-5.6-terra' });
  assert.equal(settings.model, 'gpt-5.6-terra');
  assert.deepEqual(settings.availableModels, [
    'gpt-5.6-terra',
    'claude-gptcode-gpt-5.6-sol',
    'claude-gptcode-gpt-5.6-luna',
  ]);
  assert.equal(env.ANTHROPIC_MODEL, undefined);
  assert.equal(env.ANTHROPIC_CUSTOM_MODEL_OPTION, 'gpt-5.6-terra');
  assert.equal(env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME, 'GPT-5.6 Terra via gptCode');
});

test('native catalog entries honor configured display names', () => {
  const custom = {
    ...config,
    models: {
      ...config.models,
      discovery: false,
      picker: [
        { ...config.models.picker[0], displayName: 'My Sol' },
        { ...config.models.picker[1], displayName: 'My Terra' },
        { ...config.models.picker[2], displayName: 'My Luna' },
      ],
    },
  };
  const env = buildClaudeEnvironment(custom, 43123, 'random-token', { gptModel: 'gpt-5.6-terra' });
  assert.equal(env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME, 'My Terra');
  assert.equal(env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME, undefined);
});

test('native family selections normalize to their truthful GPT IDs', () => {
  assert.equal(resolveSelectedModel(config, { claudeModel: 'opus' }), 'gpt-5.6-sol');
  assert.equal(resolveSelectedModel(config, { claudeModel: 'sonnet' }), 'gpt-5.6-terra');
  assert.equal(resolveSelectedModel(config, { userSettings: { model: 'haiku' } }), 'gpt-5.6-luna');
  assert.throws(
    () => resolveSelectedModel(config, { claudeModel: 'gpt-custom' }),
    /not available in the current Codex OAuth model catalog/,
  );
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

test('an unavailable persisted model fails clearly instead of silently choosing the first catalog entry', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gptcode-home-'));
  const claudeHome = path.join(home, 'claude');
  fs.mkdirSync(claudeHome);
  const isolated = { ...config, home, claudeHome };
  fs.writeFileSync(
    path.join(claudeHome, 'settings.json'),
    JSON.stringify({ model: 'claude-gptcode-gpt-removed' }),
  );
  try {
    assert.throws(
      () => resolveSelectedModel(isolated, {}),
      /Saved GPT model "claude-gptcode-gpt-removed" is not available in the current Codex OAuth model catalog/,
    );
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

test('stale temporary settings are scavenged without touching fresh files', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gptcode-runtime-'));
  const runtime = path.join(home, 'runtime');
  fs.mkdirSync(runtime);
  const stale = path.join(runtime, 'settings-123-deadbeef.json');
  const fresh = path.join(runtime, 'settings-456-cafebabe.json');
  fs.writeFileSync(stale, '{}');
  fs.writeFileSync(fresh, '{}');
  const now = Date.now();
  fs.utimesSync(stale, new Date(now - 25 * 60 * 60 * 1000), new Date(now - 25 * 60 * 60 * 1000));
  try {
    scavengeRuntimeSettings({ home }, now);
    assert.equal(fs.existsSync(stale), false);
    assert.equal(fs.existsSync(fresh), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function restore(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
