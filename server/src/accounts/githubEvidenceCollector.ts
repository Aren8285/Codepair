import { AppError } from '../errors.js';
import { parseGithubLink } from './validation.js';
import type { EvidenceIssue, GithubEvidenceSnapshot, GithubRepositoryEvidence, ReceivedReviews } from './githubEvidenceTypes.js';

type ObjectValue = Record<string, unknown>;
export class GithubEvidenceError extends AppError {
  constructor(code: string, message: string, readonly retryAt?: number) { super(502, code, message); }
}
function object(value: unknown): ObjectValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new GithubEvidenceError('GITHUB_DATA_INVALID', 'GitHub returned incomplete or unexpected data.');
  return value as ObjectValue;
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new GithubEvidenceError('GITHUB_DATA_INVALID', 'GitHub returned incomplete or unexpected data.');
  return value;
}
function text(value: unknown, limit = 256): string {
  if (typeof value !== 'string' || !value || value.length > limit) throw new GithubEvidenceError('GITHUB_DATA_INVALID', 'GitHub returned incomplete or unexpected data.');
  return value;
}
function count(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new GithubEvidenceError('GITHUB_DATA_INVALID', 'GitHub returned an invalid activity count.');
  return Number(value);
}
export function sixMonthWindow(now: number): { from: string; to: string } {
  const start = new Date(now); const day = start.getUTCDate();
  start.setUTCDate(1); start.setUTCMonth(start.getUTCMonth() - 6);
  const last = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
  start.setUTCDate(Math.min(day, last));
  return { from: start.toISOString(), to: new Date(now).toISOString() };
}
const PAGE = 'pageInfo { hasNextPage endCursor }';
const LANGUAGES = `languages(first:100,orderBy:{field:SIZE,direction:DESC}) { edges { size node { name } } ${PAGE} }`;
const TOPICS = `repositoryTopics(first:100) { nodes { topic { name } } ${PAGE} }`;
const REVIEWS = `reviews(first:100) { nodes { id state submittedAt author { __typename ... on User { databaseId } } } ${PAGE} }`;
const COMMITS_QUERY = `query EvidenceCommits($login:String!,$from:DateTime!,$to:DateTime!) {
  user(login:$login) { databaseId contributionsCollection(from:$from,to:$to) { totalCommitContributions } } }`;
const REPOSITORIES_QUERY = `query EvidenceRepositories($login:String!,$after:String) {
  user(login:$login) { databaseId repositories(first:25,after:$after,privacy:PUBLIC,ownerAffiliations:[OWNER],orderBy:{field:NAME,direction:ASC}) {
    totalCount nodes { id name description isPrivate isFork isArchived pushedAt owner { login ... on User { databaseId } }
      ${LANGUAGES} ${TOPICS} } ${PAGE} } } }`;
const PULLS_QUERY = `query EvidencePullRequests($login:String!,$after:String) {
  user(login:$login) { databaseId pullRequests(first:20,after:$after,orderBy:{field:CREATED_AT,direction:DESC}) {
    nodes { id author { __typename ... on User { databaseId } } repository { isPrivate } ${REVIEWS} } ${PAGE} } } }`;

/** Collects only public evidence. Review submission dates, not PR creation
 * dates, define the six-month window, so old PRs with recent reviews are covered.
 */
export class GithubEvidenceCollector {
  private requests = 0;
  private blocked: GithubEvidenceError | undefined;
  private readonly deadline: number;
  private readonly issues: EvidenceIssue[] = [];
  constructor(private readonly fetcher: typeof fetch = fetch,
    private readonly options: { now?: () => number; requestLimit?: number; timeLimitMs?: number; requestTimeoutMs?: number } = {}) {
    this.deadline = Date.now() + (options.timeLimitMs ?? 120_000);
  }
  private now(): number { return (this.options.now ?? Date.now)(); }

