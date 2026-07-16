import http from 'node:http';
import { once } from 'node:events';
import { loadConfig } from './config.mjs';
import { resolveUpstream } from './auth.mjs';
import { closestSupportedEffort, reconcileConfigWithCatalog } from './models.mjs';
import { toOpenAIRequest } from './translate/request.mjs';
import { toAnthropicResponse } from './translate/response.mjs';
import { createStreamTranslator, createSSEParser } from './translate/stream.mjs';
import {
  isContextOverflowMessage,
  messageFromUpstreamEvent,
  normalizeContextOverflowMessage,
} from './translate/common.mjs';
import { adaptContextForGpt, analyzeContext } from './context.mjs';

const config = loadConfig();
const modelCatalog = readModelCatalog(config.models.picker);
reconcileConfigWithCatalog(config, modelCatalog);
config.models.picker = modelCatalog;
const upstreamAuth = resolveUpstream(config);
const PORT = Number(process.env.GPTCODE_PORT ?? 0);
const HOST = '127.0.0.1';
const DEBUG = process.env.GPTCODE_LOG === 'debug';
const TOKEN = process.env.GPTCODE_TOKEN;
const READY_NONCE = process.env.GPTCODE_READY_NONCE || '';
const ACTIVE_CLIENTS = new Set();
let shuttingDown = false;
let latestContextAudit = null;

if (!TOKEN) throw new Error('GPTCODE_TOKEN is required; start the proxy through the gptcode launcher');

