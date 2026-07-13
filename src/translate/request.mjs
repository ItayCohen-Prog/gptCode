import { packSignature, unpackSignature, resolveModel, effortForBudget } from './common.mjs';

// Translate an Anthropic Messages API request (what Claude Code sends)
// into an OpenAI Responses API request (what gpt-5.6-sol wants).
export function toOpenAIRequest(req, config) {
  const warnings = [];
  const { model, effort: baseEffort, explicitEffort } = resolveModel(req.model, config);
  const { conversationMessages, messageSystem } = splitSystemMessages(req.messages);

  // Effort precedence (lowest→highest): family/default model mapping <
  // thinking-budget mapping < an explicit @effort suffix < Claude Code's
  // native effort selector (output_config.effort). The native selector wins
  // because gptCode's internal family aliases also use @effort suffixes.
  let effort = baseEffort;
  if (!explicitEffort && req.thinking?.type === 'disabled') effort = 'none';
  if (!explicitEffort && req.thinking?.type === 'enabled' && req.thinking.budget_tokens) {
    effort = effortForBudget(req.thinking.budget_tokens, config);
  }
  const sliderEffort = normalizeEffort(req.output_config?.effort);
  if (sliderEffort) effort = sliderEffort;

  const body = {
    model,
    instructions: buildInstructions(req.system, config, messageSystem),
    input: buildInput(conversationMessages, warnings),
    max_output_tokens: Math.min(req.max_tokens ?? 32000, 128000),
    reasoning: { effort },
    store: false,
    include: ['reasoning.encrypted_content'],
    stream: Boolean(req.stream),
  };
  if (config.reasoning.summary) body.reasoning.summary = config.reasoning.summary;
  if (config.reasoning.mode) body.reasoning.mode = config.reasoning.mode;
  if (config.text.verbosity) body.text = { verbosity: config.text.verbosity };
  if (req.output_config?.format) {
    const format = req.output_config.format;
    if (format.type !== 'json_schema' || !format.schema) {
      throw new Error(`unsupported output_config.format type: ${format.type ?? 'unknown'}`);
    }
    body.text = {
      ...(body.text ?? {}),
      format: {
        type: 'json_schema',
        name: format.name || 'response',
        strict: format.strict !== false,
        schema: format.schema,
      },
    };
  }

  const tools = buildTools(req.tools, warnings);
  if (tools.length) body.tools = tools;

  if (req.tool_choice) {
    const tc = req.tool_choice;
    if (tc.type === 'any') body.tool_choice = 'required';
    else if (tc.type === 'tool') body.tool_choice = { type: 'function', name: tc.name };
    else if (tc.type === 'none') body.tool_choice = 'none';
    else body.tool_choice = 'auto';
    if (tc.disable_parallel_tool_use) body.parallel_tool_calls = false;
  }

  // gpt-5.6 reasoning calls reject sampling params; Claude Code sends
  // temperature=1 by default, so silently drop them.
  if (req.temperature !== undefined || req.top_p !== undefined || req.top_k !== undefined) {
    warnings.push('dropped sampling params (temperature/top_p/top_k)');
  }
  if (req.stop_sequences?.length) {
    throw new Error('stop_sequences are not supported by the Codex Responses backend');
  }
  if (req.metadata?.user_id) {
    body.prompt_cache_key = String(req.metadata.user_id).slice(0, 64);
  }

  return { body, warnings, resolved: { model, effort, explicitEffort } };
}

const EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
const EFFORT_ALIASES = {
  light: 'low', 'extra high': 'xhigh', 'extra-high': 'xhigh', extrahigh: 'xhigh', ultra: 'max', ultracode: 'xhigh',
};
function normalizeEffort(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase().replace(/\s+/g, ' ');
  return EFFORT_ALIASES[v] ?? (EFFORTS.has(v) ? v : null);
}

function buildInstructions(system, config, messageSystem = []) {
  const parts = [];
  if (config.systemPreamble) parts.push(config.systemPreamble);
  if (typeof system === 'string') parts.push(system);
  else if (Array.isArray(system)) {
    for (const block of system) {
      if (block?.type !== 'text') throw new Error(`unsupported system block: ${block?.type ?? 'unknown'}`);
      parts.push(block.text);
    }
  }
  parts.push(...messageSystem);
  return parts.join('\n\n') || undefined;
}

function splitSystemMessages(messages) {
  const conversationMessages = [];
  const messageSystem = [];
  for (const message of messages ?? []) {
    if (message.role !== 'system') {
      conversationMessages.push(message);
      continue;
    }
    const blocks = normalizeContent(message.content);
    for (const block of blocks) {
      if (block.type !== 'text') throw new Error(`unsupported system message block: ${block.type ?? 'unknown'}`);
      messageSystem.push(block.text);
    }
  }
  return { conversationMessages, messageSystem };
}

function buildInput(messages, warnings) {
  const items = [];
  for (const message of messages ?? []) {
    if (message.role === 'user') pushUserMessage(items, message, warnings);
    else if (message.role === 'assistant') pushAssistantMessage(items, message, warnings);
    else throw new Error(`unsupported message role: ${message.role ?? 'unknown'}`);
  }
  return items;
}

