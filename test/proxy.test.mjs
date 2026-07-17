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

  if (JSON.stringify(lastUpstreamBody.input).includes('GPTCODE_NESTED_ERROR')) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: error\ndata: ${JSON.stringify({ error: { type: 'server_error', message: 'upstream synthesis exploded' } })}\n\n`);
    res.end();
    return;
  }

  if (JSON.stringify(lastUpstreamBody.input).includes('GPTCODE_CONTEXT_OVERFLOW')) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: response.failed\ndata: ${JSON.stringify({
      response: { error: { message: 'Your input exceeds the context window of this model.' } },
    })}\n\n`);
    res.end();
    return;
  }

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
fs.writeFileSync(testConfig, JSON.stringify({ server: { maxBodyBytes: 4096, heartbeatMs: 30 } }));
process.env.CODEX_HOME = codexHome;
process.env.NODE_ENV = 'test';
process.env.GPTCODE_CONFIG = testConfig;
process.env.GPTCODE_PORT = '0';
process.env.GPTCODE_TOKEN = 'test-proxy-token';
process.env.GPTCODE_READY_NONCE = 'test-ready-nonce';
process.env.GPTCODE_TEST_UPSTREAM_BASE_URL = `http://127.0.0.1:${mockPort}`;
process.env.GPTCODE_CODEX_CLIENT_IDENTITY = JSON.stringify({
  originator: 'codex_cli_rs',
  userAgent: 'codex_cli_rs/0.144.1 (test)',
});
process.env.GPTCODE_MODEL = 'gpt-5.6-terra';
process.env.GPTCODE_EFFORT = 'medium';
process.env.GPTCODE_MODEL_CATALOG = JSON.stringify([
  {
    id: 'claude-gptcode-gpt-5.6-sol', displayName: 'GPT-5.6 Sol via gptCode',
    model: 'gpt-5.6-sol', effort: 'high', supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    id: 'claude-gptcode-gpt-5.6-terra', displayName: 'GPT-5.6 Terra via gptCode',
    model: 'gpt-5.6-terra', effort: 'medium', supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    id: 'claude-gptcode-gpt-5.6-luna', displayName: 'GPT-5.6 Luna via gptCode',
    model: 'gpt-5.6-luna', effort: 'medium', supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
  },
]);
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

  const malformedShape = await fetch(`${PROXY}/v1/messages`, {
    method: 'POST', headers: HEADERS, body: 'null',
  });
  assert.equal(malformedShape.status, 400);
  assert.match((await malformedShape.json()).error.message, /request translation failed/);

  const unsupportedContextEdit = await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'claude-opus-4-7',
      messages: [{ role: 'user', content: 'hello' }],
      context_management: { edits: [{ type: 'compact_20260112' }] },
    }),
  });
  assert.equal(unsupportedContextEdit.status, 400);
  assert.match((await unsupportedContextEdit.json()).error.message, /will not replace Claude Code compaction/);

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

test('silent reasoning streams emit periodic downstream heartbeats', async () => {
  const controller = new AbortController();
  const response = await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    signal: controller.signal,
    body: JSON.stringify({
      model: 'claude-opus-4-7',
      stream: true,
      messages: [{ role: 'user', content: 'GPTCODE_HANG heartbeat' }],
    }),
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    await Promise.race([
      (async () => {
        while ((text.match(/^event: ping$/gm) ?? []).length < 2) {
          const { done, value } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
        }
      })(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('periodic heartbeat was not emitted')), 1000)),
    ]);
    assert.ok((text.match(/^event: ping$/gm) ?? []).length >= 2, text);
  } finally {
    controller.abort();
    await reader.cancel().catch(() => {});
  }
});

test('non-streaming errors preserve the nested upstream message', async () => {
  const response = await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'claude-opus-4-7',
      messages: [{ role: 'user', content: 'GPTCODE_NESTED_ERROR' }],
    }),
  });
  assert.equal(response.status, 500);
  const data = await response.json();
  assert.match(data.error.message, /upstream synthesis exploded/);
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
  assert.equal(lastUpstreamBody.reasoning.effort, 'high');
  assert.equal(lastUpstreamBody.store, false);
  assert.deepEqual(lastUpstreamBody.include, ['reasoning.encrypted_content']);
  assert.equal(lastUpstreamBody.temperature, undefined);
  assert.ok(lastUpstreamBody.instructions.includes('You are Claude Code.'));
  assert.ok(lastUpstreamBody.instructions.startsWith(
    'You are a GPT model running inside the gptCode adaptation of Claude Code.',
  ));
  assert.doesNotMatch(lastUpstreamBody.instructions, /never interpolate a null or empty critical result/i);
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