  private async json(url: string, token: string, signal: AbortSignal, body?: unknown): Promise<ObjectValue> {
    if (signal.aborted) throw new GithubEvidenceError('GITHUB_REFRESH_INTERRUPTED', 'The refresh was interrupted. Please try again.');
    if (this.blocked) throw this.blocked;
    if (Date.now() >= this.deadline || this.requests >= (this.options.requestLimit ?? 400)) {
      throw new GithubEvidenceError('GITHUB_SCAN_LIMIT', 'This refresh reached its scan limit. The collected evidence is incomplete.');
    }
    this.requests++;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, Math.min(this.options.requestTimeoutMs ?? 10_000, Math.max(1, this.deadline - Date.now())));
    try {
      const response = await this.fetcher(url, { method: body ? 'POST' : 'GET', redirect: 'error', signal: controller.signal,
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'User-Agent': 'CodePair',
          'X-GitHub-Api-Version': '2026-03-10', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      if (response.status === 401) throw new GithubEvidenceError('GITHUB_CONNECTION_REQUIRED', 'Your GitHub connection expired or was revoked. Reconnect to refresh activity.');
      const scopes = response.headers.get('x-oauth-scopes');
      if (scopes?.trim()) throw new GithubEvidenceError('GITHUB_PUBLIC_SCOPE_REQUIRED', 'Reconnect GitHub using public-only permissions.');
      if (response.status === 429 || (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')))) {
        throw this.rateLimit(response);
      }
      if (!response.ok) throw new GithubEvidenceError('GITHUB_UNAVAILABLE', 'GitHub could not complete this part of the refresh. Please try again later.');
      const payload = object(await response.json());
      if (Array.isArray(payload.errors) && payload.errors.length) {
        if (payload.errors.some(error => object(error).type === 'RATE_LIMITED' || object(object(error).extensions ?? {}).code === 'RATE_LIMITED')) throw this.rateLimit(response);
        throw new GithubEvidenceError('GITHUB_PARTIAL_RESPONSE', 'GitHub returned errors for this part of the refresh. It is marked incomplete.');
      }
      return payload;
    } catch (error) {
      if (signal.aborted) throw new GithubEvidenceError('GITHUB_REFRESH_INTERRUPTED', 'The refresh was interrupted. Please try again.');
      if (error instanceof GithubEvidenceError) throw error;
      throw new GithubEvidenceError('GITHUB_UNAVAILABLE', 'GitHub did not return usable data for this part of the refresh.');
    } finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
  }
  private rateLimit(response: Response): GithubEvidenceError {
    const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
    const retry = Number(response.headers.get('retry-after')) * 1000 + this.now();
    const retryAt = Math.min(this.now() + 24 * 60 * 60 * 1000, Math.max(this.now() + 60_000, reset || 0, retry || 0));
    this.blocked = new GithubEvidenceError('GITHUB_RATE_LIMITED', 'GitHub has reached its rate limit. Wait until the indicated retry time.', retryAt);
    return this.blocked;
  }
  private async query(query: string, variables: ObjectValue, token: string, signal: AbortSignal): Promise<ObjectValue> {
    return object((await this.json('https://api.github.com/graphql', token, signal, { query, variables })).data);
  }
  private user(data: ObjectValue, id: string): ObjectValue {
    const user = object(data.user);
    if (String(user.databaseId) !== id) throw new GithubEvidenceError('GITHUB_IDENTITY_CHANGED', 'GitHub returned a different identity. Reconnect before refreshing.');
    return user;
  }
  private note(section: EvidenceIssue['section'], error: unknown): void {
    const known = error instanceof GithubEvidenceError ? error : new GithubEvidenceError('GITHUB_DATA_INVALID', 'GitHub returned incomplete or unexpected data.');
    if (['GITHUB_CONNECTION_REQUIRED', 'GITHUB_PUBLIC_SCOPE_REQUIRED', 'GITHUB_IDENTITY_CHANGED', 'GITHUB_REFRESH_INTERRUPTED'].includes(known.code)) throw known;
    if (!this.issues.some(issue => issue.section === section && issue.code === known.code)) this.issues.push({ section, code: known.code, message: known.message, ...(known.retryAt ? { retryAt: known.retryAt } : {}) });
  }
  private next(connection: ObjectValue, seen: Set<string>): string | null {
    const page = object(connection.pageInfo);
    if (typeof page.hasNextPage !== 'boolean') throw new GithubEvidenceError('GITHUB_DATA_INVALID', 'GitHub did not confirm whether pagination is complete.');
    if (!page.hasNextPage) return null;
    const cursor = text(page.endCursor, 2048);
    if (seen.has(cursor)) throw new GithubEvidenceError('GITHUB_PAGINATION_STALLED', 'GitHub pagination did not advance. This refresh is incomplete.');
    seen.add(cursor); return cursor;
  }
  private async items(initial: unknown, nodeId: string, field: 'languages' | 'repositoryTopics' | 'reviews', token: string, signal: AbortSignal): Promise<{ items: unknown[]; complete: boolean }> {
    const result: unknown[] = []; const seen = new Set<string>();
    try {
      let connection = object(initial);
      while (true) {
        result.push(...array(connection[field === 'languages' ? 'edges' : 'nodes']));
        const cursor = this.next(connection, seen);
        if (!cursor) return { items: result, complete: true };
        const selection = field === 'languages' ? 'edges { size node { name } }' : field === 'repositoryTopics' ? 'nodes { topic { name } }' : 'nodes { id state submittedAt author { __typename ... on User { databaseId } } }';
        const kind = field === 'reviews' ? 'PullRequest' : 'Repository';
        const data = await this.query(`query EvidenceConnection($id:ID!,$after:String!) { node(id:$id) { id ... on ${kind} {
          ${field}(first:100,after:$after${field === 'languages' ? ',orderBy:{field:SIZE,direction:DESC}' : ''}) { ${selection} ${PAGE} } } } }`, { id: nodeId, after: cursor }, token, signal);
        const node = object(data.node);
        if (node.id !== nodeId) throw new GithubEvidenceError('GITHUB_DATA_INVALID', 'GitHub could not finish a paginated record.');
        connection = object(node[field]);
      }
    } catch (error) { this.note(field === 'reviews' ? 'reviews' : field === 'languages' ? 'languages' : 'repositories', error); return { items: result, complete: false }; }
  }

  async collect(githubId: string, token: string, signal: AbortSignal): Promise<GithubEvidenceSnapshot> {
    const window = sixMonthWindow(this.now());
    const profile = await this.json('https://api.github.com/user', token, signal);
    if (String(profile.id) !== githubId || profile.type !== 'User') throw new GithubEvidenceError('GITHUB_IDENTITY_CHANGED', 'Reconnect the GitHub account matching your verified identity.');
    let login: string;
    try { login = parseGithubLink(`https://github.com/${text(profile.login, 39)}`).githubUsername; }
    catch { throw new GithubEvidenceError('GITHUB_IDENTITY_CHANGED', 'GitHub could not resolve your verified identity.'); }
    const result: GithubEvidenceSnapshot = { version: 1, githubId, login, ...window, fetchedAt: this.now(), repositories: [], repositoryTotal: null,
      languages: [], topics: [], commits: null, reviews: null, coverage: { repositories: 'unavailable', languages: 'unavailable', commits: 'unavailable', reviews: 'unavailable' }, issues: this.issues, complete: false };
    try {
      const user = this.user(await this.query(COMMITS_QUERY, { login, ...window }, token, signal), githubId);
      result.commits = count(object(user.contributionsCollection).totalCommitContributions); result.coverage.commits = 'complete';
    } catch (error) { this.note('commits', error); }

    const repoIds = new Set<string>(); const repoCursors = new Set<string>(); let allLanguages = true; let allRepos = true; let unexpectedRepository = false;
    try {
      let after: string | null = null;
      do {
        const user = this.user(await this.query(REPOSITORIES_QUERY, { login, after }, token, signal), githubId);
        const connection = object(user.repositories);
        const reported = count(connection.totalCount);
        if (result.repositoryTotal !== null && result.repositoryTotal !== reported) allRepos = false;
        result.repositoryTotal = unexpectedRepository ? null : reported;
        for (const value of array(connection.nodes)) {
          try {
            const repo = object(value); const owner = object(repo.owner);
            if (repo.isPrivate !== false || String(owner.databaseId) !== githubId) { allRepos = false; unexpectedRepository = true; result.repositoryTotal = null; continue; }
            const id = text(repo.id); if (repoIds.has(id)) { allRepos = false; continue; } repoIds.add(id);
            const name = text(repo.name, 100); if (!/^[a-zA-Z0-9_.-]+$/.test(name)) throw new Error('Invalid repository name.');
            if (typeof repo.isFork !== 'boolean' || typeof repo.isArchived !== 'boolean') throw new Error('Missing repository metadata.');
            const record: GithubRepositoryEvidence = { id, name, fullName: `${login}/${name}`, url: `https://github.com/${login}/${encodeURIComponent(name)}`,
              description: typeof repo.description === 'string' ? repo.description.slice(0, 1000) : '', fork: repo.isFork, archived: repo.isArchived,
              pushedAt: typeof repo.pushedAt === 'string' && Number.isFinite(Date.parse(repo.pushedAt)) ? repo.pushedAt : null, languages: [], topics: [] };
            result.repositories.push(record);
            const languages = await this.items(repo.languages, id, 'languages', token, signal);
            allLanguages &&= languages.complete;
            for (const value of languages.items) {
              try { const edge = object(value); record.languages.push({ name: text(object(edge.node).name, 100), bytes: count(edge.size) }); }
              catch (error) { allLanguages = false; this.note('languages', error); }
            }
            const topics = await this.items(repo.repositoryTopics, id, 'repositoryTopics', token, signal);
            allRepos &&= topics.complete;
            for (const value of topics.items) {
              try { record.topics.push(text(object(object(value).topic).name, 100)); }
              catch (error) { allRepos = false; this.note('repositories', error); }
            }
            record.languages = [...new Map(record.languages.map(item => [item.name, item])).values()];
            record.topics = [...new Set(record.topics)];
          } catch (error) { allRepos = false; this.note('repositories', error); }
        }
        after = this.next(connection, repoCursors);
      } while (after);
      if (result.repositoryTotal !== null && result.repositories.length !== result.repositoryTotal) allRepos = false;
      result.coverage.repositories = allRepos ? 'complete' : 'partial';
      result.coverage.languages = allRepos && allLanguages ? 'complete' : 'partial';
      if (!allRepos) this.note('repositories', new GithubEvidenceError('GITHUB_REPOSITORIES_INCOMPLETE', 'Some repository metadata was unavailable or changed during the scan.'));
    } catch (error) {
      this.note('repositories', error); result.coverage.repositories = result.repositories.length ? 'partial' : 'unavailable';
      result.coverage.languages = result.repositories.length ? 'partial' : 'unavailable';
    }
    const languages = new Map<string, number>(); const topics = new Set<string>();
    for (const repo of result.repositories.filter(repo => !repo.fork)) {
      for (const language of repo.languages) languages.set(language.name, (languages.get(language.name) ?? 0) + language.bytes);
      for (const topic of repo.topics) topics.add(topic);
    }
    const total = [...languages.values()].reduce((sum, bytes) => sum + bytes, 0);
    result.languages = [...languages].map(([name, bytes]) => ({ name, bytes, share: total ? bytes / total : 0 })).sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
    result.topics = [...topics].sort();

    const reviews: ReceivedReviews = { total: 0, human: 0, automated: 0, unknownAuthor: 0, uniqueHumanReviewers: 0, reviewedPullRequests: 0,
      states: { approved: 0, changesRequested: 0, commented: 0, dismissed: 0 } };
    const reviewIds = new Set<string>(); const humanIds = new Set<string>(); const reviewedPrs = new Set<string>(); const pullIds = new Set<string>();
    const pullCursors = new Set<string>(); let allReviews = true;
    const consumeReviews = (items: unknown[], prId: string) => {
      for (const value of items) {
        try {
          const review = object(value); const id = text(review.id);
          if (reviewIds.has(id)) continue; reviewIds.add(id);
          if (review.state === 'PENDING' || review.submittedAt === null) continue;
          const at = Date.parse(text(review.submittedAt));
          if (!Number.isFinite(at)) throw new Error('Invalid review date.');
          if (at < Date.parse(window.from) || at > Date.parse(window.to)) continue;
          const state = review.state;
          if (!['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED'].includes(String(state))) throw new Error('Invalid review state.');
          const author = review.author === null ? null : object(review.author);
          if (author?.__typename === 'User' && String(author.databaseId) === githubId) continue;
          reviews.total++; reviewedPrs.add(prId);
          if (author?.__typename === 'Bot') reviews.automated++;
          else if (author?.__typename === 'User' && Number.isSafeInteger(author.databaseId)) { reviews.human++; humanIds.add(String(author.databaseId)); }
          else reviews.unknownAuthor++;
          reviews.states[state === 'APPROVED' ? 'approved' : state === 'CHANGES_REQUESTED' ? 'changesRequested' : state === 'DISMISSED' ? 'dismissed' : 'commented']++;
        } catch (error) { allReviews = false; this.note('reviews', error); }
      }
    };
    try {
      let after: string | null = null;
      do {
        const user = this.user(await this.query(PULLS_QUERY, { login, after }, token, signal), githubId);
        const connection = object(user.pullRequests); result.reviews = reviews;
        for (const value of array(connection.nodes)) {
          try {
            const pr = object(value); const author = pr.author === null ? null : object(pr.author);
            if (object(pr.repository).isPrivate !== false || !author || String(author.databaseId) !== githubId) continue;
            const id = text(pr.id); if (pullIds.has(id)) continue; pullIds.add(id);
            const received = await this.items(pr.reviews, id, 'reviews', token, signal);
            allReviews &&= received.complete; consumeReviews(received.items, id);
          } catch (error) { allReviews = false; this.note('reviews', error); }
        }
        after = this.next(connection, pullCursors);
      } while (after);
      result.coverage.reviews = allReviews ? 'complete' : 'partial';
    } catch (error) { this.note('reviews', error); result.coverage.reviews = result.reviews ? 'partial' : 'unavailable'; }
    reviews.uniqueHumanReviewers = humanIds.size; reviews.reviewedPullRequests = reviewedPrs.size;
    result.fetchedAt = this.now(); result.complete = Object.values(result.coverage).every(value => value === 'complete');
    return result;
  }
}
