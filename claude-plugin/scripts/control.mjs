#!/usr/bin/env node

const [action = 'status'] = process.argv.slice(2);
const base = process.env.ANTHROPIC_BASE_URL;
const token = process.env.ANTHROPIC_AUTH_TOKEN;

if (!base || !token) fail('This command only works inside a gptCode session.');

const headers = { 'x-api-key': token, 'content-type': 'application/json' };

if (action === 'status') {
  const [control, audit] = await Promise.all([
    request('/control', { headers }),
    request('/audit?n=5', { headers }),
  ]);
  console.log(`Observed model: ${control.model}`);
  console.log(`Observed reasoning: ${control.reasoning}`);
  const latest = audit.entries?.at(-1);
  if (latest) {
    const backend = latest.backendModel
      ? `${latest.backendModel}@${latest.backendEffort || 'unknown'}`
      : 'not echoed by backend';
    console.log(`Latest turn: sent ${latest.sent}; backend ${backend}`);
  } else {
    console.log('Latest turn: none yet');
  }
  const worker = audit.subagents?.at(-1) || control.latestSubagent;
  console.log(`Subagent policy: ${control.subagentPolicy || 'unknown'}`);
  if (worker) {
    const backend = worker.backendModel
      ? `${worker.backendModel}@${worker.backendEffort || 'unknown'}`
      : 'not echoed by backend';
    console.log(`Latest subagent: sent ${worker.sent}; backend ${backend}`);
  } else {
    console.log('Latest subagent: none yet');
  }
} else {
  fail(`Unknown action "${action}". Use status.`);
}

async function request(path, options) {
  let response;
  try {
    response = await fetch(`${base.replace(/\/$/, '')}${path}`, { ...options, signal: AbortSignal.timeout(2000) });
  } catch (error) {
    fail(`Cannot reach the gptCode proxy: ${error.message}`);
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) fail(data?.error?.message || `gptCode proxy returned HTTP ${response.status}`);
  return data;
}

function fail(message) {
  console.error(`gptcode: ${message}`);
  process.exit(1);
}
