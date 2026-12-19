export type EvidenceCoverage = 'complete' | 'partial' | 'unavailable';
export interface EvidenceIssue { section: string; code: string; message: string; retryAt?: number }
export interface GithubRepositoryEvidence {
  id: string; name: string; fullName: string; url: string; description: string; fork: boolean; archived: boolean; pushedAt: string | null;
  languages: Array<{ name: string; bytes: number }>; topics: string[];
}
export interface GithubEvidenceSnapshot {
  version: 1; githubId: string; login: string; from: string; to: string; fetchedAt: number;
  repositories: GithubRepositoryEvidence[]; repositoryTotal: number | null;
  languages: Array<{ name: string; bytes: number; share: number }>; topics: string[];
  commits: number | null;
  reviews: null | { total: number; human: number; automated: number; unknownAuthor: number; uniqueHumanReviewers: number; reviewedPullRequests: number;
    states: { approved: number; changesRequested: number; commented: number; dismissed: number } };
  coverage: { repositories: EvidenceCoverage; languages: EvidenceCoverage; commits: EvidenceCoverage; reviews: EvidenceCoverage };
  issues: EvidenceIssue[]; complete: boolean;
}
export interface GithubEvidenceView {
  status: 'connect_required' | 'empty' | 'refreshing' | 'ready' | 'partial' | 'error';
  snapshot: GithubEvidenceSnapshot | null; connected: boolean; stale: boolean; showingPrevious: boolean;
  lastAttemptAt: number | null; lastCompleteAt: number | null; nextRefreshAt: number;
  lastError: { code: string; message: string } | null; latestIssues: EvidenceIssue[];
}
