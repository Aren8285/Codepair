import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { ACCOUNT_COOKIE, GITHUB_BINDING_COOKIE } from '../src/accounts/routes.js';
import { ACCOUNT_DATABASE, AccountStore, GITHUB_ATTEMPT_TTL } from '../src/accounts/store.js';
import { GITHUB_CALLBACK_PATH, parseGithubOAuthConfig } from '../src/accounts/githubOAuth.js';
import { startTestServer, type TestServer } from './helpers/testServer.js';

const SECRET = 'test-only-client-secret';
const TOKEN = 'test-only-github-access-token';
const PASSWORD = 'Verify12!';
const ENV = { CODE_PAIR_GITHUB_CLIENT_ID: 'test-client', CODE_PAIR_GITHUB_CLIENT_SECRET: SECRET,
  CODE_PAIR_GITHUB_CALLBACK_URL: `http://127.0.0.1:7420${GITHUB_CALLBACK_PATH}` };
let current: TestServer | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await current?.cleanup(); current = undefined;
  for (const directory of dirs.splice(0)) {
    const relative = path.relative(os.tmpdir(), path.resolve(directory));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !path.basename(directory).startsWith('codepair-github-')) throw new Error('Unexpected fixture directory.');
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

function provider(identity = { id: 42, login: 'OctoCat', type: 'User' }) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  return { calls, fetch: (async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url) === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: TOKEN, token_type: 'bearer', scope: '' });
    if (String(url) === 'https://api.github.com/user') return Response.json(identity);
    throw new Error('Unexpected outbound URL.');
  }) as typeof fetch };
}
async function start(fetcher: typeof fetch = provider().fetch, options: Parameters<typeof startTestServer>[0] = {}) {
  current = await startTestServer({ ...options, env: { ...ENV, ...options?.env }, githubFetch: fetcher });
  current.config.githubOAuth!.callbackUrl = `${current.base}${GITHUB_CALLBACK_PATH}`;
}
function post(route: string, body: unknown, cookie?: string, headers: Record<string, string> = {}) {
  return fetch(`${current!.base}/api/accounts${route}`, { method: 'POST', headers: {
    'Content-Type': 'application/json', 'X-CodePair-Account': '1', ...(cookie ? { Cookie: cookie } : {}), ...headers,
  }, body: JSON.stringify(body) });
}
function responseCookie(response: Response, name: string) {
  const value = response.headers.getSetCookie().find(item => item.startsWith(`${name}=`));
  if (!value) throw new Error(`Missing ${name} cookie: HTTP ${response.status}`);
  return value.split(';')[0]!;
}
async function register(username = 'mandeep', github = 'octocat') {
  const response = await post('/register', { username, password: PASSWORD, githubUrl: `https://github.com/${github}` });
  expect(response.status).toBe(201);
  return responseCookie(response, ACCOUNT_COOKIE);
}
async function begin(cookie: string) {
  const response = await post('/github/start', {}, cookie);
  expect(response.status, await response.clone().text()).toBe(200);
  const body = await response.json() as { authorizationUrl: string };
  return { response, url: new URL(body.authorizationUrl), binding: responseCookie(response, GITHUB_BINDING_COOKIE) };
}
function callback(state: string, cookie?: string, extra = 'code=valid-code') {
  return fetch(`${current!.base}${GITHUB_CALLBACK_PATH}?state=${encodeURIComponent(state)}&${extra}`,
    { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
}
async function account(cookie: string) {
  return await (await fetch(`${current!.base}/api/accounts/me`, { headers: { Cookie: cookie } })).json() as { account: { verification: string; searchable: boolean; verifiedAt?: number; githubUsername: string } };
}

describe('GitHub ownership verification', () => {
  it('verifies the authenticated identity with PKCE and a browser-bound state, without requiring the Strict cookie on the callback', async () => {
    const github = provider(); await start(github.fetch);
    const session = await register();
    const attempt = await begin(session);
    expect(attempt.url.origin).toBe('https://github.com');
    expect(attempt.url.pathname).toBe('/login/oauth/authorize');
    expect(attempt.url.searchParams.get('redirect_uri')).toBe(`${current!.base}${GITHUB_CALLBACK_PATH}`);
    expect(attempt.url.searchParams.get('scope')).toBe('');
    expect(attempt.url.searchParams.get('prompt')).toBe('select_account');
    expect(attempt.url.searchParams.get('login')).toBe('octocat');
    expect(attempt.url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(attempt.url.searchParams.get('state')).toMatch(/^[a-zA-Z0-9_-]{43}$/);
    expect(attempt.url.href).not.toContain(SECRET);
    expect(attempt.response.headers.get('set-cookie')).toContain('SameSite=Lax');
    expect(attempt.response.headers.get('set-cookie')).toContain('HttpOnly');
    const response = await callback(attempt.url.searchParams.get('state')!, attempt.binding);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/account#github=verified');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const own = await account(session);
    expect(own.account).toMatchObject({ verification: 'verified', searchable: true, verifiedAt: expect.any(Number) });
    expect(github.calls).toHaveLength(2);
    const body = new URLSearchParams(String(github.calls[0]!.init!.body));
    expect(body.get('client_secret')).toBe(SECRET);
    expect(createHash('sha256').update(body.get('code_verifier')!).digest('base64url')).toBe(attempt.url.searchParams.get('code_challenge'));
    expect(new Headers(github.calls[1]!.init!.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(github.calls.every(call => call.init?.redirect === 'error')).toBe(true);
    expect(JSON.stringify(own)).not.toContain(TOKEN);
    const db = new Database(path.join(current!.config.dataDir, ACCOUNT_DATABASE), { readonly: true });
    try {
      expect(db.prepare('SELECT github_user_id FROM accounts').get()).toEqual({ github_user_id: '42' });
      expect(db.prepare('SELECT COUNT(*) AS count FROM github_verification_attempts').get()).toEqual({ count: 0 });
    } finally { db.close(); }
    for (const suffix of ['', '-wal']) {
      const file = path.join(current!.config.dataDir, `${ACCOUNT_DATABASE}${suffix}`);
      if (fs.existsSync(file)) {
        expect(fs.readFileSync(file).includes(Buffer.from(TOKEN))).toBe(false);
        expect(fs.readFileSync(file).includes(Buffer.from(SECRET))).toBe(false);
      }
    }
    expect((await post('/github/start', {}, session)).status).toBe(409);
    expect((await post('/github/profile', { githubUrl: 'https://github.com/another' }, session)).status).toBe(409);
  });

  it('rejects another GitHub account and lets an unverified user correct their link', async () => {
    await start(provider({ id: 99, login: 'anuj', type: 'User' }).fetch);
    const session = await register();
    const attempt = await begin(session);
    expect((await callback(attempt.url.searchParams.get('state')!, attempt.binding)).headers.get('location')).toBe('/account#github=mismatch');
    expect((await account(session)).account).toMatchObject({ verification: 'pending', searchable: false });
    expect((await post('/github/profile', { githubUrl: 'https://github.com/Anuj/' }, session)).status).toBe(200);
    const corrected = await begin(session);
    expect((await callback(corrected.url.searchParams.get('state')!, corrected.binding)).headers.get('location')).toBe('/account#github=verified');
    expect((await account(session)).account.githubUsername).toBe('anuj');
  });

  it('uses the immutable GitHub ID to prevent duplicate linking, including renamed GitHub accounts', async () => {
    let login = 'octocat';
    const mock = provider();
    const fetcher = (async (url, init) => String(url) === 'https://api.github.com/user'
      ? Response.json({ id: 42, login, type: 'User' }) : mock.fetch(url, init)) as typeof fetch;
    await start(fetcher);
    const first = await register(); const attempt = await begin(first);
    expect((await callback(attempt.url.searchParams.get('state')!, attempt.binding)).headers.get('location')).toContain('=verified');
    login = 'renamed';
    const second = await register('anuj123', 'renamed'); const duplicate = await begin(second);
    expect((await callback(duplicate.url.searchParams.get('state')!, duplicate.binding)).headers.get('location')).toBe('/account#github=already_linked');
    expect((await account(first)).account.verification).toBe('verified');
    expect((await account(second)).account.verification).toBe('pending');
  });

  it('rejects missing, ambiguous or wrong browser cookies and unknown states without burning the legitimate attempt', async () => {
    const mock = provider(); await start(mock.fetch);
    const session = await register(); const attempt = await begin(session); const state = attempt.url.searchParams.get('state')!;
    for (const cookie of [undefined, `${GITHUB_BINDING_COOKIE}=${'a'.repeat(43)}`, `${attempt.binding}; ${attempt.binding}`, session]) {
      expect((await callback(state, cookie)).headers.get('location')).toBe('/account#github=expired');
    }
    expect((await callback('b'.repeat(43), attempt.binding)).headers.get('location')).toBe('/account#github=expired');
    expect(mock.calls).toHaveLength(0);
    expect((await callback(state, attempt.binding)).headers.get('location')).toBe('/account#github=verified');
    expect((await callback(state, attempt.binding)).headers.get('location')).toBe('/account#github=expired');
    expect(mock.calls).toHaveLength(2);
  });

  it('consumes cancelled attempts once and does not reflect provider error descriptions', async () => {
    const mock = provider(); await start(mock.fetch);
    const session = await register(); const attempt = await begin(session); const state = attempt.url.searchParams.get('state')!;
    const cancelled = await callback(state, attempt.binding, `error=access_denied&error_description=${SECRET}`);
    expect(cancelled.headers.get('location')).toBe('/account#github=cancelled');
    expect(cancelled.headers.get('location')).not.toContain(SECRET);
    expect((await callback(state, attempt.binding)).headers.get('location')).toBe('/account#github=expired');
    expect((await account(session)).account.verification).toBe('pending');
    expect(mock.calls).toHaveLength(0);
  });

  it('expires attempts after ten minutes and invalidates superseded attempts or changed profile links', async () => {
    let clock = 1_800_000_000_000; const mock = provider(); await start(mock.fetch, { accountNow: () => clock });
    const session = await register(); const expired = await begin(session);
    clock += GITHUB_ATTEMPT_TTL;
    expect((await callback(expired.url.searchParams.get('state')!, expired.binding)).headers.get('location')).toContain('=expired');
    const old = await begin(session); const latest = await begin(session);
    expect((await callback(old.url.searchParams.get('state')!, old.binding)).headers.get('location')).toContain('=expired');
    expect((await post('/github/profile', { githubUrl: 'https://github.com/actual-owner' }, session)).status).toBe(200);
    expect((await callback(latest.url.searchParams.get('state')!, latest.binding)).headers.get('location')).toContain('=expired');
    expect(mock.calls).toHaveLength(0);
  });

  it('invalidates attempts when the originating session signs out, including during token exchange', async () => {
    let entered!: () => void; let release!: () => void;
    const tokenEntered = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const mock = provider();
    await start((async (url, init) => {
      if (String(url) === 'https://github.com/login/oauth/access_token') { entered(); await wait; }
      return mock.fetch(url, init);
    }) as typeof fetch);
    const session = await register(); const attempt = await begin(session);
    const result = callback(attempt.url.searchParams.get('state')!, attempt.binding);
    await tokenEntered;
    expect((await post('/logout', {}, session)).status).toBe(204);
    release();
    expect((await result).headers.get('location')).toBe('/account#github=expired');
    const db = new Database(path.join(current!.config.dataDir, ACCOUNT_DATABASE), { readonly: true });
    try { expect(db.prepare('SELECT github_user_id FROM accounts').get()).toEqual({ github_user_id: null }); }
    finally { db.close(); }
  });

  it.each(['network', 'exchange-error', 'bad-token', 'bad-identity'])('leaves the account pending on %s failure without leaking secrets', async mode => {
    await start((async (url) => {
      if (mode === 'network') throw new Error(`private error ${SECRET} ${TOKEN}`);
      if (String(url).endsWith('/access_token')) return Response.json(mode === 'exchange-error' ? { error: 'bad_verification_code' }
        : { access_token: mode === 'bad-token' ? '' : TOKEN, token_type: 'bearer' });
      return Response.json({ id: 42, login: mode === 'bad-identity' ? 'octocat/repo' : 'octocat', type: 'User' });
    }) as typeof fetch);
    const session = await register(); const attempt = await begin(session);
    const response = await callback(attempt.url.searchParams.get('state')!, attempt.binding);
    expect(response.headers.get('location')).toBe('/account#github=failed');
    expect(JSON.stringify([...response.headers])).not.toMatch(new RegExp(`${SECRET}|${TOKEN}`));
    expect((await account(session)).account.verification).toBe('pending');
  });

  it('keeps settings and mutations private, enforces CSRF checks, and bounds verification attempts', async () => {
    await start();
    expect((await fetch(`${current!.base}/api/accounts/github/status`)).status).toBe(401);
    expect((await post('/github/start', {})).status).toBe(401);
    const session = await register();
    expect((await post('/github/start', {}, session, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await post('/github/start', {}, session, { 'X-CodePair-Account': '' })).status).toBe(403);
    expect((await post('/github/profile', { githubUrl: 'https://github.com/legit', verification: 'verified' }, session)).status).toBe(400);
    for (let count = 0; count < 12; count++) expect((await post('/github/start', {}, session)).status).toBe(200);
    expect((await post('/github/start', {}, session)).status).toBe(429);
    expect((await account(session)).account.verification).toBe('pending');
  });

  it('does not mark accounts verified when configuration is missing or the browser origin differs', async () => {
    current = await startTestServer(); const session = await register();
    const status = await fetch(`${current.base}/api/accounts/github/status`, { headers: { Cookie: session } });
    expect(await status.json()).toEqual({ configured: false, available: false });
    expect((await post('/github/start', {}, session)).status).toBe(503);
    await current.cleanup(); current = undefined;
    await start(); const other = await register();
    current!.config.githubOAuth!.callbackUrl = `http://localhost:7420${GITHUB_CALLBACK_PATH}`;
    expect((await post('/github/start', {}, other)).status).toBe(409);
    expect((await account(other)).account.verification).toBe('pending');
  });

  it('migrates Stage 1 accounts without losing credentials or sessions, and persists pending attempts across restarts', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codepair-github-migrate-')); dirs.push(directory);
    const store = new AccountStore(directory);
    const registered = store.register({ username: 'mandeep', password: PASSWORD, githubUsername: 'octocat', githubUrl: 'https://github.com/octocat' }, 'unchanged-password-hash');
    store.database.exec(`DROP TABLE github_browser_attempts; ALTER TABLE accounts DROP COLUMN github_only;
      DROP TABLE account_invitations; ALTER TABLE accounts DROP COLUMN github_link_locked;
      DROP TABLE github_credentials; DROP TABLE github_evidence;
      DROP TABLE github_verification_attempts; DROP INDEX accounts_github_identity;
      ALTER TABLE accounts DROP COLUMN github_user_id; ALTER TABLE accounts DROP COLUMN github_verified_at; PRAGMA user_version = 1;`);
    store.close();
    const migrated = new AccountStore(directory);
    expect(migrated.account(registered.token)?.verification).toBe('pending');
    expect(migrated.credentials('mandeep')?.password_hash).toBe('unchanged-password-hash');
    const attempt = migrated.beginGithub(registered.token, ENV.CODE_PAIR_GITHUB_CALLBACK_URL);
    migrated.close();
    const reopened = new AccountStore(directory);
    try {
      const consumed = reopened.consumeGithub(attempt.state, attempt.binding);
      expect(consumed).not.toBeNull();
      expect(reopened.verifyGithub(consumed!, { id: '42', login: 'octocat' }).verification).toBe('verified');
    } finally { reopened.close(); }
    const persisted = new AccountStore(directory);
    try { expect(persisted.account(registered.token)?.verification).toBe('verified'); }
    finally { persisted.close(); }
  });
});

describe('GitHub configuration', () => {
  it('requires complete configuration, an exact callback path and HTTPS away from loopback', () => {
    expect(parseGithubOAuthConfig({})).toBeUndefined();
    expect(() => parseGithubOAuthConfig({ CODE_PAIR_GITHUB_CLIENT_ID: 'client' })).toThrow('together');
    for (const callback of ['http://public.example/api/accounts/github/callback', 'https://example.com/account',
      'https://user:password@example.com/api/accounts/github/callback', 'https://example.com/api/accounts/github/callback?next=evil',
      'https://example.com/api/accounts/github/callback#fragment']) {
      expect(() => parseGithubOAuthConfig({ ...ENV, CODE_PAIR_GITHUB_CALLBACK_URL: callback })).toThrow();
    }
    expect(parseGithubOAuthConfig(ENV)?.callbackUrl).toBe(ENV.CODE_PAIR_GITHUB_CALLBACK_URL);
  });
});
