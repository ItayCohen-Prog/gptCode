import test from 'node:test';
import assert from 'node:assert/strict';
import {
  adaptContextForGpt,
  analyzeContext,
  estimateContextTokens,
} from '../src/context.mjs';

function toolConversation(count = 5, resultSize = 2_000) {
  const messages = [{ role: 'user', content: 'Inspect the repository without losing this request.' }];
  for (let index = 0; index < count; index++) {
    const id = `call-${index}`;
    messages.push({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: `reasoning-${index}`, signature: `sig-${index}` },
        { type: 'tool_use', id, name: index === 0 ? 'ProtectedRead' : 'Read', input: { path: `file-${index}.txt` } },
      ],
    });
    messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: `${index}:${'x'.repeat(resultSize)}` }],
    });
  }
  messages.push({ role: 'assistant', content: [{ type: 'text', text: 'Current conclusion stays visible.' }] });
  return messages;
}

test('requests without Claude context management pass through unchanged', () => {
  const request = { messages: [{ role: 'user', content: 'hello' }] };
  const adapted = adaptContextForGpt(request);
  assert.equal(adapted.request, request);
  assert.equal(adapted.contextManagement, null);
  assert.equal(adapted.diagnostics.contextManagementEditsApplied, 0);
});

test('native tool-result clearing preserves the transcript and newest tool interactions', () => {
  const request = {
    messages: toolConversation(),
    context_management: {
      edits: [{
        type: 'clear_tool_uses_20250919',
        trigger: { type: 'input_tokens', value: 100 },
        keep: { type: 'tool_uses', value: 2 },
      }],
    },
  };
  const original = structuredClone(request);
  const adapted = adaptContextForGpt(request);

  assert.deepEqual(request, original, 'Claude Code saved history must never be mutated');
  assert.notEqual(adapted.request, request);
  assert.equal(adapted.contextManagement.appliedEdits[0].cleared_tool_uses, 3);
  assert.equal(adapted.diagnostics.clearedToolUses, 3);
  assert.equal(adapted.request.messages[0].content, original.messages[0].content);
  assert.equal(adapted.request.messages.at(-1).content[0].text, 'Current conclusion stays visible.');

  const results = adapted.request.messages
    .flatMap((message) => Array.isArray(message.content) ? message.content : [])
    .filter((block) => block.type === 'tool_result');
  assert.match(results[0].content, /cleared by Claude Code context management/);
  assert.match(results[2].content, /cleared by Claude Code context management/);
  assert.match(results[3].content, /^3:x+/);
  assert.match(results[4].content, /^4:x+/);

  const calls = adapted.request.messages
    .flatMap((message) => Array.isArray(message.content) ? message.content : [])
    .filter((block) => block.type === 'tool_use');
  assert.deepEqual(calls[0].input, { path: 'file-0.txt' }, 'tool inputs remain by default');
});

test('native exclusions and clear_at_least are honored', () => {
  const base = {
    messages: toolConversation(4, 500),
    context_management: {
      edits: [{
        type: 'clear_tool_uses_20250919',
        trigger: { type: 'tool_uses', value: 1 },
        keep: { type: 'tool_uses', value: 1 },
        exclude_tools: ['ProtectedRead'],
        clear_at_least: { type: 'input_tokens', value: 100_000 },
      }],
    },
  };
  const notApplied = adaptContextForGpt(base);
  assert.equal(notApplied.contextManagement.appliedEdits.length, 0);
  assert.equal(notApplied.request, base);

  const request = structuredClone(base);
  request.context_management.edits[0].clear_at_least.value = 1;
  const adapted = adaptContextForGpt(request);
  const results = adapted.request.messages
    .flatMap((message) => Array.isArray(message.content) ? message.content : [])
    .filter((block) => block.type === 'tool_result');
  assert.match(results[0].content, /^0:x+/, 'excluded tool result stays intact');
  assert.match(results[1].content, /cleared by Claude Code context management/);
  assert.match(results[2].content, /cleared by Claude Code context management/);
  assert.match(results[3].content, /^3:x+/, 'most recent eligible tool interaction is kept');
});

test('native input-token trigger includes the same system preamble sent upstream', () => {
  const request = {
    messages: toolConversation(1, 500),
    context_management: {
      edits: [{
        type: 'clear_tool_uses_20250919',
        trigger: { type: 'input_tokens', value: 3_000 },
        keep: { type: 'tool_uses', value: 0 },
      }],
    },
  };
  assert.equal(adaptContextForGpt(request).contextManagement.appliedEdits.length, 0);
  const adapted = adaptContextForGpt(request, { systemPreamble: 'system '.repeat(3_000) });
  assert.equal(adapted.contextManagement.appliedEdits[0].cleared_tool_uses, 1);
});