test('GET /v1/models returns truthful GPT picker rows with Claude-compatible IDs', async () => {
  const res = await fetch(`${PROXY}/v1/models`, { headers: HEADERS });
  const { data } = await res.json();
  assert.deepEqual(
    data.map((m) => m.id),
    ['claude-gptcode-gpt-5.6-terra', 'claude-gptcode-gpt-5.6-luna'],
  );
  assert.ok(data.every((m) => m.type === 'model' && m.display_name));
});

test('unknown gateway model IDs are rejected without reaching the upstream backend', async () => {
  const before = lastUpstreamBody;
  const response = await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'claude-gptcode-gpt-5.5',
      max_tokens: 20,
      messages: [{ role: 'user', content: 'must not be rerouted' }],
    }),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error.message, /not available.*gpt-5\.5/);
  assert.equal(lastUpstreamBody, before);
});

test('unsupported native effort is clamped to the closest catalog-supported level and reported truthfully', async () => {
  const response = await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'claude-gptcode-gpt-5.6-luna',
      max_tokens: 20,
      output_config: { effort: 'max' },
      messages: [{ role: 'user', content: 'clamp effort' }],
    }),
  });
  assert.equal(response.status, 200);
  await response.json();
  assert.equal(lastUpstreamBody.model, 'gpt-5.6-luna');
  assert.equal(lastUpstreamBody.reasoning.effort, 'xhigh');

  const control = await fetch(`${PROXY}/control`, { headers: HEADERS }).then((res) => res.json());
  assert.equal(control.effort, 'xhigh');
  assert.deepEqual(
    control.models.find((entry) => entry.model === 'gpt-5.6-luna').supportedEfforts,
    ['low', 'medium', 'high', 'xhigh'],
  );
});

test('internal effort-qualified background probes do not replace the main-turn status audit', async () => {
  const before = await fetch(`${PROXY}/audit?n=50`, { headers: HEADERS }).then((res) => res.json());
  await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'gpt-5.6-luna@low',
      max_tokens: 20,
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'background label' }],
    }),
  });
  const after = await fetch(`${PROXY}/audit?n=50`, { headers: HEADERS }).then((res) => res.json());
  assert.equal(lastUpstreamBody.reasoning.effort, 'low');
  assert.equal(after.entries.length, before.entries.length);
});

test('/control is read-only and native model/effort selections stay authoritative', async () => {
  const mutation = await fetch(`${PROXY}/control`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ effort: 'medium', model: 'gpt-5.6-terra' }),
  });
  assert.equal(mutation.status, 405);

  await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'gpt-5.6-sol',
      max_tokens: 100,
      output_config: { effort: 'xhigh' },
      messages: [{ role: 'user', content: 'native selection' }],
    }),
  });
  assert.equal(lastUpstreamBody.model, 'gpt-5.6-sol');
  assert.equal(lastUpstreamBody.reasoning.effort, 'xhigh');
});

test('spawned subagents preserve native inheritance and remain separately observable', async () => {
  // Record a heavy Terra main turn first.
  await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'gpt-5.6-terra',
      max_tokens: 100,
      output_config: { effort: 'max' },
      system: 'You are Claude Code.',
      messages: [{ role: 'user', content: 'main work' }],
    }),
  });
  assert.equal(lastUpstreamBody.model, 'gpt-5.6-terra');
  assert.equal(lastUpstreamBody.reasoning.effort, 'max');
  const before = await fetch(`${PROXY}/audit?n=50`, { headers: HEADERS }).then((res) => res.json());

  // A subagent request carries Claude Code's cc_is_subagent=true marker.
  await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'gpt-5.6-terra',
      max_tokens: 100,
      output_config: { effort: 'max' },
      system: 'x-anthropic-billing-header: cc_is_subagent=true;\nYou are an agent for Claude Code.',
      messages: [{ role: 'user', content: 'do subagent work' }],
    }),
  });
  assert.equal(lastUpstreamBody.model, 'gpt-5.6-terra');
  assert.equal(lastUpstreamBody.reasoning.effort, 'max');
  const after = await fetch(`${PROXY}/audit?n=50`, { headers: HEADERS }).then((res) => res.json());
  assert.deepEqual(after.entries, before.entries); // subagent does not replace main-turn status
  assert.equal(after.subagents.at(-1).backendModel, 'gpt-5.6-terra');
  assert.equal(after.subagents.at(-1).backendEffort, 'max');
  const control = await fetch(`${PROXY}/control`, { headers: HEADERS }).then((res) => res.json());
  assert.equal(control.subagentPolicy, 'inherit');
  assert.equal(control.latestSubagent.sent, 'gpt-5.6-terra@max');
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

