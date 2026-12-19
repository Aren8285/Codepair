import { createHash, randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import { AppError } from '../errors.js';
import type { AccountInvitations } from './accountInvitations.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export interface BrowserGithubAttempt {
  purpose: 'signin' | 'invitation'; code_verifier: string; callback_url: string; expires_at: number;
  invitation_id: string | null; invitation_token_hash: string | null; origin_session_hash: string | null;
}
export class GithubBrowserAuth {
  constructor(private readonly db: Database.Database, private readonly invitations: AccountInvitations, private readonly now: () => number) {}
  begin(purpose: BrowserGithubAttempt['purpose'], callbackUrl: string, inviteToken?: string, originToken?: string, previousBinding?: string) {
    return this.db.transaction(() => {
      this.db.prepare('DELETE FROM github_browser_attempts WHERE expires_at <= ?').run(this.now());
      if (previousBinding) this.db.prepare('DELETE FROM github_browser_attempts WHERE binding_hash = ?').run(hash(previousBinding));
      const count = this.db.prepare('SELECT COUNT(*) AS count FROM github_browser_attempts').get() as { count: number };
      if (count.count >= 4096) throw new AppError(429, 'AUTH_RATE_LIMITED', 'GitHub sign-in is busy. Try again shortly.');
      const invitation = purpose === 'invitation' ? this.invitations.claimDetails(inviteToken ?? '') : null;
      if (invitation && invitation.mode !== 'github') throw new AppError(409, 'INVITATION_PASSWORD_REQUIRED', 'Use the password form for this existing invitation.');
      const origin = originToken ? this.db.prepare('SELECT token_hash FROM account_sessions WHERE token_hash = ? AND expires_at > ?').get(hash(originToken), this.now()) as { token_hash: string } | undefined : undefined;
      const state = randomBytes(32).toString('base64url'); const binding = randomBytes(32).toString('base64url'); const verifier = randomBytes(48).toString('base64url');
      this.db.prepare(`INSERT INTO github_browser_attempts (state_hash, binding_hash, purpose, code_verifier, callback_url, expires_at,
        invitation_id, invitation_token_hash, origin_session_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(hash(state), hash(binding), purpose, verifier, callbackUrl, this.now() + 600_000, invitation?.id ?? null, invitation?.token_hash ?? null, origin?.token_hash ?? null);
      return { state, binding, verifier, login: invitation?.github_username ?? '' };
    }).immediate();
  }
  consume(state: string, binding: string): BrowserGithubAttempt | null {
    return this.db.transaction(() => {
      this.db.prepare('DELETE FROM github_browser_attempts WHERE expires_at <= ?').run(this.now());
      const row = this.db.prepare(`SELECT purpose, code_verifier, callback_url, expires_at, invitation_id, invitation_token_hash, origin_session_hash
        FROM github_browser_attempts WHERE state_hash = ? AND binding_hash = ?`).get(hash(state), hash(binding)) as BrowserGithubAttempt | undefined;
      if (!row) return null;
      this.db.prepare('DELETE FROM github_browser_attempts WHERE state_hash = ?').run(hash(state)); return row;
    }).immediate();
  }
}
