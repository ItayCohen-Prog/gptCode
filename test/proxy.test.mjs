import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Mock OpenAI Responses API upstream
// ---------------------------------------------------------------------------
let lastUpstreamBody = null;
let markHangStarted;
let markUpstreamAborted;
const hangStarted = new Promise((resolve) => { markHangStarted = resolve; });
const upstreamAborted = new Promise((resolve) => { markUpstreamAborted = resolve; });

const mock = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  lastUpstreamBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));

  if (JSON.stringify(lastUpstreamBody.input).includes('GPTCODE_HANG')) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: response.created\ndata: ${JSON.stringify({ response: { id: 'resp_hang' } })}\n\n`);
    markHangStarted();
    res.once('close', () => {
      if (!res.writableEnded) markUpstreamAborted();
    });
    return;
  }

  if (lastUpstreamBody.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('response.created', { response: { id: 'resp_1' } });
    send('response.output_item.added', { output_index: 0, item: { type: 'reasoning', id: 'rs_1' } });
    send('response.reasoning_summary_part.added', { item_id: 'rs_1', output_index: 0, part: { type: 'summary_text' } });
    send('response.reasoning_summary_text.delta', { item_id: 'rs_1', output_index: 0, delta: 'Thinking about it.' });
    send('response.output_item.done', {
      output_index: 0,
      item: { type: 'reasoning', id: 'rs_1', encrypted_content: 'ENC123' },
    });
    send('response.output_item.added', { output_index: 1, item: { type: 'message', id: 'msg_1' } });
    send('response.content_part.added', { item_id: 'msg_1', output_index: 1, content_index: 0, part: { type: 'output_text' } });
    send('response.output_text.delta', { item_id: 'msg_1', output_index: 1, content_index: 0, delta: 'Reading the file ' });
    send('response.output_text.delta', { item_id: 'msg_1', output_index: 1, content_index: 0, delta: 'now.' });
    send('response.content_part.done', { item_id: 'msg_1', output_index: 1, content_index: 0, part: { type: 'output_text' } });
    send('response.output_item.done', {
      output_index: 1,
      item: { type: 'message', id: 'msg_1', content: [{ type: 'output_text', text: 'Reading the file now.' }] },
    });
    send('response.output_item.added', {
      output_index: 2,
      item: { type: 'function_call', id: 'fc_1', call_id: 'call_abc', name: 'Read', arguments: '' },
    });
    send('response.function_call_arguments.delta', { item_id: 'fc_1', output_index: 2, delta: '{"file_path":' });
    send('response.function_call_arguments.delta', { item_id: 'fc_1', output_index: 2, delta: '"a.txt"}' });
    send('response.output_item.done', {
      output_index: 2,
      item: { type: 'function_call', id: 'fc_1', call_id: 'call_abc', name: 'Read', arguments: '{"file_path":"a.txt"}' },
    });
    send('response.completed', {
      response: {
        id: 'resp_1',
        status: 'completed',
        model: lastUpstreamBody.model,
        reasoning: { effort: lastUpstreamBody.reasoning.effort },
        output: [],
        usage: { input_tokens: 120, input_tokens_details: { cached_tokens: 100 }, output_tokens: 30 },
      },
    });
    res.end();
  } else {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'resp_2',
        status: 'completed',
        output: [
          {
            type: 'reasoning',
            id: 'rs_2',
            encrypted_content: 'ENC456',
            summary: [{ type: 'summary_text', text: 'Considering.' }],
          },
          { type: 'message', content: [{ type: 'output_text', text: 'Done.' }] },
        ],
        usage: { input_tokens: 50, output_tokens: 10 },
      }),
    );
  }
});

let proxyPort;
const mockPort = await new Promise((resolve) => {
  mock.listen(0, '127.0.0.1', () => resolve(mock.address().port));
});

// Boot the real OAuth-only proxy against the mock upstream. The test-only
// upstream override is ignored outside NODE_ENV=test.
const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gptcode-proxy-auth-'));
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const accessToken = `${b64({ alg: 'RS256' })}.${b64({
  exp: Math.floor(Date.now() / 1000) + 3600,
  'https://api.openai.com/auth': { chatgpt_plan_type: 'test', chatgpt_account_id: 'acct-test' },
})}.sig`;
fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: { access_token: accessToken, refresh_token: 'unused', account_id: 'acct-test' },
}));
const testConfig = path.join(codexHome, 'gptcode-test-config.json');
fs.writeFileSync(testConfig, JSON.stringify({ server: { maxBodyBytes: 4096 } }));
process.env.CODEX_HOME = codexHome;
process.env.NODE_ENV = 'test';
process.env.GPTCODE_CONFIG = testConfig;
process.env.GPTCODE_PORT = '0';
process.env.GPTCODE_TOKEN = 'test-proxy-token';
process.env.GPTCODE_READY_NONCE = 'test-ready-nonce';
process.env.GPTCODE_TEST_UPSTREAM_BASE_URL = `http://127.0.0.1:${mockPort}`;
const { server } = await import('../src/server.mjs');
if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
proxyPort = server.address().port;

