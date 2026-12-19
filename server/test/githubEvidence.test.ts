import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountStore } from '../src/accounts/store.js';
import { GithubEvidenceCollector, sixMonthWindow } from '../src/accounts/githubEvidenceCollector.js';
import { GithubEvidenceService } from '../src/accounts/githubEvidenceService.js';
import { EVIDENCE_REFRESH_COOLDOWN, EVIDENCE_FRESHNESS_MS, EVIDENCE_JOB_LEASE_MS } from '../src/accounts/githubEvidenceStore.js';
import { GITHUB_KEY_FILE } from '../src/accounts/githubCredentials.js';
import { GithubOAuthClient } from '../src/accounts/githubOAuth.js';
import type { VerifiedGithubAccount } from '../src/accounts/githubEvidenceTypes.js';
import { startTestServer, type TestServer } from './helpers/testServer.js';

const NOW = Date.UTC(2026, 11, 5, 12);
const TOKEN = 'test-only-public-github-token';
const PASSWORD = 'Proof123!';
const page = (next: string | null = null) => ({ hasNextPage: Boolean(next), endCursor: next });
const lang = (name: string, size: number) => ({ node: { name }, size });
const topic = (name: string) => ({ topic: { name } });
const connection = (nodes: unknown[], next: string | null = null) => ({ nodes, pageInfo: page(next) });
function fixture() {
  const state = { id: 42, login: 'octocat', mode: 'normal', commits: 17 };
  const calls: Array<{ url: string; body?: Record<string, any>; init?: RequestInit }> = [];
  const review = (id: string, author: unknown, submittedAt = '2026-09-01T12:00:00Z', status = 'APPROVED') => ({ id, author, submittedAt, state: status });
  const human = (id: number) => ({ __typename: 'User', databaseId: id });
  const repo = (id: string, name: string, languages: unknown[], fork = false, archived = false) => ({ id, name, description: `${name} project`,
    owner: { login: state.login, databaseId: state.id }, isPrivate: false, isFork: fork, isArchived: archived, pushedAt: '2026-11-01T00:00:00Z',
    languages: { edges: languages, pageInfo: page() }, repositoryTopics: connection([topic('backend')]) });
  const fetcher = (async (url, init) => {
    const body = String(url) === 'https://api.github.com/graphql' && init?.body ? JSON.parse(String(init.body)) as Record<string, any> : undefined;
    calls.push({ url: String(url), body, init });
    if (String(url) === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: TOKEN, token_type: 'bearer', scope: state.mode === 'scope' ? 'repo' : '' });
    if (String(url) === 'https://api.github.com/user') {
      if (state.mode === 'revoked') return Response.json({}, { status: 401 });
      return Response.json({ id: state.id, login: state.login, type: 'User' });
    }
    if (String(url) !== 'https://api.github.com/graphql') throw new Error('Unexpected outbound endpoint.');
    const query = String(body?.query); const variables = body?.variables ?? {};
    if (state.mode === 'rate') return Response.json({ errors: [{ type: 'RATE_LIMITED' }] }, { headers: { 'x-ratelimit-reset': String((NOW + 600_000) / 1000) } });
    if (query.includes('query EvidenceCommits')) {
      if (state.mode === 'partial') return Response.json({ data: { user: null }, errors: [{ message: `private diagnostic ${TOKEN}` }] });
      return Response.json({ data: { user: { databaseId: state.id, contributionsCollection: { totalCommitContributions: state.mode === 'empty' ? 0 : state.commits } } } });
    }
    if (query.includes('query EvidenceRepositories')) {
      if (state.mode === 'empty') return Response.json({ data: { user: { databaseId: state.id, repositories: { totalCount: 0, ...connection([]) } } } });
      const alpha = repo('r1', 'alpha', [lang('TypeScript', 300)]);
      alpha.languages.pageInfo = page('language-2');
      alpha.repositoryTopics.pageInfo = page('topic-2');
      const fork = repo('r2', 'forked', [lang('Copied', 1_000_000)], true);
      const gamma = repo('r3', 'gamma', [lang('Java', 200)], false, true);
      if (state.mode === 'private') { alpha.isPrivate = true; alpha.description = 'PRIVATE-DESCRIPTION'; }
      const nodes = variables.after ? [gamma] : [alpha, fork];
      return Response.json({ data: { user: { databaseId: state.id, repositories: { totalCount: 3,
        ...connection(nodes, state.mode === 'cursor' ? 'repositories-2' : variables.after ? null : 'repositories-2') } } } });
    }
    if (query.includes('query EvidencePullRequests')) {
      if (state.mode === 'empty') return Response.json({ data: { user: { databaseId: state.id, pullRequests: connection([]) } } });
      const reviews = [review('review-1', human(2)), review('bot-1', { __typename: 'Bot' }, undefined, 'COMMENTED'),
        review('self', human(state.id)), review('pending', human(2), '', 'PENDING'),
        review('old', human(3), '2025-01-01T00:00:00Z'), review('future', human(3), '2027-01-01T00:00:00Z')];
      const pr1 = { id: 'pr1', createdAt: '2010-01-01T00:00:00Z', author: human(state.id), repository: { isPrivate: false }, reviews: connection(reviews, 'reviews-2') };
      const pr2 = { id: 'pr2', author: human(state.id), repository: { isPrivate: false }, reviews: connection([review('unknown', null, undefined, 'DISMISSED')]) };
      const privatePr = { id: 'private-pr', author: human(state.id), repository: { isPrivate: true }, reviews: connection([review('private-review', human(88))]) };
      return Response.json({ data: { user: { databaseId: state.id, pullRequests: connection(variables.after ? [pr2, privatePr] : [pr1], variables.after ? null : 'pulls-2') } } });
    }
    if (query.includes('query EvidenceConnection')) {
      const field = query.includes('languages(') ? 'languages' : query.includes('repositoryTopics(') ? 'repositoryTopics' : 'reviews';
      const data = field === 'languages' ? { edges: [lang('Rust', 100)], pageInfo: page() } : field === 'repositoryTopics' ? connection([topic('api')])
        : connection([review('review-2', human(2), undefined, 'CHANGES_REQUESTED'), review('review-1', human(2))]);
      return Response.json({ data: { node: { id: variables.id, [field]: data } } });
    }
    throw new Error('Unexpected GraphQL operation.');
  }) as typeof fetch;
  return { state, calls, fetch: fetcher };
}

