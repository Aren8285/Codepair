import { ProjectInvites } from './projectInvites.js';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { AppError } from '../errors.js';
import type { VerifiedGithubAccount } from './githubEvidenceTypes.js';

export class Collaborations {
  readonly projects: ProjectInvites;
  constructor(private db: Database.Database, private now: () => number) {
    this.projects = new ProjectInvites(now);
    db.exec(`CREATE TABLE IF NOT EXISTS collaboration_requests (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      sender TEXT NOT NULL, recipient TEXT NOT NULL, recipient_login TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','accepted','declined')),
      updated INTEGER NOT NULL, CHECK(sender <> recipient)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS collaboration_pair ON collaboration_requests(min(sender,recipient), max(sender,recipient));
    CREATE INDEX IF NOT EXISTS collaboration_recipient ON collaboration_requests(recipient);
    CREATE INDEX IF NOT EXISTS collaboration_sender ON collaboration_requests(sender);`);
  }

  prepareProject(user:string,id:unknown) {
    const row=typeof id==='string' && this.db.prepare(`SELECT sender,recipient FROM collaboration_requests
      WHERE id=? AND status='accepted' AND (sender=? OR recipient=?)`).get(id,user,user) as {sender:string;recipient:string}|undefined;
    const peer=this.list(user).find(item=>item.id===id);
    if (!row || !peer) throw new AppError(403,'ACCEPTANCE_REQUIRED','Choose an accepted collaborator.');
    return this.projects.prepare(user,row.sender===user ? row.recipient : row.sender,peer.login,peer.id);
  }

  list(githubId: string) {
    return this.db.prepare(`SELECT r.id,r.status,r.updated,
      CASE WHEN sender=? THEN 'sent' ELSE 'received' END AS direction,
      CASE WHEN sender=? THEN coalesce(b.github_username,recipient_login) ELSE a.github_username END AS login
      FROM collaboration_requests r JOIN accounts a ON r.owner=a.id AND a.github_user_id=r.sender
      LEFT JOIN accounts b ON b.github_user_id=r.recipient
      WHERE sender=? OR recipient=? ORDER BY (status='pending') DESC, updated DESC`)
      .all(githubId,githubId,githubId,githubId) as {id:string; status:string; updated:number; direction:string; login:string}[];
  }

  send(owner: VerifiedGithubAccount, target: { githubId: string; githubUsername: string }) {
    if (owner.githubId === target.githubId) throw new AppError(400,'SELF_REQUEST','Choose another developer.');
    const result = this.db.prepare(`INSERT INTO collaboration_requests
      (id,owner,sender,recipient,recipient_login,status,updated) VALUES (?,?,?,?,?,'pending',?)
      ON CONFLICT DO NOTHING`).run(randomUUID(),owner.accountId,owner.githubId,target.githubId,target.githubUsername,this.now());
    if (!result.changes) throw new AppError(409,'REQUEST_EXISTS','A request already exists. Check your collaboration requests.');
  }

  decide(githubId: string, id: unknown, decision: unknown) {
    if (typeof id !== 'string' || (decision !== 'accepted' && decision !== 'declined'))
      throw new AppError(400,'INVALID_INPUT','Choose Accept or Decline.');
    const result = this.db.prepare(`UPDATE collaboration_requests SET status=?,updated=?
      WHERE id=? AND recipient=? AND status='pending'`).run(decision,this.now(),id,githubId);
    if (!result.changes) throw new AppError(409,'REQUEST_UNAVAILABLE','This request is no longer pending.');
  }
}