// Canonical OpenAI value → Codex-style display label.
const EFFORT_LABELS = { low: 'Light', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Ultra', none: 'None' };

// GPT models the ChatGPT-account Codex backend actually accepts (probed).
const INITIAL_MODEL = process.env.GPTCODE_INITIAL_MODEL || config.models.default.model;

const GPT_MODELS = [...new Map(
  modelCatalog.map((entry) => [entry.model, { id: entry.model, display_name: entry.displayName }]),
).values()];

// The active target is the native custom-model row so the startup card can use
// its raw GPT ID. Gateway discovery supplies every other account model.
const DISCOVERY_MODELS = modelCatalog.filter((entry) => entry.model !== INITIAL_MODEL).map((entry) => ({
  id: entry.id,
  display_name: entry.displayName,
  description: entry.description,
}));

function readModelCatalog(fallback) {
  try {
    const parsed = JSON.parse(process.env.GPTCODE_MODEL_CATALOG || 'null');
    return Array.isArray(parsed) && parsed.length ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function effortLabel(canonical) {
  return canonical ? EFFORT_LABELS[canonical] ?? canonical : null;
}

// Ring buffer of the last N turns, recording BOTH what gptCode sent upstream
// and what the OpenAI backend echoed back in its response object (the
// authoritative model + reasoning.effort that actually served the turn).
const AUDIT = [];
const SUBAGENT_AUDIT = [];
const AUDIT_MAX = 50;

function recordAudit({ requested, sentModel, sentEffort, backend, background = false, subagent = false }) {
  const backendEffort = backend?.reasoning?.effort ?? null;
  const entry = {
    at: new Date().toISOString(),
    requestedModel: requested,
    sentModel,
    sentEffort,
    sent: `${sentModel}@${sentEffort}`,
    backendModel: backend?.model ?? null,
    backendEffort,
    backendLevel: effortLabel(backendEffort), // Codex-style label (Ultra, etc.)
    backendMode: backend?.reasoning?.mode ?? null,
    backendReasoningTokens: backend?.usage?.output_tokens_details?.reasoning_tokens ?? null,
    background,
    subagent,
  };
  if (subagent) {
    SUBAGENT_AUDIT.push(entry);
    if (SUBAGENT_AUDIT.length > AUDIT_MAX) SUBAGENT_AUDIT.shift();
  } else if (!background) {
    AUDIT.push(entry);
    if (AUDIT.length > AUDIT_MAX) AUDIT.shift();
  }
  log(
    `served${background ? ' [background]' : ''}: sent ${entry.sent} → backend confirmed ${entry.backendModel}@${entry.backendEffort}` +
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
    return normalizeContextOverflowMessage(message);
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

  const rawAnthReq = await readBody(req);
  const systemPreamble = config.systemPreamble || '';
  const adapted = adaptContextForGpt(rawAnthReq, { systemPreamble });
  const anthReq = adapted.request;
  latestContextAudit = {
    at: new Date().toISOString(),
    source: 'messages',
    ...analyzeContext(anthReq, {
      systemPreamble,
      adaptation: adapted.diagnostics,
    }),
  };
  if (DEBUG) {
    log('request metadata:', JSON.stringify({
      model: anthReq?.model,
      effort: anthReq?.output_config?.effort ?? null,
      thinking: anthReq?.thinking?.type ?? null,
      thinkingBudget: anthReq?.thinking?.budget_tokens ?? null,
      roles: anthReq?.messages?.map?.((message) => message?.role) ?? [],
      context: latestContextAudit,
    }));
  }
  let translated;
  try {
    translated = toOpenAIRequest(anthReq, config);
  } catch (err) {
    return sendError(res, 400, `gptcode request translation failed: ${err.message}`);
  }
  const { body, warnings, resolved } = translated;
  // Spawned subagents (Task tool, and the agents a Workflow fans out) are
  // stamped `cc_is_subagent=true` in their system prompt by Claude Code.
  // Default behavior preserves Claude's native inheritance and per-agent
  // choices. An explicit subagent.force:true config is the only worker-level
  // request override.
  const isSubagent = /(?:^|\n)x-anthropic-billing-header:[^\n]*\bcc_is_subagent=true(?:;|\s|$)/i.test(body.instructions || '');
  const internalBackgroundEfforts = new Map([
    [`${config.models.families.sonnet.model}@${config.models.families.sonnet.effort}`, config.models.families.sonnet.effort],
    [`${config.models.families.haiku.model}@${config.models.families.haiku.effort}`, config.models.families.haiku.effort],
  ]);
  const internalBackgroundEffort = !isSubagent ? internalBackgroundEfforts.get(anthReq.model) : null;
  resolved.subagent = isSubagent;
  if (isSubagent && config.subagent?.force !== false) {
    body.model = config.subagent.model;
    body.reasoning.effort = config.subagent.effort;
    resolved.model = config.subagent.model;
    resolved.effort = config.subagent.effort;
  }
  if (internalBackgroundEffort) {
    body.reasoning.effort = internalBackgroundEffort;
    resolved.effort = internalBackgroundEffort;
  }
  const target = modelCatalog.find((entry) => entry.model === body.model);
  if (target?.supportedEfforts?.length && !target.supportedEfforts.includes(body.reasoning.effort)) {
    const requestedEffort = body.reasoning.effort;
    const effectiveEffort = closestSupportedEffort(requestedEffort, target.supportedEfforts);
    body.reasoning.effort = effectiveEffort;
    resolved.effort = effectiveEffort;
    warnings.push(
      `${body.model} does not offer ${requestedEffort}; using its highest compatible effort ${effectiveEffort}`,
    );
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
    const status = isContextOverflowMessage(message)
      ? 400
      : ([400, 401, 403, 404, 429].includes(upstream.status) ? upstream.status : 500);
    return sendError(res, status, message);
  }

  const audit = {
    requested: anthReq.model,
    sentModel: body.model,
    sentEffort: body.reasoning.effort,
    backend: null,
    // Claude's own low-cost label/accounting probes use the effort-qualified
    // family aliases exported by the launcher. Direct CLI suffixes are
    // normalized at the launcher boundary, so these exact IDs are internal.
    background: resolved.subagent || Boolean(internalBackgroundEffort),
    subagent: resolved.subagent,
  };

  if (!clientWantsStream) {
    try {
      const data = body.stream
        ? await aggregateStream(upstream)
        : await upstream.json();
      audit.backend = data;
      recordAudit(audit);
      const contextManagement = adapted.contextManagement
        ? { applied_edits: adapted.contextManagement.appliedEdits }
        : null;
      return respondJson(res, toAnthropicResponse(data, anthReq.model, contextManagement));
    } catch (error) {
      if (!client.signal.aborted && !res.destroyed) {
        const message = isContextOverflowMessage(error.message)
          ? normalizeContextOverflowMessage(error.message)
          : `upstream response translation failed: ${error.message}`;
        return sendError(res, isContextOverflowMessage(message) ? 400 : 500, message);
      }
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
  const contextManagement = adapted.contextManagement
    ? { applied_edits: adapted.contextManagement.appliedEdits }
    : null;
  const translator = createStreamTranslator(anthReq.model, contextManagement);
  const parse = createSSEParser();
  const decoder = new TextDecoder();
  let lastDownstreamWriteAt = Date.now();
  const write = async (events) => {
    for (const { event, data } of events) {
      if (!res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)) {
        await Promise.race([
          once(res, 'drain'),
          once(res, 'close').then(() => { throw new Error('downstream client disconnected'); }),
        ]);
      }
      lastDownstreamWriteAt = Date.now();
    }
  };
  const heartbeat = setInterval(() => {
    if (res.destroyed || res.writableEnded) return;
    if (Date.now() - lastDownstreamWriteAt < config.server.heartbeatMs) return;
    res.write(`event: ping\ndata: ${JSON.stringify({ type: 'ping' })}\n\n`);
    lastDownstreamWriteAt = Date.now();
  }, config.server.heartbeatMs);
  heartbeat.unref?.();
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
    clearInterval(heartbeat);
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
    if (event === 'response.failed') throw new Error(messageFromUpstreamEvent(data, 'upstream response failed'));
    if (event === 'error') throw new Error(messageFromUpstreamEvent(data));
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

// Claude Code calls this for context accounting. Use the same adapted request
// that will reach GPT, then account conservatively for code/JSON/Markdown being
// denser than ordinary prose. This keeps native compaction decisions aligned
// with the actual upstream request without truncating any conversation turns.
async function handleCountTokens(req, res) {
  const rawBody = await readBody(req);
  const systemPreamble = config.systemPreamble || '';
  const originalAudit = analyzeContext(rawBody, { systemPreamble });
  const adapted = adaptContextForGpt(rawBody, { systemPreamble });
  latestContextAudit = {
    at: new Date().toISOString(),
    source: 'count_tokens',
    ...analyzeContext(adapted.request, {
      systemPreamble,
      adaptation: adapted.diagnostics,
    }),
  };
  respondJson(res, {
    input_tokens: latestContextAudit.estimatedTokens,
    ...(adapted.contextManagement ? {
      context_management: { original_input_tokens: originalAudit.estimatedTokens },
    } : {}),
  });
}

function handleModels(res) {
  if (DEBUG) log('GET /v1/models (gateway model discovery)');
  const now = new Date().toISOString();
  respondJson(res, {
    data: DISCOVERY_MODELS.map((m) => ({
      id: m.id,
      display_name: m.display_name,
      description: m.description,
      created_at: now,
      type: 'model',
    })),
    has_more: false,
    first_id: DISCOVERY_MODELS[0]?.id ?? null,
    last_id: DISCOVERY_MODELS.at(-1)?.id ?? null,
  });
}

// Read-only state used by the backend-aware footer and diagnostics.
function handleControl(req, res) {
  if (req.method !== 'GET') return sendError(res, 405, 'gptCode model and effort are controlled by the native /model and /effort menus');
  respondJson(res, controlState());
}

function controlState() {
  const latest = AUDIT.at(-1);
  const latestSubagent = SUBAGENT_AUDIT.at(-1);
  const observedModel = latest?.backendModel ?? latest?.sentModel ?? INITIAL_MODEL;
  const observedEffort = latest?.backendEffort ?? latest?.sentEffort ?? null;
  return {
    reasoning: observedEffort ? `${effortLabel(observedEffort)} (native /effort)` : 'Auto (follows native /effort)',
    effort: observedEffort ?? 'auto',
    model: observedModel,
    models: modelCatalog.map(({ model, supportedEfforts }) => ({ model, supportedEfforts })),
    availableModels: GPT_MODELS.map((m) => m.id),
    latestSubagent,
    subagentPolicy: config.subagent.force ? 'fixed' : 'inherit',
    context: latestContextAudit,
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
      return respondJson(res, { entries: AUDIT.slice(-n), subagents: SUBAGENT_AUDIT.slice(-n) });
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
  log(`gptCode proxy listening on http://${HOST}:${port} (${INITIAL_MODEL})`);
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
