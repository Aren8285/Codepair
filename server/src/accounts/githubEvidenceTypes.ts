export type Coverage = 'complete' | 'partial' | 'unavailable';
export interface EvidenceIssue { section: 'repositories' | 'languages' | 'commits' | 'reviews'; code: string; message: string; retryAt?: number }
export interface GithubRepositoryEvidence {
  id: string; name: string; fullName: string; url: string; description: string;
  fork: boolean; archived: boolean; pushedAt: string | null;
  languages: Array<{ name: string; bytes: number }>; topics: string[];
}
export interface ReceivedReviews {
  total: number; human: number; automated: number; unknownAuthor: number;
  uniqueHumanReviewers: number; reviewedPullRequests: number;
  states: { approved: number; changesRequested: number; commented: number; dismissed: number };
}
export interface GithubEvidenceSnapshot {
  version: 1; githubId: string; login: string; from: string; to: string; fetchedAt: number;
  repositories: GithubRepositoryEvidence[]; repositoryTotal: number | null;
  languages: Array<{ name: string; bytes: number; share: number }>; topics: string[];
  commits: number | null; reviews: ReceivedReviews | null;
  coverage: { repositories: Coverage; languages: Coverage; commits: Coverage; reviews: Coverage };
  issues: EvidenceIssue[]; complete: boolean;
}
export interface GithubEvidenceView {
  status: 'connect_required' | 'empty' | 'refreshing' | 'ready' | 'partial' | 'error';
  snapshot: GithubEvidenceSnapshot | null; connected: boolean; stale: boolean; showingPrevious: boolean;
  lastAttemptAt: number | null; lastCompleteAt: number | null; nextRefreshAt: number;
  lastError: { code: string; message: string } | null;
  latestIssues: EvidenceIssue[];
}
export interface VerifiedGithubAccount { accountId: string; githubId: string; login: string }
export interface GithubConnection { accessToken: string; expiresAt: number | null; scope: string }
