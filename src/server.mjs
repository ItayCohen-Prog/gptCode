import http from 'node:http';
import { once } from 'node:events';
import { loadConfig } from './config.mjs';
import { resolveUpstream } from './auth.mjs';
import { toOpenAIRequest } from './translate/request.mjs';
import { toAnthropicResponse } from './translate/response.mjs';
import { createStreamTranslator, createSSEParser } from './translate/stream.mjs';

const config = loadConfig();
const upstreamAuth = resolveUpstream(config);
const PORT = Number(process.env.GPTCODE_PORT ?? 0);
const HOST = '127.0.0.1';
const DEBUG = process.env.GPTCODE_LOG === 'debug';
const TOKEN = process.env.GPTCODE_TOKEN;
const READY_NONCE = process.env.GPTCODE_READY_NONCE || '';
const ACTIVE_CLIENTS = new Set();
let shuttingDown = false;

if (!TOKEN) throw new Error('GPTCODE_TOKEN is required; start the proxy through the gptcode launcher');

const VALID_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

// The five Codex-style reasoning levels the user picks from, mapped to the
// OpenAI effort values gpt-5.6 accepts. Accepts spelling/spacing variants.
const EFFORT_ALIASES = {
  light: 'low',
  low: 'low',
  medium: 'medium',
  med: 'medium',
  high: 'high',
  'extra high': 'xhigh',
  'extra-high': 'xhigh',
  extrahigh: 'xhigh',
  xhigh: 'xhigh',
  ultra: 'max',
  max: 'max',
  none: 'none',
};
// Canonical OpenAI value → Codex-style display label.
const EFFORT_LABELS = { low: 'Light', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Ultra', none: 'None' };
const EFFORT_LEVELS = ['Light', 'Medium', 'High', 'Extra High', 'Ultra'];

// GPT models the ChatGPT-account codex backend actually accepts (probed).
// These populate the /model picker via gateway model discovery.
const GPT_MODELS = [
  { id: 'gpt-5.6-sol', display_name: 'GPT-5.6 Sol — frontier reasoning' },
  { id: 'gpt-5.6-terra', display_name: 'GPT-5.6 Terra — balanced' },
];

const DISCOVERY_MODELS = [
  { id: 'claude-opus-4-7', display_name: 'Opus (gptCode frontier)' },
  { id: 'claude-sonnet-4-6', display_name: 'Sonnet (gptCode balanced)' },
  { id: 'claude-haiku-4-5', display_name: 'Haiku (gptCode fast)' },
];

// Session-wide runtime overrides, mutated by POST /control (the /effort and
// /gptmodel slash commands). null means "no override — use whatever the
// request itself resolved to" (native picker slider, @suffix, default).
// When set, the override wins for the rest of the session.
const runtime = {
  effort: normalizeEffort(process.env.GPTCODE_EFFORT), // null unless env forces one
  model: process.env.GPTCODE_MODEL || null,
};

function normalizeEffort(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase().replace(/\s+/g, ' ');
  return EFFORT_ALIASES[v] ?? (VALID_EFFORTS.includes(v) ? v : null);
}

function effortLabel(canonical) {
  return canonical ? EFFORT_LABELS[canonical] ?? canonical : null;
}

// Ring buffer of the last N turns, recording BOTH what gptCode sent upstream
// and what the OpenAI backend echoed back in its response object (the
// authoritative model + reasoning.effort that actually served the turn).
const AUDIT = [];
const AUDIT_MAX = 50;

function recordAudit({ requested, sentModel, sentEffort, backend }) {
  const backendEffort = backend?.reasoning?.effort ?? null;
  const entry = {
    at: new Date().toISOString(),
    requestedModel: requested,
    sent: `${sentModel}@${sentEffort}`,
    backendModel: backend?.model ?? null,
    backendEffort,
    backendLevel: effortLabel(backendEffort), // Codex-style label (Ultra, etc.)
    backendMode: backend?.reasoning?.mode ?? null,
    backendReasoningTokens: backend?.usage?.output_tokens_details?.reasoning_tokens ?? null,
  };
  AUDIT.push(entry);
  if (AUDIT.length > AUDIT_MAX) AUDIT.shift();
  log(
    `served: sent ${entry.sent} → backend confirmed ${entry.backendModel}@${entry.backendEffort}` +
      (entry.backendReasoningTokens != null ? ` (${entry.backendReasoningTokens} reasoning tokens)` : ''),
  );
  return entry;
}

function log(...args) {
  console.error(`[gptcode ${new Date().toISOString()}]`, ...args);
}

const ERROR_TYPES = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  403: 'permission_error',
  404: 'not_found_error',
  429: 'rate_limit_error',
  529: 'overloaded_error',
};

