import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ACCOUNT_DATABASE, AccountStore } from '../src/accounts/store.js';
import { ACCOUNT_INVITATION_TTL } from '../src/accounts/accountInvitations.js';
import { startTestServer, type TestServer } from './helpers/testServer.js';

const PASSWORD = 'Invite12!';
const input = (username = 'anuj123') => ({ username, githubUsername: username, githubUrl: `https://github.com/${username}` });
let current: TestServer | undefined; let store: AccountStore | undefined; let directory: string | undefined; let clock = Date.UTC(2026, 11, 6, 12);
afterEach(async () => {
  if (store?.database.open) store.close(); store = undefined; await current?.cleanup(); current = undefined;
  if (directory) {
    const relative = path.relative(os.tmpdir(), path.resolve(directory));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !path.basename(directory).startsWith('codepair-invitations-')) throw new Error('Unexpected fixture path.');
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); directory = undefined;
  }
});
function local() {
  clock = Date.UTC(2026, 11, 6, 12); directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codepair-invitations-')); store = new AccountStore(directory, () => clock);
  const sender = store.register({ ...input('mandeep'), password: PASSWORD }, 'sender-hash'); return { sender, creator: store.invitationCreator(sender.token) };
}
describe('single-use account invitations', () => {
  it('reserves a username without creating an account or a recipient session, and stores only the token hash', () => {
    const { sender, creator } = local(); const result = store!.invitations.create(creator, input());
    expect(store!.credentials('anuj123')).toBeUndefined(); expect(store!.account(sender.token)?.username).toBe('mandeep');
    expect(store!.database.prepare('SELECT COUNT(*) AS count FROM account_sessions').get()).toEqual({ count: 1 });
    expect(store!.invitations.preview(result.token)).toMatchObject({ username: 'anuj123', githubUrl: 'https://github.com/anuj123', invitedBy: 'mandeep' });
    expect(result.invitation.expiresAt).toBe(clock + ACCOUNT_INVITATION_TTL);
    expect(JSON.stringify(store!.database.prepare('SELECT * FROM account_invitations').all())).not.toContain(result.token);
    expect(JSON.stringify(store!.invitations.list(creator))).not.toContain(result.token);
    expect(() => store!.register({ ...input(), password: PASSWORD }, 'another-hash')).toThrow();
  });
  it('claims atomically once, with a private pending account and no sender access', () => {
    const { sender, creator } = local(); const invitation = store!.invitations.create(creator, input());
    const claim = store!.claimInvitation(invitation.token, 'recipient-hash');
    expect(claim.account).toMatchObject({ username: 'anuj123', verification: 'pending', searchable: false, invited: true });
    expect(store!.account(sender.token)?.username).toBe('mandeep'); expect(store!.account(claim.token)?.username).toBe('anuj123');
    expect(() => store!.claimInvitation(invitation.token, 'attacker-hash')).toThrow();
    expect(store!.credentials('anuj123')?.password_hash).toBe('recipient-hash'); expect(store!.invitations.list(creator)[0]?.status).toBe('claimed');
    expect(() => store!.invitations.renew(invitation.invitation.id, creator)).toThrow(); expect(() => store!.invitations.revoke(invitation.invitation.id, creator)).toThrow();
    expect(() => store!.changeGithub(claim.token, { githubUsername: 'someone-else', githubUrl: 'https://github.com/someone-else' })).toThrow();
  });
  it('cannot overwrite or reset an existing account, including after an expired reservation is reused', () => {
    const { creator } = local(); expect(() => store!.invitations.create(creator, input('mandeep'))).toThrow();
    const old = store!.invitations.create(creator, input()); clock += ACCOUNT_INVITATION_TTL;
    store!.register({ ...input(), password: PASSWORD }, 'existing-password');
    expect(() => store!.claimInvitation(old.token, 'new-password')).toThrow(); expect(() => store!.invitations.renew(old.invitation.id, creator)).toThrow();
    expect(store!.credentials('anuj123')?.password_hash).toBe('existing-password');
  });
  it('invalidates replaced and revoked links and releases expired or revoked reservations', () => {
    const { creator } = local(); const initial = store!.invitations.create(creator, input()); const replacement = store!.invitations.renew(initial.invitation.id, creator);
    expect(() => store!.invitations.preview(initial.token)).toThrow(); expect(store!.invitations.preview(replacement.token).username).toBe('anuj123');
    store!.invitations.revoke(initial.invitation.id, creator); expect(() => store!.claimInvitation(replacement.token, 'hash')).toThrow();
    const newer = store!.invitations.create(creator, input()); expect(() => store!.invitations.renew(initial.invitation.id, creator)).toThrow();
    clock += ACCOUNT_INVITATION_TTL; expect(() => store!.invitations.preview(newer.token)).toThrow();
    expect(store!.register({ ...input(), password: PASSWORD }, 'new-account-hash').account.username).toBe('anuj123');
  });
  it('checks revocation after a password has been prepared and keeps failed claims from creating orphan accounts', () => {
    const { creator } = local(); const invitation = store!.invitations.create(creator, input());
    store!.invitations.preview(invitation.token); store!.invitations.revoke(invitation.invitation.id, creator);
    expect(() => store!.claimInvitation(invitation.token, 'prepared-hash')).toThrow(); expect(store!.credentials('anuj123')).toBeUndefined();
  });
  it('switches only the claiming browser when it already has another account session', () => {
    const { sender, creator } = local(); const otherDevice = store!.login(store!.credentials('mandeep')!).token;
    const invitation = store!.invitations.create(creator, input()); const claim = store!.claimInvitation(invitation.token, 'recipient-hash', sender.token);
    expect(store!.account(sender.token)).toBeNull(); expect(store!.account(otherDevice)?.username).toBe('mandeep'); expect(store!.account(claim.token)?.username).toBe('anuj123');
  });
  it('keeps invitations private to their creator and bounds active reservations', () => {
    const { creator } = local(); const another = store!.register({ ...input('another'), password: PASSWORD }, 'hash'); const anotherId = store!.invitationCreator(another.token);
    const first = store!.invitations.create(creator, input());
    expect(store!.invitations.list(anotherId)).toEqual([]); expect(() => store!.invitations.renew(first.invitation.id, anotherId)).toThrow(); expect(() => store!.invitations.revoke(first.invitation.id, anotherId)).toThrow();
    for (let index = 1; index < 20; index++) store!.invitations.create(creator, input(`person${index}`));
    expect(() => store!.invitations.create(creator, input('overflow'))).toThrow();
    store!.invitations.revoke(first.invitation.id, creator); expect(store!.invitations.create(creator, input('available')).invitation.status).toBe('pending');
  });
  it('migrates version 3 without changing existing accounts, sessions or OAuth attempts, and persists invitations across restart', () => {
    const { sender } = local(); const pending = store!.beginGithub(sender.token, 'http://localhost/api/accounts/github/callback');
    store!.database.exec('DROP TABLE github_browser_attempts; ALTER TABLE accounts DROP COLUMN github_only; DROP TABLE account_invitations; ALTER TABLE accounts DROP COLUMN github_link_locked; PRAGMA user_version = 3;'); store!.close();
    store = new AccountStore(directory!, () => clock); expect(store.account(sender.token)?.username).toBe('mandeep'); expect(store.consumeGithub(pending.state, pending.binding)).not.toBeNull();
    const creator = store.invitationCreator(sender.token); const invitation = store.invitations.create(creator, input()); store.close();
    store = new AccountStore(directory!, () => clock); expect(store.invitations.preview(invitation.token).username).toBe('anuj123'); expect(store.claimInvitation(invitation.token, 'hash').account.invited).toBe(true);
    expect(Number(store.database.pragma('user_version', { simple: true }))).toBe(5);
  });
});

