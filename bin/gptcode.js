#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, defaultConfigPath } from '../src/config.mjs';
import { readCodexAccess, resolveUpstream } from '../src/auth.mjs';
import { reconcileConfigWithCatalog, resolveModelCatalog } from '../src/models.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const AUTO_COMPACT_WINDOW = 270_000;
const rawArgs = process.argv.slice(2);

async function main() {
  scrubLauncherProviderEnvironment();
  if (rawArgs.length === 1 && ['--help', '-h', 'help'].includes(rawArgs[0])) return printHelp();
  if (rawArgs.length === 1 && ['--version', '-v', 'version'].includes(rawArgs[0])) return console.log(PACKAGE.version);

  const command = rawArgs[0];
  const management = blockedManagementCommand(rawArgs);
  if (management) {
    throw new Error(`"${management}" manages the shared Claude Code installation and is blocked inside gptCode; run "claude ${management}" explicitly outside gptCode`);
  }
  if (blockedAgentView(rawArgs)) {
    throw new Error('interactive Agent View dispatches detached workers and is not safe with gptCode\'s session-local proxy; foreground Agent and Workflow tools remain available');
  }
  if (command === 'doctor') return doctor();
  if (command === 'config') return configCommand(rawArgs.slice(1));
  if (command === 'auth') return authCommand(rawArgs.slice(1));
  if (isServeRequest(rawArgs)) return serve();
  return launchClaude();
}

function scrubLauncherProviderEnvironment(env = process.env) {
  // gptCode authenticates only with Codex OAuth. Drop ambient API-billing
  // credentials from the launcher itself before it resolves auth or spawns
  // either the local proxy or Claude, so no process in the routed tree can
  // accidentally observe or adopt them.
  for (const name of [
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_OAUTH_TOKEN',
  ]) {
    delete env[name];
  }
  return env;
}

function blockedAgentView(args) {
  const active = argsBeforeDelimiter(args);
  const index = active.indexOf('agents');
  if (index === -1 || ['-p', '--print'].includes(active[index - 1])) return false;
  return !active.includes('--help') && !active.includes('-h') && !active.includes('--json');
}

function blockedManagementCommand(args) {
  const active = argsBeforeDelimiter(args);
  return active.find((arg, index) =>
    ['update', 'upgrade', 'install'].includes(arg) && !['-p', '--print'].includes(active[index - 1])) || null;
}

function argsBeforeDelimiter(args) {
  const end = args.indexOf('--');
  return end === -1 ? args : args.slice(0, end);
}

function isServeRequest(args) {
  const active = argsBeforeDelimiter(args);
  return active[0] === 'serve' || active.includes('--serve');
}

function printHelp() {
  console.log(`gptCode ${PACKAGE.version} — Claude Code interface, GPT model, Codex OAuth

Usage:
  gptcode [claude options]          Start an isolated interactive session
  gptcode -p "prompt"              Run Claude Code print mode with GPT
  gptcode --model FAMILY           Select opus/sonnet/haiku as a GPT mapping
  gptcode --gpt-model MODEL        Select the starting GPT model directly
  gptcode --clean                  Ignore project/local Claude settings
  gptcode doctor                   Verify prerequisites, OAuth, and isolation
  gptcode auth status              Show safe Codex OAuth status
  gptcode config path              Print the per-user configuration path
  gptcode config init              Create a starter per-user configuration
  gptcode serve [--port PORT]      Run only the local translation proxy

Interactive controls:
  /model                           Choose every GPT model available to Codex OAuth
  /effort                          Choose auto/low/medium/high/xhigh/max/Ultracode
  /status                          Show native session, GPT model, and connection status

Claude Code arguments pass through except gptCode's own flags, --model, and --settings,
which is safely merged into a temporary isolated settings file. gptCode never
uses an OpenAI API key and stores Claude state under GPTCODE_HOME (default
~/.gptcode). GPTCODE_CONFIG selects another config file; GPTCODE_CODEX_HOME
selects a separate Codex OAuth profile. Foreground Agent and Workflow tools
inherit the selected GPT model/effort. Detached --bg/--background/--tmux modes
are rejected because their workers cannot safely outlive the local proxy.`);
}

