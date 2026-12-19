import { EVIDENCE_FRESHNESS_MS } from './githubEvidenceStore.js';
import type { GithubEvidenceSnapshot } from './githubEvidenceTypes.js';
import type { CompatibilityCalculation, CompatibilityEvidence, CompatibilityFactor } from './compatibilityTypes.js';

export interface ScoringInput { snapshot: GithubEvidenceSnapshot | null; previous?: boolean }
const WEIGHTS = { technology: 70, commits: 20, reviews: 10 } as const;
const round = (value: number) => Math.round(value * 10) / 10;
const validCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const normalize = (value: string) => value.trim().toLowerCase();

function usableSnapshot(value: GithubEvidenceSnapshot | null): GithubEvidenceSnapshot | null {
  if (!value || value.version !== 1 || !Number.isFinite(value.fetchedAt) ||
      !Number.isFinite(Date.parse(value.from)) || !Number.isFinite(Date.parse(value.to)) || Date.parse(value.from) >= Date.parse(value.to)) return null;
  return value;
}
function languages(snapshot: GithubEvidenceSnapshot | null): Map<string, number> | null {
  if (snapshot?.coverage?.repositories !== 'complete' || snapshot.coverage.languages !== 'complete' || !Array.isArray(snapshot.languages)) return null;
  const bytes = new Map<string, number>();
  for (const language of snapshot.languages) {
    if (!language || typeof language.name !== 'string' || !normalize(language.name) || !validCount(language.bytes)) return null;
    const name = normalize(language.name); bytes.set(name, (bytes.get(name) ?? 0) + language.bytes);
  }
  const total = [...bytes.values()].reduce((sum, value) => sum + value, 0);
  if (!Number.isSafeInteger(total)) return null;
  return new Map([...bytes].filter(([, value]) => value > 0).map(([name, value]) => [name, value / total]));
}
function topics(snapshot: GithubEvidenceSnapshot | null): Set<string> | null {
  if (snapshot?.coverage?.repositories !== 'complete' || !Array.isArray(snapshot.topics)) return null;
  if (snapshot.topics.some(topic => typeof topic !== 'string' || !normalize(topic))) return null;
  return new Set(snapshot.topics.map(normalize));
}
function activity(snapshot: GithubEvidenceSnapshot | null, kind: 'commits' | 'reviews'): number | null {
  if (snapshot?.coverage?.[kind] !== 'complete') return null;
  const value = kind === 'commits' ? snapshot.commits : snapshot.reviews?.human;
  return validCount(value) ? value : null;
}
function summary(snapshot: GithubEvidenceSnapshot | null): CompatibilityEvidence | null {
  return snapshot ? { from: snapshot.from, to: snapshot.to, fetchedAt: snapshot.fetchedAt,
    publicRepositories: snapshot.coverage?.repositories === 'complete' && Array.isArray(snapshot.repositories) ? snapshot.repositories.length : null,
    commits: activity(snapshot, 'commits'), humanReviews: activity(snapshot, 'reviews') } : null;
}
function ratio(left: number | null, right: number | null): number | null {
  if (left === null || right === null) return null;
  return Math.max(left, right) === 0 ? 0 : Math.min(left, right) / Math.max(left, right);
}
function factor(key: CompatibilityFactor['key'], label: string, similarity: number | null, explanation: string): CompatibilityFactor {
  const bounded = similarity === null ? null : Math.max(0, Math.min(1, similarity));
  return { key, label, weight: WEIGHTS[key], similarity: bounded === null ? null : round(bounded * 100),
    points: bounded === null ? null : round(bounded * WEIGHTS[key]), explanation };
}

/** Versioned heuristic for a pair, computed only from saved public evidence.
 * No network calls, token reads, random values or population-dependent ranking.
 */
