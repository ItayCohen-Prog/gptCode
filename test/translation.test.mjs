import test from 'node:test';
import assert from 'node:assert/strict';
import { createSSEParser, createStreamTranslator } from '../src/translate/stream.mjs';
import { toOpenAIRequest } from '../src/translate/request.mjs';
import { toAnthropicResponse } from '../src/translate/response.mjs';
import { deepMerge } from '../src/config.mjs';

const config = {
  models: {
    default: { model: 'gpt-default', effort: 'medium' },
    picker: [
      { id: 'claude-gptcode-sonnet-4-6-terra', model: 'gpt-balanced', effort: 'medium' },
    ],
    families: { opus: { model: 'gpt-frontier', effort: 'high' } },
  },
  reasoning: {
    summary: 'auto',
    mode: null,
    budgetTiers: [{ maxBudget: 10_000, effort: 'medium' }, { maxBudget: 1e9, effort: 'high' }],
  },
  text: { verbosity: null },
  systemPreamble: 'gptCode adapter',
};

test('SSE parser accepts CRLF and arbitrary delimiter splits', () => {
  const parse = createSSEParser();
  assert.deepEqual(parse('event: response.created\r\ndata: {"response":{"id":"r1"}}\r'), []);
  assert.deepEqual(parse('\n\r\n'), [
    { event: 'response.created', data: { response: { id: 'r1' } } },
  ]);
});

test('SSE parser flushes a valid final frame and surfaces malformed JSON', () => {
  const parse = createSSEParser();
  parse('event: response.completed\ndata: {"response":{"status":"completed"}}');
  assert.equal(parse.end()[0].event, 'response.completed');

  const malformed = createSSEParser();
  assert.match(malformed('data: {bad}\n\n')[0].data.message, /invalid upstream SSE JSON/);
});

test('parallel function-call deltas stay attached to the correct Anthropic block', () => {
  const translator = createStreamTranslator('claude-opus-4-7');
  const output = [];
  const feed = (event, data) => output.push(...translator.handleEvent(event, data));
  feed('response.created', { response: { id: 'r1' } });
  feed('response.output_item.added', {
    output_index: 0,
    item: { id: 'fc-a', type: 'function_call', call_id: 'call-a', name: 'Read' },
  });
  feed('response.output_item.added', {
    output_index: 1,
    item: { id: 'fc-b', type: 'function_call', call_id: 'call-b', name: 'Grep' },
  });
  feed('response.function_call_arguments.delta', { item_id: 'fc-a', output_index: 0, delta: '{"a":1}' });
  feed('response.function_call_arguments.delta', { item_id: 'fc-b', output_index: 1, delta: '{"b":2}' });
  feed('response.output_item.done', { output_index: 0, item: { id: 'fc-a', type: 'function_call' } });
  feed('response.output_item.done', { output_index: 1, item: { id: 'fc-b', type: 'function_call' } });
  feed('response.completed', { response: { status: 'completed', usage: {} } });

  const starts = output.filter((entry) => entry.event === 'content_block_start');
  const aIndex = starts.find((entry) => entry.data.content_block.id === 'call-a').data.index;
  const bIndex = starts.find((entry) => entry.data.content_block.id === 'call-b').data.index;
  const deltas = output.filter((entry) => entry.data.delta?.type === 'input_json_delta');
  assert.deepEqual(deltas.map((entry) => [entry.data.index, entry.data.delta.partial_json]), [
    [aIndex, '{"a":1}'],
    [bIndex, '{"b":2}'],
  ]);
});

test('structured output and strict tools map to Responses API contracts', () => {
  const schema = {
    type: 'object',
    properties: { answer: { type: 'string' } },
    required: ['answer'],
    additionalProperties: false,
  };
  const { body } = toOpenAIRequest({
    model: 'claude-opus-4-7',
    max_tokens: 100,
    output_config: { format: { type: 'json_schema', name: 'answer', strict: true, schema } },
    messages: [{ role: 'user', content: 'answer' }],
    tools: [{ name: 'Lookup', input_schema: schema, strict: true }],
  }, config);
  assert.deepEqual(body.text.format, { type: 'json_schema', name: 'answer', strict: true, schema });
  assert.equal(body.tools[0].strict, true);
});