const directories: string[] = [];
const stores: AccountStore[] = [];
const services: GithubEvidenceService[] = [];
let current: TestServer | undefined;
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  for (const store of stores.splice(0)) if (store.database.open) store.close();
  await current?.cleanup(); current = undefined;
  for (const directory of directories.splice(0)) {
    const relative = path.relative(os.tmpdir(), path.resolve(directory));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !path.basename(directory).startsWith('codepair-evidence-')) throw new Error('Unexpected fixture path.');
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});
function dataDir() { const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codepair-evidence-')); directories.push(directory); return directory; }
function verified(store: AccountStore, username = 'mandeep', id = '42', login = 'octocat') {
  const registered = store.register({ username, password: PASSWORD, githubUsername: login, githubUrl: `https://github.com/${login}` }, 'test-hash');
  const attempt = store.beginGithub(registered.token, 'http://127.0.0.1:7420/api/accounts/github/callback');
  store.verifyGithub(store.consumeGithub(attempt.state, attempt.binding)!, { id, login }, { accessToken: TOKEN, scope: '', expiresAt: null });
  return { owner: store.verifiedIdentity(registered.token), token: registered.token };
}
async function settled(service: GithubEvidenceService, owner: VerifiedGithubAccount) {
  for (let index = 0; index < 200; index++) {
    const value = service.view(owner); if (value.status !== 'refreshing') return value;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('The test refresh did not finish.');
}

describe('public GitHub evidence collector', () => {
  it('follows all repository, language, topic, pull-request and review pages, using received review dates', async () => {
    const github = fixture();
    const result = await new GithubEvidenceCollector(github.fetch, { now: () => NOW }).collect('42', TOKEN, new AbortController().signal);
    expect(result.complete).toBe(true);
    expect(result.commits).toBe(17);
    expect(result.repositories.map(repo => repo.name)).toEqual(['alpha', 'forked', 'gamma']);
    expect(result.repositories[2]?.archived).toBe(true);
    expect(result.languages).toEqual([
      { name: 'TypeScript', bytes: 300, share: 0.5 }, { name: 'Java', bytes: 200, share: 1 / 3 }, { name: 'Rust', bytes: 100, share: 1 / 6 },
    ]);
    expect(result.topics).toEqual(['api', 'backend']);
    expect(result.reviews).toEqual({ total: 4, human: 2, automated: 1, unknownAuthor: 1, uniqueHumanReviewers: 1, reviewedPullRequests: 2,
      states: { approved: 1, changesRequested: 1, commented: 1, dismissed: 1 } });
    expect(result.from).toBe('2026-06-05T12:00:00.000Z');
    expect(github.calls.every(call => call.init?.redirect === 'error')).toBe(true);
    const commits = github.calls.find(call => call.body?.query.includes('query EvidenceCommits'))!;
    expect(commits.body?.variables).toMatchObject({ from: result.from, to: result.to });
  });
  it('uses calendar months and clamps month ends, including leap years', () => {
    expect(sixMonthWindow(Date.UTC(2024, 7, 31, 9)).from).toBe('2024-02-29T09:00:00.000Z');
    expect(sixMonthWindow(Date.UTC(2025, 7, 31, 9)).from).toBe('2025-02-28T09:00:00.000Z');
  });
  it('records genuine zero activity only after complete successful responses', async () => {
    const github = fixture(); github.state.mode = 'empty';
    const result = await new GithubEvidenceCollector(github.fetch, { now: () => NOW }).collect('42', TOKEN, new AbortController().signal);
    expect(result.complete).toBe(true); expect(result.commits).toBe(0); expect(result.reviews?.total).toBe(0); expect(result.repositoryTotal).toBe(0);
  });
  it('keeps GraphQL failures unavailable and never turns missing commit data into zero', async () => {
    const github = fixture(); github.state.mode = 'partial';
    const result = await new GithubEvidenceCollector(github.fetch, { now: () => NOW }).collect('42', TOKEN, new AbortController().signal);
    expect(result.complete).toBe(false); expect(result.commits).toBeNull(); expect(result.coverage.commits).toBe('unavailable');
    expect(result.reviews?.total).toBe(4); expect(JSON.stringify(result)).not.toContain(TOKEN);
  });
  it('stops stalled cursors and excludes unexpected private records', async () => {
    for (const mode of ['cursor', 'private']) {
      const github = fixture(); github.state.mode = mode;
      const result = await new GithubEvidenceCollector(github.fetch, { now: () => NOW }).collect('42', TOKEN, new AbortController().signal);
      expect(result.complete).toBe(false); expect(result.coverage.repositories).toBe('partial');
      expect(JSON.stringify(result)).not.toContain('PRIVATE-DESCRIPTION'); expect(github.calls.length).toBeLessThan(20);
    }
  });
  it('recognises GraphQL rate limits returned with HTTP 200 and avoids more provider calls', async () => {
    const github = fixture(); github.state.mode = 'rate';
    const result = await new GithubEvidenceCollector(github.fetch, { now: () => NOW }).collect('42', TOKEN, new AbortController().signal);
    expect(result.complete).toBe(false); expect(result.commits).toBeNull(); expect(result.reviews).toBeNull();
    expect(result.issues.some(issue => issue.code === 'GITHUB_RATE_LIMITED' && issue.retryAt === NOW + 600_000)).toBe(true);
    expect(github.calls).toHaveLength(2);
  });
  it('bounds scans and rejects revoked connections and mismatched identities', async () => {
    const limited = fixture();
    const result = await new GithubEvidenceCollector(limited.fetch, { now: () => NOW, requestLimit: 2 }).collect('42', TOKEN, new AbortController().signal);
    expect(result.complete).toBe(false); expect(limited.calls).toHaveLength(2);
    expect(result.issues.some(issue => issue.code === 'GITHUB_SCAN_LIMIT')).toBe(true);
    const revoked = fixture(); revoked.state.mode = 'revoked';
    await expect(new GithubEvidenceCollector(revoked.fetch).collect('42', TOKEN, new AbortController().signal)).rejects.toMatchObject({ code: 'GITHUB_CONNECTION_REQUIRED' });
    await expect(new GithubEvidenceCollector(fixture().fetch).collect('99', TOKEN, new AbortController().signal)).rejects.toMatchObject({ code: 'GITHUB_IDENTITY_CHANGED' });
  });
  it('rejects broader OAuth grants both at connection time and during refresh', async () => {
    const github = fixture(); github.state.mode = 'scope';
    const oauth = new GithubOAuthClient({ clientId: 'test', clientSecret: 'test-secret', callbackUrl: 'http://localhost/api/accounts/github/callback' }, github.fetch);
    await expect(oauth.authenticate('code', 'verifier')).rejects.toMatchObject({ code: 'GITHUB_PUBLIC_SCOPE_REQUIRED' });
    const broad = (async () => Response.json({ id: 42, login: 'octocat', type: 'User' }, { headers: { 'x-oauth-scopes': 'read:user,repo' } })) as typeof fetch;
    await expect(new GithubEvidenceCollector(broad).collect('42', TOKEN, new AbortController().signal)).rejects.toMatchObject({ code: 'GITHUB_PUBLIC_SCOPE_REQUIRED' });
  });
});

describe('encrypted connections and persisted snapshots', () => {
  it('migrates Stage 2 accounts without losing verified ownership or existing sessions', () => {
    const directory = dataDir(); const original = new AccountStore(directory, () => NOW); stores.push(original);
    const { token } = verified(original);
    original.database.exec(`DROP TABLE github_browser_attempts; ALTER TABLE accounts DROP COLUMN github_only;
      DROP TABLE account_invitations; ALTER TABLE accounts DROP COLUMN github_link_locked;
      DROP TABLE github_credentials; DROP TABLE github_evidence;
      ALTER TABLE github_verification_attempts DROP COLUMN purpose; PRAGMA user_version = 2;`);
    original.close();
    const migrated = new AccountStore(directory, () => NOW); stores.push(migrated);
    expect(migrated.account(token)?.verification).toBe('verified');
    const owner = migrated.verifiedIdentity(token);
    expect(migrated.githubCredentials.get(owner.accountId, owner.githubId)).toBeNull();
    expect(migrated.githubEvidence.view(owner.accountId, false).status).toBe('connect_required');
    const attempt = migrated.beginGithub(token, 'http://127.0.0.1:7420/api/accounts/github/callback', 'activity');
    migrated.verifyGithub(migrated.consumeGithub(attempt.state, attempt.binding)!, { id: '42', login: 'renamed' }, { accessToken: TOKEN, scope: '', expiresAt: null });
    expect(migrated.account(token)?.githubUsername).toBe('renamed');
    expect(migrated.githubCredentials.get(owner.accountId, owner.githubId)?.accessToken).toBe(TOKEN);
    const wrong = migrated.beginGithub(token, 'http://127.0.0.1:7420/api/accounts/github/callback', 'activity');
    expect(() => migrated.verifyGithub(migrated.consumeGithub(wrong.state, wrong.binding)!, { id: '99', login: 'another' })).toThrow();
    expect(migrated.account(token)?.githubUsername).toBe('renamed');
  });
  it('recovers abandoned leases without letting an older job overwrite the replacement', async () => {
    let clock = NOW; const store = new AccountStore(dataDir(), () => clock); stores.push(store); const { owner } = verified(store);
    const first = store.githubEvidence.begin(owner.accountId)!;
    clock += EVIDENCE_JOB_LEASE_MS;
    expect(store.githubEvidence.view(owner.accountId, true)).toMatchObject({ status: 'error', nextRefreshAt: 0, lastError: { code: 'GITHUB_REFRESH_INTERRUPTED' } });
    const next = store.githubEvidence.begin(owner.accountId)!;
    expect(next).not.toBe(first);
    const snapshot = await new GithubEvidenceCollector(fixture().fetch, { now: () => clock }).collect(owner.githubId, TOKEN, new AbortController().signal);
    store.githubEvidence.complete(owner.accountId, first, snapshot);
    expect(store.githubEvidence.view(owner.accountId, true)).toMatchObject({ status: 'refreshing', snapshot: null });
    store.githubEvidence.complete(owner.accountId, next, snapshot);
    expect(store.githubEvidence.view(owner.accountId, true).status).toBe('ready');
  });
  it('encrypts credentials, binds them to their owner, and restores them with the private key after restart', () => {
    const directory = dataDir(); let clock = NOW;
    const store = new AccountStore(directory, () => clock); stores.push(store);
    const { owner } = verified(store);
    const row = store.database.prepare('SELECT ciphertext FROM github_credentials').get() as { ciphertext: string };
    expect(row.ciphertext).not.toContain(TOKEN); expect(fs.readFileSync(path.join(directory, GITHUB_KEY_FILE)).length).toBe(32);
    expect(store.githubCredentials.get(owner.accountId, owner.githubId)?.accessToken).toBe(TOKEN);
    store.close(); const reopened = new AccountStore(directory, () => clock); stores.push(reopened);
    expect(reopened.githubCredentials.get(owner.accountId, owner.githubId)?.accessToken).toBe(TOKEN);
    expect(reopened.githubCredentials.get(owner.accountId, 'wrong-id')).toBeNull();
    reopened.githubCredentials.put(owner.accountId, owner.githubId, { accessToken: TOKEN, scope: '', expiresAt: clock + 1000 });
    clock += 1000; expect(reopened.githubCredentials.get(owner.accountId, owner.githubId)).toBeNull();
  });
  it('keeps complete snapshots across incomplete and revoked-token refreshes, with correct freshness and cooldown', async () => {
    let clock = NOW; const github = fixture(); const directory = dataDir();
    const store = new AccountStore(directory, () => clock); stores.push(store); const { owner } = verified(store);
    const service = new GithubEvidenceService(store, github.fetch, () => clock); services.push(service);
    expect(service.refresh(owner).status).toBe('refreshing'); expect(service.refresh(owner).status).toBe('refreshing');
    const first = await settled(service, owner); expect(first.snapshot?.complete).toBe(true); expect(first.snapshot?.commits).toBe(17);
    expect(github.calls.filter(call => call.url.endsWith('/user'))).toHaveLength(1);
    expect(() => service.refresh(owner)).toThrow(); expect(first.nextRefreshAt).toBe(clock + EVIDENCE_REFRESH_COOLDOWN);
    clock += EVIDENCE_FRESHNESS_MS; expect(service.view(owner).stale).toBe(true);
    github.state.mode = 'partial'; service.refresh(owner); const partial = await settled(service, owner);
    expect(partial.status).toBe('partial'); expect(partial.showingPrevious).toBe(true); expect(partial.snapshot?.commits).toBe(17);
    expect(partial.latestIssues.some(issue => issue.section === 'commits')).toBe(true);
    clock += EVIDENCE_REFRESH_COOLDOWN; github.state.mode = 'revoked'; service.refresh(owner);
    const expired = await settled(service, owner); expect(expired.connected).toBe(false); expect(expired.snapshot?.commits).toBe(17);
    expect(JSON.stringify(expired)).not.toContain(TOKEN);
    await service.close(); store.close(); const reopened = new AccountStore(directory, () => clock); stores.push(reopened);
    expect(reopened.githubEvidence.view(owner.accountId, false).snapshot?.commits).toBe(17);
  });
  it('does not invalidate a newer credential when an older refresh fails, and releases interrupted jobs on shutdown', async () => {
    const store = new AccountStore(dataDir(), () => NOW); stores.push(store); const { owner } = verified(store);
    const old = store.githubCredentials.get(owner.accountId, owner.githubId)!;
    store.githubCredentials.put(owner.accountId, owner.githubId, { accessToken: 'new-public-token', scope: '', expiresAt: null });
    store.githubCredentials.remove(owner.accountId, old.version);
    expect(store.githubCredentials.get(owner.accountId, owner.githubId)?.accessToken).toBe('new-public-token');
    const slow = ((_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    })) as typeof fetch;
    const service = new GithubEvidenceService(store, slow, () => NOW); services.push(service);
    service.refresh(owner); await service.close();
    const stopped = service.view(owner); expect(stopped.status).not.toBe('refreshing'); expect(stopped.nextRefreshAt).toBe(0);
    expect(stopped.lastError?.code).toBe('GITHUB_REFRESH_INTERRUPTED');
  });
});

describe('private evidence HTTP API', () => {
  it('requires verification, uses a background refresh, protects cached evidence and enforces refresh limits', async () => {
    const github = fixture(); current = await startTestServer({ githubFetch: github.fetch, accountNow: () => NOW, env: {
      CODE_PAIR_GITHUB_CLIENT_ID: 'test-client', CODE_PAIR_GITHUB_CLIENT_SECRET: 'test-secret',
      CODE_PAIR_GITHUB_CALLBACK_URL: 'http://127.0.0.1:7420/api/accounts/github/callback',
    } });
    current.config.githubOAuth!.callbackUrl = `${current.base}/api/accounts/github/callback`;
    const post = (route: string, body: unknown, cookie?: string, extra: Record<string, string> = {}) => fetch(`${current!.base}/api/accounts${route}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CodePair-Account': '1', ...(cookie ? { Cookie: cookie } : {}), ...extra }, body: JSON.stringify(body) });
    const registered = await post('/register', { username: 'mandeep', password: PASSWORD, githubUrl: 'https://github.com/octocat' });
    expect(registered.status).toBe(201); const session = registered.headers.getSetCookie()[0]!.split(';')[0]!;
    const get = (cookie?: string) => fetch(`${current!.base}/api/accounts/github/evidence`, { headers: cookie ? { Cookie: cookie } : {} });
    expect((await get()).status).toBe(401); expect((await get(session)).status).toBe(403);
    const begin = await post('/github/start', {}, session); const auth = new URL((await begin.json() as { authorizationUrl: string }).authorizationUrl);
    const binding = begin.headers.getSetCookie()[0]!.split(';')[0]!;
    const verified = await fetch(`${current.base}/api/accounts/github/callback?state=${auth.searchParams.get('state')}&code=valid`, { redirect: 'manual', headers: { Cookie: binding } });
    expect(verified.headers.get('location')).toBe('/account#github=verified');
    expect((await post('/github/evidence/refresh', {}, session, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await post('/github/evidence/refresh', { commits: 999 }, session)).status).toBe(400);
    expect((await post('/github/evidence/refresh', {}, session)).status).toBe(202);
    let body: any;
    for (let index = 0; index < 200; index++) { body = await (await get(session)).json(); if (body.status !== 'refreshing') break; await new Promise(resolve => setTimeout(resolve, 5)); }
    expect(body.status).toBe('ready'); expect(body.snapshot.commits).toBe(17); expect(JSON.stringify(body)).not.toContain(TOKEN);
    const limited = await post('/github/evidence/refresh', {}, session); expect(limited.status).toBe(429); expect(limited.headers.get('retry-after')).toBe('300');
    expect((await current.requestAs('owner', '/api/accounts/github/evidence')).status).toBe(401);
    const second = await post('/register', { username: 'anuj123', password: PASSWORD, githubUrl: 'https://github.com/anuj' });
    const secondSession = second.headers.getSetCookie().find(value => value.startsWith('codepair.account='))!.split(';')[0]!;
    github.state.id = 99; github.state.login = 'anuj';
    const secondBegin = await post('/github/start', {}, secondSession);
    const secondAuth = new URL((await secondBegin.json() as { authorizationUrl: string }).authorizationUrl);
    const secondBinding = secondBegin.headers.getSetCookie()[0]!.split(';')[0]!;
    await fetch(`${current.base}/api/accounts/github/callback?state=${secondAuth.searchParams.get('state')}&code=valid`, { redirect: 'manual', headers: { Cookie: secondBinding } });
    expect(await (await get(secondSession)).json()).toMatchObject({ status: 'empty', snapshot: null });
    expect(await (await get(session)).json()).toMatchObject({ snapshot: { githubId: '42', commits: 17 } });
  });
});
