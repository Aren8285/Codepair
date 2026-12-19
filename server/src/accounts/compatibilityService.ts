import { AppError } from '../errors.js';
import { calculateCompatibility } from './compatibility.js';
import type { CompatibilityProfile, CompatibilityResult } from './compatibilityTypes.js';
import type { VerifiedGithubAccount } from './githubEvidenceTypes.js';
import type { AccountStore } from './store.js';

export class CompatibilityService {
  constructor(private readonly store: AccountStore, private readonly now: () => number = Date.now) {}
  compare(viewer: VerifiedGithubAccount, username: string): CompatibilityResult {
    const you = this.store.compatibilityProfile(viewer.accountId);
    const other = this.store.compatibilityTarget(username);
    if (!other) throw new AppError(404, 'COLLABORATOR_NOT_FOUND', 'No verified CodePair profile is available with that username on this host.');
    if (viewer.accountId === other.id) throw new AppError(400, 'COMPATIBILITY_SELF', 'Choose another CodePair user to compare with.');
    const input = (accountId: string, githubId: string) => {
      // Read public evidence only. Comparing never decrypts credentials or starts a refresh.
      const value = this.store.githubEvidence.view(accountId, true);
      return { snapshot: value.snapshot?.githubId === githubId ? value.snapshot : null, previous: Boolean(value.lastError || value.status === 'refreshing') };
    };
    const profile = (row: CompatibilityProfile): CompatibilityProfile => ({ username: row.username, githubUsername: row.githubUsername, githubUrl: row.githubUrl });
    return { ...calculateCompatibility(input(viewer.accountId, viewer.githubId), input(other.id, other.githubId), this.now()),
      you: profile(you), other: profile(other) };
  }
}