const PROXY = `http://127.0.0.1:${proxyPort}`;
const HEADERS = { 'content-type': 'application/json', 'x-api-key': 'test-proxy-token' };

// ---------------------------------------------------------------------------

test('health and auth', async () => {
  const noAuth = await fetch(`${PROXY}/healthz`);
  assert.equal(noAuth.status, 401);
  const health = await fetch(`${PROXY}/healthz`, {
    headers: { 'x-api-key': 'test-proxy-token', 'x-gptcode-nonce': 'test-ready-nonce' },
  });
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, service: 'gptcode', nonce: 'test-ready-nonce' });
  const unauthorized = await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'wrong' },
    body: '{}',
  });
  assert.equal(unauthorized.status, 401);
});

test('malformed and oversized request bodies return bounded client errors', async () => {
  const malformed = await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: '{broken',
  });
  assert.equal(malformed.status, 400);
  assert.match((await malformed.json()).error.message, /invalid JSON/);

  const oversized = await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ value: 'x'.repeat(5000) }),
  });
  assert.equal(oversized.status, 413);
});

test('unsupported server tools fail explicitly instead of reaching upstream', async () => {
  const response = await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'claude-opus-4-7',
      messages: [{ role: 'user', content: 'search' }],
      tools: [{ type: 'web_search_20250305', name: 'web_search' }],
    }),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error.message, /unsupported Anthropic server tool/);
});

test('downstream cancellation aborts the in-flight upstream response', async () => {
  const controller = new AbortController();
  const response = await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    signal: controller.signal,
    body: JSON.stringify({
      model: 'claude-opus-4-7',
      stream: true,
      messages: [{ role: 'user', content: 'GPTCODE_HANG' }],
    }),
  });
  await hangStarted;
  const reading = response.text();
  controller.abort();
  await assert.rejects(reading, /abort/i);
  await Promise.race([
    upstreamAborted,
    new Promise((_, reject) => setTimeout(() => reject(new Error('upstream was not aborted')), 1000)),
  ]);
});

test('non-streaming request translates both directions', async () => {
  const res = await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'claude-opus-4-8',
      max_tokens: 4096,
      temperature: 1,
      system: [{ type: 'text', text: 'You are Claude Code.' }],
      messages: [{ role: 'user', content: 'hello' }],
      tools: [
        { name: 'Read', description: 'Read a file', input_schema: { type: 'object' } },
      ],
    }),
  });
  assert.equal(res.status, 200);
  const msg = await res.json();

  // Upstream request shape
  assert.equal(lastUpstreamBody.model, 'gpt-5.6-sol');
  assert.equal(lastUpstreamBody.reasoning.effort, 'high'); // opus family, no /control override
  assert.equal(lastUpstreamBody.store, false);
  assert.deepEqual(lastUpstreamBody.include, ['reasoning.encrypted_content']);
  assert.equal(lastUpstreamBody.temperature, undefined);
  assert.ok(lastUpstreamBody.instructions.includes('You are Claude Code.'));
  assert.equal(lastUpstreamBody.tools.length, 1);
  assert.equal(lastUpstreamBody.tools[0].name, 'Read');

  // Anthropic-shaped response
  assert.equal(msg.role, 'assistant');
  assert.equal(msg.stop_reason, 'tool_use');
  assert.equal(msg.content[0].type, 'thinking');
  assert.ok(msg.content[0].signature.length > 0);
  assert.equal(msg.content[1].type, 'text');
  assert.equal(msg.content[1].text, 'Reading the file now.');
  assert.equal(msg.usage.input_tokens, 20);
  const audit = await (await fetch(`${PROXY}/audit?n=1`, { headers: HEADERS })).json();
  assert.equal(audit.entries[0].backendModel, 'gpt-5.6-sol');
  assert.equal(audit.entries[0].backendEffort, 'high');
});