async function start() {
  clock = Date.UTC(2026, 11, 6, 12); current = await startTestServer({ accountNow: () => clock }); store = new AccountStore(current.config.dataDir, () => clock);
  const sender = store.register({ ...input('mandeep'), password: PASSWORD }, 'sender-hash');
  return { sender, cookie: `codepair.account=${sender.token}`, creator: store.invitationCreator(sender.token) };
}
const post = (route: string, body: unknown, cookie?: string, headers: Record<string, string> = {}) => fetch(`${current!.base}/api/accounts${route}`, { method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-CodePair-Account': '1', ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: JSON.stringify(body) });
const tokenFrom = (path: string) => new URLSearchParams(path.split('#')[1]).get('invite')!;
describe('invitation HTTP boundary', () => {
  it('requires the sender account, protects writes against CSRF and returns a fragment link without signing into the recipient', async () => {
    const { cookie } = await start(); expect((await post('/invitations', input())).status).toBe(401);
    expect((await current!.requestAs('owner', '/api/accounts/invitations')).status).toBe(401);
    for (const username of ['a'.repeat(6), 'a'.repeat(16)]) expect((await post('/invitations', { username, githubUrl: 'https://github.com/anuj123' }, cookie)).status).toBe(400);
    expect((await post('/invitations', { username: 'anuj123', githubUrl: 'https://github.com/anuj123' }, cookie, { Origin: 'https://evil.example' })).status).toBe(403);
    const response = await post('/invitations', { username: 'anuj123', githubUrl: 'https://github.com/anuj123' }, cookie);
    expect(response.status).toBe(201); expect(response.headers.get('cache-control')).toBe('no-store'); expect(response.headers.getSetCookie()).toHaveLength(0);
    const body = await response.json() as { claimPath: string; claimOrigin: string | null; invitation: { id: string } };
    expect(body.claimPath).toMatch(/^\/claim#invite=[a-zA-Z0-9_-]{43}$/); expect(body.claimOrigin).toBeNull();
    const result = await post('/invitations/preview', { token: tokenFrom(body.claimPath) }); expect(result.status).toBe(200); expect(await result.json()).toMatchObject({ invitation: { username: 'anuj123', invitedBy: 'mandeep' } });
    expect((await post('/invitations/preview', { token: tokenFrom(body.claimPath) }, undefined, { 'X-CodePair-Account': '' })).status).toBe(403);
  });
  it('hashes the recipient password, claims once under concurrency, and issues only a recipient browser session', async () => {
    const { creator, cookie } = await start(); const invitation = store!.invitations.create(creator, input());
    for (const password of ['short', '12345678901']) expect((await post('/invitations/claim', { token: invitation.token, password })).status).toBe(400);
    expect(store!.credentials('anuj123')).toBeUndefined();
    const replies = await Promise.all([post('/invitations/claim', { token: invitation.token, password: PASSWORD }), post('/invitations/claim', { token: invitation.token, password: PASSWORD })]);
    expect(replies.map(response => response.status).sort()).toEqual([201, 410]); const success = replies.find(response => response.status === 201)!;
    const recipientCookie = success.headers.getSetCookie().find(value => value.startsWith('codepair.account='))!.split(';')[0]!;
    expect(success.headers.get('set-cookie')).toContain('HttpOnly'); expect(success.headers.get('set-cookie')).toContain('SameSite=Strict');
    expect(await success.json()).toMatchObject({ account: { username: 'anuj123', invited: true, verification: 'pending', searchable: false } });
    expect(store!.credentials('anuj123')?.password_hash).not.toContain(PASSWORD);
    expect((await fetch(`${current!.base}/api/accounts/me`, { headers: { Cookie: cookie } })).status).toBe(200);
    const me = await (await fetch(`${current!.base}/api/accounts/me`, { headers: { Cookie: cookie } })).json() as { account: { username: string } }; expect(me.account.username).toBe('mandeep');
    expect((await fetch(`${current!.base}/api/session`, { headers: { Cookie: recipientCookie } })).status).toBe(401);
    expect((await fetch(`${current!.base}/api/accounts/collaborators`, { headers: { Cookie: recipientCookie } })).status).toBe(403);
    expect((await post('/github/profile', { githubUrl: 'https://github.com/attacker' }, recipientCookie)).status).toBe(409);
    expect((await post(`/invitations/${invitation.invitation.id}/renew`, {}, cookie)).status).toBe(409);
    const login = await post('/login', { username: 'anuj123', password: PASSWORD }); expect(login.status).toBe(200);
    expect((await post('/login', { username: 'anuj123', password: 'a password guessed by sender' })).status).toBe(401);
    for (const suffix of ['', '-wal']) { const filename = path.join(current!.config.dataDir, `${ACCOUNT_DATABASE}${suffix}`); if (fs.existsSync(filename)) { const data = fs.readFileSync(filename); expect(data.includes(Buffer.from(invitation.token))).toBe(false); expect(data.includes(Buffer.from(PASSWORD))).toBe(false); } }
  });
  it('keeps invalid, expired, revoked and consumed links unavailable and accepts no forged recipient fields', async () => {
    const { creator } = await start(); const invitation = store!.invitations.create(creator, input());
    expect((await post('/invitations/claim', { token: invitation.token, password: PASSWORD, username: 'attacker' })).status).toBe(400);
    expect((await post('/invitations/claim', { token: invitation.token, password: 'short' })).status).toBe(400);
    expect(store!.credentials('anuj123')).toBeUndefined(); store!.invitations.revoke(invitation.invitation.id, creator);
    const invalid = await post('/invitations/preview', { token: 'x'.repeat(43) }); const revoked = await post('/invitations/preview', { token: invitation.token });
    expect(invalid.status).toBe(410); expect(await invalid.json()).toEqual(await revoked.json());
    expect((await post('/invitations/claim', { token: invitation.token, password: PASSWORD })).status).toBe(410);
  });
  it('limits creation and preview attempts without exposing tokens in history', async () => {
    const { cookie } = await start();
    for (let index = 0; index < 10; index++) expect((await post('/invitations', { username: `person${index}`, githubUrl: 'https://github.com/anuj123' }, cookie)).status).toBe(201);
    const limited = await post('/invitations', { username: 'overflow', githubUrl: 'https://github.com/anuj123' }, cookie); expect(limited.status).toBe(429); expect(limited.headers.get('retry-after')).toBe('900');
    const list = await (await fetch(`${current!.base}/api/accounts/invitations`, { headers: { Cookie: cookie } })).json() as { invitations: unknown[] };
    expect(list.invitations).toHaveLength(10); expect(JSON.stringify(list)).not.toContain('token_hash'); expect(JSON.stringify(list)).not.toContain('claimPath');
    for (let index = 0; index < 60; index++) expect((await post('/invitations/preview', { token: 'x'.repeat(43) })).status).toBe(410);
    expect((await post('/invitations/preview', { token: 'x'.repeat(43) })).status).toBe(429);
  });
});
