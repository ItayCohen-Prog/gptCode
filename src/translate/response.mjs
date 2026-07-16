import { packSignature, stopReasonFromResponse, usageFromResponse } from './common.mjs';

// Translate a non-streaming OpenAI Responses API response into an
// Anthropic Messages API response.
export function toAnthropicResponse(response, requestedModel, contextManagement = null) {
  const content = [];
  let sawFunctionCall = false;
  let sawRefusal = false;

  for (const item of response.output ?? []) {
    switch (item.type) {
      case 'reasoning': {
        const text = (item.summary ?? [])
          .map((s) => s.text)
          .filter(Boolean)
          .join('\n\n');
        content.push({
          type: 'thinking',
          thinking: text,
          signature: packSignature(item.id, item.encrypted_content),
        });
        break;
      }
      case 'message': {
        for (const part of item.content ?? []) {
          if (part.type === 'output_text' || part.type === 'refusal') {
            if (part.type === 'refusal') sawRefusal = true;
            const text = part.type === 'refusal' ? part.refusal : part.text;
            const last = content[content.length - 1];
            if (last?.type === 'text') last.text += text;
            else content.push({ type: 'text', text });
          }
        }
        break;
      }
      case 'function_call': {
        sawFunctionCall = true;
        content.push({
          type: 'tool_use',
          id: item.call_id,
          name: item.name,
          input: safeParse(item.arguments),
        });
        break;
      }
      default:
        break; // web_search_call etc. — nothing to surface
    }
  }

  return {
    id: `msg_${response.id ?? 'gptcode'}`,
    type: 'message',
    role: 'assistant',
    model: requestedModel,
    content,
    stop_reason: stopReasonFromResponse(
      response.status,
      response.incomplete_details,
      sawFunctionCall,
      sawRefusal,
    ),
    stop_sequence: null,
    usage: usageFromResponse(response.usage),
    ...(contextManagement ? { context_management: contextManagement } : {}),
  };
}

function safeParse(json) {
  try {
    const value = JSON.parse(json || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('tool arguments must decode to an object');
    }
    return value;
  } catch (error) {
    throw new Error(`invalid function-call arguments: ${error.message}`);
  }
}