test('streaming request emits a valid Anthropic event sequence', async () => {
  const res = await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'claude-sonnet-5',
      max_tokens: 4096,
      stream: true,
      thinking: { type: 'enabled', budget_tokens: 30000 },
      messages: [{ role: 'user', content: 'read a.txt' }],
      tools: [{ name: 'Read', description: '', input_schema: { type: 'object' } }],
    }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  assert.equal(lastUpstreamBody.reasoning.effort, 'xhigh'); // 30k budget tier

  const text = await res.text();
  const events = [...text.matchAll(/^event: (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(events, [
    'message_start',
    'ping',
    'content_block_start', // thinking
    'content_block_delta', // thinking_delta
    'content_block_delta', // signature_delta
    'content_block_stop',
    'content_block_start', // text
    'content_block_delta',
    'content_block_delta',
    'content_block_stop',
    'content_block_start', // tool_use
    'content_block_delta',
    'content_block_delta',
    'content_block_stop',
    'message_delta',
    'message_stop',
  ]);

  const datas = [...text.matchAll(/^data: (.+)$/gm)].map((m) => JSON.parse(m[1]));
  const toolStart = datas.find((d) => d.type === 'content_block_start' && d.content_block.type === 'tool_use');
  assert.equal(toolStart.content_block.id, 'call_abc');
  assert.equal(toolStart.content_block.name, 'Read');
  const messageDelta = datas.find((d) => d.type === 'message_delta');
  assert.equal(messageDelta.delta.stop_reason, 'tool_use');
  assert.equal(messageDelta.usage.input_tokens, 20); // 120 - 100 cached
  assert.equal(messageDelta.usage.cache_read_input_tokens, 100);

  const signatureDelta = datas.find((d) => d.delta?.type === 'signature_delta');
  const packed = JSON.parse(Buffer.from(signatureDelta.delta.signature, 'base64').toString());
  assert.deepEqual(packed, { v: 1, id: 'rs_1', ec: 'ENC123' });
});

test('multi-turn replay reconstructs reasoning + tool items upstream', async () => {
  const signature = Buffer.from(JSON.stringify({ v: 1, id: 'rs_1', ec: 'ENC123' })).toString('base64');
  const res = await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'gpt-5.6-sol@low',
      max_tokens: 4096,
      messages: [
        { role: 'user', content: 'read a.txt' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Thinking about it.', signature },
            { type: 'text', text: 'Reading the file now.' },
            { type: 'tool_use', id: 'call_abc', name: 'Read', input: { file_path: 'a.txt' } },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'call_abc', content: 'file contents' }],
        },
      ],
      messages_extra: null,
    }),
  });
  assert.equal(res.status, 200);
  await res.json();

  assert.equal(lastUpstreamBody.model, 'gpt-5.6-sol'); // @low suffix stripped from model
  assert.equal(lastUpstreamBody.reasoning.effort, 'low'); // @low suffix
  const types = lastUpstreamBody.input.map((item) => item.type ?? item.role);
  assert.deepEqual(types, ['user', 'reasoning', 'assistant', 'function_call', 'function_call_output']);
  const reasoning = lastUpstreamBody.input[1];
  assert.equal(reasoning.id, 'rs_1');
  assert.equal(reasoning.encrypted_content, 'ENC123');
  const call = lastUpstreamBody.input[3];
  assert.equal(call.call_id, 'call_abc');
  assert.equal(call.arguments, '{"file_path":"a.txt"}');
  assert.equal(lastUpstreamBody.input[4].output, 'file contents');
});

test('GET /v1/models returns Claude-compatible virtual model aliases', async () => {
  const res = await fetch(`${PROXY}/v1/models`, { headers: HEADERS });
  const { data } = await res.json();
  assert.deepEqual(
    data.map((m) => m.id),
    ['claude-opus-4-7', 'claude-sonnet-4-6', 'claude-haiku-4-5'],
  );
  assert.ok(data.every((m) => m.type === 'model' && m.display_name));
});

