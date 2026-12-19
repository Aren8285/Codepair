import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { AppError } from '../errors.js';

export const ACCOUNT_INVITATION_TTL = 7 * 24 * 60 * 60 * 1000;
export interface AccountInvitation {
  id: string; username: string; githubUsername: string; githubUrl: string;
  status: 'pending' | 'expired' | 'revoked' | 'claimed'; createdAt: number; expiresAt: number; claimedAt: number | null;
  mode: 'password' | 'github';
}
export interface InvitationPreview { username: string; githubUsername: string; githubUrl: string; invitedBy: string; expiresAt: number; mode: 'password' | 'github' }
interface InvitationRow {
  id: string; token_hash: string; creator_id: string; username: string; github_username: string; github_url: string;
  created_at: number; expires_at: number; revoked_at: number | null; claimed_at: number | null; claimed_account_id: string | null;
  mode: 'password' | 'github';
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const unavailable = () => new AppError(410, 'INVITATION_UNAVAILABLE', 'This invitation is invalid, expired, revoked or already claimed. Ask the sender for a new invitation.');

export class AccountInvitations {
  constructor(private readonly db: Database.Database, private readonly now: () => number) {}
  private view(row: InvitationRow): AccountInvitation {
    return { id: row.id, username: row.username, githubUsername: row.github_username, githubUrl: row.github_url,
      status: row.claimed_at !== null ? 'claimed' : row.revoked_at !== null ? 'revoked' : row.expires_at <= this.now() ? 'expired' : 'pending',
      createdAt: row.created_at, expiresAt: row.expires_at, claimedAt: row.claimed_at, mode: row.mode };
  }
  assertUsernameAvailable(username: string, excludeId = ''): void {
    if (this.db.prepare('SELECT 1 FROM accounts WHERE username = ?').get(username) || this.db.prepare(`SELECT 1 FROM account_invitations
      WHERE username = ? AND id <> ? AND claimed_at IS NULL AND revoked_at IS NULL AND expires_at > ?`).get(username, excludeId, this.now())) {
      throw new AppError(409, 'USERNAME_TAKEN', 'That CodePair username is already taken or reserved by an invitation.');
    }
  }
  private capacity(creatorId: string, excludeId = ''): void {
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM account_invitations WHERE creator_id = ? AND id <> ?
      AND claimed_at IS NULL AND revoked_at IS NULL AND expires_at > ?`).get(creatorId, excludeId, this.now()) as { count: number };
    if (row.count >= 20) throw new AppError(409, 'INVITATION_LIMIT', 'You already have 20 active invitations. Revoke an unused invitation before creating another.');
  }
  private owned(id: string, creatorId: string): InvitationRow {
    const row = this.db.prepare('SELECT * FROM account_invitations WHERE id = ? AND creator_id = ?').get(id, creatorId) as InvitationRow | undefined;
    if (!row) throw new AppError(404, 'INVITATION_NOT_FOUND', 'Invitation not found.');
    return row;
  }
  list(creatorId: string): AccountInvitation[] {
    const rows = this.db.prepare(`SELECT * FROM account_invitations WHERE creator_id = ? ORDER BY
      CASE WHEN claimed_at IS NULL AND revoked_at IS NULL AND expires_at > ? THEN 0 ELSE 1 END,
      created_at DESC, id DESC LIMIT 50`).all(creatorId, this.now()) as InvitationRow[];
    return rows.map(row => this.view(row));
  }
  create(creatorId: string, input: { username: string; githubUsername: string; githubUrl: string }, mode: 'password' | 'github' = 'password') {
    return this.db.transaction(() => {
      this.assertUsernameAvailable(input.username); this.capacity(creatorId);
      const token = randomBytes(32).toString('base64url'); const id = randomUUID();
      this.db.prepare(`INSERT INTO account_invitations (id, token_hash, creator_id, username, github_username, github_url, created_at, expires_at, mode)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, digest(token), creatorId, input.username, input.githubUsername, input.githubUrl, this.now(), this.now() + ACCOUNT_INVITATION_TTL, mode);
      return { invitation: this.view(this.owned(id, creatorId)), token };
    }).immediate();
  }
  createGithub(creatorId: string, github: { githubUsername: string; githubUrl: string }) {
    return this.db.transaction(() => {
      const base = (github.githubUsername.length < 7 ? `github-${github.githubUsername}` : github.githubUsername).slice(0, 15);
      for (let attempt = 0; attempt < 8; attempt++) {
        const username = attempt === 0 ? base : `${base.slice(0, 8)}-${randomBytes(3).toString('hex')}`;
        try { this.assertUsernameAvailable(username); }
        catch (error) { if (error instanceof AppError && error.code === 'USERNAME_TAKEN') continue; throw error; }
        return this.create(creatorId, { username, ...github }, 'github');
      }
      throw new AppError(409, 'USERNAME_TAKEN', 'Could not assign an available profile handle. Please try again.');
    }).immediate();
  }
  renew(id: string, creatorId: string) {
    return this.db.transaction(() => {
      const row = this.owned(id, creatorId);
      if (row.claimed_at !== null) throw new AppError(409, 'INVITATION_CLAIMED', 'The recipient has claimed this account. You cannot replace their invitation or change their account.');
      this.assertUsernameAvailable(row.username, id); this.capacity(creatorId, id);
      const token = randomBytes(32).toString('base64url');
      this.db.prepare('UPDATE account_invitations SET token_hash = ?, expires_at = ?, revoked_at = NULL WHERE id = ?').run(digest(token), this.now() + ACCOUNT_INVITATION_TTL, id);
      return { invitation: this.view(this.owned(id, creatorId)), token };
    }).immediate();
  }
  revoke(id: string, creatorId: string): AccountInvitation {
    return this.db.transaction(() => {
      const row = this.owned(id, creatorId);
      if (row.claimed_at !== null) throw new AppError(409, 'INVITATION_CLAIMED', 'The recipient has claimed this account. Invitations no longer control it.');
      this.db.prepare('UPDATE account_invitations SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').run(this.now(), id);
      return this.view(this.owned(id, creatorId));
    }).immediate();
  }
  claimDetails(token: string): InvitationRow {
    if (!/^[a-zA-Z0-9_-]{43}$/.test(token)) throw unavailable();
    const row = this.db.prepare(`SELECT * FROM account_invitations WHERE token_hash = ? AND claimed_at IS NULL
      AND revoked_at IS NULL AND expires_at > ?`).get(digest(token), this.now()) as InvitationRow | undefined;
    if (!row) throw unavailable();
    return row;
  }
  githubClaimDetails(id: string, tokenHash: string): InvitationRow {
    const row = this.db.prepare(`SELECT * FROM account_invitations WHERE id = ? AND token_hash = ? AND mode = 'github'
      AND claimed_at IS NULL AND revoked_at IS NULL AND expires_at > ?`).get(id, tokenHash, this.now()) as InvitationRow | undefined;
    if (!row) throw unavailable();
    return row;
  }
  preview(token: string): InvitationPreview {
    const row = this.claimDetails(token);
    const creator = this.db.prepare('SELECT username FROM accounts WHERE id = ?').get(row.creator_id) as { username: string };
    return { username: row.username, githubUsername: row.github_username, githubUrl: row.github_url, invitedBy: creator.username, expiresAt: row.expires_at, mode: row.mode };
  }
  consume(id: string, accountId: string): void {
    this.db.prepare('UPDATE account_invitations SET claimed_at = ?, claimed_account_id = ? WHERE id = ?').run(this.now(), accountId, id);
  }
}
