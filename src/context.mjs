const CLEARED_TOOL_RESULT = '[Tool result cleared by Claude Code context management]';

// Claude Code sends Anthropic's standard context_management contract. The
// Codex Responses endpoint does not understand that field, so apply the same
// edits at the protocol boundary while leaving Claude Code's saved transcript
// untouched. This is intentionally not a second compactor: Claude Code still
// owns summary generation, /compact, retry timing, and session state.
export function adaptContextForGpt(request, { systemPreamble = '' } = {}) {
  if (!request || typeof request !== 'object' || !Array.isArray(request.messages)) {
    return { request, diagnostics: emptyAdaptationDiagnostics(), contextManagement: null };
  }
  const edits = Array.isArray(request.context_management?.edits)
    ? request.context_management.edits
    : [];
  if (!edits.length) {
    return { request, diagnostics: emptyAdaptationDiagnostics(), contextManagement: null };
  }

  const accounting = { systemPreamble };
  const originalInputTokens = analyzeContext(request, accounting).estimatedTokens;
  let current = request;
  const appliedEdits = [];
  for (const edit of edits) {
    let result = null;
    if (edit?.type === 'clear_thinking_20251015') result = clearThinking(current, edit, accounting);
    else if (edit?.type === 'clear_tool_uses_20250919') result = clearToolUses(current, edit, accounting);
    else throw contextManagementError(
      `unsupported context_management edit: ${edit?.type ?? 'unknown'}; ` +
      'gptCode will not replace Claude Code compaction with a custom summarizer',
    );
    if (!result?.applied) continue;
    current = result.request;
    appliedEdits.push(result.applied);
  }

  const clearedInputTokens = appliedEdits.reduce((sum, edit) => sum + edit.cleared_input_tokens, 0);
  return {
    request: current,
    diagnostics: {
      contextManagementEditsRequested: edits.length,
      contextManagementEditsApplied: appliedEdits.length,
      contextManagementEditsUnsupported: 0,
      clearedInputTokens,
      clearedToolUses: appliedEdits.reduce((sum, edit) => sum + (edit.cleared_tool_uses ?? 0), 0),
      clearedThinkingTurns: appliedEdits.reduce((sum, edit) => sum + (edit.cleared_thinking_turns ?? 0), 0),
    },
    contextManagement: {
      originalInputTokens,
      appliedEdits,
    },
  };
}

function clearToolUses(request, edit, accounting) {
  const interactions = collectToolInteractions(request);
  const trigger = edit.trigger ?? { type: 'input_tokens', value: 100_000 };
  const currentTokens = analyzeContext(request, accounting).estimatedTokens;
  const triggered = trigger.type === 'tool_uses'
    ? interactions.length > positiveInteger(trigger.value, 100_000)
    : currentTokens > positiveInteger(trigger.value, 100_000);
  if (!triggered) return null;

  const excluded = new Set(Array.isArray(edit.exclude_tools) ? edit.exclude_tools : []);
  const eligible = interactions.filter((item) => item.result && !excluded.has(item.name));
  const keep = positiveInteger(edit.keep?.value, 3, { allowZero: true });
  const candidates = eligible.slice(0, Math.max(0, eligible.length - keep));
  if (!candidates.length) return null;

  const replacements = new Map();
  for (const item of candidates) {
    const clearedResult = { ...item.result.block, content: CLEARED_TOOL_RESULT };
    replacements.set(`${item.result.messageIndex}:${item.result.blockIndex}`, clearedResult);
    if (edit.clear_tool_inputs === true && item.use) {
      const clearedUse = { ...item.use.block, input: {} };
      replacements.set(`${item.use.messageIndex}:${item.use.blockIndex}`, clearedUse);
    }
  }
  const editedRequest = replaceBlocks(request, replacements);
  const clearedInputTokens = Math.max(
    0,
    currentTokens - analyzeContext(editedRequest, accounting).estimatedTokens,
  );
  const clearAtLeast = edit.clear_at_least?.type === 'input_tokens'
    ? positiveInteger(edit.clear_at_least.value, 0, { allowZero: true })
    : 0;
  if (clearedInputTokens < clearAtLeast) return null;

  return {
    request: editedRequest,
    applied: {
      type: 'clear_tool_uses_20250919',
      cleared_tool_uses: candidates.length,
      cleared_input_tokens: clearedInputTokens,
    },
  };
}