function sendError(res, status, message) {
  const type = ERROR_TYPES[status] ?? 'api_error';
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type, message } }));
}

function authorized(req) {
  const key = req.headers['x-api-key'] || (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  return typeof key === 'string' && key.length > 0 && key === TOKEN;
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > config.server.maxBodyBytes) {
      const error = new Error(`request body exceeds ${config.server.maxBodyBytes} bytes`);
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch (error) {
    const wrapped = new Error(`invalid JSON request body: ${error.message}`);
    wrapped.statusCode = 400;
    throw wrapped;
  }
}

async function callUpstream(body, { signal }) {
  const url = `${upstreamAuth.baseUrl.replace(/\/$/, '')}/responses`;
  let lastError;
  let forceRefresh = false;
  for (let attempt = 0; attempt <= config.upstream.maxRetries; attempt++) {
    const headers = {
      'content-type': 'application/json',
      ...(await upstreamAuth.headers(forceRefresh)),
    };
    forceRefresh = false;
    const controller = new AbortController();
    const abortFromClient = () => controller.abort(signal?.reason ?? new Error('downstream client disconnected'));
    if (signal?.aborted) abortFromClient();
    else signal?.addEventListener('abort', abortFromClient, { once: true });
    const timer = setTimeout(() => controller.abort(), config.upstream.timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortFromClient);
    };
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (res.status === 401 && upstreamAuth.kind === 'codex-oauth' && attempt < config.upstream.maxRetries) {
        cleanup();
        log('upstream 401, asking Codex CLI to refresh OAuth');
        await res.body?.cancel?.().catch(() => {});
        forceRefresh = true;
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < config.upstream.maxRetries) {
        cleanup();
        const requestedDelay = Number(res.headers.get('retry-after')) || 2 ** attempt;
        const retryAfter = Math.min(Math.max(requestedDelay, 0), 30);
        log(`upstream ${res.status}, retrying in ${retryAfter}s (attempt ${attempt + 1})`);
        await res.body?.cancel?.().catch(() => {});
        await abortableDelay(retryAfter * 1000, signal);
        continue;
      }
      res.cleanupUpstream = cleanup;
      res.abortUpstream = () => controller.abort();
      return res;
    } catch (err) {
      cleanup();
      lastError = err;
      if (signal?.aborted) throw err;
      if (attempt < config.upstream.maxRetries) {
        await abortableDelay(1000 * 2 ** attempt, signal);
      }
    }
  }
  throw lastError ?? new Error('upstream request failed');
}

function abortableDelay(milliseconds, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('downstream client disconnected'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, milliseconds);
    const abort = () => done(signal.reason ?? new Error('downstream client disconnected'));
    function done(error) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    }
    signal?.addEventListener('abort', abort, { once: true });
  });
}

async function upstreamErrorMessage(res) {
  try {
    const data = await res.json();
    let message = data?.error?.message ?? JSON.stringify(data);
    if (/context.length|too long|maximum context/i.test(message)) {
      message = `prompt is too long: ${message}`;
    }
    return message;
  } catch {
    return `upstream error (HTTP ${res.status})`;
  }
}