test('non-object tool schemas fail clearly at the incompatible tool boundary', () => {
  const scalarSchema = { type: 'string', const: 'OK' };
  assert.throws(
    () => toOpenAIRequest({
      model: 'claude-opus-4-7',
      messages: [{ role: 'user', content: 'return OK' }],
      tools: [{ name: 'StructuredOutput', input_schema: scalarSchema, strict: true }],
    }, config),
    /non-object tool schema for StructuredOutput.*use a JSON Schema object at the root/,
  );
});

test('bare Claude family aliases resolve before OpenAI o-series passthrough', () => {
  for (const alias of ['opus', 'claude-opus-4-7']) {
    const { body, resolved } = toOpenAIRequest({
      model: alias,
      messages: [{ role: 'user', content: 'hello' }],
    }, config);
    assert.equal(body.model, 'gpt-frontier');
    assert.equal(resolved.effort, 'high');
  }
});

test('gateway picker IDs resolve to their exact GPT targets before family matching', () => {
  const { body, resolved } = toOpenAIRequest({
    model: 'claude-gptcode-sonnet-4-6-terra',
    messages: [{ role: 'user', content: 'hello' }],
  }, config);
  assert.equal(body.model, 'gpt-balanced');
  assert.equal(resolved.effort, 'medium');
});

test('unknown or stale gateway model IDs fail instead of falling back to another GPT model', () => {
  assert.throws(
    () => toOpenAIRequest({
      model: 'claude-gptcode-gpt-5.5',
      messages: [{ role: 'user', content: 'hello' }],
    }, config),
    /not available in the current Codex OAuth catalog: gpt-5\.5/,
  );
  assert.throws(
    () => toOpenAIRequest({
      model: 'claude-unknown-gateway-model',
      messages: [{ role: 'user', content: 'hello' }],
    }, config),
    /unsupported or unavailable model id/,
  );
});

test('system-role messages from Claude internal probes are folded into instructions', () => {
  const { body } = toOpenAIRequest({
    model: 'gpt-frontier',
    system: 'top-level system',
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'system', content: [{ type: 'text', text: 'internal system note' }] },
    ],
  }, config);
  assert.match(body.instructions, /top-level system/);
  assert.match(body.instructions, /internal system note/);
  assert.deepEqual(body.input.map((item) => item.role), ['user']);
});

test('Claude instructions pass through without a custom skill-routing prompt', () => {
  const { body } = toOpenAIRequest({
    model: 'gpt-frontier',
    system: 'Claude harness system prompt',
    messages: [
      { role: 'system', content: 'Generated skill catalog' },
      { role: 'user', content: 'hello' },
    ],
  }, config);
  assert.equal(
    body.instructions,
    'gptCode adapter\n\nClaude harness system prompt\n\nGenerated skill catalog',
  );
});

test('Claude ultracode effort maps to GPT xhigh reasoning', () => {
  const { resolved } = toOpenAIRequest({
    model: 'gpt-frontier',
    output_config: { effort: 'ultracode' },
    messages: [{ role: 'user', content: 'hard task' }],
  }, config);
  assert.equal(resolved.effort, 'xhigh');
});

test('unsupported stop sequences fail instead of being silently dropped', () => {
  assert.throws(() => toOpenAIRequest({
    model: 'opus',
    messages: [{ role: 'user', content: 'hello' }],
    stop_sequences: ['STOP'],
  }, config), /stop_sequences are not supported/);
});

test('stream terminal events are exclusive after an upstream error', () => {
  const translator = createStreamTranslator('claude-opus-4-7');
  translator.handleEvent('response.created', { response: { id: 'r1' } });
  const failed = translator.handleEvent('response.failed', { response: { error: { message: 'boom' } } });
  const completed = translator.handleEvent('response.completed', { response: { status: 'completed', usage: {} } });
  assert.equal(failed.at(-1).event, 'error');
  assert.deepEqual(completed, []);
});

