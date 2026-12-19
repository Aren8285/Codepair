import { AppError } from '../errors.js';
import type { AccountStore } from './store.js';
import { GithubEvidenceCollector, GithubEvidenceError } from './githubEvidenceCollector.js';
import type { GithubEvidenceView, VerifiedGithubAccount } from './githubEvidenceTypes.js';

export class GithubEvidenceService {
  private readonly jobs = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  private closing = false;
  constructor(private readonly store: AccountStore, private readonly fetcher: typeof fetch = fetch, private readonly now: () => number = Date.now) {}

  view(owner: VerifiedGithubAccount): GithubEvidenceView {
    return this.store.githubEvidence.view(owner.accountId, Boolean(this.store.githubCredentials.get(owner.accountId, owner.githubId)));
  }
  refresh(owner: VerifiedGithubAccount): GithubEvidenceView {
    if (this.closing) throw new AppError(503, 'GITHUB_REFRESH_BUSY', 'The host is stopping. Try again after it restarts.');
    if (this.jobs.has(owner.accountId)) return this.view(owner);
    if (this.jobs.size >= 2) throw new AppError(503, 'GITHUB_REFRESH_BUSY', 'GitHub refreshes are busy. Try again shortly.');
    const connection = this.store.githubCredentials.get(owner.accountId, owner.githubId);
    if (!connection) throw new AppError(409, 'GITHUB_CONNECTION_REQUIRED', 'Connect GitHub activity to collect or refresh your public evidence.');
    const id = this.store.githubEvidence.begin(owner.accountId);
    if (!id) return this.view(owner);
    const controller = new AbortController();
    const promise = this.run(owner, id, connection.accessToken, connection.version, controller.signal)
      .finally(() => this.jobs.delete(owner.accountId));
    this.jobs.set(owner.accountId, { controller, promise });
    void promise.catch(() => {}); // Shutdown awaits every job; failures are reflected in the stored status.
    return this.view(owner);
  }
  private async run(owner: VerifiedGithubAccount, jobId: string, token: string, credentialVersion: string, signal: AbortSignal): Promise<void> {
    try {
      const result = await new GithubEvidenceCollector(this.fetcher, { now: this.now }).collect(owner.githubId, token, signal);
      this.store.githubEvidence.complete(owner.accountId, jobId, result);
    } catch (error) {
      const known = error instanceof GithubEvidenceError ? error : new GithubEvidenceError('GITHUB_REFRESH_FAILED', 'The refresh could not be completed. Your saved evidence is retained.');
      if (['GITHUB_CONNECTION_REQUIRED', 'GITHUB_PUBLIC_SCOPE_REQUIRED', 'GITHUB_IDENTITY_CHANGED'].includes(known.code)) {
        this.store.githubCredentials.remove(owner.accountId, credentialVersion);
      }
      this.store.githubEvidence.fail(owner.accountId, jobId, known.code, known.message, known.retryAt);
    }
  }
  async reconnected(owner: VerifiedGithubAccount): Promise<void> {
    const job = this.jobs.get(owner.accountId);
    if (job) { job.controller.abort(); await Promise.allSettled([job.promise]); }
    this.store.githubEvidence.reconnected(owner.accountId);
  }
  async close(): Promise<void> {
    this.closing = true;
    for (const job of this.jobs.values()) job.controller.abort();
    await Promise.allSettled([...this.jobs.values()].map(job => job.promise));
  }
}
