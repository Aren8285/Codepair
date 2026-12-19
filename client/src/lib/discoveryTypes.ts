import type { CompatibilityProfile, CompatibilityResult, CompatibilityCalculation } from './compatibilityTypes';
import type { GithubEvidenceSnapshot, GithubRepositoryEvidence } from './githubEvidenceTypes';

export interface CollaboratorCard {
  profile: CompatibilityProfile; score: number | null; status: CompatibilityCalculation['status'];
  languages: string[]; topics: string[]; sharedLanguages: string[]; sharedTopics: string[];
  publicRepositories: number | null; commits: number | null; humanReviews: number | null;
  fetchedAt: number | null; complete: boolean; stale: boolean;
}
export interface DiscoveryResult { items: CollaboratorCard[]; total: number; page: number; pageSize: number; pages: number; viewerEvidenceReady: boolean }
export type PublicEvidence = Pick<GithubEvidenceSnapshot, 'from' | 'to' | 'fetchedAt' | 'languages' | 'topics' | 'commits' | 'reviews' | 'coverage' | 'complete'> & {
  publicRepositories: number; repositoryTotal: number | null; stale: boolean; previousSnapshot: boolean;
};
export interface CollaboratorProfile {
  profile: CompatibilityProfile; self: boolean; evidence: PublicEvidence | null; compatibility: CompatibilityResult | null;
  repositories: { items: GithubRepositoryEvidence[]; total: number; page: number; pageSize: number; pages: number };
}