function clearThinking(request, edit, accounting) {
  if (edit.keep == null) {
    throw contextManagementError(
      'clear_thinking_20251015 requires an explicit keep value for GPT models; ' +
      'gptCode cannot safely infer Claude model-class defaults',
    );
  }
  if (edit.keep === 'all') return null;
  if (edit.keep?.type !== 'thinking_turns') return null;
  const keep = positiveInteger(edit.keep.value, 1);
  const turns = [];
  for (const [messageIndex, message] of request.messages.entries()) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
    const blockIndexes = message.content
      .map((block, blockIndex) => block?.type === 'thinking' ? blockIndex : -1)
      .filter((index) => index >= 0);
    if (blockIndexes.length) turns.push({ messageIndex, blockIndexes });
  }
  const toClear = turns.slice(0, Math.max(0, turns.length - keep));
  if (!toClear.length) return null;
  const removals = new Set(toClear.flatMap((turn) =>
    turn.blockIndexes.map((blockIndex) => `${turn.messageIndex}:${blockIndex}`)));
  const editedRequest = replaceBlocks(request, new Map(), removals);
  const clearedInputTokens = Math.max(
    0,
    analyzeContext(request, accounting).estimatedTokens - analyzeContext(editedRequest, accounting).estimatedTokens,
  );
  return {
    request: editedRequest,
    applied: {
      type: 'clear_thinking_20251015',
      cleared_thinking_turns: toClear.length,
      cleared_input_tokens: clearedInputTokens,
    },
  };
}

function collectToolInteractions(request) {
  const byId = new Map();
  const ordered = [];
  for (const [messageIndex, message] of request.messages.entries()) {
    if (!Array.isArray(message?.content)) continue;
    for (const [blockIndex, block] of message.content.entries()) {
      if (block?.type === 'tool_use' && typeof block.id === 'string') {
        const interaction = {
          id: block.id,
          name: block.name,
          use: { messageIndex, blockIndex, block },
          result: null,
        };
        byId.set(block.id, interaction);
        ordered.push(interaction);
      } else if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        const interaction = byId.get(block.tool_use_id);
        if (interaction) interaction.result = { messageIndex, blockIndex, block };
      }
    }
  }
  return ordered;
}

function replaceBlocks(request, replacements, removals = new Set()) {
  const messages = request.messages.map((message, messageIndex) => {
    if (!Array.isArray(message?.content)) return message;
    let changed = false;
    const content = [];
    for (const [blockIndex, block] of message.content.entries()) {
      const key = `${messageIndex}:${blockIndex}`;
      if (removals.has(key)) {
        changed = true;
        continue;
      }
      const replacement = replacements.get(key);
      if (replacement) changed = true;
      content.push(replacement ?? block);
    }
    return changed ? { ...message, content } : message;
  });
  return { ...request, messages };
}

function positiveInteger(value, fallback, { allowZero = false } = {}) {
  return Number.isInteger(value) && (allowZero ? value >= 0 : value > 0) ? value : fallback;
}

function contextManagementError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

export function estimateContextTokens(value) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  if (!serialized) return 1;
  const punctuation = countMatches(serialized, /[^\p{L}\p{N}\s]/gu);
  const nonAscii = countMatches(serialized, /[^\x00-\x7f]/g);
  const punctuationRatio = punctuation / serialized.length;
  // English prose trends toward four characters/token. JSON, Markdown, code,
  // paths, and schemas tokenize more densely, so lower that ratio as structural
  // punctuation grows. This is deliberately conservative near the context edge.
  const charsPerToken = Math.max(3, Math.min(4, 4 - punctuationRatio * 7.5));
  return Math.max(1, Math.ceil(serialized.length / charsPerToken + nonAscii / 4));
}