async function handleMessages(req, res) {
  const client = new AbortController();
  ACTIVE_CLIENTS.add(client);
  const abortClient = () => {
    if (!res.writableEnded) client.abort(new Error('downstream client disconnected'));
  };
  req.once('aborted', abortClient);
  res.once('close', abortClient);
  res.once('close', () => ACTIVE_CLIENTS.delete(client));

  const anthReq = await readBody(req);
  let translated;
  try {
    translated = toOpenAIRequest(anthReq, config);
  } catch (err) {
    return sendError(res, 400, `gptcode request translation failed: ${err.message}`);
  }
  const { body, warnings, resolved } = translated;
  // Spawned subagents (Task tool, and the agents a Workflow fans out) are
  // stamped `cc_is_subagent=true` in their system prompt by Claude Code.
  // Pin them to a fixed model+effort (default gpt-5.6-sol @ medium) so they
  // stay economical regardless of the main session's Ultracode-effort slider
  // or /effort override. This is the highest-priority rule.
  const isSubagent = /(?:^|\n)x-anthropic-billing-header:[^\n]*\bcc_is_subagent=true(?:;|\s|$)/i.test(body.instructions || '');
  if (isSubagent && config.subagent?.force !== false) {
    body.model = config.subagent.model;
    body.reasoning.effort = config.subagent.effort;
    resolved.model = config.subagent.model;
    resolved.effort = config.subagent.effort;
    resolved.subagent = true;
  } else {
    // /gptmodel and /effort session overrides apply to the main loop.
    if (runtime.model) {
      body.model = runtime.model;
      resolved.model = runtime.model;
    }
    if (runtime.effort) {
      body.reasoning.effort = runtime.effort;
      resolved.effort = runtime.effort;
    }
  }
  if (warnings.length && DEBUG) log('warnings:', [...new Set(warnings)].join('; '));
  if (process.env.GPTCODE_DUMP) {
    const { writeFileSync, mkdirSync } = await import('node:fs');
    mkdirSync(process.env.GPTCODE_DUMP, { recursive: true });
    writeFileSync(
      `${process.env.GPTCODE_DUMP}/req-${Date.now()}-${Math.floor(Math.random() * 1e6)}.json`,
      JSON.stringify(body, null, 2),
    );
  }
  const clientWantsStream = Boolean(body.stream);
  upstreamAuth.adjustBody(body);
  log(`→ ${resolved.model} effort=${resolved.effort}${resolved.subagent ? ' [subagent]' : ''} stream=${clientWantsStream} msgs=${anthReq.messages?.length ?? 0}`);

  let upstream;
  try {
    upstream = await callUpstream(body, { signal: client.signal });
  } catch (err) {
    req.removeListener('aborted', abortClient);
    res.removeListener('close', abortClient);
    if (client.signal.aborted || res.destroyed) return;
    return sendError(res, 529, `cannot reach upstream: ${err.message}`);
  }

  if (!upstream.ok) {
    const message = await upstreamErrorMessage(upstream).finally(() => upstream.cleanupUpstream?.());
    req.removeListener('aborted', abortClient);
    res.removeListener('close', abortClient);
    log(`upstream error ${upstream.status}: ${message.slice(0, 300)}`);
    const status = [400, 401, 403, 404, 429].includes(upstream.status) ? upstream.status : 500;
    return sendError(res, status, message);
  }

  const audit = {
    requested: anthReq.model,
    sentModel: body.model,
    sentEffort: body.reasoning.effort,
    backend: null,
  };

  if (!clientWantsStream) {
    try {
      const data = body.stream
        ? await aggregateStream(upstream)
        : await upstream.json();
      audit.backend = data;
      recordAudit(audit);
      return respondJson(res, toAnthropicResponse(data, anthReq.model));
    } catch (error) {
      if (!client.signal.aborted && !res.destroyed) return sendError(res, 500, `upstream response translation failed: ${error.message}`);
    } finally {
      upstream.cleanupUpstream?.();
      req.removeListener('aborted', abortClient);
      res.removeListener('close', abortClient);
    }
    return;
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const translator = createStreamTranslator(anthReq.model);
  const parse = createSSEParser();
  const decoder = new TextDecoder();
  const write = async (events) => {
    for (const { event, data } of events) {
      if (!res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)) {
        await Promise.race([
          once(res, 'drain'),
          once(res, 'close').then(() => { throw new Error('downstream client disconnected'); }),
        ]);
      }
    }
  };
  const handleParsed = async ({ event, data }) => {
    if (DEBUG) log('  ⇢', event);
    if ((event === 'response.completed' || event === 'response.incomplete') && data.response) {
      audit.backend = data.response;
    }
    await write(translator.handleEvent(event, data));
  };
  try {
    for await (const chunk of upstream.body) {
      for (const event of parse(decoder.decode(chunk, { stream: true }))) await handleParsed(event);
    }
    for (const event of parse(decoder.decode())) await handleParsed(event);
    for (const event of parse.end()) await handleParsed(event);
    await write(translator.finish());
  } catch (err) {
    log(`stream error: ${err.message}`);
    if (!client.signal.aborted && !res.destroyed) await write(translator.finish());
  } finally {
    recordAudit(audit);
    upstream.cleanupUpstream?.();
    req.removeListener('aborted', abortClient);
    res.removeListener('close', abortClient);
    if (!res.destroyed) res.end();
  }
}