export function calculateCompatibility(you: ScoringInput, other: ScoringInput, now: number): CompatibilityCalculation {
  const left = usableSnapshot(you.snapshot); const right = usableSnapshot(other.snapshot);
  const leftLanguages = languages(left); const rightLanguages = languages(right);
  const leftTopics = topics(left); const rightTopics = topics(right);
  const sharedLanguages = leftLanguages && rightLanguages ? [...leftLanguages.keys()].filter(name => rightLanguages.has(name)).sort() : [];
  const sharedTopics = leftTopics && rightTopics ? [...leftTopics].filter(name => rightTopics.has(name)).sort() : [];
  const languageOverlap = leftLanguages && rightLanguages ? sharedLanguages.reduce((sum, name) => sum + Math.min(leftLanguages.get(name)!, rightLanguages.get(name)!), 0) : null;
  const union = leftTopics && rightTopics ? new Set([...leftTopics, ...rightTopics]).size : 0;
  const topicOverlap = leftTopics && rightTopics ? (union ? sharedTopics.length / union : 0) : null;
  const technology = languageOverlap === null || topicOverlap === null ? null : 0.8 * languageOverlap + 0.2 * topicOverlap;
  const leftCommits = activity(left, 'commits'); const rightCommits = activity(right, 'commits');
  const leftReviews = activity(left, 'reviews'); const rightReviews = activity(right, 'reviews');
  const commits = ratio(leftCommits, rightCommits); const reviews = ratio(leftReviews, rightReviews);
  const explanation = (left: number | null, right: number | null, label: string) => left === null || right === null
    ? `Complete six-month ${label} counts are needed for both users.`
    : left === 0 && right === 0 ? `Both users have zero ${label}; this contributes no activity points.`
      : `Six-month ${label}: ${left} and ${right}. Similarity is the smaller count divided by the larger count.`;
  const factors = [
    factor('technology', 'Technology overlap', technology, technology === null
      ? 'Complete public repository, language and topic data are needed for both users.'
      : 'Language overlap contributes 80% and shared repository topics contribute 20% of this factor. Forks are excluded from these summaries.'),
    factor('commits', 'Commit activity', commits, explanation(leftCommits, rightCommits, 'public commit contributions')),
    factor('reviews', 'Reviews received', reviews, explanation(leftReviews, rightReviews, 'human reviews received')),
  ];
  const warnings: string[] = [];
  const available = technology !== null && commits !== null && reviews !== null && left?.complete === true && right?.complete === true;
  const hasEvidence = (language: Map<string, number> | null, topic: Set<string> | null, commit: number | null, review: number | null) =>
    Boolean(language?.size || topic?.size || (commit ?? 0) > 0 || (review ?? 0) > 0);
  const insufficient = available && (!hasEvidence(leftLanguages, leftTopics, leftCommits, leftReviews) || !hasEvidence(rightLanguages, rightTopics, rightCommits, rightReviews));
  let provisional = false;
  for (const [label, snapshot, previous] of [['Your', left, you.previous], ['The other user’s', right, other.previous]] as const) {
    if (!snapshot) { warnings.push(`${label} public evidence has not been collected yet or is unusable.`); continue; }
    if (now - snapshot.fetchedAt >= EVIDENCE_FRESHNESS_MS) { warnings.push(`${label} snapshot is over 24 hours old.`); provisional = true; }
    if (snapshot.fetchedAt > now + 60_000) { warnings.push(`${label} collection time is ahead of the host clock.`); provisional = true; }
    if (previous) { warnings.push(`${label} saved snapshot is being used while a newer collection is pending or has failed.`); provisional = true; }
    if (!snapshot.complete) warnings.push(`${label} collection is incomplete. Collect complete evidence before generating an overall score.`);
  }
  if (left && right && Math.abs(Date.parse(left.to) - Date.parse(right.to)) > EVIDENCE_FRESHNESS_MS) {
    warnings.push('The two six-month windows end more than a day apart. Refresh both profiles for a closer comparison.'); provisional = true;
  }
  if (insufficient) warnings.push('At least one user has no original-repository technology metadata, commit contributions or human reviews to compare.');
  else if (available && (!leftLanguages?.size || !rightLanguages?.size || !leftTopics?.size || !rightTopics?.size)) {
    warnings.push('Missing language bytes or repository topics contribute zero overlap points. Metadata from forks is excluded.');
  }
  const raw = available && !insufficient ? technology! * WEIGHTS.technology + commits! * WEIGHTS.commits + reviews! * WEIGHTS.reviews : null;
  return { version: 1, score: raw === null ? null : Math.round(Math.max(0, Math.min(100, raw))),
    status: !available ? 'unavailable' : insufficient ? 'insufficient_evidence' : provisional ? 'provisional' : 'ready', computedAt: now,
    factors, technology: { languageSimilarity: languageOverlap === null ? null : round(languageOverlap * 100),
      topicSimilarity: topicOverlap === null ? null : round(topicOverlap * 100), sharedLanguages, sharedTopics },
    evidence: { you: summary(left), other: summary(right) }, warnings };
}
