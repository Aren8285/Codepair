import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { AppError } from '../errors.js';
import type { GithubEvidenceSnapshot, GithubEvidenceView } from './githubEvidenceTypes.js';
import { decodeGithubSnapshot } from './githubSnapshot.js';

export const EVIDENCE_FRESHNESS_MS = 24 * 60 * 60 * 1000;
export const EVIDENCE_REFRESH_COOLDOWN = 5 * 60 * 1000;
export const EVIDENCE_JOB_LEASE_MS = 150_000;
interface EvidenceRow {
  snapshot_json: string | null; partial_json: string | null; attempted_at: number | null; complete_at: number | null;
  job_id: string | null; lease_until: number | null; retry_at: number;
  error_code: string | null; error_message: string | null;
}

export class GithubEvidenceStore {
  constructor(private readonly database: Database.Database, private readonly now: () => number) {}
  private row(accountId: string): EvidenceRow | undefined {
    return this.database.prepare('SELECT * FROM github_evidence WHERE account_id = ?').get(accountId) as EvidenceRow | undefined;
  }
  view(accountId: string, connected: boolean): GithubEvidenceView {
    const row = this.row(accountId);
    const full = decodeGithubSnapshot(row?.snapshot_json ?? null);
    const partial = decodeGithubSnapshot(row?.partial_json ?? null);
    const current = full ?? partial;
    const running = Boolean(row?.job_id && row.lease_until! > this.now());
    const interrupted = Boolean(row?.job_id && !running);
    const lastError = interrupted ? { code: 'GITHUB_REFRESH_INTERRUPTED', message: 'The previous refresh did not finish. You can try again.' }
      : row?.error_code ? { code: row.error_code, message: row.error_message! } : null;
    return { status: !connected ? 'connect_required' : running ? 'refreshing' : lastError ? (partial ? 'partial' : 'error') : current ? (current.complete ? 'ready' : 'partial') : 'empty',
      snapshot: current, connected, stale: Boolean(current && this.now() - current.fetchedAt >= EVIDENCE_FRESHNESS_MS),
      showingPrevious: Boolean(current && lastError && (full || lastError.code !== 'GITHUB_DATA_INCOMPLETE')), lastAttemptAt: row?.attempted_at ?? null, lastCompleteAt: row?.complete_at ?? null,
      nextRefreshAt: interrupted ? 0 : row?.retry_at ?? 0, lastError,
      latestIssues: lastError?.code === 'GITHUB_DATA_INCOMPLETE' ? partial?.issues ?? [] : [] };
  }
  begin(accountId: string): string | null {
    return this.database.transaction(() => {
      const row = this.row(accountId);
      if (row?.job_id && row.lease_until! > this.now()) return null;
      if (!row?.job_id && row && row.retry_at > this.now()) throw new AppError(429, 'GITHUB_REFRESH_COOLDOWN', 'Please wait before refreshing GitHub activity again.');
      const id = randomUUID();
      this.database.prepare(`INSERT INTO github_evidence (account_id, attempted_at, job_id, lease_until, retry_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET attempted_at = excluded.attempted_at,
        job_id = excluded.job_id, lease_until = excluded.lease_until, retry_at = excluded.retry_at`)
        .run(accountId, this.now(), id, this.now() + EVIDENCE_JOB_LEASE_MS, this.now() + EVIDENCE_REFRESH_COOLDOWN);
      return id;
    })();
  }
  complete(accountId: string, jobId: string, result: GithubEvidenceSnapshot): void {
    const retryAt = Math.max(this.row(accountId)?.retry_at ?? 0, ...result.issues.map(issue => issue.retryAt ?? 0));
    if (result.complete) {
      this.database.prepare(`UPDATE github_evidence SET snapshot_json = ?, partial_json = NULL, complete_at = ?,
        job_id = NULL, lease_until = NULL, retry_at = ?, error_code = NULL, error_message = NULL WHERE account_id = ? AND job_id = ?`)
        .run(JSON.stringify(result), this.now(), retryAt, accountId, jobId);
    } else {
      this.database.prepare(`UPDATE github_evidence SET partial_json = ?, job_id = NULL, lease_until = NULL,
        retry_at = ?, error_code = 'GITHUB_DATA_INCOMPLETE', error_message = ? WHERE account_id = ? AND job_id = ?`)
        .run(JSON.stringify(result), retryAt, 'The latest GitHub refresh is incomplete. Counts may be missing or lower bounds.', accountId, jobId);
    }
  }
  fail(accountId: string, jobId: string, code: string, message: string, retryAt = 0): void {
    this.database.prepare(`UPDATE github_evidence SET job_id = NULL, lease_until = NULL, error_code = ?, error_message = ?,
      retry_at = CASE WHEN ? = 'GITHUB_REFRESH_INTERRUPTED' THEN 0 ELSE max(retry_at, ?) END
      WHERE account_id = ? AND job_id = ?`).run(code, message, code, retryAt, accountId, jobId);
  }
  reconnected(accountId: string): void {
    this.database.prepare(`UPDATE github_evidence SET retry_at = 0, error_code = NULL, error_message = NULL WHERE account_id = ?`).run(accountId);
  }
}