function pushUserMessage(items, message, warnings) {
  const content = normalizeContent(message.content);
  let pending = [];
  const flush = () => {
    if (pending.length) items.push({ role: 'user', content: pending });
    pending = [];
  };
  for (const block of content) {
    switch (block.type) {
      case 'text':
        pending.push({ type: 'input_text', text: block.text });
        break;
      case 'image': {
        const url = imageUrlFromSource(block.source);
        if (!url) throw new Error(`unsupported image source: ${block.source?.type ?? 'unknown'}`);
        pending.push({ type: 'input_image', image_url: url });
        break;
      }
      case 'document': {
        const doc = fileFromSource(block.source);
        if (!doc) throw new Error(`unsupported document source: ${block.source?.type ?? 'unknown'}`);
        pending.push(doc);
        break;
      }
      case 'tool_result': {
        flush(); // tool results become their own top-level items, in order
        const { text, images } = flattenToolResult(block);
        items.push({
          type: 'function_call_output',
          call_id: block.tool_use_id,
          output: (block.is_error ? '[tool error] ' : '') + text,
        });
        if (images.length) {
          // The Responses API can't attach images to a function output as
          // reliably across models, so append them as a user message.
          items.push({
            role: 'user',
            content: [
              { type: 'input_text', text: `[Image output of tool call ${block.tool_use_id}]` },
              ...images,
            ],
          });
        }
        break;
      }
      default:
        throw new Error(`unsupported user block: ${block.type ?? 'unknown'}`);
    }
  }
  flush();
}

function pushAssistantMessage(items, message, warnings) {
  const content = normalizeContent(message.content);
  let pendingText = [];
  const flush = () => {
    if (pendingText.length) {
      items.push({
        role: 'assistant',
        content: pendingText.map((text) => ({ type: 'output_text', text })),
      });
    }
    pendingText = [];
  };
  for (const block of content) {
    switch (block.type) {
      case 'thinking': {
        const sig = unpackSignature(block.signature);
        if (sig?.ec) {
          flush();
          items.push({
            type: 'reasoning',
            id: sig.id,
            encrypted_content: sig.ec,
            summary: block.thinking
              ? [{ type: 'summary_text', text: block.thinking }]
              : [],
          });
        } // else: not replayable — drop silently, the model re-derives context
        break;
      }
      case 'redacted_thinking':
        break;
      case 'text':
        pendingText.push(block.text);
        break;
      case 'tool_use':
        flush();
        items.push({
          type: 'function_call',
          call_id: block.id,
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
        });
        break;
      default:
        throw new Error(`unsupported assistant block: ${block.type ?? 'unknown'}`);
    }
  }
  flush();
}

function buildTools(tools, warnings) {
  const out = [];
  for (const tool of tools ?? []) {
    // Custom (client) tools have an input_schema; Anthropic server tools
    // (web_search_*, code_execution_*) have a versioned `type` and no
    // OpenAI equivalent we can round-trip — drop them.
    if (tool.input_schema) {
      if (tool.input_schema.type !== 'object') {
        throw new Error(
          `non-object tool schema for ${tool.name} is not supported across the Claude/Responses tool boundary; ` +
          'use a JSON Schema object at the root',
        );
      }
      out.push({
        type: 'function',
        name: tool.name,
        description: tool.description ?? '',
        parameters: tool.input_schema,
        strict: tool.strict === true,
      });
    } else {
      throw new Error(`unsupported Anthropic server tool: ${tool.type ?? tool.name ?? 'unknown'}`);
    }
  }
  return out;
}

function normalizeContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (Array.isArray(content)) return content;
  throw new Error('message content must be a string or array');
}

function imageUrlFromSource(source) {
  if (!source) return null;
  if (source.type === 'base64') return `data:${source.media_type};base64,${source.data}`;
  if (source.type === 'url') return source.url;
  return null;
}

function fileFromSource(source) {
  if (source?.type === 'base64' && source.media_type === 'application/pdf') {
    return {
      type: 'input_file',
      filename: 'document.pdf',
      file_data: `data:application/pdf;base64,${source.data}`,
    };
  }
  if (source?.type === 'text') {
    return { type: 'input_text', text: source.data };
  }
  return null;
}

function flattenToolResult(block) {
  const images = [];
  if (typeof block.content === 'string') return { text: block.content, images };
  const texts = [];
  for (const part of block.content ?? []) {
    if (part.type === 'text') texts.push(part.text);
    else if (part.type === 'tool_reference' && part.tool_name) {
      // Claude's deferred ToolSearch result: the referenced tool schema is
      // supplied in the next request's tools array; preserve a paired output
      // item so the preceding function call remains valid upstream.
      texts.push(`[Tool reference loaded: ${part.tool_name}]`);
    }
    else if (part.type === 'image') {
      const url = imageUrlFromSource(part.source);
      if (url) images.push({ type: 'input_image', image_url: url });
      else throw new Error(`unsupported tool-result image source: ${part.source?.type ?? 'unknown'}`);
    } else throw new Error(`unsupported tool-result block: ${part.type ?? 'unknown'}`);
  }
  return { text: texts.join('\n'), images };
}

export { packSignature };