// Collapse an SSE Responses stream into its final response object, for
// clients that asked for JSON while the upstream only streams.
async function aggregateStream(upstream) {
  const parse = createSSEParser();
  const decoder = new TextDecoder();
  // The codex backend returns "output": [] in its terminal event when
  // store=false, so collect the completed items from the stream instead.
  const items = new Map();
  const handleParsed = ({ event, data }) => {
    if (event === 'response.output_item.done' && data.item) {
      const index = Number.isInteger(data.output_index) ? data.output_index : items.size;
      items.set(index, data.item);
    }
    if (event === 'response.completed' || event === 'response.incomplete') {
      const response = data.response ?? {};
      if (!response.output?.length) response.output = [...items.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
      return { terminal: response };
    }
    if (event === 'response.failed') throw new Error(data.response?.error?.message ?? 'upstream response failed');
    if (event === 'error') throw new Error(data.message ?? 'upstream error');
    return null;
  };
  for await (const chunk of upstream.body) {
    for (const event of parse(decoder.decode(chunk, { stream: true }))) {
      const result = handleParsed(event);
      if (result?.terminal) return result.terminal;
    }
  }
  const finalEvents = [...parse(decoder.decode()), ...parse.end()];
  for (const event of finalEvents) {
    const result = handleParsed(event);
    if (result?.terminal) return result.terminal;
  }
  throw new Error('upstream stream ended without a terminal event');
}

function respondJson(res, data, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

// Claude Code calls this for context accounting; a chars/4 estimate keeps
// its compaction heuristics working without a tokenizer dependency.
async function handleCountTokens(req, res) {
  const body = await readBody(req);
  const size = JSON.stringify({ ...body, model: undefined }).length + (config.systemPreamble?.length ?? 0);
  respondJson(res, { input_tokens: Math.max(1, Math.ceil(size / 4)) });
}

function handleModels(res) {
  if (DEBUG) log('GET /v1/models (gateway model discovery)');
  const now = new Date().toISOString();
  respondJson(res, {
    data: DISCOVERY_MODELS.map((m) => ({
      id: m.id,
      display_name: m.display_name,
      created_at: now,
      type: 'model',
    })),
    has_more: false,
    first_id: DISCOVERY_MODELS[0].id,
    last_id: DISCOVERY_MODELS[DISCOVERY_MODELS.length - 1].id,
  });
}

// Runtime control plane for the /effort and /gptmodel slash commands.
async function handleControl(req, res) {
  if (req.method === 'GET') {
    return respondJson(res, controlState());
  }
  const body = await readBody(req);
  const changes = [];
  if (body.effort !== undefined) {
    if (body.effort === null || body.effort === '' || body.effort === 'auto') {
      runtime.effort = null; // clear override — request-level effort takes back over
      changes.push('effort=auto');
    } else {
      const effort = normalizeEffort(body.effort);
      if (!effort) {
        return sendError(res, 400, `invalid reasoning level "${body.effort}" — use one of: ${EFFORT_LEVELS.join(', ')}, or "auto"`);
      }
      runtime.effort = effort;
      changes.push(`effort=${effortLabel(effort)}`);
    }
  }
  if (body.model !== undefined) {
    if (body.model === null || body.model === '' || body.model === 'default') {
      runtime.model = null;
      changes.push('model=default');
    } else {
      const known = GPT_MODELS.find((m) => m.id === body.model);
      if (!known) {
        return sendError(res, 400, `unknown model "${body.model}" — choose from: ${GPT_MODELS.map((m) => m.id).join(', ')}`);
      }
      runtime.model = body.model;
      changes.push(`model=${body.model}`);
    }
  }
  if (changes.length) log(`control: ${changes.join(' ')}`);
  respondJson(res, { ok: true, applied: changes, ...controlState() });
}

function controlState() {
  return {
    reasoning: runtime.effort
      ? effortLabel(runtime.effort)
      : 'Auto (follows the /model slider; Medium by default)',
    effort: runtime.effort ?? 'auto',
    effortOverride: runtime.effort,
    model: runtime.model ?? config.models.default.model,
    modelOverride: runtime.model,
    levels: EFFORT_LEVELS,
    models: GPT_MODELS.map((m) => m.id),
  };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${HOST}:${PORT}`);
    if (!authorized(req)) return sendError(res, 401, 'invalid gptcode proxy token');
    if (req.method === 'GET' && url.pathname === '/healthz') {
      if (READY_NONCE && req.headers['x-gptcode-nonce'] !== READY_NONCE) {
        return sendError(res, 401, 'invalid readiness nonce');
      }
      return respondJson(res, { ok: true, service: 'gptcode', nonce: READY_NONCE });
    }
    if (req.method === 'POST' && url.pathname === '/v1/messages') return await handleMessages(req, res);
    if (req.method === 'POST' && url.pathname === '/v1/messages/count_tokens') {
      return await handleCountTokens(req, res);
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') return handleModels(res);
    if (url.pathname === '/control' && (req.method === 'GET' || req.method === 'POST')) {
      return await handleControl(req, res);
    }
    if (req.method === 'GET' && url.pathname === '/audit') {
      const n = Math.min(Number(url.searchParams.get('n')) || 10, AUDIT_MAX);
      return respondJson(res, { entries: AUDIT.slice(-n) });
    }
    return sendError(res, 404, `no route: ${req.method} ${url.pathname}`);
  } catch (err) {
    log(`request failed: ${err.stack}`);
    if (!res.headersSent) sendError(res, err.statusCode ?? 500, err.message);
    else res.end();
  }
});

export { server };

server.listen(PORT, HOST, () => {
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : PORT;
  log(`gptCode proxy listening on http://${HOST}:${port} (${config.models.default.model})`);
  log(`upstream auth: ${upstreamAuth.label}`);
  process.send?.({ type: 'gptcode-ready', port, nonce: READY_NONCE });
});

server.on('error', (error) => {
  log(`server error: ${error.message}`);
  process.send?.({ type: 'gptcode-error', message: error.message });
});

function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const client of ACTIVE_CLIENTS) client.abort(new Error(`proxy shutting down (${reason})`));
  server.closeIdleConnections?.();
  const force = setTimeout(() => {
    server.closeAllConnections?.();
    process.exit(0);
  }, 5_000);
  force.unref();
  server.close(() => {
    clearTimeout(force);
    process.exit(0);
  });
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => shutdown(signal));
}
