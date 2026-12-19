import { parseGithubLink } from './validation.js';
import type { Coverage, EvidenceIssue, GithubEvidenceSnapshot, GithubRepositoryEvidence, ReceivedReviews } from './githubEvidenceTypes.js';

type ObjectValue = Record<string, unknown>;
function object(value: unknown): ObjectValue { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid snapshot object.'); return value as ObjectValue; }
function list(value: unknown): unknown[] { if (!Array.isArray(value)) throw new Error('Invalid snapshot list.'); return value; }
function text(value: unknown, max: number, empty = false): string { if (typeof value !== 'string' || (!empty && !value) || value.length > max) throw new Error('Invalid snapshot text.'); return value; }
function count(value: unknown): number { if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error('Invalid snapshot count.'); return Number(value); }
function flag(value: unknown): boolean { if (typeof value !== 'boolean') throw new Error('Invalid snapshot flag.'); return value; }
function date(value: unknown): string { const result = text(value, 40); if (!Number.isFinite(Date.parse(result))) throw new Error('Invalid snapshot date.'); return result; }
function coverage(value: unknown): Coverage { if (value !== 'complete' && value !== 'partial' && value !== 'unavailable') throw new Error('Invalid coverage.'); return value; }
const topics = (value: unknown) => [...new Set(list(value).map(item => text(item, 100)))];
function languages(value: unknown) { return list(value).map(item => { const entry = object(item); return { name: text(entry.name, 100), bytes: count(entry.bytes) }; }); }
function reviews(value: unknown): ReceivedReviews | null {
  if (value === null) return null;
  const entry = object(value); const states = object(entry.states);
  return { total: count(entry.total), human: count(entry.human), automated: count(entry.automated), unknownAuthor: count(entry.unknownAuthor),
    uniqueHumanReviewers: count(entry.uniqueHumanReviewers), reviewedPullRequests: count(entry.reviewedPullRequests),
    states: { approved: count(states.approved), changesRequested: count(states.changesRequested), commented: count(states.commented), dismissed: count(states.dismissed) } };
}

/** Stored data is a boundary too: discard damaged records, whitelist fields and
 * reconstruct repository links on the fixed GitHub origin. No raw JSON escapes. */
export function decodeGithubSnapshot(serialized: string | null): GithubEvidenceSnapshot | null {
  if (!serialized) return null;
  try {
    const value = object(JSON.parse(serialized));
    if (value.version !== 1 || !/^[1-9]\d{0,19}$/.test(text(value.githubId, 20))) return null;
    const login = parseGithubLink(`https://github.com/${text(value.login, 39)}`).githubUsername;
    const from = date(value.from); const to = date(value.to); if (Date.parse(from) >= Date.parse(to)) return null;
    const fetchedAt = count(value.fetchedAt); if (!Number.isFinite(new Date(fetchedAt).getTime())) return null;
    const rawCoverage = object(value.coverage);
    const collected = { repositories: coverage(rawCoverage.repositories), languages: coverage(rawCoverage.languages), commits: coverage(rawCoverage.commits), reviews: coverage(rawCoverage.reviews) };
    const repositories: GithubRepositoryEvidence[] = list(value.repositories).map(item => {
      const repo = object(item); const name = text(repo.name, 100);
      if (!/^[a-zA-Z0-9_.-]+$/.test(name) || name === '.' || name === '..') throw new Error('Invalid repository name.');
      return { id: text(repo.id, 256), name, fullName: `${login}/${name}`, url: `https://github.com/${login}/${encodeURIComponent(name)}`,
        description: text(repo.description, 1000, true), fork: flag(repo.fork), archived: flag(repo.archived), pushedAt: repo.pushedAt === null ? null : date(repo.pushedAt),
        languages: languages(repo.languages), topics: topics(repo.topics) };
    });
    const languageSummary = list(value.languages).map(item => {
      const entry = object(item); const share = entry.share;
      if (typeof share !== 'number' || !Number.isFinite(share) || share < 0 || share > 1) throw new Error('Invalid language share.');
      return { name: text(entry.name, 100), bytes: count(entry.bytes), share };
    });
    const commits = value.commits === null ? null : count(value.commits); const received = reviews(value.reviews);
    if (commits === null && collected.commits === 'complete') collected.commits = 'unavailable';
    if (received === null && collected.reviews === 'complete') collected.reviews = 'unavailable';
    const issues: EvidenceIssue[] = list(value.issues).map(item => {
      const entry = object(item); const section = entry.section;
      if (section !== 'repositories' && section !== 'languages' && section !== 'commits' && section !== 'reviews') throw new Error('Invalid issue section.');
      return { section, code: text(entry.code, 100), message: text(entry.message, 1000), ...(entry.retryAt === undefined ? {} : { retryAt: count(entry.retryAt) }) };
    });
    return { version: 1, githubId: value.githubId as string, login, from, to, fetchedAt, repositories,
      repositoryTotal: value.repositoryTotal === null ? null : count(value.repositoryTotal), languages: languageSummary, topics: topics(value.topics),
      commits, reviews: received, coverage: collected, issues, complete: flag(value.complete) && Object.values(collected).every(value => value === 'complete') };
  } catch { return null; }
}