export function analyzeContext(request, { systemPreamble = '', adaptation = {} } = {}) {
  const withoutModel = { ...request, model: undefined };
  const media = { estimatedTokens: 0, binaryCharactersExcluded: 0 };
  const serialized = `${serializeWithoutBinaryText(withoutModel, media)}${systemPreamble || ''}`;
  const largestBlock = findLargestTextBlock(request);
  return {
    totalCharacters: serialized.length,
    estimatedTokens: estimateContextTokens(serialized) + media.estimatedTokens,
    estimatedMediaTokens: media.estimatedTokens,
    binaryCharactersExcluded: media.binaryCharactersExcluded,
    largestBlock,
    contextManagementEditsRequested: adaptation.contextManagementEditsRequested ?? 0,
    contextManagementEditsApplied: adaptation.contextManagementEditsApplied ?? 0,
    contextManagementEditsUnsupported: adaptation.contextManagementEditsUnsupported ?? 0,
    clearedInputTokens: adaptation.clearedInputTokens ?? 0,
    clearedToolUses: adaptation.clearedToolUses ?? 0,
    clearedThinkingTurns: adaptation.clearedThinkingTurns ?? 0,
  };
}

function serializeWithoutBinaryText(value, media) {
  const mediaSources = collectSupportedMediaSources(value);
  return JSON.stringify(value, function replaceBinaryData(key, current) {
    if (key !== 'data' || typeof current !== 'string' || !mediaSources.has(this)) return current;
    const mediaType = String(this.media_type || '');
    const bytes = Math.floor(current.replace(/\s/g, '').length * 3 / 4);
    media.binaryCharactersExcluded += current.length;
    if (mediaType.startsWith('image/')) media.estimatedTokens += 3_000;
    else media.estimatedTokens += 4_000 + Math.ceil(bytes / 100);
    return `[${mediaType} base64 omitted from text estimate; ${bytes} bytes]`;
  });
}

function collectSupportedMediaSources(request) {
  const sources = new WeakSet();
  const collectBlock = (block) => {
    if (!block || typeof block !== 'object') return;
    const source = block.source;
    if (source?.type === 'base64' && (
      (block.type === 'image' && String(source.media_type).startsWith('image/')) ||
      (block.type === 'document' && source.media_type === 'application/pdf')
    )) sources.add(source);
  };
  for (const message of Array.isArray(request?.messages) ? request.messages : []) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      collectBlock(block);
      if (block?.type === 'tool_result' && Array.isArray(block.content)) {
        for (const part of block.content) collectBlock(part);
      }
    }
  }
  return sources;
}

function findLargestTextBlock(request) {
  let largest = { kind: 'none', characters: 0 };
  const consider = (kind, text) => {
    if (typeof text === 'string' && text.length > largest.characters) {
      largest = { kind, characters: text.length };
    }
  };
  if (!request || typeof request !== 'object') return largest;
  if (typeof request.system === 'string') consider('system', request.system);
  else if (Array.isArray(request.system)) for (const block of request.system) consider('system', block?.text);
  for (const message of Array.isArray(request.messages) ? request.messages : []) {
    if (!message || typeof message !== 'object') continue;
    if (typeof message.content === 'string') consider(`${message.role}-text`, message.content);
    else if (Array.isArray(message.content)) {
      for (const block of message.content) consider(`${message.role}-${block?.type ?? 'block'}`, block?.text);
    }
  }
  for (const tool of Array.isArray(request.tools) ? request.tools : []) {
    consider('tool-description', tool?.description);
    if (tool?.input_schema) consider('tool-schema', JSON.stringify(tool.input_schema));
  }
  return largest;
}

function countMatches(text, pattern) {
  pattern.lastIndex = 0;
  let count = 0;
  while (pattern.exec(text)) count++;
  pattern.lastIndex = 0;
  return count;
}

function emptyAdaptationDiagnostics() {
  return {
    contextManagementEditsRequested: 0,
    contextManagementEditsApplied: 0,
    contextManagementEditsUnsupported: 0,
    clearedInputTokens: 0,
    clearedToolUses: 0,
    clearedThinkingTurns: 0,
  };
}