async function launchClaude() {
  const config = loadConfig();
  const parsed = parseLauncherArgs(rawArgs);
  if (parsed.detached) {
    throw new Error(`${parsed.detached} is not safe with gptCode's session-local proxy; run agents and workflows in the foreground`);
  }
  const claudeCheck = checkClaudeVersion();
  if (!claudeCheck.ok) throw new Error(claudeCheck.detail);
  const auth = resolveUpstream(config);
  const validation = await auth.validate();
  const modelCatalog = resolveModelCatalog(config, validation.models);
  reconcileConfigWithCatalog(config, modelCatalog);
  normalizePersistedPickerAlias(config);
  const resumedModel = sessionModelForResume(config, parsed, process.cwd(), modelCatalog);
  if (resumedModel && !modelCatalog.some((entry) => entry.model === resumedModel)) {
    throw new Error(`Saved session model "${resumedModel}" is no longer available in the current Codex OAuth model catalog`);
  }
  const selectedModel = resumedModel || resolveSelectedModel(config, parsed, modelCatalog);
  parsed.resumedModel = resumedModel;
  parsed.resolvedModel = selectedModel;

  ensurePrivateDirectory(config.home);
  ensurePrivateDirectory(config.claudeHome);
  scavengeRuntimeSettings(config);

  const token = crypto.randomBytes(32).toString('base64url');
  const nonce = crypto.randomBytes(18).toString('base64url');
  const proxy = await startProxy({
    token,
    nonce,
    port: 0,
    config,
    initialModel: selectedModel,
    modelCatalog,
    clientIdentity: validation.clientIdentity,
  });
  let settingsFile;
  let claude;
  let shuttingDown = false;

  const cleanup = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    claude?.kill();
    proxy.child.kill();
    if (settingsFile) fs.rmSync(settingsFile, { force: true });
  };
  const onSignal = (signal) => {
    cleanup();
    process.exitCode = signal === 'SIGINT' ? 130 : 143;
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const sessionSettings = buildSessionSettings(
      config,
      parsed.userSettings,
      selectedModel,
      shouldPreserveResumedModel(parsed),
      modelCatalog,
    );
    settingsFile = writeSessionSettings(config, sessionSettings);
    const env = buildClaudeEnvironment(config, proxy.port, token, parsed, modelCatalog);
    const args = ['--settings', settingsFile];
    if (parsed.clean) args.push('--setting-sources', 'user', '--strict-mcp-config');
    const impliedEffort = familyEffort(config, parsed);
    if (impliedEffort && !parsed.hasEffort) args.push('--effort', impliedEffort);
    args.push(...parsed.claudeArgs);

    claude = spawnClaude(args, env);
    const result = await waitForClaude(claude, proxy.child);
    process.exitCode = result.code;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    cleanup();
  }
}

function parseLauncherArgs(args) {
  const claudeArgs = [];
  let gptModel = null;
  let claudeModel = null;
  let clean = false;
  let userSettings = null;
  let hasEffort = false;
  let detached = null;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') {
      claudeArgs.push(...args.slice(index));
      break;
    } else if (arg === '--gpt-model') {
      gptModel = requiredValue(args, ++index, '--gpt-model');
    } else if (arg.startsWith('--gpt-model=')) {
      gptModel = requiredInlineValue(arg, '--gpt-model');
    } else if (arg === '--model') {
      claudeModel = requiredValue(args, ++index, '--model');
    } else if (arg.startsWith('--model=')) {
      claudeModel = requiredInlineValue(arg, '--model');
    } else if (arg === '--clean') {
      clean = true;
    } else if (arg === '--no-gptcode-plugin') {
      // Backward-compatible no-op since 1.0.4. The bundled status skill was
      // removed once native /status became the canonical zero-token view.
    } else if (arg === '--settings') {
      userSettings = readSettings(requiredValue(args, ++index, '--settings'));
    } else if (arg.startsWith('--settings=')) {
      userSettings = readSettings(requiredInlineValue(arg, '--settings'));
    } else {
      if (arg === '--effort' || arg.startsWith('--effort=')) hasEffort = true;
      if (arg === '--bg' || arg === '--background' || arg === '--tmux' || arg.startsWith('--tmux=')) detached = arg;
      claudeArgs.push(arg);
    }
  }
  if (gptModel && claudeModel) {
    throw new Error('--gpt-model and --model are mutually exclusive; choose one model selector');
  }
  return { claudeArgs, gptModel, claudeModel, clean, userSettings, hasEffort, detached };
}

