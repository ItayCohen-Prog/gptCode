// Helpers shared between the request and response translators.

// Anthropic thinking blocks carry an opaque `signature` the client replays
// verbatim. We use it to smuggle the OpenAI Responses API reasoning item
// (id + encrypted_content) through the Claude Code harness, so multi-turn
// tool loops replay the model's chain-of-thought exactly as the Responses
// API requires when store=false.
export function packSignature(id, encryptedContent) {
  return Buffer.from(
    JSON.stringify({ v: 1, id, ec: encryptedContent ?? null }),
    'utf8',
  ).toString('base64');
}

export function unpackSignature(signature) {
  if (typeof signature !== 'string' || !signature) return null;
  try {
    const obj = JSON.parse(Buffer.from(signature, 'base64').toString('utf8'));
    if (obj && obj.v === 1 && typeof obj.id === 'string') return obj;
  } catch {
    // Not one of ours (e.g. a genuine Anthropic signature) — caller skips it.
  }
  return null;
}

const EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

// Resolve an incoming Anthropic model id to an upstream OpenAI model + effort.
//  - "gpt-5.6-sol@high" → explicit model with effort override
//  - "gpt-*"            → passthrough at the default effort
//  - "claude-opus-*" etc → mapped via the per-family table
export function resolveModel(modelId, config) {
  const models = config.models;
  if (typeof modelId === 'string') {
    const at = modelId.lastIndexOf('@');
    if (at > 0) {
      const name = modelId.slice(0, at);
      const effort = modelId.slice(at + 1);
      if (EFFORTS.has(effort) && isAvailableModel(name, models)) {
        return { model: name, effort, explicitEffort: true };
      }
      throw new Error(`unsupported or unavailable model id: ${modelId}`);
    }
    const pickerTarget = models.picker?.find((entry) =>
      entry.id === modelId || entry.model === modelId || entry.aliases?.includes(modelId));
    if (pickerTarget) {
      return { model: pickerTarget.model, effort: pickerTarget.effort, explicitEffort: false };
    }
    // Claude's immutable Default row wraps an arbitrary custom model as
    // `claude-${model}` (for example `claude-gpt-5.6-luna`). Treat it as the
    // same catalog target instead of falling through to the global default.
    if (modelId.startsWith('claude-gpt-')) {
      const unwrapped = modelId.slice('claude-'.length);
      const defaultRowTarget = models.picker?.find((entry) => entry.model === unwrapped);
      if (defaultRowTarget) {
        return { model: defaultRowTarget.model, effort: defaultRowTarget.effort, explicitEffort: false };
      }
    }
    for (const [family, target] of Object.entries(models.families || {})) {
      if (modelId === family || modelId.includes(`-${family}-`)) {
        return { model: target.model, effort: target.effort, explicitEffort: false };
      }
    }
    if (modelId.startsWith('gpt-') || /^o\d/.test(modelId)) {
      if (isAvailableModel(modelId, models)) {
        return { model: modelId, effort: models.default.effort, explicitEffort: false };
      }
      throw new Error(`GPT model is not available in the current Codex OAuth catalog: ${modelId}`);
    }
    if (modelId.startsWith('claude-gptcode-gpt-')) {
      const decoded = modelId.slice('claude-gptcode-'.length);
      throw new Error(`GPT model is not available in the current Codex OAuth catalog: ${decoded}`);
    }
    throw new Error(`unsupported or unavailable model id: ${modelId}`);
  }
  return { model: models.default.model, effort: models.default.effort, explicitEffort: false };
}

function isAvailableModel(model, models) {
  return models.picker?.some((entry) => entry.model === model)
    || models.default?.model === model
    || Object.values(models.families || {}).some((entry) => entry.model === model);
}

// Map an Anthropic extended-thinking budget to a reasoning effort tier.
export function effortForBudget(budgetTokens, config) {
  for (const tier of config.reasoning.budgetTiers) {
    if (budgetTokens <= tier.maxBudget) return tier.effort;
  }
  return 'xhigh';
}

export function stopReasonFromResponse(status, incompleteDetails, sawFunctionCall, sawRefusal = false) {
  if (status === 'incomplete' && incompleteDetails?.reason === 'max_output_tokens') {
    return 'max_tokens';
  }
  if (sawRefusal) return 'refusal';
  return sawFunctionCall ? 'tool_use' : 'end_turn';
}

export function usageFromResponse(usage) {
  const cached = usage?.input_tokens_details?.cached_tokens ?? 0;
  const input = Math.max(0, (usage?.input_tokens ?? 0) - cached);
  return {
    input_tokens: input,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: cached,
    output_tokens: usage?.output_tokens ?? 0,
  };
}

// Responses API errors appear in several envelopes depending on whether the
// failure came from an HTTP body, response.failed, or a top-level SSE error.
// Prefer the most specific nested message and never replace it with a generic
// adapter error merely because the envelope changed.
export function messageFromUpstreamEvent(data, fallback = 'upstream error') {
  const candidates = [
    data?.response?.error?.message,
    data?.error?.message,
    data?.message,
    typeof data?.response?.error === 'string' ? data.response.error : null,
    typeof data?.error === 'string' ? data.error : null,
  ];
  return candidates.find((message) => typeof message === 'string' && message.trim()) ?? fallback;
}

export function isContextOverflowMessage(message) {
  return typeof message === 'string' && [
    /prompt\s+is\s+too\s+long/i,
    /input\s+exceeds[^\n]*context\s+window/i,
    /maximum\s+context/i,
    /context[_\s-]*length/i,
    /context\s+window[^\n]*(?:exceed|limit|maximum|too\s+long)/i,
    /too\s+many\s+(?:input\s+)?tokens/i,
  ].some((pattern) => pattern.test(message));
}

export function normalizeContextOverflowMessage(message) {
  if (!isContextOverflowMessage(message) || /prompt\s+is\s+too\s+long/i.test(message)) return message;
  return `Prompt is too long: ${message}`;
}