test('stream context overflow uses Claude native invalid_request_error semantics', () => {
  const translator = createStreamTranslator('claude-opus-4-7');
  const events = translator.handleEvent('response.failed', {
    response: { error: { message: 'Your input exceeds the context window of this model.' } },
  });
  assert.equal(events.at(-1).data.error.type, 'invalid_request_error');
  assert.match(events.at(-1).data.error.message, /^Prompt is too long:/);
});

test('stream errors preserve nested upstream messages', () => {
  const translator = createStreamTranslator('claude-opus-4-7');
  translator.handleEvent('response.created', { response: { id: 'r1' } });
  const events = translator.handleEvent('error', {
    error: { type: 'server_error', message: 'synthesis backend failed with trace 42' },
  });
  assert.equal(events.at(-1).data.error.message, 'synthesis backend failed with trace 42');
  assert.equal(events.at(-1).data.error.type, 'api_error');
});

test('image, PDF, and tool-result image inputs remain in request order', () => {
  const { body } = toOpenAIRequest({
    model: 'claude-opus-4-7',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'inspect these' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERg==' } },
          {
            type: 'tool_result',
            tool_use_id: 'call-1',
            content: [
              { type: 'text', text: 'screenshot' },
              { type: 'image', source: { type: 'url', url: 'https://example.test/image.png' } },
            ],
          },
        ],
      },
    ],
  }, config);
  assert.deepEqual(body.input.map((item) => item.type ?? item.role), [
    'user',
    'function_call_output',
    'user',
  ]);
  assert.equal(body.input[0].content[1].type, 'input_image');
  assert.equal(body.input[0].content[2].type, 'input_file');
  assert.match(body.input[0].content[2].file_data, /^data:application\/pdf;base64,/);
  assert.equal(body.input[2].content[1].image_url, 'https://example.test/image.png');
});

test('deferred Claude tool references remain valid paired tool outputs', () => {
  const req = {
    model: 'claude-opus-4-7',
    messages: [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_search', name: 'ToolSearch', input: { query: 'select:TaskGet' } }],
      },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'call_search',
          content: [{ type: 'tool_reference', tool_name: 'TaskGet' }],
        }],
      },
    ],
  };
  const { body } = toOpenAIRequest(req, config);
  assert.equal(body.input.at(-1).type, 'function_call_output');
  assert.equal(body.input.at(-1).call_id, 'call_search');
  assert.equal(body.input.at(-1).output, '[Tool reference loaded: TaskGet]');
});

test('unsupported request blocks fail explicitly instead of being dropped', () => {
  assert.throws(() => toOpenAIRequest({
    model: 'claude-opus-4-7',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [{ type: 'web_search_20250305', name: 'web_search' }],
  }, config), /unsupported Anthropic server tool/);

  assert.throws(() => toOpenAIRequest({
    model: 'claude-opus-4-7',
    messages: [{ role: 'user', content: [{ type: 'mystery' }] }],
  }, config), /unsupported user block/);
});

test('malformed function arguments never become an empty object', () => {
  assert.throws(() => toAnthropicResponse({
    id: 'r1',
    status: 'completed',
    output: [{ type: 'function_call', call_id: 'c1', name: 'Delete', arguments: '{broken' }],
  }, 'claude-opus-4-7'), /invalid function-call arguments/);
});

test('refusals preserve the refusal stop reason', () => {
  const response = toAnthropicResponse({
    id: 'r1',
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'Cannot comply.' }] }],
    usage: {},
  }, 'claude-opus-4-7');
  assert.equal(response.stop_reason, 'refusal');
  assert.equal(response.content[0].text, 'Cannot comply.');
});

test('explicit null configuration values override defaults', () => {
  assert.deepEqual(deepMerge({ reasoning: { summary: 'auto' } }, { reasoning: { summary: null } }), {
    reasoning: { summary: null },
  });
});
