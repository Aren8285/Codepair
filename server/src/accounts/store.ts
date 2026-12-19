import { Collaborations } from './collaborations.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { AppError } from '../errors.js';
import type { Registration } from './validation.js';
import type { GithubIdentity } from './githubOAuth.js';
import { GithubCredentials } from './githubCredentials.js';
import { GithubEvidenceStore } from './githubEvidenceStore.js';
import type { GithubConnection, VerifiedGithubAccount } from './githubEvidenceTypes.js';
import type { CompatibilityProfile } from './compatibilityTypes.js';
import { AccountInvitations } from './accountInvitations.js';
import { GithubBrowserAuth, type BrowserGithubAttempt } from './githubBrowserAuth.js';

export const ACCOUNT_DATABASE = 'accounts.sqlite3';
export const ACCOUNT_SESSION_TTL = 7 * 24 * 60 * 60 * 1000;
export const GITHUB_ATTEMPT_TTL = 10 * 60 * 1000;

export interface Account {
  username: string;
  githubUsername: string;
  githubUrl: string;
  verification: 'pending' | 'verified';
  searchable: boolean;
  verifiedAt?: number;
  createdAt: number;
  invited?: boolean;
  githubOnly?: boolean;
}

interface AccountRow {
  id: string;
  username: string;
  password_hash: string;
  github_username: string;
  github_url: string;
  created_at: number;
  github_user_id: string | null;
  github_verified_at: number | null;
  github_link_locked?: number;
  github_only?: number;
}

export interface GithubAttempt {
  session_hash: string;
  expected_username: string;
  callback_url: string;
  code_verifier: string;
  expires_at: number;
  purpose: 'verify' | 'activity';
}

export function sessionHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function view(row: AccountRow): Account {
  const verified = row.github_user_id !== null && row.github_verified_at !== null;
  return { username: row.username, githubUsername: row.github_username, githubUrl: row.github_url,
    verification: verified ? 'verified' : 'pending', searchable: verified, createdAt: row.created_at,
    ...(verified ? { verifiedAt: row.github_verified_at! } : {}), ...(row.github_link_locked ? { invited: true } : {}), ...(row.github_only ? { githubOnly: true } : {}) };
}

export class AccountStore {
  readonly collaborations: Collaborations;
  readonly database: Database.Database;
  readonly githubCredentials: GithubCredentials;
  readonly githubEvidence: GithubEvidenceStore;
  readonly invitations: AccountInvitations;
  readonly browserGithub: GithubBrowserAuth;

