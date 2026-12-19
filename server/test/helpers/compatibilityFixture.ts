import type { GithubEvidenceSnapshot } from '../../src/accounts/githubEvidenceTypes.js';
import { sixMonthWindow } from '../../src/accounts/githubEvidenceCollector.js';

export function compatibilityEvidence(githubId: string, now: number, overrides: Partial<GithubEvidenceSnapshot> = {}): GithubEvidenceSnapshot {
  return { version: 1, githubId, login: `user-${githubId}`, ...sixMonthWindow(now), fetchedAt: now,
    repositories: [{ id: `repo-${githubId}`, name: 'project', fullName: `user-${githubId}/project`, url: `https://github.com/user-${githubId}/project`,
      description: 'Public project', fork: false, archived: false, pushedAt: null,
      languages: [{ name: 'TypeScript', bytes: 60 }, { name: 'Rust', bytes: 40 }], topics: ['web', 'tools'] }], repositoryTotal: 1,
    languages: [{ name: 'TypeScript', bytes: 60, share: 0.6 }, { name: 'Rust', bytes: 40, share: 0.4 }], topics: ['web', 'tools'],
    commits: 100, reviews: { total: 10, human: 10, automated: 0, unknownAuthor: 0, uniqueHumanReviewers: 3, reviewedPullRequests: 5,
      states: { approved: 7, changesRequested: 1, commented: 2, dismissed: 0 } },
    coverage: { repositories: 'complete', languages: 'complete', commits: 'complete', reviews: 'complete' }, issues: [], complete: true, ...overrides };
}
