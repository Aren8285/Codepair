import { describe, expect, it } from 'vitest';
import { calculateCompatibility } from '../src/accounts/compatibility.js';
import { EVIDENCE_FRESHNESS_MS } from '../src/accounts/githubEvidenceStore.js';
import { compatibilityEvidence as snapshot } from './helpers/compatibilityFixture.js';

const NOW = Date.UTC(2026, 11, 5, 12);
const compare = (left = snapshot('42', NOW), right = snapshot('99', NOW)) => calculateCompatibility({ snapshot: left }, { snapshot: right }, NOW);
describe('pair compatibility scoring version 1', () => {
  it('gives matching technologies and equal positive activity the full 100 points', () => {
    const value = compare();
    expect(value).toMatchObject({ version: 1, status: 'ready', score: 100 });
    expect(value.factors.map(factor => [factor.weight, factor.similarity, factor.points])).toEqual([[70, 100, 70], [20, 100, 20], [10, 100, 10]]);
    expect(value.technology.sharedLanguages).toEqual(['rust', 'typescript']); expect(value.technology.sharedTopics).toEqual(['tools', 'web']);
  });
  it('calculates normalized language overlap, topic intersection/union, and activity ratios independently', () => {
    const right = snapshot('99', NOW, { languages: [{ name: 'TypeScript', bytes: 20, share: 0.2 }, { name: 'Python', bytes: 80, share: 0.8 }],
      topics: ['web', 'api'], commits: 25 });
    right.reviews!.human = 5;
    const result = compare(snapshot('42', NOW), right);
    // Technology: 70 * (0.8 * 0.2 + 0.2 * 1/3); commits: 20 * 25/100; reviews: 10 * 5/10.
    expect(result.score).toBe(26); expect(result.factors.map(factor => factor.points)).toEqual([15.9, 5, 5]);
    expect(result.technology).toMatchObject({ languageSimilarity: 20, topicSimilarity: 33.3, sharedLanguages: ['typescript'], sharedTopics: ['web'] });
  });
  it('is symmetric, deterministic and independent of absolute repository byte volume', () => {
    const left = snapshot('42', NOW); const right = snapshot('99', NOW, { commits: 40, topics: ['web'] });
    right.languages[0]!.bytes *= 200; right.languages[1]!.bytes *= 200;
    const original = JSON.stringify([left, right]); const first = compare(left, right); const reverse = compare(right, left);
    expect(first.score).toBe(reverse.score);
    expect(first.factors.map(({ key, similarity, points }) => ({ key, similarity, points }))).toEqual(reverse.factors.map(({ key, similarity, points }) => ({ key, similarity, points })));
    expect(first.technology).toEqual(reverse.technology); expect(compare(left, right)).toEqual(first); expect(JSON.stringify([left, right])).toBe(original);
    expect(first.factors[0]?.similarity).toBe(90);
  });
  it('merges duplicate metadata without case sensitivity and derives shares from bytes', () => {
    const right = snapshot('99', NOW, { languages: [{ name: 'typescript', bytes: 30, share: 999 }, { name: ' TypeScript ', bytes: 30, share: 0 }, { name: 'RUST', bytes: 40, share: 0 }], topics: ['WEB', 'tools', 'web'] });
    expect(compare(snapshot('42', NOW), right).score).toBe(100);
  });
  it('gives zero activity points for two zero counts while preserving known technology overlap', () => {
    const left = snapshot('42', NOW, { commits: 0 }); const right = snapshot('99', NOW, { commits: 0 });
    left.reviews!.human = 0; right.reviews!.human = 0;
    expect(compare(left, right)).toMatchObject({ status: 'ready', score: 70 });
    expect(compare(left, right).factors.map(factor => factor.points)).toEqual([70, 0, 0]);
  });
  it('can return a genuine zero for known disjoint technology and one-sided activity', () => {
    const right = snapshot('99', NOW, { languages: [{ name: 'Java', bytes: 100, share: 1 }], topics: ['mobile'], commits: 0 });
    right.reviews!.human = 0;
    expect(compare(snapshot('42', NOW), right)).toMatchObject({ status: 'ready', score: 0 });
  });
  it('does not award topic points for empty topics or reweight the remaining factors', () => {
    const left = snapshot('42', NOW, { topics: [] }); const right = snapshot('99', NOW, { topics: [] });
    expect(compare(left, right).score).toBe(86); expect(compare(left, right).technology.topicSimilarity).toBe(0);
  });
  it('uses human received-review counts without rewarding bots, unknown authors or approval states', () => {
    const left = snapshot('42', NOW); const right = snapshot('99', NOW);
    right.reviews!.total += 900; right.reviews!.automated = 700; right.reviews!.unknownAuthor = 200;
    right.reviews!.states = { approved: 0, changesRequested: 910, commented: 0, dismissed: 0 };
    expect(compare(left, right).score).toBe(100);
    right.reviews!.human = 0; expect(compare(left, right).factors[2]?.points).toBe(0);
  });
  it('withholds an overall score when one profile has no public signals', () => {
    const empty = snapshot('99', NOW, { languages: [], topics: [], commits: 0, repositories: [], repositoryTotal: 0 }); empty.reviews!.human = 0;
    expect(compare(snapshot('42', NOW), empty)).toMatchObject({ status: 'insufficient_evidence', score: null });
    expect(compare(empty, empty).score).toBeNull();
  });
  it.each(['repositories', 'languages', 'commits', 'reviews'] as const)('withholds the score for incomplete %s data instead of treating it as zero', section => {
    const right = snapshot('99', NOW, { complete: false }); right.coverage[section] = 'partial';
    const value = compare(snapshot('42', NOW), right);
    expect(value).toMatchObject({ status: 'unavailable', score: null });
    expect(value.factors.some(factor => factor.points === null)).toBe(true);
    expect(value.warnings.join(' ')).toContain('incomplete');
  });
  it('withholds scores for missing snapshots and malformed counts or timestamps', () => {
    expect(calculateCompatibility({ snapshot: null }, { snapshot: snapshot('99', NOW) }, NOW)).toMatchObject({ status: 'unavailable', score: null });
    for (const commits of [null, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(compare(snapshot('42', NOW), snapshot('99', NOW, { commits })).score).toBeNull();
    }
    expect(compare(snapshot('42', NOW), snapshot('99', NOW, { from: 'bad-date' })).score).toBeNull();
    const bad = snapshot('99', NOW); bad.languages[0]!.bytes = -1; expect(compare(snapshot('42', NOW), bad).score).toBeNull();
  });
  it('labels stale, previous, misaligned and future-dated snapshots provisional', () => {
    const old = snapshot('99', NOW - EVIDENCE_FRESHNESS_MS - 1);
    expect(compare(snapshot('42', NOW), old)).toMatchObject({ status: 'provisional', score: 100 });
    expect(compare(snapshot('42', NOW), old).warnings.join(' ')).toContain('windows');
    expect(calculateCompatibility({ snapshot: snapshot('42', NOW), previous: true }, { snapshot: snapshot('99', NOW) }, NOW)).toMatchObject({ status: 'provisional', score: 100 });
    expect(compare(snapshot('42', NOW), snapshot('99', NOW + 120_000)).status).toBe('provisional');
  });
  it('keeps every contribution and the final rounded result within their bounds', () => {
    for (const commits of [0, 1, 13, 99, 100, 1000, Number.MAX_SAFE_INTEGER]) {
      const result = compare(snapshot('42', NOW), snapshot('99', NOW, { commits }));
      expect(result.score).toBeGreaterThanOrEqual(0); expect(result.score).toBeLessThanOrEqual(100);
      for (const factor of result.factors) { expect(factor.points).toBeGreaterThanOrEqual(0); expect(factor.points).toBeLessThanOrEqual(factor.weight); }
    }
  });
});
