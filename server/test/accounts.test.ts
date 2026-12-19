import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { ACCOUNT_COOKIE } from '../src/accounts/routes.js';
import { ACCOUNT_DATABASE, ACCOUNT_SESSION_TTL, AccountStore, sessionHash } from '../src/accounts/store.js';
import { hashPassword, verifyPassword } from '../src/accounts/passwords.js';
import { startTestServer, type TestServer } from './helpers/testServer.js';

let current: TestServer | undefined;
const directories: string[] = [];
const PASSWORD = 'Pass123!';
const INPUT = { username: 'Mandeep', password: PASSWORD, githubUrl: 'https://github.com/OctoCat/?tab=repositories#profile' };

afterEach(async () => {
  await current?.cleanup(); current = undefined;
  for (const directory of directories.splice(0)) {
    const relative = path.relative(os.tmpdir(), directory);
    if (relative.startsWith('..') || path.isAbsolute(relative) || !path.basename(directory).startsWith('codepair-account-persist-')) throw new Error('Unexpected test directory.');
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

function post(route: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${current!.base}/api/accounts${route}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CodePair-Account': '1', ...headers }, body: JSON.stringify(body) });
}
function cookie(response: Response): string {
  const value = response.headers.get('set-cookie');
  if (!value) throw new Error('Expected a session cookie.');
  return value.split(';')[0]!;
}
function me(value?: string, headers: Record<string, string> = {}) {
  return fetch(`${current!.base}/api/accounts/me`, { headers: { ...(value ? { Cookie: value } : {}), ...headers } });
}

describe('Stage 1 accounts', () => {
  it('advertises only the local console port without granting host access', async () => {
    current = await startTestServer();
    const route = current.base + '/api/accounts/workspace';
    expect((await fetch(route)).status).toBe(401);
    const session = cookie(await post('/register', INPUT, { Origin: current.base }));
    const headers = { Cookie: session };
    const local = await fetch(route, { headers });
    expect(await local.json()).toEqual({ port: current.adminPort });
    const remote = await fetch(route, { headers: { ...headers, 'X-Forwarded-For': '192.0.2.1' } });
    expect(await remote.json()).toEqual({ port: null });
    expect((await fetch(current.adminBase + '/admin/api/lobby', { headers })).status).toBe(401);
  });

  it('creates a private pending account, hashes its password and session, and exposes only safe account fields', async () => {
    current = await startTestServer();
    const response = await post('/register', INPUT, { Origin: current.base });
    expect(response.status).toBe(201);
    const session = cookie(response);
    expect(response.headers.get('set-cookie')).toMatch(/HttpOnly/);
    expect(response.headers.get('set-cookie')).toMatch(/SameSite=Strict/);
    expect(response.headers.get('set-cookie')).toMatch(/Path=\/api\/accounts/);
    expect(response.headers.get('set-cookie')).toMatch(/Max-Age=604800/);
    expect(response.headers.get('set-cookie')).not.toContain('Secure');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json();
    expect(body).toEqual({ account: { username: 'mandeep', githubUsername: 'octocat', githubUrl: 'https://github.com/octocat',
      verification: 'pending', searchable: false, createdAt: expect.any(Number) } });
    const own = await me(session);
    expect(own.status).toBe(200);
    expect(await own.json()).toEqual(body);
    expect((await me()).status).toBe(401);
    const db = new Database(path.join(current.config.dataDir, ACCOUNT_DATABASE), { readonly: true });
    try {
      const row = db.prepare('SELECT password_hash FROM accounts').get() as { password_hash: string };
      expect(row.password_hash).toMatch(/^scrypt-v1\$/);
      expect(row.password_hash).not.toContain(PASSWORD);
      expect(await verifyPassword(PASSWORD, row.password_hash)).toBe(true);
      const raw = session.slice(session.indexOf('=') + 1);
      expect(db.prepare('SELECT token_hash FROM account_sessions').get()).toEqual({ token_hash: sessionHash(raw) });
      expect(JSON.stringify(body)).not.toMatch(/password|token|session|hash/);
      expect(fs.readFileSync(path.join(current.config.dataDir, ACCOUNT_DATABASE)).includes(Buffer.from(PASSWORD))).toBe(false);
    } finally { db.close(); }
  });

  it.each([
    ['short username', { username: 'a'.repeat(6) }],
    ['long username', { username: 'a'.repeat(16) }],
    ['invalid username', { username: "name'; DROP TABLE accounts;" }],
    ['short password', { password: 'short' }],
    ['oversized password', { password: 'x'.repeat(11) }],
    ['non-GitHub link', { githubUrl: 'https://example.com/octocat' }],
    ['lookalike host', { githubUrl: 'https://github.com.evil.example/octocat' }],
    ['non-HTTPS link', { githubUrl: 'http://github.com/octocat' }],
    ['repository link', { githubUrl: 'https://github.com/octocat/repository' }],
    ['URL credentials', { githubUrl: 'https://user:password@github.com/octocat' }],
    ['unexpected port', { githubUrl: 'https://github.com:8443/octocat' }],
    ['forged verification', { verification: 'verified' }],
  ])('rejects %s without creating an account', async (_label, patch) => {
    current = await startTestServer();
    const response = await post('/register', { ...INPUT, ...patch });
    expect(response.status).toBe(400);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect((await me()).status).toBe(401);
  });

  it('treats usernames case-insensitively and resolves concurrent duplicates atomically', async () => {
    current = await startTestServer();
    const responses = await Promise.all([post('/register', INPUT), post('/register', { ...INPUT, username: 'MANDEEP' })]);
    expect(responses.map(value => value.status).sort()).toEqual([201, 409]);
    const db = new Database(path.join(current.config.dataDir, ACCOUNT_DATABASE), { readonly: true });
    try { expect(db.prepare('SELECT COUNT(*) AS count FROM accounts').get()).toEqual({ count: 1 }); }
    finally { db.close(); }
  });

  it.each([
    ['user007', 'abc123'],
    ['a'.repeat(15), '1234567890'],
    ['unicode', '😀'.repeat(6)],
    ['unicode', '😀'.repeat(10)],
  ])('accepts the new username and password boundaries for %s', async (username, password) => {
    current = await startTestServer();
    const created = await post('/register', { ...INPUT, username, password }); expect(created.status).toBe(201);
    expect((await post('/login', { username, password })).status).toBe(200);
  });

  it('keeps existing short handles and longer passwords usable without allowing them in new registrations', async () => {
    current = await startTestServer(); const password = 'an existing long CodePair password';
    const store = new AccountStore(current.config.dataDir);
    try { store.register({ username: 'anuj', password, githubUsername: 'anuj', githubUrl: 'https://github.com/anuj' }, await hashPassword(password)); }
    finally { store.close(); }
    const login = await post('/login', { username: 'anuj', password }); expect(login.status).toBe(200);
    expect((await post('/register', { ...INPUT, username: 'anuj' })).status).toBe(400);
    expect((await post('/register', { ...INPUT, password })).status).toBe(400);
    expect((await post('/delete-unverified', { username: 'anuj', password }, { Cookie: cookie(login) })).status).toBe(204);
  });

  it('signs in and out, rotates existing sessions and rejects replay after logout', async () => {
    current = await startTestServer();
    const first = cookie(await post('/register', INPUT));
    const secondResponse = await post('/login', { username: 'MANDEEP', password: PASSWORD }, { Cookie: first });
    expect(secondResponse.status).toBe(200);
    const second = cookie(secondResponse);
    expect(second).not.toBe(first);
    expect((await me(first)).status).toBe(401);
    expect((await me(second)).status).toBe(200);
    const logout = await post('/logout', {}, { Cookie: second });
    expect(logout.status).toBe(204);
    expect(logout.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await me(second)).status).toBe(401);
    expect((await post('/logout', {})).status).toBe(204);
    const wrong = await post('/login', { username: 'mandeep', password: 'this is the wrong password' });
    const missing = await post('/login', { username: 'nobody', password: PASSWORD });
    expect(wrong.status).toBe(401);
    expect(missing.status).toBe(401);
    expect(await wrong.json()).toEqual(await missing.json());
  });

  it('preserves accounts and sessions across restarts and changes of shared project', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codepair-account-persist-'));
    directories.push(directory);
    current = await startTestServer({ args: ['--data-dir', directory] });
    const registered = await post('/register', INPUT);
    const session = cookie(registered);
    const original = await registered.json();
    await current.cleanup(); current = undefined;
    current = await startTestServer({ args: ['--data-dir', directory] });
    expect(await (await me(session)).json()).toEqual(original);
    const login = await post('/login', { username: 'mandeep', password: PASSWORD });
    expect(login.status).toBe(200);
    expect(await login.json()).toEqual(original);
  });

  it('expires sessions after seven days and rejects ambiguous or malformed cookies', async () => {
    let clock = 1_800_000_000_000;
    current = await startTestServer({ accountNow: () => clock });
    const session = cookie(await post('/register', INPUT));
    expect((await me(`${session}; ${session}`)).status).toBe(401);
    expect((await me(`${ACCOUNT_COOKIE}=bad`)).status).toBe(401);
    clock += ACCOUNT_SESSION_TTL;
    expect((await me(session)).status).toBe(401);
  });

  it('bounds the number of active device sessions', async () => {
    current = await startTestServer();
    const initial = cookie(await post('/register', INPUT));
    for (let index = 0; index < 10; index++) expect((await post('/login', { username: 'mandeep', password: PASSWORD })).status).toBe(200);
    expect((await me(initial)).status).toBe(401);
    const db = new Database(path.join(current.config.dataDir, ACCOUNT_DATABASE), { readonly: true });
    try { expect(db.prepare('SELECT COUNT(*) AS count FROM account_sessions').get()).toEqual({ count: 10 }); }
    finally { db.close(); }
  });

  it('limits credential guessing and permits attempts again after the window', async () => {
    let clock = 1_800_000_000_000;
    current = await startTestServer({ accountNow: () => clock });
    for (let index = 0; index < 10; index++) expect((await post('/login', { username: 'nobody', password: PASSWORD })).status).toBe(401);
    const blocked = await post('/login', { username: 'NOBODY', password: PASSWORD });
    expect(blocked.status).toBe(429);
    clock += 15 * 60 * 1000;
    expect((await post('/login', { username: 'nobody', password: PASSWORD })).status).toBe(401);
  });

  it('rejects cross-site writes, simple form posts and large bodies without issuing cookies', async () => {
    current = await startTestServer();
    const rejectedHeaders: Array<Record<string, string>> = [{ Origin: 'https://evil.example' }, { 'Sec-Fetch-Site': 'cross-site' }, { 'X-CodePair-Account': '' }];
    for (const headers of rejectedHeaders) {
      const response = await post('/register', INPUT, headers);
      expect(response.status).toBe(403);
      expect(response.headers.get('set-cookie')).toBeNull();
    }
    const simple = await fetch(`${current.base}/api/accounts/register`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(INPUT) });
    expect(simple.status).toBe(403);
    expect((await post('/register', { ...INPUT, username: 'x'.repeat(20_000) })).status).toBe(413);
    const forged = await post('/register', INPUT, { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'evil.example' });
    expect(forged.status).toBe(201);
    expect(forged.headers.get('set-cookie')).not.toContain('Secure');
  });

  it('sets Secure cookies only for the configured HTTPS proxy host and clears them consistently', async () => {
    const origin = 'https://accounts.example';
    current = await startTestServer({ tunnelStatus: { configured: true, provider: 'cloudflare', running: true,
      publicUrl: origin, cloudflaredInstalled: true, installInstructions: null } });
    const proxyPost = (route: string, body: unknown, session?: string) => new Promise<{ status: number; cookie: string }>((resolve, reject) => {
      const content = JSON.stringify(body);
      const request = http.request(`${current!.base}/api/accounts${route}`, { method: 'POST', headers: {
        Host: 'accounts.example', Origin: origin, 'X-Forwarded-Proto': 'https', 'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(content), 'X-CodePair-Account': '1', ...(session ? { Cookie: session } : {}),
      } }, response => {
        response.resume();
        response.once('end', () => resolve({ status: response.statusCode!, cookie: response.headers['set-cookie']?.[0] ?? '' }));
      });
      request.once('error', reject); request.end(content);
    });
    const registered = await proxyPost('/register', INPUT);
    expect(registered.status).toBe(201);
    expect(registered.cookie).toContain('Secure');
    const loggedOut = await proxyPost('/logout', {}, registered.cookie.split(';')[0]);
    expect(loggedOut.status).toBe(204);
    expect(loggedOut.cookie).toContain('Secure');
    expect(loggedOut.cookie).toContain('Max-Age=0');
  });

  it('keeps account cookies and room or admin bearer credentials independent', async () => {
    current = await startTestServer();
    const session = cookie(await post('/register', INPUT));
    for (const route of ['/api/session', '/api/tree', '/api/room/participants']) {
      expect((await fetch(`${current.base}${route}`, { headers: { Cookie: session } })).status, route).toBe(401);
    }
    expect((await me(undefined, { Authorization: `Bearer ${current.token}` })).status).toBe(401);
    expect((await me(undefined, { Authorization: `Bearer ${current.adminToken}` })).status).toBe(401);
    const admin = await current.requestAdmin('/admin/api/state', { headers: { Authorization: 'Bearer wrong', Cookie: session } });
    expect(admin.status).toBe(401);
    expect((await current.requestAs('owner', '/api/discover/search')).status).toBe(404);
  });

  it('hides account databases and their journal files from shared files', async () => {
    current = await startTestServer({ files: { 'accounts.sqlite3': 'secret', 'nested/accounts.sqlite3-wal': 'secret', 'visible.txt': 'hello' } });
    for (const name of ['accounts.sqlite3', 'nested/accounts.sqlite3-wal']) {
      expect((await current.requestAs('owner', `/api/file?path=${encodeURIComponent(name)}`)).status).toBe(404);
    }
    const tree = await (await current.requestAs('owner', '/api/tree')).json() as { entries: Array<{ name: string }> };
    expect(tree.entries.map(entry => entry.name)).not.toContain('accounts.sqlite3');
    expect(tree.entries.map(entry => entry.name)).toContain('visible.txt');
  });
});