test('/control effort + model overrides flow into the next request', async () => {
  // Invalid effort is rejected.
  const bad = await fetch(`${PROXY}/control`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ effort: 'ludicrous' }),
  });
  assert.equal(bad.status, 400);

  // Set effort=high and model=terra.
  const set = await fetch(`${PROXY}/control`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ effort: 'high', model: 'gpt-5.6-terra' }),
  });
  const state = await set.json();
  assert.equal(state.effort, 'high');
  assert.equal(state.reasoning, 'High'); // Codex-style label
  assert.equal(state.model, 'gpt-5.6-terra');

  // A plain (suffix-free) model — like the main loop — is overridden by both.
  await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'gpt-5.6-sol',
      max_tokens: 100,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(lastUpstreamBody.model, 'gpt-5.6-terra'); // runtime model wins
  assert.equal(lastUpstreamBody.reasoning.effort, 'high'); // runtime effort wins

  // Reset overrides so later tests see clean state.
  const reset = await fetch(`${PROXY}/control`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ model: 'default', effort: 'medium' }),
  });
  assert.equal((await reset.json()).model, 'gpt-5.6-sol');
});

test('spawned subagents are pinned to gpt-5.6-sol @ medium regardless of session effort', async () => {
  // Crank the session to Ultra + a different model, like a heavy main loop.
  await fetch(`${PROXY}/control`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ effort: 'ultra', model: 'gpt-5.6-terra' }),
  });

  // A subagent request carries Claude Code's cc_is_subagent=true marker.
  await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'gpt-5.6-sol',
      max_tokens: 100,
      system: 'x-anthropic-billing-header: cc_is_subagent=true;\nYou are an agent for Claude Code.',
      messages: [{ role: 'user', content: 'do subagent work' }],
    }),
  });
  assert.equal(lastUpstreamBody.model, 'gpt-5.6-sol'); // pinned model, NOT terra
  assert.equal(lastUpstreamBody.reasoning.effort, 'medium'); // pinned medium, NOT max

  // A normal main-loop request (no marker) still follows the session overrides.
  await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'gpt-5.6-sol',
      max_tokens: 100,
      system: 'You are Claude Code.',
      messages: [{ role: 'user', content: 'main work' }],
    }),
  });
  assert.equal(lastUpstreamBody.model, 'gpt-5.6-terra'); // session model
  assert.equal(lastUpstreamBody.reasoning.effort, 'max'); // session Ultra

  // Reset.
  await fetch(`${PROXY}/control`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ model: 'default', effort: 'auto' }),
  });
});

test('marker-like main prompt text does not trigger subagent pinning', async () => {
  const response = await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: 100,
      system: 'A project note mentions cc_is_subagent=true but is not a billing header.',
      messages: [{ role: 'user', content: 'hello' }],
    }),
  });
  assert.equal(response.status, 200);
  await response.json();
  assert.equal(lastUpstreamBody.model, 'gpt-5.6-terra');
});

test('Codex-style reasoning levels map to OpenAI effort values', async () => {
  const cases = [
    ['Light', 'low'],
    ['medium', 'medium'],
    ['High', 'high'],
    ['Extra High', 'xhigh'],
    ['extra-high', 'xhigh'],
    ['Ultra', 'max'],
  ];
  for (const [level, expected] of cases) {
    const res = await fetch(`${PROXY}/control`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ effort: level }),
    });
    assert.equal((await res.json()).effort, expected, `${level} → ${expected}`);
  }
  // Reset.
  await fetch(`${PROXY}/control`, { method: 'POST', headers: HEADERS, body: JSON.stringify({ effort: 'auto' }) });
});

test('native picker effort slider (output_config.effort) is honored', async () => {
  await fetch(`${PROXY}/control`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ effort: null }), // clear override so the slider wins
  });
  await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'claude-sonnet-5',
      max_tokens: 100,
      output_config: { effort: 'xhigh' },
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(lastUpstreamBody.reasoning.effort, 'xhigh');
});

test('count_tokens estimates', async () => {
  const res = await fetch(`${PROXY}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hello world' }] }),
  });
  const { input_tokens } = await res.json();
  assert.ok(input_tokens > 0);
});

test.after(async () => {
  await Promise.all([
    new Promise((resolve) => server.close(resolve)),
    new Promise((resolve) => mock.close(resolve)),
  ]);
  fs.rmSync(codexHome, { recursive: true, force: true });
});
