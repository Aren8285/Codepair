import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountStore } from '../src/accounts/store.js';
import { ACCOUNT_INVITATION_TTL } from '../src/accounts/accountInvitations.js';
import { startTestServer, type TestServer } from './helpers/testServer.js';

let current: TestServer | undefined; let store: AccountStore | undefined;
let clock = Date.now(); let identity = { id: 99, login: 'anuj123', type: 'User' }; let scope = ''; let duringExchange = () => {};
const password = 'a private password only its owner knows';
const input = (username: string, githubUsername = username) => ({ username, password, githubUsername, githubUrl: `https://github.com/${githubUsername}` });
const connection = { accessToken: 'github-only-test-provider-token', expiresAt: null, scope: '' };
afterEach(async () => { store?.close(); store = undefined; await current?.cleanup(); current = undefined; });
async function start(configured = true) {
  clock = Date.now(); identity = { id: 99, login: 'anuj123', type: 'User' }; scope = ''; duringExchange = () => {};
  current = await startTestServer({ accountNow: () => clock, env: configured ? {
    CODE_PAIR_GITHUB_CLIENT_ID: 'github-only-test', CODE_PAIR_GITHUB_CLIENT_SECRET: 'github-only-secret',
    CODE_PAIR_GITHUB_CALLBACK_URL: 'http://127.0.0.1:7420/api/accounts/github/callback',
  } : {}, githubFetch: (async (url) => {
    if (String(url) === 'https://github.com/login/oauth/access_token') { duringExchange(); return Response.json({ access_token: connection.accessToken, token_type: 'bearer', scope }); }
    if (String(url) === 'https://api.github.com/user') return Response.json(identity);
    // Background collection failures must not undo a successfully verified account.
    return Response.json({}, { status: 503 });
  }) as typeof fetch });
  if (current.config.githubOAuth) current.config.githubOAuth.callbackUrl = `${current.base}/api/accounts/github/callback`;
  store = new AccountStore(current.config.dataDir, () => clock);
  const sender = store.register(input('mandeep'), 'sender-password-hash');
  return { sender, creator: store.invitationCreator(sender.token), cookie: `codepair.account=${sender.token}` };
}
const post = (route: string, body: unknown, cookie?: string, headers: Record<string, string> = {}) => fetch(`${current!.base}/api/accounts${route}`, { method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-CodePair-Account': '1', ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: JSON.stringify(body) });
const cookieOf = (response: Response, name = 'codepair.account') => response.headers.getSetCookie().find(value => value.startsWith(`${name}=`))!.split(';')[0]!;
async function begin(token?: string, cookie?: string) {
  const response = await post(token ? '/github/invitation/start' : '/github/signin/start', token ? { token } : {}, cookie);
  expect(response.status, await response.clone().text()).toBe(200);
  const url = new URL((await response.json() as { authorizationUrl: string }).authorizationUrl);
  return { response, url, state: url.searchParams.get('state')!, binding: cookieOf(response, 'codepair.github') };
}
const callback = (attempt: { state: string; binding: string }, extra = 'code=valid', binding = attempt.binding) => fetch(`${current!.base}/api/accounts/github/callback?state=${attempt.state}&${extra}`, { redirect: 'manual', headers: binding ? { Cookie: binding } : {} });
const invite = (creator: string, login = 'anuj123') => store!.invitations.createGithub(creator, { githubUsername: login, githubUrl: `https://github.com/${login}` });
function consume(token: string, origin?: string) {
  const pending = store!.browserGithub.begin('invitation', 'http://localhost/callback', token, origin);
  return store!.browserGithub.consume(pending.state, pending.binding)!;
}

describe('GitHub-only invitations', () => {
  it('creates only a reservation, automatically assigns a unique valid handle and leaves existing drafts untouched', async () => {
    const { creator, cookie } = await start(); store!.register(input('anuj123'), 'draft-private-password');
    const response = await post('/invitations', { mode: 'github', githubUrl: 'https://github.com/anuj123' }, cookie);
    expect(response.status).toBe(201); const result = await response.json() as { invitation: { username: string; mode: string }; claimPath: string };
    expect(result.invitation).toMatchObject({ mode: 'github', username: expect.stringMatching(/^anuj123-[a-f0-9]{6}$/) });
    expect(store!.credentials('anuj123')!.password_hash).toBe('draft-private-password'); expect(store!.credentials(result.invitation.username)).toBeUndefined();
    expect(invite(creator, 'a').invitation.username).toBe('github-a'); expect(invite(creator, 'a'.repeat(39)).invitation.username.length).toBe(15);
    const token = new URLSearchParams(result.claimPath.split('#')[1]).get('invite')!;
    expect((await post('/invitations/claim', { token, password })).status).toBe(409); expect(() => store!.claimInvitation(token, 'hash')).toThrow();
  });
  it('approves anonymously with PKCE, creates one verified passwordless profile and preserves the sender session', async () => {
    const { creator, sender } = await start(); const invitation = invite(creator); const attempt = await begin(invitation.token);
    expect(attempt.url.searchParams.get('scope')).toBe(''); expect(attempt.url.searchParams.get('login')).toBe('anuj123');
    expect(attempt.url.searchParams.get('code_challenge_method')).toBe('S256'); expect(attempt.state).toMatch(/^[\w-]{43}$/);
    expect(attempt.url.href).not.toContain(invitation.token); expect(attempt.response.headers.get('set-cookie')).toContain('HttpOnly'); expect(attempt.response.headers.get('set-cookie')).toContain('SameSite=Lax');
    const response = await callback(attempt); expect(response.headers.get('location')).toBe('/account#github=invitation_connected');
    const own = await (await fetch(`${current!.base}/api/accounts/me`, { headers: { Cookie: cookieOf(response) } })).json();
    expect(own).toMatchObject({ account: { username: 'anuj123', githubOnly: true, verification: 'verified', searchable: true } });
    expect(JSON.stringify(own)).not.toContain(connection.accessToken); expect(JSON.stringify(own)).not.toContain('password_hash');
    expect(store!.credentials('anuj123')!.password_hash).toBe('github-only'); expect(store!.account(sender.token)?.username).toBe('mandeep');
    expect(store!.invitations.list(creator)[0]?.status).toBe('claimed'); expect((await callback(attempt)).headers.get('location')).toContain('expired');
    expect((await post('/login', { username: 'anuj123', password: 'github-only-password' })).status).toBe(401);
    const files = fs.readdirSync(current!.config.dataDir).filter(name => name.endsWith('sqlite3') || name.endsWith('-wal'));
    for (const name of files) expect(fs.readFileSync(`${current!.config.dataDir}/${name}`).includes(Buffer.from(connection.accessToken))).toBe(false);
  });
  it('rejects missing or wrong browser cookies without consuming the legitimate attempt', async () => {
    const { creator } = await start(); const invitation = invite(creator); const attempt = await begin(invitation.token);
    expect((await callback(attempt, 'code=valid', '')).headers.get('location')).toContain('expired');
    expect((await callback(attempt, 'code=valid', `codepair.github=${'x'.repeat(43)}`)).headers.get('location')).toContain('expired');
    expect(store!.credentials('anuj123')).toBeUndefined(); expect((await callback(attempt)).headers.get('location')).toContain('invitation_connected');
  });
  it('rejects the wrong GitHub identity and allows the original link to be retried', async () => {
    const { creator } = await start(); const invitation = invite(creator); identity = { id: 100, login: 'someone-else', type: 'User' };
    expect((await callback(await begin(invitation.token))).headers.get('location')).toBe('/claim?github=mismatch');
    expect(store!.credentials('anuj123')).toBeUndefined(); expect(store!.invitations.preview(invitation.token).mode).toBe('github');
    identity = { id: 99, login: 'anuj123', type: 'User' }; expect((await callback(await begin(invitation.token))).headers.get('location')).toContain('invitation_connected');
  });
  it.each(['cancelled', 'scope'] as const)('does not create or consume on %s approval', async reason => {
    const { creator } = await start(); const invitation = invite(creator); if (reason === 'scope') scope = 'repo';
    const response = await callback(await begin(invitation.token), reason === 'cancelled' ? 'error=access_denied' : 'code=valid');
    expect(response.headers.get('location')).toBe(`/claim?github=${reason}`); expect(store!.credentials('anuj123')).toBeUndefined(); expect(store!.invitations.preview(invitation.token)).toBeTruthy();
  });
  it.each(['revoke', 'renew', 'expire', 'logout'] as const)('rechecks %s during the OAuth exchange before creating anything', async action => {
    const { creator, sender, cookie } = await start(); const invitation = invite(creator); const attempt = await begin(invitation.token, cookie);
    duringExchange = () => { if (action === 'revoke') store!.invitations.revoke(invitation.invitation.id, creator);
      if (action === 'renew') store!.invitations.renew(invitation.invitation.id, creator); if (action === 'expire') clock += ACCOUNT_INVITATION_TTL;
      if (action === 'logout') store!.logout(sender.token); };
    const response = await callback(attempt); expect(response.headers.get('location')).toMatch(/github=(expired|invite_unavailable)$/); expect(store!.credentials('anuj123')).toBeUndefined();
  });
  it('claims once when two legitimate browser attempts complete in parallel', async () => {
    const { creator } = await start(); const invitation = invite(creator); const first = await begin(invitation.token); const second = await begin(invitation.token);
    const responses = await Promise.all([callback(first), callback(second)]);
    expect(responses.map(response => response.headers.get('location')).sort()).toEqual(['/account#github=invitation_connected', '/claim?github=invite_unavailable']);
    expect(store!.database.prepare('SELECT COUNT(*) AS n FROM accounts WHERE github_user_id = ?').get('99')).toEqual({ n: 1 });
  });
  it('reuses an already verified immutable identity without changing its password or taking over a draft', async () => {
    const { creator } = await start(); const existing = store!.register(input('original', 'anuj123'), 'original-password');
    const pending = store!.beginGithub(existing.token, 'http://localhost/callback'); store!.verifyGithub(store!.consumeGithub(pending.state, pending.binding)!, { id: '99', login: 'anuj123' });
    store!.register(input('anuj123'), 'draft-password'); const invitation = invite(creator); const response = await callback(await begin(invitation.token));
    expect(response.headers.get('location')).toContain('invitation_connected'); expect(store!.credentials('original')!.password_hash).toBe('original-password');
    expect(store!.credentials('original')!.github_only).toBe(0); expect(store!.credentials('anuj123')!.password_hash).toBe('draft-password');
    expect(store!.invitations.list(creator)[0]).toMatchObject({ username: 'original', status: 'claimed' });
  });
  it('signs an invited user back in by immutable GitHub identity, including after a rename', async () => {
    const { creator } = await start(); const invitation = invite(creator); const approved = store!.finishBrowserGithub(consume(invitation.token), { id: '99', login: 'anuj123' }, connection);
    store!.logout(approved.token); identity.login = 'anuj123-renamed'; const response = await callback(await begin());
    expect(response.headers.get('location')).toBe('/account#github=signed_in'); expect(store!.credentials('anuj123')!.github_username).toBe('anuj123-renamed');
    const unknown = { id: 500, login: 'unknown', type: 'User' }; identity = unknown;
    expect((await callback(await begin())).headers.get('location')).toBe('/login?github=not_connected'); expect(store!.credentials('unknown')).toBeUndefined();
  });
  it('rejects self invitations and switches only the recipient browser session', async () => {
    const { creator, sender } = await start(); const pending = store!.beginGithub(sender.token, 'http://localhost/callback'); store!.verifyGithub(store!.consumeGithub(pending.state, pending.binding)!, { id: '42', login: 'mandeep' });
    const self = invite(creator, 'mandeep'); expect(() => store!.finishBrowserGithub(consume(self.token), { id: '42', login: 'mandeep' }, connection)).toThrow(/own GitHub/);
    const otherDevice = store!.login(store!.credentials('mandeep')!); const invitation = invite(creator);
    const approved = store!.finishBrowserGithub(consume(invitation.token, sender.token), { id: '99', login: 'anuj123' }, connection);
    expect(store!.account(sender.token)).toBeNull(); expect(store!.account(otherDevice.token)?.username).toBe('mandeep'); expect(store!.account(approved.token)?.username).toBe('anuj123');
  });
  it('migrates version 4 without changing existing accounts, invitations or sessions and persists pending OAuth attempts', async () => {
    const { sender, creator } = await start(); const old = store!.invitations.create(creator, input('oldguest'));
    store!.database.exec("DROP TABLE github_browser_attempts; ALTER TABLE accounts DROP COLUMN github_only; ALTER TABLE account_invitations DROP COLUMN mode; PRAGMA user_version = 4;");
    store!.close(); store = new AccountStore(current!.config.dataDir, () => clock);
    expect(store.account(sender.token)?.username).toBe('mandeep'); expect(store.invitations.preview(old.token).mode).toBe('password'); expect(store.credentials('mandeep')!.password_hash).toBe('sender-password-hash');
    const invitation = invite(creator); const attempt = store.browserGithub.begin('invitation', 'http://localhost/callback', invitation.token); store.close(); store = new AccountStore(current!.config.dataDir, () => clock);
    const consumed = store.browserGithub.consume(attempt.state, attempt.binding)!;
    expect(createHash('sha256').update(attempt.verifier).digest('base64url')).toMatch(/^[\w-]{43}$/); expect(consumed.code_verifier).toBe(attempt.verifier);
    expect(store.finishBrowserGithub(consumed, { id: '99', login: 'anuj123' }, connection).account.githubOnly).toBe(true);
  });
  it('requires configuration, the configured origin and protected JSON writes without a CodePair login', async () => {
    await start(false); expect((await post('/github/signin/start', {})).status).toBe(503);
    expect(await (await fetch(`${current!.base}/api/accounts/github/auth-status`)).json()).toEqual({ configured: false, available: false });
  });
  it('rejects forged origins and legacy invitation approval through the GitHub-only endpoint', async () => {
    const { creator } = await start(); const old = store!.invitations.create(creator, input('oldguest'));
    expect((await post('/github/invitation/start', { token: old.token })).status).toBe(409);
    expect((await post('/github/signin/start', {}, undefined, { Origin: 'https://evil.example' })).status).toBe(403);
    current!.config.githubOAuth!.callbackUrl = 'https://other.example/api/accounts/github/callback'; expect((await post('/github/signin/start', {})).status).toBe(409);
  });
});