  constructor(dataDir: string, private readonly now: () => number = Date.now) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const filename = path.join(dataDir, ACCOUNT_DATABASE);
    this.database = new Database(filename);
    try {
      if (process.platform !== 'win32') fs.chmodSync(filename, 0o600);
      this.database.pragma('journal_mode = WAL');
      this.database.pragma('foreign_keys = ON');
      this.database.pragma('busy_timeout = 5000');
      const version = Number(this.database.pragma('user_version', { simple: true }));
      if (version > 5) throw new Error('The account database requires a newer CodePair version.');
      if (version === 0) this.database.transaction(() => this.database.exec(`
        CREATE TABLE accounts (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL UNIQUE COLLATE NOCASE,
          password_hash TEXT NOT NULL,
          github_username TEXT NOT NULL,
          github_url TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE account_sessions (
          token_hash TEXT PRIMARY KEY,
          account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE INDEX account_sessions_account ON account_sessions(account_id);
        CREATE INDEX account_sessions_expiry ON account_sessions(expires_at);
        PRAGMA user_version = 1;
      `))();
      if (version < 2) this.database.transaction(() => this.database.exec(`
        ALTER TABLE accounts ADD COLUMN github_user_id TEXT;
        ALTER TABLE accounts ADD COLUMN github_verified_at INTEGER;
        CREATE UNIQUE INDEX accounts_github_identity ON accounts(github_user_id) WHERE github_user_id IS NOT NULL;
        CREATE TABLE github_verification_attempts (
          state_hash TEXT PRIMARY KEY,
          session_hash TEXT NOT NULL REFERENCES account_sessions(token_hash) ON DELETE CASCADE,
          binding_hash TEXT NOT NULL,
          expected_username TEXT NOT NULL,
          callback_url TEXT NOT NULL,
          code_verifier TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE INDEX github_attempt_session ON github_verification_attempts(session_hash);
        CREATE INDEX github_attempt_expiry ON github_verification_attempts(expires_at);
        PRAGMA user_version = 2;
      `))();
      if (version < 3) this.database.transaction(() => this.database.exec(`
        ALTER TABLE github_verification_attempts ADD COLUMN purpose TEXT NOT NULL DEFAULT 'verify' CHECK (purpose IN ('verify', 'activity'));
        CREATE TABLE github_credentials (
          account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
          version TEXT NOT NULL, ciphertext TEXT NOT NULL, iv TEXT NOT NULL, tag TEXT NOT NULL, expires_at INTEGER
        );
        CREATE TABLE github_evidence (
          account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
          snapshot_json TEXT, partial_json TEXT, attempted_at INTEGER, complete_at INTEGER,
          job_id TEXT, lease_until INTEGER, retry_at INTEGER NOT NULL DEFAULT 0, error_code TEXT, error_message TEXT
        );
        PRAGMA user_version = 3;
      `))();
      if (version < 4) this.database.transaction(() => this.database.exec(`
        ALTER TABLE accounts ADD COLUMN github_link_locked INTEGER NOT NULL DEFAULT 0 CHECK (github_link_locked IN (0, 1));
        CREATE TABLE account_invitations (
          id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
          creator_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          username TEXT NOT NULL COLLATE NOCASE, github_username TEXT NOT NULL, github_url TEXT NOT NULL,
          created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER, claimed_at INTEGER,
          claimed_account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL
        );
        CREATE INDEX account_invitation_creator ON account_invitations(creator_id);
        CREATE INDEX account_invitation_username ON account_invitations(username);
        PRAGMA user_version = 4;
      `))();
      if (version < 5) this.database.transaction(() => this.database.exec(`
        ALTER TABLE accounts ADD COLUMN github_only INTEGER NOT NULL DEFAULT 0 CHECK (github_only IN (0, 1));
        ALTER TABLE account_invitations ADD COLUMN mode TEXT NOT NULL DEFAULT 'password' CHECK (mode IN ('password', 'github'));
        CREATE TABLE github_browser_attempts (
          state_hash TEXT PRIMARY KEY, binding_hash TEXT NOT NULL, purpose TEXT NOT NULL CHECK (purpose IN ('signin', 'invitation')),
          code_verifier TEXT NOT NULL, callback_url TEXT NOT NULL, expires_at INTEGER NOT NULL,
          invitation_id TEXT REFERENCES account_invitations(id) ON DELETE CASCADE, invitation_token_hash TEXT,
          origin_session_hash TEXT REFERENCES account_sessions(token_hash) ON DELETE CASCADE
        );
        CREATE INDEX github_browser_expiry ON github_browser_attempts(expires_at);
        CREATE INDEX github_browser_binding ON github_browser_attempts(binding_hash);
        PRAGMA user_version = 5;
      `))();
    } catch (error) { this.database.close(); throw error; }
    this.githubCredentials = new GithubCredentials(this.database, dataDir, this.now);
    this.githubEvidence = new GithubEvidenceStore(this.database, this.now);
    this.collaborations = new Collaborations(this.database,this.now);
    this.invitations = new AccountInvitations(this.database, this.now);
    this.browserGithub = new GithubBrowserAuth(this.database, this.invitations, this.now);
  }

  credentials(username: string): AccountRow | undefined {
    return this.database.prepare('SELECT * FROM accounts WHERE username = ?').get(username) as AccountRow | undefined;
  }

  register(input: Registration, passwordHash: string, previousToken?: string): { account: Account; token: string } {
    return this.database.transaction(() => {
      this.invitations.assertUsernameAvailable(input.username);
      const row: AccountRow = { id: randomUUID(), username: input.username, password_hash: passwordHash,
        github_username: input.githubUsername, github_url: input.githubUrl, created_at: this.now(), github_user_id: null, github_verified_at: null };
      this.database.prepare(`INSERT INTO accounts (id, username, password_hash, github_username, github_url, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(row.id, row.username, row.password_hash, row.github_username, row.github_url, row.created_at);
      return { account: view(row), token: this.newSession(row.id, previousToken) };
    }).immediate();
  }

  invitationCreator(token: string): string { return this.liveSession(sessionHash(token)).id; }
  claimInvitation(inviteToken: string, passwordHash: string, previousToken?: string): { account: Account; token: string } {
    return this.database.transaction(() => {
      // Recheck after password hashing: revocation, replacement, expiry and
      // another claimant must all win over an outdated preview.
      const invitation = this.invitations.claimDetails(inviteToken);
      if (invitation.mode !== 'password') throw new AppError(409, 'INVITATION_GITHUB_REQUIRED', 'Approve GitHub to claim this invitation. No CodePair password is needed.');
      this.invitations.assertUsernameAvailable(invitation.username, invitation.id);
      const id = randomUUID();
      this.database.prepare(`INSERT INTO accounts (id, username, password_hash, github_username, github_url, created_at, github_link_locked)
        VALUES (?, ?, ?, ?, ?, ?, 1)`).run(id, invitation.username, passwordHash, invitation.github_username, invitation.github_url, this.now());
      this.invitations.consume(invitation.id, id);
      const token = this.newSession(id, previousToken);
      return { account: view(this.credentials(invitation.username)!), token };
    }).immediate();
  }

  login(row: AccountRow, previousToken?: string): { account: Account; token: string } {
    return this.database.transaction(() => ({ account: view(row), token: this.newSession(row.id, previousToken) }))();
  }

  finishBrowserGithub(attempt: BrowserGithubAttempt, identity: GithubIdentity, connection: GithubConnection): { account: Account; token: string } {
    return this.database.transaction(() => {
      if (attempt.expires_at <= this.now()) throw new AppError(401, 'GITHUB_STATE_EXPIRED', 'This GitHub approval has expired. Start again.');
      if (attempt.origin_session_hash) this.liveSession(attempt.origin_session_hash);
      const invitation = attempt.purpose === 'invitation' ? this.invitations.githubClaimDetails(attempt.invitation_id!, attempt.invitation_token_hash!) : null;
      if (invitation && identity.login !== invitation.github_username) throw new AppError(409, 'GITHUB_PROFILE_MISMATCH', 'Approve the GitHub profile named in the invitation.');
      let row = this.database.prepare('SELECT * FROM accounts WHERE github_user_id = ? AND github_verified_at IS NOT NULL').get(identity.id) as AccountRow | undefined;
      if (attempt.purpose === 'signin' && !row) throw new AppError(404, 'GITHUB_ACCOUNT_NOT_FOUND', 'No connected CodePair profile exists for this GitHub account. Open an invitation or create an account first.');
      if (row && invitation?.creator_id === row.id) throw new AppError(409, 'INVITATION_SELF', 'This invitation is for your own GitHub account. Invite another collaborator.');
      if (!row) {
        this.invitations.assertUsernameAvailable(invitation!.username, invitation!.id);
        const id = randomUUID();
        this.database.prepare(`INSERT INTO accounts (id, username, password_hash, github_username, github_url, created_at,
          github_user_id, github_verified_at, github_link_locked, github_only) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`)
          .run(id, invitation!.username, 'github-only', identity.login, `https://github.com/${identity.login}`, this.now(), identity.id, this.now());
        row = this.credentials(invitation!.username)!;
      } else {
        this.database.prepare('UPDATE accounts SET github_username = ?, github_url = ? WHERE id = ?').run(identity.login, `https://github.com/${identity.login}`, row.id);
        row = this.credentials(row.username)!;
      }
      this.githubCredentials.put(row.id, identity.id, connection);
      if (invitation) {
        this.database.prepare('UPDATE account_invitations SET username = ?, github_username = ?, github_url = ? WHERE id = ?').run(row.username, identity.login, `https://github.com/${identity.login}`, invitation.id);
        this.invitations.consume(invitation.id, row.id);
      }
      if (attempt.origin_session_hash) this.database.prepare('DELETE FROM account_sessions WHERE token_hash = ?').run(attempt.origin_session_hash);
      this.cancelGithubAttempts(row.id);
      return { account: view(row), token: this.newSession(row.id) };
    }).immediate();
  }

  private newSession(accountId: string, previousToken?: string): string {
    const now = this.now();
    this.database.prepare('DELETE FROM account_sessions WHERE expires_at <= ?').run(now);
    if (previousToken) this.logout(previousToken);
    // Keep at most ten signed-in devices per account, evicting the oldest.
    this.database.prepare(`DELETE FROM account_sessions WHERE token_hash IN (
      SELECT token_hash FROM account_sessions WHERE account_id = ? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET 9
    )`).run(accountId);
    const token = randomBytes(32).toString('base64url');
    this.database.prepare('INSERT INTO account_sessions VALUES (?, ?, ?, ?)')
      .run(sessionHash(token), accountId, now, now + ACCOUNT_SESSION_TTL);
    return token;
  }

  account(token?: string): Account | null {
    if (!token) return null;
    const row = this.database.prepare(`SELECT a.* FROM accounts a JOIN account_sessions s ON s.account_id = a.id
      WHERE s.token_hash = ? AND s.expires_at > ?`).get(sessionHash(token), this.now()) as AccountRow | undefined;
    if (!row) { this.logout(token); return null; }
    return view(row);
  }

  logout(token?: string): void {
    if (token) this.database.prepare('DELETE FROM account_sessions WHERE token_hash = ?').run(sessionHash(token));
  }

  unverifiedDeletionCredentials(token: string): { id: string; username: string; passwordHash: string } {
    const row = this.liveSession(sessionHash(token));
    if (row.github_user_id !== null || row.github_verified_at !== null) throw new AppError(409, 'ACCOUNT_ALREADY_VERIFIED', 'Only an unverified account can be deleted with this action.');
    return { id: row.id, username: row.username, passwordHash: row.password_hash };
  }

  deleteUnverifiedAccount(token: string, expected: { id: string; passwordHash: string }): void {
    this.database.transaction(() => {
      // Password verification is asynchronous. Recheck the live session,
      // password and verification state under the write lock before deletion.
      const current = this.unverifiedDeletionCredentials(token);
      if (current.id !== expected.id || current.passwordHash !== expected.passwordHash) throw new AppError(409, 'ACCOUNT_CHANGED', 'Your account changed. Check your account and try again.');
      const deleted = this.database.prepare('DELETE FROM accounts WHERE id = ? AND github_user_id IS NULL AND github_verified_at IS NULL').run(current.id);
      if (deleted.changes !== 1) throw new AppError(409, 'ACCOUNT_CHANGED', 'Your account changed. Check your account and try again.');
    }).immediate();
  }

  private liveSession(digest: string): AccountRow {
    const row = this.database.prepare(`SELECT a.* FROM accounts a JOIN account_sessions s ON s.account_id = a.id
      WHERE s.token_hash = ? AND s.expires_at > ?`).get(digest, this.now()) as AccountRow | undefined;
    if (!row) throw new AppError(401, 'ACCOUNT_AUTH_REQUIRED', 'Sign in again before verifying GitHub ownership.');
    return row;
  }

  beginGithub(token: string, callbackUrl: string, purpose: 'verify' | 'activity' = 'verify'): { state: string; binding: string; verifier: string; login: string } {
    return this.database.transaction(() => {
      const digest = sessionHash(token);
      const row = this.liveSession(digest);
      if (row.github_user_id && purpose === 'verify') throw new AppError(409, 'GITHUB_ALREADY_VERIFIED', 'This GitHub profile is already verified.');
      if (!row.github_user_id && purpose === 'activity') throw new AppError(403, 'GITHUB_VERIFICATION_REQUIRED', 'Verify GitHub ownership before connecting activity.');
      this.database.prepare('DELETE FROM github_verification_attempts WHERE expires_at <= ? OR session_hash = ?').run(this.now(), digest);
      const state = randomBytes(32).toString('base64url');
      const binding = randomBytes(32).toString('base64url');
      const verifier = randomBytes(48).toString('base64url');
      this.database.prepare(`INSERT INTO github_verification_attempts
        (state_hash, session_hash, binding_hash, expected_username, callback_url, code_verifier, expires_at, purpose)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(sessionHash(state), digest, sessionHash(binding), row.github_username,
          callbackUrl, verifier, this.now() + GITHUB_ATTEMPT_TTL, purpose);
      return { state, binding, verifier, login: row.github_username };
    })();
  }

  consumeGithub(state: string, binding: string): GithubAttempt | null {
    return this.database.transaction(() => {
      this.database.prepare('DELETE FROM github_verification_attempts WHERE expires_at <= ?').run(this.now());
      const attempt = this.database.prepare(`SELECT g.session_hash, g.expected_username, g.callback_url, g.code_verifier, g.expires_at, g.purpose
        FROM github_verification_attempts g JOIN account_sessions s ON s.token_hash = g.session_hash
        WHERE g.state_hash = ? AND g.binding_hash = ? AND s.expires_at > ?`)
        .get(sessionHash(state), sessionHash(binding), this.now()) as GithubAttempt | undefined;
      if (!attempt) return null;
      this.database.prepare('DELETE FROM github_verification_attempts WHERE state_hash = ?').run(sessionHash(state));
      return attempt;
    })();
  }

  verifyGithub(attempt: GithubAttempt, identity: GithubIdentity, connection?: GithubConnection): Account {
    return this.database.transaction(() => {
      const row = this.liveSession(attempt.session_hash);
      if (attempt.expires_at <= this.now()) throw new AppError(401, 'GITHUB_STATE_EXPIRED', 'Verification expired. Please try again.');
      if (attempt.purpose === 'activity' ? row.github_user_id !== identity.id :
        row.github_username !== attempt.expected_username || identity.login !== attempt.expected_username) {
        throw new AppError(409, 'GITHUB_PROFILE_MISMATCH', 'Sign in to the GitHub account matching your saved profile link.');
      }
      const other = this.database.prepare('SELECT id FROM accounts WHERE github_user_id = ? AND id <> ?').get(identity.id, row.id);
      if (other) throw new AppError(409, 'GITHUB_ALREADY_LINKED', 'That GitHub account is already verified by another CodePair account.');
      if (row.github_user_id && row.github_user_id !== identity.id) throw new AppError(409, 'GITHUB_PROFILE_MISMATCH', 'The GitHub identity has changed.');
      this.database.prepare('UPDATE accounts SET github_user_id = ?, github_verified_at = COALESCE(github_verified_at, ?), github_username = ?, github_url = ? WHERE id = ?')
        .run(identity.id, this.now(), identity.login, `https://github.com/${identity.login}`, row.id);
      if (connection) this.githubCredentials.put(row.id, identity.id, connection);
      this.cancelGithubAttempts(row.id);
      return view(this.credentials(row.username)!);
    })();
  }

  verifiedIdentity(token: string): VerifiedGithubAccount { return this.verifiedSessionHash(sessionHash(token)); }
  compatibilityTarget(username: string): (CompatibilityProfile & { id: string; githubId: string }) | null {
    const row = this.database.prepare(`SELECT id, username, github_username, github_url, github_user_id FROM accounts
      WHERE username = ? AND github_user_id IS NOT NULL AND github_verified_at IS NOT NULL`).get(username) as
      { id: string; username: string; github_username: string; github_url: string; github_user_id: string } | undefined;
    return row ? { id: row.id, username: row.username, githubUsername: row.github_username, githubUrl: row.github_url, githubId: row.github_user_id } : null;
  }
  compatibilityProfile(accountId: string): CompatibilityProfile {
    const row = this.database.prepare('SELECT username, github_username, github_url FROM accounts WHERE id = ?').get(accountId) as
      { username: string; github_username: string; github_url: string } | undefined;
    if (!row) throw new AppError(401, 'ACCOUNT_AUTH_REQUIRED', 'Sign in to compare CodePair profiles.');
    return { username: row.username, githubUsername: row.github_username, githubUrl: row.github_url };
  }
  verifiedSessionHash(digest: string): VerifiedGithubAccount {
    const row = this.liveSession(digest);
    if (!row.github_user_id || row.github_verified_at === null) throw new AppError(403, 'GITHUB_VERIFICATION_REQUIRED', 'Verify GitHub ownership before collecting activity.');
    return { accountId: row.id, githubId: row.github_user_id, login: row.github_username };
  }

  changeGithub(token: string, github: { githubUsername: string; githubUrl: string }): Account {
    return this.database.transaction(() => {
      const row = this.liveSession(sessionHash(token));
      if (row.github_user_id) throw new AppError(409, 'GITHUB_ALREADY_VERIFIED', 'A verified GitHub identity cannot be changed here.');
      if (row.github_link_locked) throw new AppError(409, 'INVITATION_PROFILE_LOCKED', 'This invitation is for the saved GitHub profile. Ask the sender for a new invitation if the link is incorrect.');
      this.database.prepare('UPDATE accounts SET github_username = ?, github_url = ? WHERE id = ?').run(github.githubUsername, github.githubUrl, row.id);
      this.cancelGithubAttempts(row.id);
      return view(this.credentials(row.username)!);
    })();
  }

  private cancelGithubAttempts(accountId: string): void {
    this.database.prepare(`DELETE FROM github_verification_attempts WHERE session_hash IN
      (SELECT token_hash FROM account_sessions WHERE account_id = ?)`).run(accountId);
  }

  close(): void { this.database.close(); }
}
