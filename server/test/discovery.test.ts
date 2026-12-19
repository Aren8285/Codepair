import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountStore } from '../src/accounts/store.js';
import { DiscoveryService } from '../src/accounts/discovery.js';
import type { CollaboratorProfile, DiscoveryResult } from '../src/accounts/discoveryTypes.js';
import type { GithubEvidenceSnapshot } from '../src/accounts/githubEvidenceTypes.js';
import { compatibilityEvidence } from './helpers/compatibilityFixture.js';
import { startTestServer, type TestServer } from './helpers/testServer.js';

let current: TestServer | undefined; let store: AccountStore | undefined; let clock: number; let providerCalls: number;
afterEach(async () => { vi.restoreAllMocks(); store?.close(); store = undefined; await current?.cleanup(); current = undefined; });
function seed(username: string, id: string, options: { pending?: boolean; missing?: boolean; snapshot?: GithubEvidenceSnapshot; github?: string } = {}) {
  const github = options.github ?? username;
  const registered = store!.register({ username, password: 'test-only-unused-password', githubUsername: github, githubUrl: `https://github.com/${github}` }, 'PRIVATE-DISCOVERY-PASSWORD-HASH');
  if (!options.pending) {
    const attempt = store!.beginGithub(registered.token, 'http://localhost/api/accounts/github/callback');
    store!.verifyGithub(store!.consumeGithub(attempt.state, attempt.binding)!, { id, login: github });
    if (!options.missing) save(username, options.snapshot ?? compatibilityEvidence(id, clock));
  }
  return { cookie: `codepair.account=${registered.token}`, token: registered.token };
}
function save(username: string, value: GithubEvidenceSnapshot) {
  const target = store!.compatibilityTarget(username)!; const job = store!.githubEvidence.begin(target.id)!;
  store!.githubEvidence.complete(target.id, job, value);
}
async function start() {
  clock = Date.UTC(2026, 11, 5, 12); providerCalls = 0;
  current = await startTestServer({ accountNow: () => clock, githubFetch: (async () => { providerCalls++; throw new Error('Discovery must not call GitHub.'); }) as typeof fetch });
  store = new AccountStore(current.config.dataDir, () => clock);
  return { viewer: seed('mandeep', '42'), anuj: seed('anuj', '99', { github: 'gh-anuj' }), pending: seed('pending', '77', { pending: true }) };
}
function get(path: string, cookie?: string) { return fetch(`${current!.base}/api/accounts/collaborators${path}`, { headers: cookie ? { Cookie: cookie } : {} }); }
async function list(cookie: string, query = '') { const response = await get(query, cookie); expect(response.status).toBe(200); return await response.json() as DiscoveryResult; }

