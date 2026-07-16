import {
  isContextOverflowMessage,
  messageFromUpstreamEvent,
  normalizeContextOverflowMessage,
  packSignature,
  stopReasonFromResponse,
  usageFromResponse,
} from './common.mjs';

// Stateful Responses SSE -> Anthropic Messages SSE translator. OpenAI may
// interleave parallel output items, so every block is correlated by item id
// instead of relying on one global "currently open" block.
export function createStreamTranslator(requestedModel, contextManagement = null) {
  let nextIndex = 0;
  let sawFunctionCall = false;
  let sawRefusal = false;
  let finished = false;
  const blocks = new Map();

  const itemKey = (data, item = data.item ?? {}) =>
    data.item_id ?? item.id ?? (data.output_index != null ? `output:${data.output_index}` : null);

  function open(key, type, contentBlock, parentKey = key) {
    if (!key || blocks.has(key)) return [];
    const block = { key, parentKey, type, index: nextIndex++, open: true, summaryParts: 0 };
    blocks.set(key, block);
    return [evt('content_block_start', {
      type: 'content_block_start',
      index: block.index,
      content_block: contentBlock,
    })];
  }

  function close(key) {
    const block = blocks.get(key);
    if (!block?.open) return [];
    block.open = false;
    return [evt('content_block_stop', { type: 'content_block_stop', index: block.index })];
  }

  function closeParent(parentKey) {
    return [...blocks.values()]
      .filter((block) => block.parentKey === parentKey && block.open)
      .sort((a, b) => a.index - b.index)
      .flatMap((block) => close(block.key));
  }

  function closeAll() {
    return [...blocks.values()]
      .filter((block) => block.open)
      .sort((a, b) => a.index - b.index)
      .flatMap((block) => close(block.key));
  }

  function findBlock(data, type) {
    const parent = itemKey(data);
    const contentKey = parent && data.content_index != null ? `${parent}:content:${data.content_index}` : null;
    if (contentKey && blocks.get(contentKey)?.type === type) return blocks.get(contentKey);
    if (parent) {
      const direct = blocks.get(parent);
      if (direct?.type === type) return direct;
      const child = [...blocks.values()].find((block) => block.parentKey === parent && block.type === type && block.open);
      if (child) return child;
    }
    const candidates = [...blocks.values()].filter((block) => block.type === type && block.open);
    return candidates.length === 1 ? candidates[0] : null;
  }

  function delta(block, value) {
    if (!block?.open) return [];
    return [evt('content_block_delta', {
      type: 'content_block_delta',
      index: block.index,
      delta: value,
    })];
  }

  function handleEvent(name, data) {
    if (finished) return [];
    switch (name) {
      case 'response.created':
        return [
          evt('message_start', {
            type: 'message_start',
            message: {
              id: `msg_${data.response?.id ?? 'gptcode'}`,
              type: 'message',
              role: 'assistant',
              model: requestedModel,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: {
                input_tokens: 0,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
                output_tokens: 0,
              },
            },
          }),
          evt('ping', { type: 'ping' }),
        ];

      case 'response.output_item.added': {
        const item = data.item ?? {};
        const key = itemKey(data, item);
        if (item.type === 'reasoning') {
          return open(key, 'thinking', { type: 'thinking', thinking: '', signature: '' });
        }
        if (item.type === 'function_call') {
          sawFunctionCall = true;
          return open(key, 'tool_use', {
            type: 'tool_use',
            id: item.call_id,
            name: item.name,
            input: {},
          });
        }
        return [];
      }

      case 'response.content_part.added': {
        const part = data.part ?? {};
        if (part.type !== 'output_text' && part.type !== 'refusal') return [];
        if (part.type === 'refusal') sawRefusal = true;
        const parent = itemKey(data);
        const key = `${parent ?? `anonymous:${nextIndex}`}:content:${data.content_index ?? 0}`;
        return open(key, 'text', { type: 'text', text: '' }, parent ?? key);
      }

      case 'response.output_text.delta':
        return delta(findBlock(data, 'text'), { type: 'text_delta', text: data.delta ?? '' });

      case 'response.refusal.delta':
        sawRefusal = true;
        return delta(findBlock(data, 'text'), { type: 'text_delta', text: data.delta ?? '' });

      case 'response.reasoning_summary_part.added': {
        const block = findBlock(data, 'thinking');
        if (!block) return [];
        return block.summaryParts++ > 0
          ? delta(block, { type: 'thinking_delta', thinking: '\n\n' })
          : [];
      }

      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
        return delta(findBlock(data, 'thinking'), { type: 'thinking_delta', thinking: data.delta ?? '' });

      case 'response.function_call_arguments.delta':
        return delta(findBlock(data, 'tool_use'), { type: 'input_json_delta', partial_json: data.delta ?? '' });

      case 'response.content_part.done': {
        const block = findBlock(data, 'text');
        return block ? close(block.key) : [];
      }

      case 'response.output_item.done': {
        const item = data.item ?? {};
        const key = itemKey(data, item);
        if (item.type === 'reasoning') {
          const block = findBlock({ ...data, item_id: key }, 'thinking');
          return [
            ...delta(block, {
              type: 'signature_delta',
              signature: packSignature(item.id, item.encrypted_content),
            }),
            ...closeParent(key),
          ];
        }
        return closeParent(key);
      }

      case 'response.completed':
      case 'response.incomplete': {
        finished = true;
        const response = data.response ?? {};
        return [
          ...closeAll(),
          evt('message_delta', {
            type: 'message_delta',
            delta: {
              stop_reason: stopReasonFromResponse(
                response.status,
                response.incomplete_details,
                sawFunctionCall,
                sawRefusal,
              ),
              stop_sequence: null,
            },
            usage: usageFromResponse(response.usage),
            ...(contextManagement ? { context_management: contextManagement } : {}),
          }),
          evt('message_stop', { type: 'message_stop' }),
        ];
      }

      case 'response.failed':
        finished = true;
        return [...closeAll(), errorEvent(messageFromUpstreamEvent(data, 'upstream response failed'))];

      case 'error':
        finished = true;
        return [...closeAll(), errorEvent(messageFromUpstreamEvent(data))];

      default:
        return [];
    }
  }

  function finish() {
    if (finished) return [];
    finished = true;
    return [...closeAll(), errorEvent('upstream stream ended unexpectedly')];
  }

  return { handleEvent, finish };
}