test('clear_at_least uses media-aware accounting instead of counting raw base64 text', () => {
  const request = {
    messages: [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'image-1', name: 'Screenshot', input: {} }] },
      { role: 'user', content: [{
        type: 'tool_result',
        tool_use_id: 'image-1',
        content: [{
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(1_000_000) },
        }],
      }] },
    ],
    context_management: {
      edits: [{
        type: 'clear_tool_uses_20250919',
        trigger: { type: 'input_tokens', value: 1 },
        keep: { type: 'tool_uses', value: 0 },
        clear_at_least: { type: 'input_tokens', value: 100_000 },
      }],
    },
  };
  const adapted = adaptContextForGpt(request);
  assert.equal(adapted.contextManagement.appliedEdits.length, 0);
  assert.equal(adapted.request, request);
});

test('native thinking clearing keeps the requested number of recent thinking turns', () => {
  const request = {
    messages: toolConversation(4, 10),
    context_management: {
      edits: [{ type: 'clear_thinking_20251015', keep: { type: 'thinking_turns', value: 2 } }],
    },
  };
  const adapted = adaptContextForGpt(request);
  const thinking = adapted.request.messages
    .flatMap((message) => Array.isArray(message.content) ? message.content : [])
    .filter((block) => block.type === 'thinking');
  assert.deepEqual(thinking.map((block) => block.thinking), ['reasoning-2', 'reasoning-3']);
  assert.equal(adapted.contextManagement.appliedEdits[0].cleared_thinking_turns, 2);
  assert.equal(request.messages[1].content[0].thinking, 'reasoning-0');
});

test('thinking clearing without an explicit GPT keep policy fails clearly', () => {
  const request = {
    messages: toolConversation(2, 10),
    context_management: { edits: [{ type: 'clear_thinking_20251015' }] },
  };
  assert.throws(
    () => adaptContextForGpt(request),
    /requires an explicit keep value.*cannot safely infer Claude model-class defaults/,
  );
});

test('unknown server-side edits fail clearly instead of invoking bespoke compaction', () => {
  const request = {
    messages: [{ role: 'user', content: 'Keep the native client responsible for summaries.' }],
    context_management: { edits: [{ type: 'compact_20260112' }] },
  };
  assert.throws(
    () => adaptContextForGpt(request),
    /unsupported context_management edit: compact_20260112.*custom summarizer/,
  );
});

test('context estimate accounts conservatively for punctuation density', () => {
  const codeHeavy = '{"tool_name":"Read","path":"C:\\\\repo\\\\file.ts"}\n'.repeat(16_000);
  const request = { messages: [{ role: 'user', content: codeHeavy }] };
  const charsOverFour = Math.ceil(JSON.stringify(request).length / 4);
  const audit = analyzeContext(request);
  assert.ok(audit.estimatedTokens > charsOverFour * 1.15);
  assert.ok(audit.estimatedTokens > 200_000);
});

test('ordinary prose stays close to the conventional four-characters estimate', () => {
  const prose = 'This is an ordinary sentence about a small software task. '.repeat(200);
  const estimate = estimateContextTokens(prose);
  const conventional = Math.ceil(prose.length / 4);
  assert.ok(estimate >= conventional);
  assert.ok(estimate < conventional * 1.15);
});

test('base64 images and PDFs use media estimates instead of raw text length', () => {
  const data = 'A'.repeat(1_000_000);
  const image = analyzeContext({
    messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] }],
  });
  const pdf = analyzeContext({
    messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }] }],
  });
  assert.equal(image.binaryCharactersExcluded, 1_000_000);
  assert.equal(image.estimatedMediaTokens, 3_000);
  assert.ok(image.estimatedTokens < 5_000);
  assert.equal(pdf.binaryCharactersExcluded, 1_000_000);
  assert.ok(pdf.estimatedMediaTokens > image.estimatedMediaTokens);
  assert.ok(pdf.estimatedTokens < 20_000);
});

test('base64-shaped tool arguments remain textual for context accounting', () => {
  const audit = analyzeContext({
    messages: [{
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'call-1', name: 'Upload', input: {
        payload: { type: 'base64', media_type: 'application/pdf', data: 'A'.repeat(1_024_000) },
      } }],
    }],
  });
  assert.equal(audit.binaryCharactersExcluded, 0);
  assert.equal(audit.estimatedMediaTokens, 0);
  assert.ok(audit.estimatedTokens > 250_000);
});

test('malformed request shapes are left for translation validation instead of throwing', () => {
  for (const request of [null, { messages: {} }, { messages: [null] }, {
    messages: [{ role: 'user', content: {} }],
  }]) {
    assert.doesNotThrow(() => adaptContextForGpt(request));
    assert.doesNotThrow(() => analyzeContext(request));
  }
});