function familyEffort(config, parsed) {
  const explicit = parsed.gptModel || parsed.claudeModel;
  const suffix = typeof explicit === 'string' && explicit.match(/@(?:none|low|medium|high|xhigh|max)$/)?.[0].slice(1);
  return suffix || (parsed.claudeModel && config.models.families[parsed.claudeModel]?.effort) || null;
}

function shouldPreserveResumedModel(parsed) {
  if (parsed.gptModel || parsed.claudeModel) return false;
  return parsed.claudeArgs.some((arg) =>
    arg === '--resume' || arg === '-r' || arg.startsWith('--resume=') || arg === '--continue' || arg === '-c');
}

function sessionModelForResume(config, parsed, cwd = process.cwd(), modelCatalog = config.models.picker) {
  if (parsed.gptModel || parsed.claudeModel) return null;
  let sessionId = null;
  for (let index = 0; index < parsed.claudeArgs.length; index++) {
    const arg = parsed.claudeArgs[index];
    if (arg === '--resume' || arg === '-r') sessionId = parsed.claudeArgs[index + 1] || null;
    else if (arg.startsWith('--resume=')) sessionId = arg.slice('--resume='.length);
  }
  const projectKey = path.resolve(cwd).replace(/:/g, '-').replace(/[\\/]/g, '-');
  const projectDir = path.join(config.claudeHome, 'projects', projectKey);
  let file = sessionId ? path.join(projectDir, `${sessionId}.jsonl`) : null;
  if (!file && parsed.claudeArgs.some((arg) => arg === '--continue' || arg === '-c')) {
    try {
      file = fs.readdirSync(projectDir)
        .filter((name) => name.endsWith('.jsonl'))
        .map((name) => path.join(projectDir, name))
        .sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs)[0] || null;
    } catch {
      return null;
    }
  }
  if (!file) return null;
  try {
    const lines = fs.readFileSync(file, 'utf8').trimEnd().split(/\r?\n/).reverse();
    for (const line of lines) {
      let model;
      try {
        model = JSON.parse(line)?.message?.model;
      } catch {
        continue;
      }
      if (typeof model !== 'string') continue;
      if (model.startsWith('gpt-') || /^o\d/.test(model)) {
        return model.replace(/@(?:none|low|medium|high|xhigh|max)$/, '');
      }
      const picker = modelCatalog?.find((entry) =>
        entry.id === model || entry.model === model || entry.aliases?.includes(model));
      if (picker) return picker.model;
      if (model.startsWith('claude-gpt-')) {
        return model.slice('claude-'.length);
      }
      if (model.startsWith('claude-gptcode-gpt-')) {
        return model.slice('claude-gptcode-'.length);
      }
      for (const [family, target] of Object.entries(config.models.families || {})) {
        if (model === family || model.includes(`-${family}-`)) return target.model;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function requiredValue(args, index, flag) {
  const value = args[index];
  if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
  return value;
}

function requiredInlineValue(arg, flag) {
  const value = arg.slice(flag.length + 1);
  if (!value) throw new Error(`${flag} requires a value`);
  return value;
}

function readSettings(value) {
  try {
    if (value.trim().startsWith('{')) return JSON.parse(value);
    return JSON.parse(fs.readFileSync(path.resolve(value), 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read --settings value: ${error.message}`);
  }
}

function buildSessionSettings(
  config,
  userSettings,
  modelOverride = null,
  preserveResumedModel = false,
  modelCatalog = config.models.picker,
) {
  const statuslinePath = path.join(ROOT, 'src', 'statusline.mjs').replace(/\\/g, '/');
  const defaultTarget = config.models.families[config.launcher.defaultFamily] ?? config.models.default;
  const requestedModel = modelOverride || userSettings?.model || defaultTarget.model;
  const selectedModel = config.models.families[requestedModel]?.model ?? requestedModel;
  // The active target is Claude's truthful custom row, which lets the startup
  // card show the raw GPT ID immediately. Every other account model comes from
  // authenticated gateway discovery.
  const visibleSessionModel = selectedModel;
  const availableModels = [
    selectedModel,
    ...modelCatalog.filter((entry) => entry.model !== selectedModel).map((entry) => entry.id),
  ];
  const generated = {
    // Select the real GPT ID. Starting from the `opus` alias makes Claude Code
    // report a Claude model in its startup card even though the proxy routes GPT.
    ...(preserveResumedModel ? {} : { model: visibleSessionModel }),
    availableModels,
    enforceAvailableModels: true,
    // Use Claude Code's native visibility control for its bundled provider
    // skill. GPT should not auto-load the large Anthropic API reference merely
    // because a task mentions Claude Code; users can still invoke /claude-api.
    skillOverrides: { 'claude-api': 'user-invocable-only' },
    ...(config.launcher.statusLine === false
      ? {}
      : { statusLine: { type: 'command', command: `node "${statuslinePath}"`, padding: 0 } }),
  };
  const merged = deepObjectMerge(generated, userSettings ?? {});
  // The requested model was normalized above. Keep routing fields protected so
  // Claude's built-in "Default" entry cannot restore a misleading Claude label.
  const protectedSettings = { ...merged, availableModels, enforceAvailableModels: true };
  if (preserveResumedModel) delete protectedSettings.model;
  else protectedSettings.model = visibleSessionModel;
  return protectedSettings;
}

function writeSessionSettings(config, settings) {
  const runtimeDir = path.join(config.home, 'runtime');
  ensurePrivateDirectory(runtimeDir);
  const file = path.join(runtimeDir, `settings-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`);
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  return file;
}

function scavengeRuntimeSettings(config, now = Date.now()) {
  const runtimeDir = path.join(config.home, 'runtime');
  try {
    for (const entry of fs.readdirSync(runtimeDir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^settings-\d+-[a-f0-9]+\.json$/i.test(entry.name)) continue;
      const file = path.join(runtimeDir, entry.name);
      if (now - fs.statSync(file).mtimeMs > 24 * 60 * 60 * 1000) fs.rmSync(file, { force: true });
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function buildClaudeEnvironment(config, port, token, parsed, modelCatalog = config.models.picker) {
  const env = { ...process.env, ...config.launcher.env };
  for (const name of RESERVED_PROVIDER_ENV) delete env[name];
  const opus = config.models.families.opus;
  const sonnet = config.models.families.sonnet;
  const haiku = config.models.families.haiku;
  const selectedModel = parsed.resolvedModel || resolveSelectedModel(config, parsed, modelCatalog);
  const selectedEntry = modelCatalog.find((entry) => entry.model === selectedModel);
  const capabilities = modelCapabilities(selectedEntry);
  const familyCapabilities = 'effort,xhigh_effort,max_effort,thinking,adaptive_thinking,interleaved_thinking';
  Object.assign(env, {
    CLAUDE_CONFIG_DIR: config.claudeHome,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    ANTHROPIC_AUTH_TOKEN: token,
    ANTHROPIC_CUSTOM_MODEL_OPTION: selectedModel,
    ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: modelDisplayName(selectedModel, config, modelCatalog),
    ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION: selectedEntry?.description || 'GPT model routed through Codex OAuth by gptCode',
    ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES: capabilities,
    ANTHROPIC_DEFAULT_OPUS_MODEL: `${opus.model}@${opus.effort}`,
    ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: modelDisplayName(opus.model, config, modelCatalog),
    ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION: 'Frontier GPT model routed through Codex OAuth by gptCode',
    ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES: familyCapabilities,
    ANTHROPIC_DEFAULT_SONNET_MODEL: `${sonnet.model}@${sonnet.effort}`,
    ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: modelDisplayName(sonnet.model, config, modelCatalog),
    ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION: 'Balanced GPT model routed through Codex OAuth by gptCode',
    ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES: familyCapabilities,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: `${haiku.model}@${haiku.effort}`,
    ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: modelDisplayName(haiku.model, config, modelCatalog),
    ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION: 'Fast GPT configuration routed through Codex OAuth by gptCode',
    ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES: familyCapabilities,
    API_TIMEOUT_MS: String(config.upstream.timeoutMs),
    CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1',
    // Claude Code owns compaction. gptCode only lowers its assumed 1M window
    // to the 270K capacity used by the primary GPT model catalog.
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(AUTO_COMPACT_WINDOW),
    CLAUDE_CODE_DISABLE_AGENT_VIEW: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
    ENABLE_TOOL_SEARCH: config.launcher.enableToolSearch === false ? 'false' : 'true',
    // An inert inheritance marker lets a downstream launcher distinguish this
    // provider-routed process tree from a normal Claude Code process. It does
    // not participate in Claude behavior, prompting, routing, or credentials.
    GPTCODE_ACTIVE: '1',
    GPTCODE_STATUS_AUTH: 'Codex OAuth',
    GPTCODE_MODEL_ALIASES: JSON.stringify(Object.fromEntries(modelCatalog.flatMap((entry) => [
      [entry.id, entry.model],
      [`claude-${entry.model}`, entry.model],
      ...(entry.aliases || []).map((alias) => [alias, entry.model]),
    ]))),
  });
  // Resume bypasses the temporary setting's model, so restore the transcript's
  // route through Claude's documented resume override. Fresh explicit choices
  // already live in the isolated settings file; exporting ANTHROPIC_MODEL as
  // well makes Claude replace a discovered gateway row with Default.
  if (parsed.resumedModel) env.ANTHROPIC_MODEL = selectedModel;
  if (config.subagent.force) env.CLAUDE_CODE_SUBAGENT_MODEL = config.subagent.model;
  return env;
}

function resolveSelectedModel(config, parsed = {}, modelCatalog = config.models.picker) {
  const defaultTarget = config.models.families[config.launcher.defaultFamily] ?? config.models.default;
  const explicit =
    parsed.gptModel ||
    parsed.claudeModel ||
    parsed.userSettings?.model ||
    null;
  if (explicit === 'fable') {
    throw new Error('"fable" is an internal dynamic picker alias; choose a GPT model, opus, sonnet, or haiku');
  }
  const persisted = readPersistedClaudeModel(config);
  const requested = explicit || persisted || defaultTarget.model;
  if (requested === 'fable') {
    return savedFableTarget(config, defaultTarget.model);
  }
  const picker = modelCatalog?.find((entry) =>
    entry.id === requested || entry.model === requested || entry.aliases?.includes(requested));
  if (picker) return picker.model;
  if (requested.startsWith('claude-gpt-')) {
    const unwrapped = requested.slice('claude-'.length);
    if (modelCatalog?.some((entry) => entry.model === unwrapped)) return unwrapped;
  }
  const resolved = (config.models.families[requested]?.model ?? requested)
    .replace(/@(?:none|low|medium|high|xhigh|max)$/, '');
  if (modelCatalog?.length && !modelCatalog.some((entry) => entry.model === resolved)) {
    const source = explicit ? 'Requested' : persisted ? 'Saved' : 'Default';
    throw new Error(`${source} GPT model "${resolved}" is not available in the current Codex OAuth model catalog`);
  }
  return resolved;
}

function readPersistedClaudeModel(config) {
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(config.claudeHome, 'settings.json'), 'utf8'));
    return typeof settings.model === 'string' && settings.model ? settings.model : null;
  } catch {
    return null;
  }
}

function pickerStatePath(config) {
  return path.join(config.home, 'picker-state.json');
}

function readPickerAliases(config) {
  try {
    return JSON.parse(fs.readFileSync(pickerStatePath(config), 'utf8'));
  } catch {
    return null;
  }
}

function rememberPickerAliases(config, selectedModel) {
  const alternate = config.models.picker.find((entry) => entry.model !== selectedModel);
  if (!alternate) return;
  ensurePrivateDirectory(config.home);
  fs.writeFileSync(
    pickerStatePath(config),
    `${JSON.stringify({ version: 1, selected: selectedModel, fable: alternate.model }, null, 2)}\n`,
    { mode: 0o600 },
  );
}

function savedFableTarget(config, defaultModel = config.models.default.model) {
  const remembered = readPickerAliases(config)?.fable;
  if (config.models.picker.some((entry) => entry.model === remembered)) return remembered;
  // One-time migration for profiles created before picker-state.json existed.
  return config.models.picker.find((entry) => entry.model !== defaultModel)?.model ?? defaultModel;
}

function normalizePersistedPickerAlias(config) {
  const file = path.join(config.claudeHome, 'settings.json');
  try {
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (settings.model !== 'fable') return;
    const defaultTarget = config.models.families[config.launcher.defaultFamily] ?? config.models.default;
    settings.model = savedFableTarget(config, defaultTarget.model);
    fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  } catch {
    // Missing or malformed Claude settings are left for Claude Code to handle.
  }
}

function modelDisplayName(model, config = null, modelCatalog = config?.models?.picker) {
  const configured = modelCatalog?.find((entry) => entry.model === model)?.displayName;
  if (configured) return configured;
  const known = {
    'gpt-5.6-sol': 'GPT-5.6 Sol via gptCode',
    'gpt-5.6-terra': 'GPT-5.6 Terra via gptCode',
  };
  return known[model] ?? `${model} via gptCode`;
}

function modelCapabilities(entry) {
  const configuredEfforts = entry?.supportedEfforts;
  const efforts = new Set(configuredEfforts?.length
    ? configuredEfforts
    : ['low', 'medium', 'high', 'xhigh', 'max']);
  return [
    efforts.size ? 'effort' : null,
    efforts.has('xhigh') ? 'xhigh_effort' : null,
    efforts.has('max') ? 'max_effort' : null,
    'thinking',
    'adaptive_thinking',
    'interleaved_thinking',
  ].filter(Boolean).join(',');
}

const RESERVED_PROVIDER_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_CUSTOM_MODEL_OPTION',
  'ANTHROPIC_CUSTOM_MODEL_OPTION_NAME',
  'ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION',
  'ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME',
  'ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION',
  'ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME',
  'ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION',
  'ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
  'ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION',
  'ANTHROPIC_DEFAULT_FABLE_MODEL_SUPPORTED_CAPABILITIES',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY',
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE',
  'DISABLE_AUTO_COMPACT',
  'DISABLE_COMPACT',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'DISABLE_AUTOUPDATER',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_EFFORT_LEVEL',
  'CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING',
  'CLAUDE_CODE_DISABLE_AGENT_VIEW',
  'MAX_THINKING_TOKENS',
  'CODEX_ACCESS_TOKEN',
  'GPTCODE_ACTIVE',
  'GPTCODE_MODEL',
  'GPTCODE_EFFORT',
  'GPTCODE_MODEL_ALIASES',
  'GPTCODE_MODEL_CATALOG',
  'GPTCODE_CODEX_CLIENT_IDENTITY',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
];

function spawnClaude(args, env) {
  const command = process.env.GPTCODE_CLAUDE_BIN || 'claude';
  const child = spawn(command, args, {
    env,
    stdio: 'inherit',
    windowsHide: false,
    // The native Claude installer exposes claude.exe, which CreateProcess can
    // resolve directly. A shell corrupts quoting for empty and JSON arguments.
    shell: process.platform === 'win32' && Boolean(process.env.GPTCODE_CLAUDE_BIN) && !/\.exe$/i.test(command),
  });
  child.once('error', (error) => {
    console.error(`gptcode: cannot launch Claude Code: ${error.message}`);
  });
  return child;
}

function waitForClaude(claude, proxy) {
  return new Promise((resolve, reject) => {
    claude.once('exit', (code, signal) => resolve({ code: signal ? 1 : (code ?? 0) }));
    claude.once('error', reject);
    proxy.once('exit', (code, signal) => reject(new Error(`gptCode proxy exited unexpectedly (${signal ?? code ?? 'unknown'})`)));
  });
}

async function startProxy({
  token,
  nonce,
  port,
  config,
  initialModel = null,
  modelCatalog = config.models.picker,
  clientIdentity = null,
}) {
  const proxyEnv = {
    ...process.env,
    GPTCODE_TOKEN: token,
    GPTCODE_READY_NONCE: nonce,
    GPTCODE_PORT: String(port),
    GPTCODE_CONFIG: config.configPath,
  };
  delete proxyEnv.GPTCODE_MODEL;
  delete proxyEnv.GPTCODE_EFFORT;
  delete proxyEnv.GPTCODE_MODEL_CATALOG;
  delete proxyEnv.GPTCODE_CODEX_CLIENT_IDENTITY;
  if (initialModel) proxyEnv.GPTCODE_INITIAL_MODEL = initialModel;
  proxyEnv.GPTCODE_MODEL_CATALOG = JSON.stringify(modelCatalog);
  if (clientIdentity) proxyEnv.GPTCODE_CODEX_CLIENT_IDENTITY = JSON.stringify(clientIdentity);
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], {
    env: proxyEnv,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    stderr = (stderr + text).slice(-4000);
    if (process.env.GPTCODE_LOG) process.stderr.write(text);
  });

  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`proxy startup timed out${stderr ? `: ${stderr.trim()}` : ''}`)), 15_000);
    const done = (error, message) => {
      clearTimeout(timer);
      child.removeListener('message', onMessage);
      child.removeListener('error', onError);
      child.removeListener('exit', onExit);
      if (error) reject(error);
      else resolve(message);
    };
    const onMessage = (message) => {
      if (message?.type === 'gptcode-ready' && message.nonce === nonce) done(null, message);
      if (message?.type === 'gptcode-error') done(new Error(`proxy startup failed: ${message.message}`));
    };
    const onError = (error) => done(error);
    const onExit = (code) => done(new Error(`proxy exited during startup (code ${code})${stderr ? `: ${stderr.trim()}` : ''}`));
    child.on('message', onMessage);
    child.once('error', onError);
    child.once('exit', onExit);
  }).catch((error) => {
    child.kill();
    throw error;
  });

  const response = await fetch(`http://127.0.0.1:${ready.port}/healthz`, {
    headers: { 'x-api-key': token, 'x-gptcode-nonce': nonce },
  });
  const health = await response.json().catch(() => ({}));
  if (!response.ok || health.service !== 'gptcode' || health.nonce !== nonce) {
    child.kill();
    throw new Error('proxy readiness identity check failed');
  }
  return { child, port: ready.port, token };
}

async function serve() {
  const config = loadConfig();
  const auth = resolveUpstream(config);
  const validation = await auth.validate();
  const modelCatalog = resolveModelCatalog(config, validation.models);
  reconcileConfigWithCatalog(config, modelCatalog);
  const parsed = parseLauncherArgs(rawArgs[0] === 'serve' ? rawArgs.slice(1) : rawArgs);
  const port = numberOption(rawArgs, '--port', Number(process.env.GPTCODE_PORT || 4141));
  const token = process.env.GPTCODE_TOKEN || crypto.randomBytes(32).toString('base64url');
  const nonce = crypto.randomBytes(18).toString('base64url');
  const proxy = await startProxy({
    token,
    nonce,
    port,
    config,
    initialModel: resolveSelectedModel(config, parsed, modelCatalog),
    modelCatalog,
    clientIdentity: validation.clientIdentity,
  });
  console.error(`gptcode proxy ready: http://127.0.0.1:${proxy.port}`);
  console.error(`ANTHROPIC_AUTH_TOKEN=${token}`);
  await new Promise((resolve) => {
    const stop = () => {
      proxy.child.kill();
      resolve();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    proxy.child.once('exit', resolve);
  });
}

function numberOption(args, name, fallback) {
  const index = args.indexOf(name);
  const inline = args.find((arg) => arg.startsWith(`${name}=`));
  if (index === -1 && !inline) return fallback;
  const value = Number(inline ? requiredInlineValue(inline, name) : requiredValue(args, index + 1, name));
  if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error(`${name} must be an integer from 0 to 65535`);
  return value;
}

function configCommand(args) {
  const action = args[0] || 'path';
  const file = path.resolve(process.env.GPTCODE_CONFIG || defaultConfigPath());
  if (action === 'path') return console.log(file);
  if (action !== 'init') throw new Error(`unknown config action: ${action}`);
  ensurePrivateDirectory(path.dirname(file));
  if (fs.existsSync(file)) return console.log(`gptcode config already exists: ${file}`);
  const starter = {
    models: {
      discovery: true,
      default: { model: 'gpt-5.6-sol', effort: 'medium' },
      picker: [
        { id: 'claude-gptcode-gpt-5.6-sol', displayName: 'GPT-5.6 Sol via gptCode', model: 'gpt-5.6-sol', effort: 'high', contextWindow: 272000 },
        { id: 'claude-gptcode-gpt-5.6-terra', displayName: 'GPT-5.6 Terra via gptCode', model: 'gpt-5.6-terra', effort: 'medium', contextWindow: 272000 },
        { id: 'claude-gptcode-gpt-5.6-luna', displayName: 'GPT-5.6 Luna via gptCode', model: 'gpt-5.6-luna', effort: 'medium', contextWindow: 272000 },
      ],
      families: {
        opus: { model: 'gpt-5.6-sol', effort: 'high' },
        sonnet: { model: 'gpt-5.6-terra', effort: 'medium' },
        haiku: { model: 'gpt-5.6-luna', effort: 'low' },
      },
    },
    subagent: { model: 'gpt-5.6-sol', effort: 'medium', force: false },
  };
  fs.writeFileSync(file, `${JSON.stringify(starter, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  console.log(`created ${file}`);
}

async function authCommand(args) {
  if ((args[0] || 'status') !== 'status') throw new Error(`unknown auth action: ${args[0]}`);
  const config = loadConfig();
  const auth = resolveUpstream(config);
  const access = await auth.validate();
  console.log(`Codex OAuth: backend accepted${access.plan ? ` (${access.plan})` : ''}`);
  console.log(`Credential owner: Codex CLI (${access.source === 'CODEX_ACCESS_TOKEN' ? 'trusted access-token environment' : 'managed login cache'})`);
  console.log('gptCode refresh-token use: none');
}

async function doctor() {
  const config = loadConfig();
  const checks = [];
  checks.push(checkClaudeVersion());
  checks.push(checkCommand('Codex CLI', process.env.GPTCODE_CODEX_BIN || 'codex', ['--version']));
  checks.push({ name: 'Node.js', ok: Number(process.versions.node.split('.')[0]) >= 20, detail: process.version });
  checks.push({
    name: 'Claude isolation',
    ok: path.resolve(config.claudeHome) !== path.resolve(path.join(process.env.USERPROFILE || process.env.HOME || '', '.claude')),
    detail: config.claudeHome,
  });
  try {
    const auth = resolveUpstream(config);
    const access = await auth.validate();
    checks.push({ name: 'Codex OAuth', ok: true, detail: `${access.plan || 'ready'}; backend accepted` });
    checks.push({
      name: 'Native auto-compact',
      ok: true,
      detail: `${AUTO_COMPACT_WINDOW.toLocaleString()}-token configured window`,
    });
  } catch (error) {
    checks.push({ name: 'Codex OAuth', ok: false, detail: error.message });
  }
  checks.push({
    name: 'Config',
    ok: true,
    detail: `${fs.existsSync(config.configPath) ? config.configPath : 'built-in defaults (no user config file)'}; ` +
      `subagents=${config.subagent.force ? `${config.subagent.model}@${config.subagent.effort} fixed` : 'native inherit'}`,
  });

  for (const check of checks) console.log(`${check.ok ? 'PASS' : 'FAIL'}  ${check.name}: ${check.detail}`);
  if (checks.some((check) => !check.ok)) process.exitCode = 1;
}

function checkCommand(name, command, args) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    shell: process.platform === 'win32' && !/\.exe$/i.test(command),
  });
  const detail = (result.stdout || result.stderr || result.error?.message || 'not found').trim();
  return { name, ok: result.status === 0, detail };
}

const MIN_CLAUDE_VERSION = '2.1.209';

function checkClaudeVersion() {
  const check = checkCommand('Claude Code', process.env.GPTCODE_CLAUDE_BIN || 'claude', ['--version']);
  if (!check.ok) return check;
  const match = check.detail.match(/\b(\d+)\.(\d+)\.(\d+)\b/);
  if (!match) return { ...check, ok: false, detail: `cannot parse version from: ${check.detail}` };
  const supported = isVersionAtLeast(match[0], MIN_CLAUDE_VERSION);
  return {
    ...check,
    ok: supported,
    detail: supported
      ? `${check.detail} (native GPT menus and context-aware auto-compaction supported)`
      : `${check.detail}; gptCode requires Claude Code >= ${MIN_CLAUDE_VERSION} for native GPT menus and context-aware auto-compaction`,
  };
}

function isVersionAtLeast(version, minimum) {
  const actual = version.split('.').map(Number);
  const required = minimum.split('.').map(Number);
  for (let index = 0; index < required.length; index++) {
    if (actual[index] === required[index]) continue;
    return actual[index] > required[index];
  }
  return true;
}

function ensurePrivateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
}

function deepObjectMerge(base, override) {
  const out = { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    if (value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object') {
      out[key] = deepObjectMerge(base[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

const isMain = process.argv[1] && sameFile(process.argv[1], fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((error) => {
    console.error(`gptcode: ${error.message}`);
    process.exitCode = 1;
  });
}

function sameFile(left, right) {
  try {
    return fs.realpathSync(left) === fs.realpathSync(right);
  } catch {
    return path.resolve(left) === path.resolve(right);
  }
}

export {
  RESERVED_PROVIDER_ENV,
  buildClaudeEnvironment,
  buildSessionSettings,
  blockedAgentView,
  blockedManagementCommand,
  deepObjectMerge,
  familyEffort,
  isServeRequest,
  isVersionAtLeast,
  parseLauncherArgs,
  normalizePersistedPickerAlias,
  rememberPickerAliases,
  resolveSelectedModel,
  scavengeRuntimeSettings,
  scrubLauncherProviderEnvironment,
  sessionModelForResume,
  shouldPreserveResumedModel,
};
