import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const fixtureHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gptcode-codex-auth-'));
process.env.CODEX_HOME = fixtureHome;
delete process.env.CODEX_ACCESS_TOKEN;

const { resolveUpstream, decodeJwt, readCodexAccess, codexAuthFile } = await import('../src/auth.mjs');

function fakeJwt(claims) {
  const b64 = (object) => Buffer.from(JSON.stringify(object)).toString('base64url');
  return `${b64({ alg: 'RS256' })}.${b64(claims)}.sig`;
}

function authDocument(expiresInSeconds, marker = 'one') {
  const account = 'acct-123';
  return {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    unrelated: { preserve: marker },
    tokens: {
      access_token: fakeJwt({
        exp: Math.floor(Date.now() / 1000) + expiresInSeconds,
        marker,
        'https://api.openai.com/auth': { chatgpt_plan_type: 'pro', chatgpt_account_id: account },
      }),
      refresh_token: 'must-never-be-returned',
      id_token: fakeJwt({ 'https://api.openai.com/auth': { chatgpt_account_id: account } }),
      account_id: account,
    },
  };
}

function writeAuth(expiresInSeconds, marker = 'one') {
  const document = authDocument(expiresInSeconds, marker);
  fs.writeFileSync(path.join(fixtureHome, 'auth.json'), JSON.stringify(document, null, 2));
  return document;
}

const config = { upstream: { authTimeoutMs: 1000 } };

test('uses only Codex OAuth even when OPENAI_API_KEY is present', async () => {
  writeAuth(3600);
  process.env.OPENAI_API_KEY = 'sk-must-be-ignored';
  let refreshCalls = 0;
  const provider = resolveUpstream(config, { refresh: async () => refreshCalls++ });
  assert.equal(provider.kind, 'codex-oauth');
  assert.equal(provider.baseUrl, 'https://chatgpt.com/backend-api/codex');
  assert.equal(provider.streamOnly, true);
  assert.match(provider.label, /Codex OAuth/);

  const headers = await provider.headers();
  assert.match(headers.authorization, /^Bearer /);
  assert.equal(headers['chatgpt-account-id'], 'acct-123');
  assert.equal(headers.originator, 'gptcode');
  assert.equal(refreshCalls, 0);
  assert.ok(!headers.authorization.includes('sk-must-be-ignored'));
});

test('never falls back to an API key when Codex OAuth is missing', () => {
  fs.rmSync(codexAuthFile(), { force: true });
  process.env.OPENAI_API_KEY = 'sk-still-ignored';
  assert.throws(() => resolveUpstream(config), /Codex OAuth is not available/);
});

test('fresh access-token reads are byte-for-byte non-mutating', async () => {
  writeAuth(3600, 'preserve-me');
  const before = fs.readFileSync(codexAuthFile());
  const provider = resolveUpstream(config, { refresh: async () => assert.fail('refresh should not run') });
  await provider.headers();
  const after = fs.readFileSync(codexAuthFile());
  assert.deepEqual(after, before);
});

test('expired access delegates refresh and rereads the Codex-owned result', async () => {
  writeAuth(-30, 'expired');
  let refreshCalls = 0;
  const provider = resolveUpstream(config, {
    refresh: async () => {
      refreshCalls++;
      writeAuth(3600, 'refreshed-by-codex-fixture');
    },
  });
  const headers = await provider.headers();
  assert.equal(refreshCalls, 1);
  assert.equal(decodeJwt(headers.authorization.slice('Bearer '.length)).marker, 'refreshed-by-codex-fixture');
});

test('401 force refresh is deduplicated across concurrent requests', async () => {
  writeAuth(3600, 'before-force');
  let refreshCalls = 0;
  const provider = resolveUpstream(config, {
    refresh: async () => {
      refreshCalls++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      writeAuth(3600, 'after-force');
    },
  });
  await Promise.all([provider.forceRefresh(), provider.forceRefresh(), provider.forceRefresh()]);
  assert.equal(refreshCalls, 1);
});

test('Codex backend request adjustments are OAuth-specific', () => {
  writeAuth(3600);
  const provider = resolveUpstream(config);
  const body = { stream: false, store: true, max_output_tokens: 123 };
  provider.adjustBody(body);
  assert.deepEqual(body, { stream: true, store: false });
});

test('OAuth readiness is verified against the Codex backend without generation', async () => {
  writeAuth(3600);
  let requestedUrl;
  const provider = resolveUpstream(config, {
    fetchImpl: async (url, options) => {
      requestedUrl = url;
      assert.match(options.headers.authorization, /^Bearer /);
      return { ok: true, status: 200, body: { cancel: async () => {} } };
    },
  });
  const access = await provider.validate();
  assert.equal(access.plan, 'pro');
  assert.match(requestedUrl, /\/models\?client_version=/);

  const rejected = resolveUpstream(config, {
    fetchImpl: async () => ({ ok: false, status: 401, body: { cancel: async () => {} } }),
  });
  await assert.rejects(rejected.validate(), /rejected by the Codex backend \(HTTP 401\)/);
});

test('expired CODEX_ACCESS_TOKEN fails clearly instead of attempting managed refresh', async () => {
  process.env.CODEX_ACCESS_TOKEN = fakeJwt({ exp: Math.floor(Date.now() / 1000) - 10 });
  let refreshCalls = 0;
  try {
    const provider = resolveUpstream(config, { refresh: async () => refreshCalls++ });
    await assert.rejects(provider.ensureFresh(), /CODEX_ACCESS_TOKEN is expired/);
    assert.equal(refreshCalls, 0);
  } finally {
    delete process.env.CODEX_ACCESS_TOKEN;
  }
});

test('readCodexAccess exposes safe access metadata, not refresh tokens', () => {
  writeAuth(3600);
  const access = readCodexAccess();
  assert.equal(access.accountId, 'acct-123');
  assert.equal(access.plan, 'pro');
  assert.equal('refreshToken' in access, false);
  assert.equal(JSON.stringify(access).includes('must-never-be-returned'), false);
});

test('decodeJwt handles base64url payloads', () => {
  assert.deepEqual(decodeJwt(fakeJwt({ sub: 'x', n: 1 })), { sub: 'x', n: 1 });
});

test.after(() => {
  delete process.env.OPENAI_API_KEY;
  fs.rmSync(fixtureHome, { recursive: true, force: true });
});
