import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const CHATGPT_CODEX_BASE = 'https://chatgpt.com/backend-api/codex';
const USER_AGENT = 'gptcode/1.0.3 (Codex OAuth broker)';
const REFRESH_SKEW_SECONDS = 300;

export function codexHome() {
  return process.env.GPTCODE_CODEX_HOME || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

export function codexAuthFile() {
  return path.join(codexHome(), 'auth.json');
}

export function decodeJwt(token) {
  try {
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

// Read only the short-lived access token that Codex has already produced.
// gptCode deliberately never accesses, returns, uses, refreshes, or writes the
// refresh-token field. Codex remains the sole owner of that lifecycle.
export function readCodexAccess() {
  // An explicitly dedicated profile is a hard boundary: never let an ambient
  // token from the caller's normal Codex session jump across it.
  const envToken = process.env.GPTCODE_CODEX_HOME ? null : process.env.CODEX_ACCESS_TOKEN;
  if (envToken) {
    const claims = decodeJwt(envToken);
    return {
      accessToken: envToken,
      accountId: claims?.['https://api.openai.com/auth']?.chatgpt_account_id ?? null,
      plan: claims?.['https://api.openai.com/auth']?.chatgpt_plan_type ?? null,
      expiresAt: claims?.exp ?? 0,
      source: 'CODEX_ACCESS_TOKEN',
    };
  }

  let auth;
  try {
    auth = JSON.parse(fs.readFileSync(codexAuthFile(), 'utf8'));
  } catch {
    return null;
  }
  const accessToken = auth?.tokens?.access_token;
  if (!accessToken) return null;
  const claims = decodeJwt(accessToken);
  return {
    accessToken,
    accountId:
      auth.tokens.account_id ??
      claims?.['https://api.openai.com/auth']?.chatgpt_account_id ??
      decodeJwt(auth.tokens.id_token)?.['https://api.openai.com/auth']?.chatgpt_account_id ??
      null,
    plan: claims?.['https://api.openai.com/auth']?.chatgpt_plan_type ?? null,
    expiresAt: claims?.exp ?? 0,
    source: codexAuthFile(),
  };
}

export function resolveUpstream(config, { refresh = refreshViaCodex, fetchImpl = fetch, baseUrl = safeTestBaseUrl() ?? CHATGPT_CODEX_BASE } = {}) {
  const initial = readCodexAccess();
  if (!initial) {
    throw new Error("Codex OAuth is not available. Run 'codex login' first; gptCode does not use API keys.");
  }

  const sessionId = crypto.randomUUID();
  let refreshing = null;

  async function currentAccess(force = false) {
    let access = readCodexAccess();
    if (access?.source === 'CODEX_ACCESS_TOKEN') {
      if (force) {
        throw new Error('CODEX_ACCESS_TOKEN was rejected and cannot be refreshed; renew it through Codex or remove it to use the managed Codex login cache.');
      }
      if (access.expiresAt && access.expiresAt - REFRESH_SKEW_SECONDS <= Date.now() / 1000) {
        throw new Error('CODEX_ACCESS_TOKEN is expired or close to expiry; renew it through Codex or remove it to use the managed Codex login cache.');
      }
      return access;
    }
    const fresh = access && access.expiresAt - REFRESH_SKEW_SECONDS > Date.now() / 1000;
    if (!force && fresh) return access;

    // Delegate refresh to the installed Codex CLI. This uses Codex's public
    // app-server account API; gptCode never sees the refresh token and never
    // writes Codex state itself.
    refreshing ??= refresh({ timeoutMs: config.upstream.authTimeoutMs }).finally(() => {
      refreshing = null;
    });
    await refreshing;
    access = readCodexAccess();
    if (!access?.accessToken) {
      throw new Error("Codex refreshed its session but no access token is readable. Run 'codex login' and ensure cli_auth_credentials_store is 'file'.");
    }
    if (access.expiresAt && access.expiresAt <= Date.now() / 1000) {
      throw new Error("Codex OAuth is still expired after refresh. Run 'codex login' again.");
    }
    return access;
  }

  return {
    kind: 'codex-oauth',
    label: `Codex OAuth${initial.plan ? ` (${initial.plan})` : ''}`,
    baseUrl,
    streamOnly: true,
    available: true,
    async ensureFresh() {
      return currentAccess(false);
    },
    async validate() {
      const access = await currentAccess(false);
      let response;
      try {
        response = await fetchImpl(`${baseUrl}/models?client_version=0.0.0`, {
          headers: await this.headers(false),
          signal: AbortSignal.timeout(config.upstream.authTimeoutMs),
        });
      } catch (error) {
        throw new Error(`cannot validate Codex OAuth with the Codex backend: ${error.message}`);
      }
      await response.body?.cancel?.().catch(() => {});
      if (!response.ok) {
        throw new Error(`Codex OAuth was rejected by the Codex backend (HTTP ${response.status}); run 'codex login' again.`);
      }
      return access;
    },
    async headers(force = false) {
      const access = await currentAccess(force);
      return {
        authorization: `Bearer ${access.accessToken}`,
        ...(access.accountId ? { 'chatgpt-account-id': access.accountId } : {}),
        'OpenAI-Beta': 'responses=experimental',
        originator: 'gptcode',
        'User-Agent': USER_AGENT,
        session_id: sessionId,
      };
    },
    async forceRefresh() {
      await currentAccess(true);
    },
    adjustBody(body) {
      body.stream = true;
      body.store = false;
      // The ChatGPT Codex backend currently rejects this public-API field.
      delete body.max_output_tokens;
    },
  };
}

export function refreshViaCodex({ timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const command = process.env.GPTCODE_CODEX_BIN || 'codex';
    const childEnv = codexRefreshEnvironment();
    const child = spawn(command, ['app-server', '--stdio'], {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: process.platform === 'win32',
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => finish(new Error('Codex OAuth refresh timed out')), timeoutMs);

    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin?.end();
      child.kill();
      if (error) reject(error);
      else resolve();
    }

    function send(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    }

    function handleLine(line) {
      if (!line.trim()) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.id === 1) {
        if (message.error) return finish(new Error(`Codex app-server initialization failed: ${message.error.message}`));
        send({ method: 'initialized' });
        send({ method: 'account/read', id: 2, params: { refreshToken: true } });
      } else if (message.id === 2) {
        if (message.error) return finish(new Error(`Codex OAuth refresh failed: ${message.error.message}`));
        finish();
      }
    }

    child.once('spawn', () => {
      send({
        method: 'initialize',
        id: 1,
        params: {
          clientInfo: { name: 'gptcode', title: 'gptCode OAuth Broker', version: '1.0.3' },
          capabilities: { optOutNotificationMethods: ['account/updated'] },
        },
      });
    });
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      let newline;
      while ((newline = stdout.indexOf('\n')) !== -1) {
        const line = stdout.slice(0, newline).replace(/\r$/, '');
        stdout = stdout.slice(newline + 1);
        handleLine(line);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-2000);
    });
    child.once('error', (error) => finish(new Error(`Cannot launch Codex CLI: ${error.message}`)));
    child.once('exit', (code) => {
      if (!settled) {
        finish(new Error(`Codex app-server exited before refreshing OAuth (code ${code})${stderr ? `: ${stderr.trim()}` : ''}`));
      }
    });
  });
}

export function codexRefreshEnvironment() {
  const childEnv = { ...process.env, CODEX_HOME: codexHome() };
  if (process.env.GPTCODE_CODEX_HOME) delete childEnv.CODEX_ACCESS_TOKEN;
  return childEnv;
}

function safeTestBaseUrl() {
  const candidate = process.env.NODE_ENV === 'test' ? process.env.GPTCODE_TEST_UPSTREAM_BASE_URL : null;
  if (!candidate) return null;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error('GPTCODE_TEST_UPSTREAM_BASE_URL must be a valid loopback URL');
  }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('GPTCODE_TEST_UPSTREAM_BASE_URL is restricted to loopback hosts');
  }
  return url.toString().replace(/\/$/, '');
}
