import { describe, expect, it } from 'vitest';
import { decodeGithubSnapshot } from '../src/accounts/githubSnapshot.js';
import { compatibilityEvidence } from './helpers/compatibilityFixture.js';
const NOW = Date.UTC(2026, 11, 6, 12);
describe('persisted public snapshot boundary', () => {
  it('preserves collected evidence and strips unknown/private fields at every level', () => {
    const value = compatibilityEvidence('42', NOW); const repo = value.repositories[0]!;
    const saved = { ...value, token: 'PRIVATE-TOKEN', repositories: [{ ...repo, secret: 'PRIVATE-REPO', url: 'javascript:alert(1)', fullName: 'PRIVATE-NAME',
      languages: [{ ...repo.languages[0], password: 'PRIVATE-LANGUAGE' }] }], reviews: { ...value.reviews, secret: 'PRIVATE-REVIEW' } };
    const decoded = decodeGithubSnapshot(JSON.stringify(saved))!;
    expect(decoded.commits).toBe(100); expect(decoded.complete).toBe(true); expect(JSON.stringify(decoded)).not.toContain('PRIVATE-');
    expect(decoded.repositories[0]).toMatchObject({ fullName: 'user-42/project', url: 'https://github.com/user-42/project' });
  });
  it.each([null, '{', '{}', 'null', '[]', '{"version":2}', '{"version":1}'])('rejects malformed or unsupported snapshots: %s', value => { expect(decodeGithubSnapshot(value)).toBeNull(); });
  it('rejects invalid nested metadata, timestamps and counts instead of crashing downstream views', () => {
    for (const mutate of [
      (value: any) => { value.languages = null; }, (value: any) => { value.repositories[0].topics = {}; },
      (value: any) => { value.languages[0].bytes = -1; }, (value: any) => { value.languages[0].share = 20; },
      (value: any) => { value.reviews.human = '10'; }, (value: any) => { value.fetchedAt = Number.MAX_SAFE_INTEGER; },
      (value: any) => { value.to = value.from; }, (value: any) => { value.login = 'bad/login'; },
    ]) { const value = compatibilityEvidence('42', NOW); mutate(value); expect(decodeGithubSnapshot(JSON.stringify(value))).toBeNull(); }
  });
  it('downgrades missing counts even when the stored coverage flag incorrectly says complete', () => {
    const value = compatibilityEvidence('42', NOW, { commits: null, reviews: null });
    expect(decodeGithubSnapshot(JSON.stringify(value))).toMatchObject({ complete: false, coverage: { commits: 'unavailable', reviews: 'unavailable' }, commits: null, reviews: null });
  });
});