describe('collaborator discovery and public profiles', () => {
  it('requires a verified account for lists and profiles, independently of room credentials', async () => {
    const { viewer, pending } = await start();
    for (const path of ['', '/anuj']) { expect((await get(path)).status).toBe(401); expect((await get(path, pending.cookie)).status).toBe(403); }
    expect((await current!.requestAs('owner', '/api/accounts/collaborators')).status).toBe(401);
    expect((await fetch(`${current!.base}/api/session`, { headers: { Cookie: viewer.cookie } })).status).toBe(401);
    for (const page of ['/discover', '/u/anuj']) expect([200, 503]).toContain((await fetch(`${current!.base}${page}`)).status);
  });
  it('excludes the viewer and unverified users and returns only public whitelisted data', async () => {
    const { viewer } = await start(); const response = await get('', viewer.cookie); expect(response.headers.get('cache-control')).toBe('no-store');
    const result = await response.json() as DiscoveryResult;
    expect(result.total).toBe(1); expect(result.items[0]).toMatchObject({ profile: { username: 'anuj', githubUsername: 'gh-anuj' }, score: 100, status: 'ready' });
    const text = JSON.stringify(result); for (const privateValue of ['PRIVATE-DISCOVERY', viewer.token, 'account_id', 'githubId', 'password', 'credential', 'pending']) expect(text).not.toContain(privateValue);
    expect(Object.keys(result.items[0]!.profile).sort()).toEqual(['githubUrl', 'githubUsername', 'username']);
    expect(providerCalls).toBe(0);
  });
  it('searches usernames, GitHub usernames, languages and topics as case-insensitive literal text', async () => {
    const { viewer } = await start();
    for (const q of ['ANUJ', 'GH-ANUJ', 'typescr', 'TOOLS']) expect((await list(viewer.cookie, `?q=${q}`)).items.map(item => item.profile.username)).toEqual(['anuj']);
    for (const q of ['%', "' OR 1=1", '_']) expect((await list(viewer.cookie, `?q=${encodeURIComponent(q)}`)).total).toBe(0);
    expect((await list(viewer.cookie, '?language=rust&topic=WEB')).total).toBe(1);
    expect((await list(viewer.cookie, '?language=rus')).total).toBe(0); expect((await list(viewer.cookie, '?topic=absent')).total).toBe(0);
  });
  it('ranks globally before pagination, uses stable ties, and preserves genuine zero scores before missing scores', async () => {
    const { viewer } = await start();
    for (let index = 0; index < 25; index++) {
      const id = String(200 + index); const value = compatibilityEvidence(id, clock, { languages: [{ name: 'Java', bytes: 100, share: 1 }], topics: ['mobile'], commits: 10 }); value.reviews!.human = 1;
      seed(`member${String(index).padStart(2, '0')}`, id, { snapshot: value });
    }
    seed('zulu', '300'); seed('missing', '301', { missing: true });
    const zero = compatibilityEvidence('302', clock, { languages: [{ name: 'Java', bytes: 100, share: 1 }], topics: ['mobile'], commits: 0 }); zero.reviews!.human = 0; seed('zero', '302', { snapshot: zero });
    const first = await list(viewer.cookie); expect(first.total).toBe(29); expect(first.items).toHaveLength(12);
    expect(first.items.slice(0, 2).map(item => item.profile.username)).toEqual(['anuj', 'zulu']);
    const second = await list(viewer.cookie, '?page=2'); const third = await list(viewer.cookie, '?page=3');
    expect(new Set([...first.items, ...second.items, ...third.items].map(item => item.profile.username)).size).toBe(29);
    expect(third.items.slice(-2).map(item => [item.profile.username, item.score])).toEqual([['zero', 0], ['missing', null]]);
    expect((await list(viewer.cookie, '?q=member&sort=username&page=3')).items.map(item => item.profile.username)).toEqual(['member24']);
    expect((await list(viewer.cookie, '?q=member&sort=username&page=999')).items).toEqual([]);
  });
  it('labels stale and previously saved results provisional without exposing provider failures', async () => {
    const { viewer } = await start(); clock += 24 * 60 * 60_000;
    let value = await list(viewer.cookie); expect(value.items[0]).toMatchObject({ score: 100, status: 'provisional', stale: true });
    save('anuj', compatibilityEvidence('99', clock)); save('mandeep', compatibilityEvidence('42', clock)); clock += 300_000;
    const partial = compatibilityEvidence('99', clock, { complete: false, commits: null, issues: [{ section: 'commits', code: 'TEST', message: 'PRIVATE-PROVIDER-DIAGNOSTIC' }] }); partial.coverage.commits = 'unavailable'; save('anuj', partial);
    value = await list(viewer.cookie); expect(value.items[0]).toMatchObject({ score: 100, status: 'provisional', complete: true });
    const profile = await (await get('/anuj', viewer.cookie)).json() as CollaboratorProfile;
    expect(profile.evidence?.previousSnapshot).toBe(true); expect(JSON.stringify(profile)).not.toContain('PRIVATE-PROVIDER-DIAGNOSTIC');
  });
  it('shows incomplete and absent evidence honestly while still allowing profile browsing', async () => {
    const { viewer } = await start(); seed('missing', '101', { missing: true });
    const partial = compatibilityEvidence('102', clock, { complete: false, commits: null }); partial.coverage.commits = 'unavailable'; seed('partial', '102', { snapshot: partial });
    const result = await list(viewer.cookie); expect(result.items.find(card => card.profile.username === 'partial')).toMatchObject({ score: null, status: 'unavailable', commits: null, complete: false });
    const profile = await (await get('/missing', viewer.cookie)).json() as CollaboratorProfile;
    expect(profile).toMatchObject({ evidence: null, compatibility: { score: null }, repositories: { items: [], total: 0 } });
  });
  it('supports viewers without evidence and own-profile previews without creating a self-compatibility score', async () => {
    const { anuj } = await start(); const newer = seed('newuser', '101', { missing: true });
    const result = await list(newer.cookie); expect(result.viewerEvidenceReady).toBe(false); expect(result.items.every(item => item.score === null)).toBe(true);
    const self = await (await get('/ANUJ', anuj.cookie)).json() as CollaboratorProfile; expect(self).toMatchObject({ self: true, compatibility: null, profile: { username: 'anuj' } });
  });
  it('keeps pending profile lookups indistinguishable from unknown profiles', async () => {
    const { viewer } = await start(); const pending = await get('/pending', viewer.cookie); const missing = await get('/unknown', viewer.cookie);
    expect(pending.status).toBe(404); expect(missing.status).toBe(404); expect(await pending.json()).toEqual(await missing.json());
  });
  it('paginates and filters the entire public repository collection, preserving fork and archive metadata', async () => {
    const { viewer } = await start(); const value = compatibilityEvidence('99', clock + 300_000);
    value.repositories = Array.from({ length: 25 }, (_, index) => ({ ...value.repositories[0]!, id: `r${index}`, name: `project-${index}`, fullName: `gh-anuj/project-${index}`, fork: index === 0, archived: index === 24 })); value.repositoryTotal = 25;
    clock += 300_000; save('anuj', value);
    const first = await (await get('/anuj', viewer.cookie)).json() as CollaboratorProfile;
    expect(first.repositories).toMatchObject({ total: 25, pages: 3 }); expect(first.repositories.items).toHaveLength(12); expect(first.repositories.items[0]?.fork).toBe(true);
    const last = await (await get('/anuj?page=3', viewer.cookie)).json() as CollaboratorProfile; expect(last.repositories.items).toHaveLength(1); expect(last.repositories.items[0]?.archived).toBe(true);
    const filtered = await (await get('/anuj?q=project-24', viewer.cookie)).json() as CollaboratorProfile; expect(filtered.repositories.total).toBe(1); expect(filtered.repositories.items[0]?.name).toBe('project-24');
    expect(first.compatibility?.score).toBe(100); expect(first.evidence?.publicRepositories).toBe(25);
  });
  it('does not publish or filter on a snapshot belonging to another GitHub identity', async () => {
    const { viewer } = await start(); const target = store!.compatibilityTarget('anuj')!;
    store!.database.prepare('UPDATE github_evidence SET snapshot_json = ? WHERE account_id = ?').run(JSON.stringify(compatibilityEvidence('wrong', clock, { topics: ['SECRET-WRONG-IDENTITY'] })), target.id);
    expect((await list(viewer.cookie, '?q=SECRET-WRONG-IDENTITY')).total).toBe(0);
    expect(await (await get('/anuj', viewer.cookie)).json()).toMatchObject({ evidence: null, compatibility: { score: null }, repositories: { items: [] } });
  });
  it('validates filters, duplicate query fields, pagination and unsupported mutations', async () => {
    const { viewer } = await start();
    for (const query of ['?page=0', '?page=-1', '?page=1.2', '?page=100000', '?page=1&page=2', '?sort=secret', '?q[]=anuj', `?q=${'a'.repeat(81)}`, '?q=%00', '?extra=1']) expect((await get(query, viewer.cookie)).status, query).toBe(400);
    expect((await get('/anuj?sort=username', viewer.cookie)).status).toBe(400);
    expect((await fetch(`${current!.base}/api/accounts/collaborators/anuj/refresh`, { method: 'POST', headers: { Cookie: viewer.cookie, 'Content-Type': 'application/json', 'X-CodePair-Account': '1' }, body: '{}' })).status).toBe(404);
  });
  it('limits discovery reads per account and allows retry after the window', async () => {
    const { viewer, anuj } = await start();
    for (let index = 0; index < 60; index++) { expect((await get('', viewer.cookie)).status).toBe(200); expect((await get('/anuj', viewer.cookie)).status).toBe(200); }
    const limited = await get('', viewer.cookie); expect(limited.status).toBe(429); expect(limited.headers.get('retry-after')).toBe('900'); expect((await get('', anuj.cookie)).status).toBe(200);
    clock += 15 * 60_000; expect((await get('', viewer.cookie)).status).toBe(200);
  });
  it('never decrypts OAuth credentials during discovery or profile viewing', async () => {
    const { viewer } = await start(); const owner = store!.verifiedIdentity(viewer.token);
    vi.spyOn(store!.githubCredentials, 'get').mockImplementation(() => { throw new Error('Credential access is forbidden.'); });
    const service = new DiscoveryService(store!, () => clock);
    expect(service.search(owner, { q: '', language: '', topic: '', sort: 'compatibility', page: 1 }).total).toBe(1);
    expect(service.profile(owner, 'anuj', '', 1).compatibility?.score).toBe(100); expect(providerCalls).toBe(0);
  });
  it('isolates damaged snapshots and falls back to valid partial data without breaking discovery', async () => {
    const { viewer } = await start(); const target = store!.compatibilityTarget('anuj')!;
    store!.database.prepare('UPDATE github_evidence SET snapshot_json = ? WHERE account_id = ?').run('{"version":1,"githubId":"99"}', target.id);
    expect((await list(viewer.cookie)).items[0]).toMatchObject({ score: null, status: 'unavailable' });
    expect(await (await get('/anuj', viewer.cookie)).json()).toMatchObject({ evidence: null, repositories: { items: [] } });
    const partial = compatibilityEvidence('99', clock, { complete: false, commits: null }); partial.coverage.commits = 'unavailable';
    store!.database.prepare('UPDATE github_evidence SET partial_json = ? WHERE account_id = ?').run(JSON.stringify(partial), target.id);
    expect((await list(viewer.cookie, '?language=rust')).total).toBe(1);
    expect(await (await get('/anuj', viewer.cookie)).json()).toMatchObject({ evidence: { complete: false, commits: null }, compatibility: { score: null } });
  });
});
