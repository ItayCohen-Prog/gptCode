import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DEFAULTS = {
  upstream: {
    timeoutMs: 600_000,
    authTimeoutMs: 20_000,
    maxRetries: 2,
  },
  server: {
    maxBodyBytes: 32 * 1024 * 1024,
    // Keep downstream Claude clients alive while a reasoning model is silent.
    // This is intentionally shorter than the clients' idle watchdogs.
    heartbeatMs: 30_000,
  },
  models: {
    discovery: true,
    default: { model: 'gpt-5.6-sol', effort: 'medium' },
    picker: [
      {
        id: 'claude-gptcode-gpt-5.6-sol',
        displayName: 'GPT-5.6 Sol via gptCode',
        model: 'gpt-5.6-sol',
        effort: 'high',
        contextWindow: 272_000,
      },
      {
        id: 'claude-gptcode-gpt-5.6-terra',
        displayName: 'GPT-5.6 Terra via gptCode',
        model: 'gpt-5.6-terra',
        effort: 'medium',
        contextWindow: 272_000,
      },
      {
        id: 'claude-gptcode-gpt-5.6-luna',
        displayName: 'GPT-5.6 Luna via gptCode',
        model: 'gpt-5.6-luna',
        effort: 'medium',
        contextWindow: 272_000,
      },
    ],
    families: {
      opus: { model: 'gpt-5.6-sol', effort: 'high' },
      sonnet: { model: 'gpt-5.6-terra', effort: 'medium' },
      haiku: { model: 'gpt-5.6-luna', effort: 'low' },
    },
  },
  reasoning: {
    summary: 'auto',
    mode: null,
    budgetTiers: [
      { maxBudget: 8_000, effort: 'medium' },
      { maxBudget: 24_000, effort: 'high' },
      { maxBudget: 1e9, effort: 'xhigh' },
    ],
  },
  text: { verbosity: null },
  // Preserve Claude Code's built-in Agent/Workflow inheritance by default.
  // Set force:true explicitly to pin all worker requests to this target.
  subagent: { model: 'gpt-5.6-sol', effort: 'medium', force: false },
  systemPreamble:
    "You are a GPT model running inside the gptCode adaptation of Claude Code. Follow the harness instructions and tool contracts exactly. References to 'Claude' in the harness describe your runtime role, not your identity. " +
    "When authoring Claude Workflow JavaScript, make critical agent steps fail closed: use bounded retries with unique attempt labels and log each failed, retried, or exhausted attempt; never interpolate a null or empty critical result into a downstream prompt; and gate review agents on explicit evidence that the implementation produced a real repository diff.",
  launcher: {
    defaultFamily: 'opus',
    statusLine: true,
    enableToolSearch: true,
    env: {},
  },
};

export function gptcodeHome() {
  return path.resolve(process.env.GPTCODE_HOME || path.join(os.homedir(), '.gptcode'));
}

export function claudeHome() {
  return path.join(gptcodeHome(), 'claude');
}

export function defaultConfigPath() {
  return path.join(gptcodeHome(), 'config.json');
}

export function deepMerge(base, override) {
  if (override === undefined) return base;
  if (override === null) return null;
  if (Array.isArray(base) || Array.isArray(override)) return override;
  if (typeof base !== 'object' || typeof override !== 'object' || base === null) return override;
  const out = { ...base };
  for (const key of Object.keys(override)) out[key] = deepMerge(base[key], override[key]);
  return out;
}

export function loadConfig() {
  const configPath = path.resolve(process.env.GPTCODE_CONFIG || defaultConfigPath());
  let fileConfig = {};
  try {
    fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`Failed to read config at ${configPath}: ${error.message}`);
  }
  const config = deepMerge(DEFAULTS, fileConfig);
  validateConfig(config, configPath);
  config.root = ROOT;
  config.home = gptcodeHome();
  config.claudeHome = claudeHome();
  config.configPath = configPath;
  return config;
}

function validateConfig(config, configPath) {
  const validEfforts = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
  if (!Number.isFinite(config.upstream?.timeoutMs) || config.upstream.timeoutMs <= 0) {
    throw new Error(`Invalid upstream.timeoutMs in ${configPath}`);
  }
  if (!Number.isInteger(config.upstream?.maxRetries) || config.upstream.maxRetries < 0) {
    throw new Error(`Invalid upstream.maxRetries in ${configPath}`);
  }
  if (!Number.isInteger(config.server?.maxBodyBytes) || config.server.maxBodyBytes < 1024) {
    throw new Error(`Invalid server.maxBodyBytes in ${configPath}`);
  }
  if (!Number.isInteger(config.server?.heartbeatMs) || config.server.heartbeatMs < 10) {
    throw new Error(`Invalid server.heartbeatMs in ${configPath}`);
  }
  if (typeof config.models?.discovery !== 'boolean') {
    throw new Error(`Invalid models.discovery in ${configPath}; expected true or false`);
  }
  if (!config.models?.default?.model || !validEfforts.has(config.models?.default?.effort)) {
    throw new Error(`Invalid models.default in ${configPath}`);
  }
  for (const [name, target] of Object.entries(config.models?.families ?? {})) {
    if (!target?.model || !validEfforts.has(target?.effort)) {
      throw new Error(`Invalid models.families.${name} in ${configPath}`);
    }
  }
  if (!Array.isArray(config.models?.picker) || config.models.picker.length < 1) {
    throw new Error(`models.picker must contain at least one GPT target in ${configPath}`);
  }
  const pickerIds = new Set();
  const pickerModels = new Set();
  for (const entry of config.models.picker) {
    if (!/^(?:claude|anthropic)/.test(entry?.id || '') || !entry.displayName || !entry.model || !validEfforts.has(entry.effort)) {
      throw new Error(`Invalid models.picker entry in ${configPath}`);
    }
    if (pickerIds.has(entry.id)) throw new Error(`Duplicate models.picker id "${entry.id}" in ${configPath}`);
    if (pickerModels.has(entry.model)) throw new Error(`Duplicate models.picker model "${entry.model}" in ${configPath}`);
    pickerIds.add(entry.id);
    pickerModels.add(entry.model);
  }
  if (typeof config.subagent?.model !== 'string' || !config.subagent.model.trim()) {
    throw new Error(`Invalid subagent.model in ${configPath}`);
  }
  if (!validEfforts.has(config.subagent?.effort)) {
    throw new Error(`Invalid subagent.effort in ${configPath}`);
  }
  if (typeof config.subagent?.force !== 'boolean') {
    throw new Error(`Invalid subagent.force in ${configPath}; expected true or false`);
  }
}
