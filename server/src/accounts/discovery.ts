import { AppError } from '../errors.js';
import { calculateCompatibility } from './compatibility.js';
import { CompatibilityService } from './compatibilityService.js';
import { EVIDENCE_FRESHNESS_MS } from './githubEvidenceStore.js';
import { decodeGithubSnapshot } from './githubSnapshot.js';
import type { AccountStore } from './store.js';
import type { GithubEvidenceSnapshot, VerifiedGithubAccount } from './githubEvidenceTypes.js';
import type { CollaboratorCard, CollaboratorProfile, DiscoveryQuery, DiscoveryResult } from './discoveryTypes.js';

const PAGE_SIZE = 12;
const lower = (value: string) => value.toLowerCase();
export function searchText(value: unknown, label: string, max = 80): string {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new AppError(400, 'INVALID_SEARCH', `${label} must be text up to ${max} characters.`);
  return value.trim();
}
export function searchPage(value: unknown): number {
  if (value === undefined) return 1;
  if (typeof value !== 'string' || !/^[1-9]\d{0,4}$/.test(value)) throw new AppError(400, 'INVALID_PAGE', 'Use a positive page number up to 99999.');
  return Number(value);
}
export function discoveryQuery(query: Record<string, unknown>): DiscoveryQuery {
  if (Object.keys(query).some(key => !['q', 'language', 'topic', 'sort', 'page'].includes(key))) throw new AppError(400, 'INVALID_SEARCH', 'Unknown search filter.');
  const sort = query.sort ?? 'compatibility';
  if (sort !== 'compatibility' && sort !== 'username') throw new AppError(400, 'INVALID_SEARCH', 'Choose compatibility or username sorting.');
  return { q: searchText(query.q, 'Search'), language: searchText(query.language, 'Language'), topic: searchText(query.topic, 'Topic', 100), sort, page: searchPage(query.page) };
}
interface CandidateRow {
  id: string; username: string; githubUsername: string; githubUrl: string; githubId: string;
  saved: string | null; partial: string | null; error: string | null; job: string | null;
}
function snapshot(row: CandidateRow): GithubEvidenceSnapshot | null {
  const value = decodeGithubSnapshot(row.saved) ?? decodeGithubSnapshot(row.partial);
  return value?.githubId === row.githubId ? value : null;
}
function publicProfile(row: CandidateRow) { return { username: row.username, githubUsername: row.githubUsername, githubUrl: row.githubUrl }; }
function rank(left: CollaboratorCard, right: CollaboratorCard): number {
  return (right.score ?? -1) - (left.score ?? -1) || Number(left.status === 'provisional') - Number(right.status === 'provisional') ||
    (left.profile.username < right.profile.username ? -1 : left.profile.username > right.profile.username ? 1 : 0);
}
/** Retain only the requested leading pages while scanning all matched profiles,
 * so ranking happens before pagination and a late high match is never omitted. */
function retain(best: CollaboratorCard[], card: CollaboratorCard, limit: number) {
  if (best.length >= limit && rank(card, best[best.length - 1]!) >= 0) return;
  let low = 0; let high = best.length;
  while (low < high) { const middle = (low + high) >>> 1; if (rank(card, best[middle]!) < 0) high = middle; else low = middle + 1; }
  best.splice(low, 0, card); if (best.length > limit) best.pop();
}

