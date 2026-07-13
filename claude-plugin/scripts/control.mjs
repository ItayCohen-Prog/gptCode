#!/usr/bin/env node

const [action = 'status', ...values] = process.argv.slice(2);
const base = process.env.ANTHROPIC_BASE_URL;
const token = process.env.ANTHROPIC_AUTH_TOKEN;

if (!base || !token) fail('This command only works inside a gptCode session.');

const headers = { 'x-api-key': token, 'content-type': 'application/json' };

if (action === 'effort') {
  const effort = values.join(' ').trim() || 'auto';
  print(await request('/control', { method: 'POST', headers, body: JSON.stringify({ effort }) }));
} else if (action === 'model') {
  const model = values.join(' ').trim() || 'default';
  print(await request('/control', { method: 'POST', headers, body: JSON.stringify({ model }) }));
} else if (action === 'status') {
  const [control, audit] = await Promise.all([
    request('/control', { headers }),
    request('/audit?n=5', { headers }),
  ]);
  console.log(`gptCode model: ${control.model}`);
  console.log(`Reasoning: ${control.reasoning}`);
  const latest = audit.entries?.at(-1);
  if (latest) {
    const backend = latest.backendModel
      ? `${latest.backendModel}@${latest.backendEffort || 'unknown'}`
      : 'not echoed by backend';
    console.log(`Latest turn: sent ${latest.sent}; backend ${backend}`);
  } else {
    console.log('Latest turn: none yet');
  }
} else {
  fail(`Unknown action "${action}". Use effort, model, or status.`);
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

function print(state) {
  console.log(`Model: ${state.model}`);
  console.log(`Reasoning: ${state.reasoning}`);
}

function fail(message) {
  console.error(`gptcode: ${message}`);
  process.exit(1);
}