test('native picker effort slider (output_config.effort) is honored', async () => {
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
  const observed = await fetch(`${PROXY}/control`, { headers: HEADERS }).then((res) => res.json());
  assert.equal(observed.model, 'gpt-5.6-terra');
  assert.equal(observed.reasoning, 'Extra High (native /effort)');
});

test('native effort selection outranks gptCode internal @effort aliases', async () => {
  await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'gpt-5.6-terra@medium',
      max_tokens: 100,
      output_config: { effort: 'max' },
      system: 'x-anthropic-billing-header: cc_is_subagent=true;\nYou are a workflow agent.',
      messages: [{ role: 'user', content: 'workflow override' }],
    }),
  });
  assert.equal(lastUpstreamBody.model, 'gpt-5.6-terra');
  assert.equal(lastUpstreamBody.reasoning.effort, 'max');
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

test('counting and generation share Claude native context-management edits', async () => {
  const body = {
    model: 'claude-opus-4-7',
    max_tokens: 100,
    context_management: {
      edits: [{
        type: 'clear_tool_uses_20250919',
        trigger: { type: 'input_tokens', value: 1 },
        keep: { type: 'tool_uses', value: 1 },
      }],
    },
    messages: [{ role: 'user', content: 'Repair the local workflow daemon race.' }],
  };
  for (let index = 0; index < 3; index++) {
    body.messages.push({
      role: 'assistant',
      content: [{ type: 'tool_use', id: `read-${index}`, name: 'Read', input: { path: `${index}.txt` } }],
    });
    body.messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `read-${index}`, content: `${index}:${'x'.repeat(300)}` }],
    });
  }

  const count = await fetch(`${PROXY}/v1/messages/count_tokens`, {
    method: 'POST', headers: HEADERS, body: JSON.stringify(body),
  }).then((res) => res.json());
  assert.ok(count.context_management.original_input_tokens > count.input_tokens);
  const countedControl = await fetch(`${PROXY}/control`, { headers: HEADERS }).then((res) => res.json());
  assert.equal(countedControl.context.source, 'count_tokens');
  assert.equal(countedControl.context.contextManagementEditsApplied, 1);
  assert.equal(countedControl.context.clearedToolUses, 2);

  const response = await fetch(`${PROXY}/v1/messages`, {
    method: 'POST', headers: HEADERS, body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  const responseBody = await response.json();
  assert.equal(responseBody.context_management.applied_edits[0].cleared_tool_uses, 2);
  const upstreamInput = JSON.stringify(lastUpstreamBody.input);
  assert.match(upstreamInput, /Repair the local workflow daemon race/);
  assert.match(upstreamInput, /Tool result cleared by Claude Code context management/);
  assert.match(upstreamInput, /2:x+/);
  const generatedControl = await fetch(`${PROXY}/control`, { headers: HEADERS }).then((res) => res.json());
  assert.equal(generatedControl.context.source, 'messages');
  assert.equal(generatedControl.context.contextManagementEditsApplied, 1);
});

test('context overflow is returned as Claude native invalid_request_error', async () => {
  const jsonResponse = await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'claude-opus-4-7',
      max_tokens: 100,
      messages: [{ role: 'user', content: 'GPTCODE_CONTEXT_OVERFLOW' }],
    }),
  });
  assert.equal(jsonResponse.status, 400);
  const jsonError = await jsonResponse.json();
  assert.equal(jsonError.error.type, 'invalid_request_error');
  assert.match(jsonError.error.message, /prompt is too long/i);

  const streamResponse = await fetch(`${PROXY}/v1/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      model: 'claude-opus-4-7',
      max_tokens: 100,
      stream: true,
      messages: [{ role: 'user', content: 'GPTCODE_CONTEXT_OVERFLOW' }],
    }),
  });
  assert.equal(streamResponse.status, 200);
  const streamText = await streamResponse.text();
  assert.match(streamText, /"type":"invalid_request_error"/);
  assert.match(streamText, /Prompt is too long:/);
});

test.after(async () => {
  await Promise.all([
    new Promise((resolve) => server.close(resolve)),
    new Promise((resolve) => mock.close(resolve)),
  ]);
  fs.rmSync(codexHome, { recursive: true, force: true });
});
