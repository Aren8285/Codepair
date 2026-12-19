export interface CompatibilityProfile { username: string; githubUsername: string; githubUrl: string }
export interface CompatibilityEvidence {
  from: string; to: string; fetchedAt: number;
  publicRepositories: number | null; commits: number | null; humanReviews: number | null;
}
export interface CompatibilityFactor {
  key: 'technology' | 'commits' | 'reviews'; label: string; weight: number;
  similarity: number | null; points: number | null; explanation: string;
}
export interface CompatibilityCalculation {
  version: 1; score: number | null;
  status: 'ready' | 'provisional' | 'unavailable' | 'insufficient_evidence'; computedAt: number;
  factors: CompatibilityFactor[];
  technology: { languageSimilarity: number | null; topicSimilarity: number | null; sharedLanguages: string[]; sharedTopics: string[] };
  evidence: { you: CompatibilityEvidence | null; other: CompatibilityEvidence | null };
  warnings: string[];
}
export interface CompatibilityResult extends CompatibilityCalculation { you: CompatibilityProfile; other: CompatibilityProfile }
