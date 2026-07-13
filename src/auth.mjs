import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const CHATGPT_CODEX_BASE = 'https://chatgpt.com/backend-api/codex';
const REFRESH_SKEW_SECONDS = 300;

function codexCommand() {
  const requested = process.env.GPTCODE_CODEX_BIN || 'codex';
  if (process.platform !== 'win32' || /\.exe$/i.test(requested)) {
    return { command: requested, shell: false };
  }
  // Prefer a directly spawned native Codex executable. npm's .cmd/.ps1 shims
  // otherwise leave a shell between gptCode and the process that owns SQLite.
  const located = spawnSync('where.exe', [requested], { encoding: 'utf8', windowsHide: true });
  const locations = located.status === 0
    ? located.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    : [];
  let native = null;
  for (const shim of locations.filter((line) => /\.cmd$/i.test(line))) {
    const packages = path.join(path.dirname(shim), 'node_modules', '@openai', 'codex', 'node_modules', '@openai');
    try {
      for (const name of fs.readdirSync(packages)) {
        if (!name.startsWith('codex-win32-')) continue;
        const vendor = path.join(packages, name, 'vendor');
        for (const target of fs.readdirSync(vendor)) {
          const candidate = path.join(vendor, target, 'bin', 'codex.exe');
          if (fs.existsSync(candidate)) {
            native = candidate;
            break;
          }
        }
        if (native) break;
      }
    } catch {}
    if (native) break;
  }
  return native ? { command: native, shell: false } : { command: requested, shell: true };
}

function stopOwnedProcessTree(child) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore', windowsHide: true,
    });
    killer.on('error', () => {});
    return;
  }
  child.kill('SIGTERM');
  const hardKill = setTimeout(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  }, 1_000);
  hardKill.unref?.();
}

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

export function resolveUpstream(config, {
  refresh = refreshViaCodex,
  fetchImpl = fetch,
  baseUrl = safeTestBaseUrl() ?? CHATGPT_CODEX_BASE,
  identityProvider = readCodexClientIdentity,
} = {}) {
  const initial = readCodexAccess();
  if (!initial) {
    throw new Error("Codex OAuth is not available. Run 'codex login' first; gptCode does not use API keys.");
  }

  const sessionId = crypto.randomUUID();
  let refreshing = null;
  let clientIdentity = readClientIdentityEnvironment();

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

  async function currentClientIdentity() {
    return clientIdentity ??= identityProvider({ timeoutMs: config.upstream.authTimeoutMs });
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
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        throw new Error(`Codex OAuth was rejected by the Codex backend (HTTP ${response.status}); run 'codex login' again.`);
      }
      const payload = typeof response.json === 'function' ? await response.json().catch(() => ({})) : {};
      return {
        ...access,
        models: Array.isArray(payload.models) ? payload.models : [],
        clientIdentity: await currentClientIdentity(),
      };
    },
    async headers(force = false) {
      const [access, client] = await Promise.all([
        currentAccess(force),
        currentClientIdentity(),
      ]);
      return {
        authorization: `Bearer ${access.accessToken}`,
        ...(access.accountId ? { 'chatgpt-account-id': access.accountId } : {}),
        'OpenAI-Beta': 'responses=experimental',
        originator: client.originator,
        'User-Agent': client.userAgent,
        'x-gptcode-version': '1.1.0',
        'session-id': sessionId,
        'thread-id': sessionId,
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

function readClientIdentityEnvironment() {
  try {
    const parsed = JSON.parse(process.env.GPTCODE_CODEX_CLIENT_IDENTITY || 'null');
    return typeof parsed?.originator === 'string' && typeof parsed?.userAgent === 'string'
      ? { originator: parsed.originator, userAgent: parsed.userAgent }
      : null;
  } catch {
    return null;
  }
}

// The ChatGPT Codex backend can gate newly rolled-out models by the installed
// Codex client's identity. Ask Codex for that identity instead of hardcoding a
// CLI/Desktop label; this keeps model access aligned with the user's own Codex
// installation and environment.
export function readCodexClientIdentity({ timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const { command, shell } = codexCommand();
    const child = spawn(command, ['app-server', '--stdio'], {
      env: codexRefreshEnvironment(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let finishing = false;
    const timer = setTimeout(() => finish(new Error('Codex client identity lookup timed out')), timeoutMs);

    function finish(error, identity) {
      if (finishing || settled) return;
      finishing = true;
      clearTimeout(timer);
      child.stdin?.end();
      let forceTimer;
      let exitTimer;
      const complete = (exitError = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(forceTimer);
        clearTimeout(exitTimer);
        if (exitError && !error) error = exitError;
        if (error) reject(error);
        else resolve(identity);
      };
      if (child.exitCode !== null) return complete();
      child.once('exit', () => complete());
      forceTimer = setTimeout(() => {
        stopOwnedProcessTree(child);
        exitTimer = setTimeout(() => complete(new Error('Codex client identity process did not exit after termination')), 5_000);
        exitTimer.unref?.();
      }, 750);
      forceTimer.unref?.();
    }

    function handleLine(line) {
      if (!line.trim()) return;
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.id !== 1) return;
      if (message.error) return finish(new Error(`Codex client identity lookup failed: ${message.error.message}`));
      const userAgent = message.result?.userAgent ?? message.result?.user_agent;
      const originator = typeof userAgent === 'string' ? userAgent.split('/')[0]?.trim() : '';
      if (!userAgent || !originator) {
        return finish(new Error('Codex client identity lookup returned no user agent; upgrade Codex CLI and retry'));
      }
      finish(null, { originator, userAgent });
    }

    child.once('spawn', () => {
      child.stdin.write(`${JSON.stringify({
        method: 'initialize',
        id: 1,
        params: {
          clientInfo: {
            // This documented non-originating probe leaves Codex's own
            // process identity intact and returns it in the response.
            name: 'codex_app_server_daemon',
            title: 'gptCode Codex Identity Probe',
            version: '1.1.0',
          },
          capabilities: { optOutNotificationMethods: ['account/updated'] },
        },
      })}\n`);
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
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-2000); });
    child.once('error', (error) => finish(new Error(`Cannot launch Codex CLI: ${error.message}`)));
    child.once('exit', (code) => {
      if (!finishing && !settled) finish(new Error(`Codex app-server exited before reporting its client identity (code ${code})${stderr ? `: ${stderr.trim()}` : ''}`));
    });
  });
}

export function refreshViaCodex({ timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const { command, shell } = codexCommand();
    const childEnv = codexRefreshEnvironment();
    const child = spawn(command, ['app-server', '--stdio'], {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let finishing = false;

    const timer = setTimeout(() => finish(new Error('Codex OAuth refresh timed out')), timeoutMs);

    function finish(error) {
      if (finishing || settled) return;
      finishing = true;
      clearTimeout(timer);
      child.stdin?.end();
      let forceTimer;
      let exitTimer;
      const complete = (exitError = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(forceTimer);
        clearTimeout(exitTimer);
        if (exitError && !error) error = exitError;
        if (error) reject(error);
        else resolve();
      };
      if (child.exitCode !== null) return complete();
      child.once('exit', () => complete());
      forceTimer = setTimeout(() => {
        stopOwnedProcessTree(child);
        exitTimer = setTimeout(() => complete(new Error('Codex OAuth refresh process did not exit after termination')), 5_000);
        exitTimer.unref?.();
      }, 750);
      forceTimer.unref?.();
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
          clientInfo: { name: 'gptcode', title: 'gptCode OAuth Broker', version: '1.1.0' },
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
      if (!finishing && !settled) {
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