export class DiscoveryService {
  constructor(private readonly store: AccountStore, private readonly now: () => number = Date.now) {}
  search(viewer: VerifiedGithubAccount, query: DiscoveryQuery): DiscoveryResult {
    const own = this.store.githubEvidence.view(viewer.accountId, true);
    const ownSnapshot = own.snapshot?.githubId === viewer.githubId ? own.snapshot : null;
    const viewerInput = { snapshot: ownSnapshot, previous: Boolean(own.lastError || own.status === 'refreshing') };
    const offset = (query.page - 1) * PAGE_SIZE; const best: CollaboratorCard[] = []; let total = 0;
    const rows = this.store.database.prepare(`SELECT a.id, a.username, a.github_username AS githubUsername, a.github_url AS githubUrl,
      a.github_user_id AS githubId, g.snapshot_json AS saved, g.partial_json AS partial, g.error_code AS error, g.job_id AS job
      FROM accounts a LEFT JOIN github_evidence g ON g.account_id = a.id
      WHERE a.github_user_id IS NOT NULL AND a.github_verified_at IS NOT NULL AND a.id <> ? ORDER BY a.username COLLATE NOCASE`).iterate(viewer.accountId) as IterableIterator<CandidateRow>;
    const q = lower(query.q); const language = lower(query.language); const topic = lower(query.topic);
    for (const row of rows) {
      const value = snapshot(row); const languageNames = value?.languages.map(item => item.name) ?? []; const topicNames = value?.topics ?? [];
      if (q && ![row.username, row.githubUsername, ...languageNames, ...topicNames].some(text => lower(text).includes(q))) continue;
      if (language && !languageNames.some(name => lower(name) === language)) continue;
      if (topic && !topicNames.some(name => lower(name) === topic)) continue;
      total++;
      if (query.sort === 'username' && (total <= offset || best.length === PAGE_SIZE)) continue;
      const comparison = calculateCompatibility(viewerInput, { snapshot: value, previous: Boolean(row.error || row.job) }, this.now());
      const summary = comparison.evidence.other;
      const card: CollaboratorCard = { profile: publicProfile(row), score: comparison.score, status: comparison.status,
        languages: languageNames.slice(0, 5), topics: topicNames.slice(0, 5), sharedLanguages: comparison.technology.sharedLanguages.slice(0, 5), sharedTopics: comparison.technology.sharedTopics.slice(0, 5),
        publicRepositories: summary?.publicRepositories ?? null, commits: summary?.commits ?? null, humanReviews: summary?.humanReviews ?? null,
        fetchedAt: summary?.fetchedAt ?? null, complete: value?.complete === true, stale: Boolean(value && this.now() - value.fetchedAt >= EVIDENCE_FRESHNESS_MS) };
      if (query.sort === 'username') best.push(card); else retain(best, card, offset + PAGE_SIZE);
    }
    return { items: query.sort === 'username' ? best : best.slice(offset), total, page: query.page, pageSize: PAGE_SIZE,
      pages: Math.max(1, Math.ceil(total / PAGE_SIZE)), viewerEvidenceReady: ownSnapshot?.complete === true };
  }
  profile(viewer: VerifiedGithubAccount, username: string, q: string, page: number): CollaboratorProfile {
    const target = this.store.compatibilityTarget(username);
    if (!target) throw new AppError(404, 'COLLABORATOR_NOT_FOUND', 'No verified CodePair profile is available with that username on this host.');
    const self = viewer.accountId === target.id;
    const view = this.store.githubEvidence.view(target.id, true);
    const value = view.snapshot?.githubId === target.githubId ? view.snapshot : null;
    const filter = lower(q);
    const repositories = value?.repositories.filter(repo => !filter || [repo.fullName, repo.description, ...repo.topics, ...repo.languages.map(language => language.name)].some(text => lower(text).includes(filter))) ?? [];
    return { profile: publicProfile({ ...target, saved: null, partial: null, error: null, job: null }), self,
      compatibility: self ? null : new CompatibilityService(this.store, this.now).compare(viewer, target.username),
      evidence: value ? { from: value.from, to: value.to, fetchedAt: value.fetchedAt, languages: value.languages, topics: value.topics, commits: value.commits,
        reviews: value.reviews, coverage: value.coverage, complete: value.complete, publicRepositories: value.repositories.length, repositoryTotal: value.repositoryTotal,
        stale: view.stale, previousSnapshot: Boolean(view.lastError || view.status === 'refreshing') } : null,
      repositories: { items: repositories.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), total: repositories.length, page, pageSize: PAGE_SIZE, pages: Math.max(1, Math.ceil(repositories.length / PAGE_SIZE)) } };
  }
}