function evt(event, data) {
  return { event, data };
}

function errorEvent(message) {
  const type = isContextOverflowMessage(message) ? 'invalid_request_error' : 'api_error';
  return evt('error', {
    type: 'error',
    error: { type, message: normalizeContextOverflowMessage(message) },
  });
}

export function createSSEParser({ maxBufferBytes = 16 * 1024 * 1024 } = {}) {
  let buffer = '';

  function parse(chunk) {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > maxBufferBytes) throw new Error('upstream SSE frame exceeds buffer limit');
    const events = [];
    while (true) {
      const match = /\r?\n\r?\n/.exec(buffer);
      if (!match) break;
      const raw = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const parsed = parseFrame(raw);
      if (parsed) events.push(parsed);
    }
    return events;
  }

  parse.end = () => {
    const tail = buffer;
    buffer = '';
    if (!tail.trim()) return [];
    const parsed = parseFrame(tail);
    return parsed ? [parsed] : [];
  };

  return parse;
}

function parseFrame(raw) {
  let event = 'message';
  const dataLines = [];
  for (const sourceLine of raw.split(/\r?\n/)) {
    const line = sourceLine.replace(/\r$/, '');
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  if (!dataLines.length) return null;
  const joined = dataLines.join('\n');
  if (joined === '[DONE]') return null;
  try {
    return { event, data: JSON.parse(joined) };
  } catch (error) {
    return { event: 'error', data: { message: `invalid upstream SSE JSON: ${error.message}` } };
  }
}
