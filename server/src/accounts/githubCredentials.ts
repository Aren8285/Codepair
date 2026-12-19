import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { AppError } from '../errors.js';
import type { GithubConnection } from './githubEvidenceTypes.js';

export const GITHUB_KEY_FILE = 'github-oauth.key';
interface CredentialRow { version: string; ciphertext: string; iv: string; tag: string; expires_at: number | null }

/** The key stays in the host's private data directory, independently of SQLite.
 * Authenticated encryption also binds each credential to its CodePair/GitHub IDs.
 */
export class GithubCredentials {
  private keyBytes: Buffer | undefined;
  constructor(private readonly database: Database.Database, private readonly dataDir: string, private readonly now: () => number) {}

  private key(): Buffer {
    if (this.keyBytes) return this.keyBytes;
    const filename = path.join(this.dataDir, GITHUB_KEY_FILE);
    try { fs.writeFileSync(filename, randomBytes(32), { flag: 'wx', mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    if (!fs.lstatSync(filename).isFile()) throw new Error('The GitHub credential key must be a regular private file.');
    const key = fs.readFileSync(filename);
    if (key.length !== 32) throw new Error('The GitHub credential key is invalid.');
    this.keyBytes = key;
    return key;
  }

  put(accountId: string, githubId: string, connection: GithubConnection): void {
    if (connection.scope !== '') throw new AppError(403, 'GITHUB_PUBLIC_SCOPE_REQUIRED', 'Reconnect GitHub with public-only access.');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key(), iv);
    cipher.setAAD(Buffer.from(`${accountId}:${githubId}`));
    const ciphertext = Buffer.concat([cipher.update(connection.accessToken, 'utf8'), cipher.final()]);
    this.database.prepare(`INSERT INTO github_credentials (account_id, version, ciphertext, iv, tag, expires_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET version = excluded.version,
      ciphertext = excluded.ciphertext, iv = excluded.iv, tag = excluded.tag, expires_at = excluded.expires_at`)
      .run(accountId, randomUUID(), ciphertext.toString('base64'), iv.toString('base64'), cipher.getAuthTag().toString('base64'), connection.expiresAt);
  }

  get(accountId: string, githubId: string): (GithubConnection & { version: string }) | null {
    const row = this.database.prepare('SELECT version, ciphertext, iv, tag, expires_at FROM github_credentials WHERE account_id = ?').get(accountId) as CredentialRow | undefined;
    if (!row) return null;
    if (row.expires_at !== null && row.expires_at <= this.now()) { this.remove(accountId, row.version); return null; }
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key(), Buffer.from(row.iv, 'base64'));
      decipher.setAAD(Buffer.from(`${accountId}:${githubId}`)); decipher.setAuthTag(Buffer.from(row.tag, 'base64'));
      const accessToken = Buffer.concat([decipher.update(Buffer.from(row.ciphertext, 'base64')), decipher.final()]).toString('utf8');
      if (!accessToken || accessToken.length > 4096 || /[\s\x00-\x1f\x7f]/.test(accessToken)) throw new Error('Invalid stored credential.');
      return { accessToken, expiresAt: row.expires_at, scope: '', version: row.version };
    } catch {
      // A missing/changed key or damaged row needs reconnection, never plaintext
      // fallback. Existing public snapshots are deliberately retained.
      this.remove(accountId, row.version); return null;
    }
  }

  remove(accountId: string, version: string): void {
    this.database.prepare('DELETE FROM github_credentials WHERE account_id = ? AND version = ?').run(accountId, version);
  }
}
