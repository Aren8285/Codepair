import { afterEach, describe, expect, it } from 'vitest';
import { AccountStore } from '../src/accounts/store.js';
import type { CompatibilityResult } from '../src/accounts/compatibilityTypes.js';
import type { GithubEvidenceSnapshot } from '../src/accounts/githubEvidenceTypes.js';
import { compatibilityEvidence } from './helpers/compatibilityFixture.js';
import { startTestServer, type TestServer } from './helpers/testServer.js';

let current: TestServer | undefined; let store: AccountStore | undefined; let clock: number;
afterEach(async () => { store?.close(); store = undefined; await current?.cleanup(); current = undefined; });
function user(username: string, id: string, verified = true, evidence = true) {
  const session = store!.register({ username, password: 'test password unused here', githubUsername: username, githubUrl: `https://github.com/${username}` }, 'private-password-hash');
  if (verified) {
    const attempt = store!.beginGithub(session.token, 'http://localhost/api/accounts/github/callback');
    store!.verifyGithub(store!.consumeGithub(attempt.state, attempt.binding)!, { id, login: username });
    if (evidence) save(username, compatibilityEvidence(id, clock));
  }
  return `codepair.account=${session.token}`;
}
function save(username: string, evidence: GithubEvidenceSnapshot) {
  const target = store!.compatibilityTarget(username)!; const job = store!.githubEvidence.begin(target.id)!;
  store!.githubEvidence.complete(target.id, job, evidence);
}
async function start() {
  clock = Date.UTC(2026, 11, 5, 12);
  current = await startTestServer({ accountNow: () => clock, githubFetch: (async () => { throw new Error('Scoring must not call GitHub.'); }) as typeof fetch });
  store = new AccountStore(current.config.dataDir, () => clock);
  return { mandeep: user('mandeep', '42'), anuj: user('anuj', '99'), pending: user('pending', '77', false) };
}
const post = (cookie: string | undefined, body: unknown = { username: 'anuj' }, headers: Record<string, string> = {}) => fetch(`${current!.base}/api/accounts/compatibility`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CodePair-Account': '1', ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: JSON.stringify(body),
});
describe('authenticated pair compatibility API', () => {
  it('requires a verified account session and keeps room permissions separate', async () => {
    const { pending, mandeep } = await start();
    expect((await post(undefined)).status).toBe(401); expect((await post(pending)).status).toBe(403);
    expect((await current!.requestAs('owner', '/api/accounts/compatibility', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CodePair-Account': '1' }, body: '{"username":"anuj"}' })).status).toBe(401);
    expect((await fetch(`${current!.base}/api/session`, { headers: { Cookie: mandeep } })).status).toBe(401);
  });
  it('returns a personalized score with only whitelisted public fields and no GitHub connection required', async () => {
    const { mandeep, anuj } = await start();
    const response = await post(mandeep, { username: ' ANUJ ' }); expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('no-store');
    const result = await response.json() as CompatibilityResult;
    expect(result).toMatchObject({ score: 100, you: { username: 'mandeep' }, other: { username: 'anuj' } });
    expect(Object.keys(result.other).sort()).toEqual(['githubUrl', 'githubUsername', 'username']);
    const serialized = JSON.stringify(result); for (const secret of ['private-password-hash', 'account_id', 'token', 'credential', 'githubId']) expect(serialized).not.toContain(secret);
    const reversed = await (await post(anuj, { username: 'mandeep' })).json() as CompatibilityResult;
    expect(reversed.score).toBe(result.score); expect(reversed.you.username).toBe('anuj');
  });
  it('does not reveal pending accounts and rejects self comparison and forged inputs', async () => {
    const { mandeep } = await start();
    const pending = await post(mandeep, { username: 'pending' }); const missing = await post(mandeep, { username: 'unknown' });
    expect(pending.status).toBe(404); expect(await pending.json()).toEqual(await missing.json());
    expect((await post(mandeep, { username: 'MANDEEP' })).status).toBe(400);
    for (const body of [{ username: '../anuj' }, {}, { username: 'anuj', score: 100 }, { username: 'anuj', viewer: 'pending' }, { username: 'anuj', snapshot: {} }]) expect((await post(mandeep, body)).status).toBe(400);
    expect((await post(mandeep, { username: 'anuj' }, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await post(mandeep, { username: 'anuj' }, { 'X-CodePair-Account': '' })).status).toBe(403);
  });
  it('exposes missing evidence as unavailable rather than a zero or a fabricated score', async () => {
    const { mandeep } = await start(); user('newuser', '100', true, false);
    const response = await post(mandeep, { username: 'newuser' }); expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ score: null, status: 'unavailable', evidence: { other: null } });
  });
  it('recalculates after evidence changes and labels cached evidence provisional after an incomplete refresh', async () => {
    const { mandeep } = await start(); expect((await (await post(mandeep)).json() as CompatibilityResult).score).toBe(100);
    clock += 300_000; const updated = compatibilityEvidence('99', clock, { languages: [{ name: 'Java', bytes: 100, share: 1 }], topics: ['mobile'], commits: 0 }); updated.reviews!.human = 0;
    save('anuj', updated); expect((await (await post(mandeep)).json() as CompatibilityResult).score).toBe(0);
    clock += 300_000; const partial = compatibilityEvidence('99', clock, { complete: false, commits: null }); partial.coverage.commits = 'unavailable'; save('anuj', partial);
    expect(await (await post(mandeep)).json()).toMatchObject({ score: 0, status: 'provisional' });
  });
  it('refuses to attribute a mismatched stored GitHub identity to the target profile', async () => {
    const { mandeep } = await start(); const target = store!.compatibilityTarget('anuj')!;
    store!.database.prepare('UPDATE github_evidence SET snapshot_json = ? WHERE account_id = ?').run(JSON.stringify(compatibilityEvidence('999', clock)), target.id);
    expect(await (await post(mandeep)).json()).toMatchObject({ score: null, status: 'unavailable', evidence: { other: null } });
  });
  it('limits comparisons per account while allowing another user and permitting retries after the window', async () => {
    const { mandeep, anuj } = await start();
    for (let i = 0; i < 60; i++) expect((await post(mandeep)).status).toBe(200);
    const limited = await post(mandeep); expect(limited.status).toBe(429); expect(limited.headers.get('retry-after')).toBe('900');
    expect((await post(anuj, { username: 'mandeep' })).status).toBe(200);
    clock += 15 * 60_000; expect((await post(mandeep)).status).toBe(200);
  });
});
