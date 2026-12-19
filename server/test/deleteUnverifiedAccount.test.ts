import { afterEach, describe, expect, it } from 'vitest';
import { AccountStore } from '../src/accounts/store.js';
import { hashPassword } from '../src/accounts/passwords.js';
import { startTestServer, type TestServer } from './helpers/testServer.js';

const PASSWORD = 'a private account deletion password';
let current: TestServer | undefined; let store: AccountStore | undefined; let now: number;
afterEach(async () => { store?.close(); store = undefined; await current?.cleanup(); current = undefined; });
async function start(realPassword = false) {
  now = Date.UTC(2026, 11, 6, 12); current = await startTestServer({ accountNow: () => now }); store = new AccountStore(current.config.dataDir, () => now);
  const first = store.register({ username: 'anuj123', password: PASSWORD, githubUsername: 'codebyanuj', githubUrl: 'https://github.com/codebyanuj' }, realPassword ? await hashPassword(PASSWORD) : 'test-password-hash');
  return { ...first, cookie: `codepair.account=${first.token}` };
}
function register(username: string) { return store!.register({ username, password: PASSWORD, githubUsername: username, githubUrl: `https://github.com/${username}` }, 'test-password-hash'); }
function verify(token: string, login = 'codebyanuj') {
  const attempt = store!.beginGithub(token, 'http://localhost/api/accounts/github/callback'); store!.verifyGithub(store!.consumeGithub(attempt.state, attempt.binding)!, { id: '99', login });
}
function remove(token: string) { const expected = store!.unverifiedDeletionCredentials(token); store!.deleteUnverifiedAccount(token, expected); }
const post = (cookie?: string, body: unknown = { username: 'anuj123', password: PASSWORD }, headers: Record<string, string> = {}) => fetch(`${current!.base}/api/accounts/delete-unverified`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CodePair-Account': '1', ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: JSON.stringify(body),
});
describe('self-service unverified account deletion', () => {
  it('removes the account, all devices and pending OAuth attempts, and frees the username', async () => {
    const first = await start(); const second = store!.login(store!.credentials('anuj123')!); const attempt = store!.beginGithub(first.token, 'http://localhost/api/accounts/github/callback');
    remove(first.token); expect(store!.account(first.token)).toBeNull(); expect(store!.account(second.token)).toBeNull(); expect(store!.credentials('anuj123')).toBeUndefined();
    expect(store!.consumeGithub(attempt.state, attempt.binding)).toBeNull(); expect(register('anuj123').account.username).toBe('anuj123');
    expect(() => remove(first.token)).toThrow(); expect(store!.credentials('anuj123')).toBeDefined();
  });
  it('removes unused invitations made by the account while preserving accounts other recipients claimed', async () => {
    const first = await start(); const creator = store!.invitationCreator(first.token);
    const pending = store!.invitations.create(creator, { username: 'pendingperson', githubUsername: 'pendingperson', githubUrl: 'https://github.com/pendingperson' });
    const claimed = store!.invitations.create(creator, { username: 'recipient', githubUsername: 'recipient', githubUrl: 'https://github.com/recipient' });
    const recipient = store!.claimInvitation(claimed.token, 'recipient-password-hash');
    remove(first.token); expect(() => store!.invitations.preview(pending.token)).toThrow();
    expect(store!.account(recipient.token)?.username).toBe('recipient'); expect(store!.credentials('recipient')?.password_hash).toBe('recipient-password-hash');
  });
  it('keeps a consumed invitation consumed after the invited account deletes itself', async () => {
    await start(); const sender = register('sender'); const creator = store!.invitationCreator(sender.token);
    const invitation = store!.invitations.create(creator, { username: 'invited', githubUsername: 'invited', githubUrl: 'https://github.com/invited' });
    const invited = store!.claimInvitation(invitation.token, 'recipient-password-hash'); remove(invited.token);
    expect(() => store!.claimInvitation(invitation.token, 'attacker-hash')).toThrow(); expect(() => store!.invitations.renew(invitation.invitation.id, creator)).toThrow();
    expect(store!.invitations.create(creator, { username: 'invited', githubUsername: 'invited', githubUrl: 'https://github.com/invited' }).invitation.status).toBe('pending');
  });
  it('rejects deletion when GitHub verification wins the race after the password check begins', async () => {
    const first = await start(); const expected = store!.unverifiedDeletionCredentials(first.token); verify(first.token);
    expect(() => store!.deleteUnverifiedAccount(first.token, expected)).toThrow(); expect(store!.account(first.token)?.verification).toBe('verified');
  });
  it('rejects stale passwords, expired sessions and a different target account', async () => {
    const first = await start(); const expected = store!.unverifiedDeletionCredentials(first.token);
    expect(() => store!.deleteUnverifiedAccount(first.token, { ...expected, id: 'another-account-id' })).toThrow();
    store!.database.prepare('UPDATE accounts SET password_hash = ? WHERE id = ?').run('changed-password', expected.id);
    expect(() => store!.deleteUnverifiedAccount(first.token, expected)).toThrow(); expect(store!.credentials('anuj123')).toBeDefined();
    now += 8 * 24 * 60 * 60_000; expect(() => remove(first.token)).toThrow(); expect(store!.credentials('anuj123')).toBeDefined();
  });
});
describe('password-protected account deletion API', () => {
  it('requires the current account cookie and rejects cross-site writes and room credentials', async () => {
    const first = await start(true); expect((await post()).status).toBe(401);
    expect((await current!.requestAs('owner', '/api/accounts/delete-unverified', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CodePair-Account': '1' }, body: JSON.stringify({ username: 'anuj123', password: PASSWORD }) })).status).toBe(401);
    expect((await post(first.cookie, undefined, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await post(first.cookie, undefined, { 'X-CodePair-Account': '' })).status).toBe(403); expect(store!.account(first.token)).not.toBeNull();
  });
  it('requires the matching username and current password, without allowing arbitrary account IDs', async () => {
    const first = await start(true); register('someoneelse');
    expect((await post(first.cookie, { username: 'someoneelse', password: PASSWORD })).status).toBe(400);
    expect((await post(first.cookie, { username: 'anuj123', password: 'a wrong but sufficiently long password' })).status).toBe(401);
    expect((await post(first.cookie, { username: 'anuj123', password: PASSWORD, accountId: 'forged' })).status).toBe(400);
    expect(store!.account(first.token)?.username).toBe('anuj123'); expect(store!.credentials('someoneelse')).toBeDefined();
  });
  it('deletes only the signed-in unverified account and clears its cookies after password confirmation', async () => {
    const first = await start(true); const other = register('someoneelse'); const secondDevice = store!.login(store!.credentials('anuj123')!);
    const response = await post(first.cookie, { username: 'ANUJ123', password: PASSWORD }); expect(response.status).toBe(204);
    expect(response.headers.getSetCookie().some(cookie => cookie.startsWith('codepair.account=') && cookie.includes('Max-Age=0'))).toBe(true);
    expect(response.headers.getSetCookie().some(cookie => cookie.startsWith('codepair.github=') && cookie.includes('Max-Age=0'))).toBe(true);
    expect(store!.credentials('anuj123')).toBeUndefined(); expect(store!.account(secondDevice.token)).toBeNull(); expect(store!.account(other.token)?.username).toBe('someoneelse');
    expect((await post(first.cookie)).status).toBe(401); expect((await current!.requestAs('owner', '/api/session')).status).toBe(200);
    const creator = store!.invitationCreator(other.token); expect(store!.invitations.create(creator, { username: 'anuj123', githubUsername: 'codebyanuj', githubUrl: 'https://github.com/codebyanuj' }).invitation.status).toBe('pending');
  });
  it('rejects the endpoint for verified accounts even with a correct password', async () => {
    const first = await start(true); verify(first.token);
    expect((await post(first.cookie)).status).toBe(409); expect(store!.account(first.token)?.verification).toBe('verified');
  });
  it('bounds password attempts and allows retry after the rate window', async () => {
    const first = await start(true);
    for (let index = 0; index < 5; index++) expect((await post(first.cookie, { username: 'anuj123', password: 'an incorrect account password' })).status).toBe(401);
    expect((await post(first.cookie)).status).toBe(429); expect(store!.account(first.token)).not.toBeNull();
    now += 15 * 60_000; expect((await post(first.cookie)).status).toBe(204);
  });
});
