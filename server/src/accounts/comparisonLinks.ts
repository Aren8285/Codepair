import { mountInbox } from './remoteInbox.js';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import express from 'express';
import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from '../errors.js';
import { startTunnel, type Tunnel } from '../tunnel.js';
import { GITHUB_CALLBACK_PATH, GithubOAuthClient, type GithubOAuthConfig } from './githubOAuth.js';
import { GithubEvidenceCollector } from './githubEvidenceCollector.js';
import type { VerifiedGithubAccount, GithubEvidenceSnapshot } from './githubEvidenceTypes.js';
import type { GithubEvidenceService } from './githubEvidenceService.js';
import type { AccountStore } from './store.js';
import { calculateCompatibility } from './compatibility.js';
import { comparisonPage } from './comparisonPage.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
type Status = 'pending' | 'waiting' | 'collecting' | 'ready' | 'failed';
interface Invite {
  receipt?: { hash: string; until: number };
  id: string; owner: VerifiedGithubAccount; expiresAt: number; status: Status;
  controller: AbortController; message?: string;
  attempt?: { stateHash: string; bindingHash: string; verifier: string; expiresAt: number };
}
const day = 86400000;
const random = () => randomBytes(32).toString('base64url');
const receiptCookie = '__Host-cp-result';
const bindingCookie = '__Host-codepair-compare';
const cookieOptions = { httpOnly: true, secure: true, sameSite: 'lax' as const, path: '/' };

function summary(result: import('./compatibilityTypes.js').CompatibilityResult) {
  const limited = result.status === 'insufficient_evidence';
  const score = result.score ?? (limited ? Math.round(result.factors.reduce((sum,f) => sum + (f.points ?? 0),0)) : null);
  return { sender: result.you.githubUsername, score, limited, provisional: result.status === 'provisional' };
}

export class ComparisonLinks {
  private readonly links = new Map<string, Invite>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly instanceId = random();
  private listener?: Server;
  private tunnel?: Tunnel;
  private opening?: Promise<string>;
  private stopped = false;
  private initialized = false;
  private readonly client: GithubOAuthClient;
  readonly publicApp = express();

  constructor(private readonly store: () => AccountStore, private readonly evidence: () => GithubEvidenceService,
    private readonly config: GithubOAuthConfig, private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly openTunnel = (port: number) => startTunnel('ngrok', port, { error: () => {} }, true),
    private readonly collect = (id: string, access: string, signal: AbortSignal) =>
      new GithubEvidenceCollector(fetcher, { now }).collect(id, access, signal),
    private readonly fetchPublicPage: typeof fetch = fetch) {
    this.client = new GithubOAuthClient({ ...config, callbackUrl: config.comparisonOrigin + GITHUB_CALLBACK_PATH }, fetcher, now);
    // This listener has no session middleware, static directories, proxy or room APIs.
    const app = this.publicApp;
    app.disable('x-powered-by');
    app.use((_req, res, next) => {
      res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' });
      next();
    });
    if (config.comparisonOrigin) mountInbox(app, config.comparisonOrigin, this.client, this.store, now, id => this.received(id));
    app.get(['/', '/compare'], (_req, res) => {
      const nonce = randomBytes(20).toString('base64url');
      res.set('Content-Security-Policy', `default-src 'none'; connect-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
      res.set('X-CodePair-Comparison-Instance', this.instanceId);
      res.type('html').send(comparisonPage(nonce));
    });
    app.post(['/preview', '/begin'], express.json({ limit: '1kb' }), (req, res) => {
      const token = req.body?.token;
      const invite = typeof token === 'string' && /^[\w-]{43}$/.test(token) ? this.links.get(digest(token)) : undefined;
      if (!invite || invite.expiresAt <= now()) { res.status(410).end(); return; }
      this.expireAttempt(invite);
      if (req.path === '/preview') { res.json({ sender: invite.owner.login, status: invite.status }); return; }
      if (!config.comparisonOrigin || req.headers.origin !== config.comparisonOrigin || invite.status !== 'pending') {
        res.status(409).end(); return;
      }
      const state = random(), binding = random(), verifier = randomBytes(48).toString('base64url');
      invite.attempt = { stateHash: digest(state), bindingHash: digest(binding), verifier, expiresAt: now() + 600000 };
      invite.status = 'waiting';
      res.cookie(bindingCookie, binding, { ...cookieOptions, maxAge: 600000 });
      res.json({ authorizationUrl: this.client.authorize(state, verifier, '') });
    });
    // Only the browser that completed OAuth receives this short-lived result cookie.
    app.post('/result', (req,res) => {
      if (!config.comparisonOrigin || req.headers.origin !== config.comparisonOrigin) { res.status(403).end(); return; }
      const cookies = (req.headers.cookie ?? '').split(';').map(s => s.trim()).filter(s => s.startsWith(receiptCookie+'='));
      if (cookies.length !== 1) { res.status(401).end(); return; }
      const hash = digest(cookies[0]!.slice(receiptCookie.length+1));
      const link = [...this.links.values()].find(i => i.receipt?.hash === hash);
      if (!link?.receipt || now() >= Math.min(link.receipt.until,link.expiresAt)) { res.status(410).end(); return; }
      if (link.status !== 'ready') { res.json({status:link.status}); return; }
      const row = this.db().prepare('SELECT result FROM collaboration_results WHERE owner=? AND id=?')
        .get(link.owner.accountId,link.id) as {result:string}|undefined;
      if (!row) { res.status(410).end(); return; }
      res.json({status:'ready', ...summary(JSON.parse(row.result))});
    });
    app.get(GITHUB_CALLBACK_PATH, (req, res) => {
      const finish = (result: string) => res.redirect(303, '/compare?result=' + result);
      const { state, code, error } = req.query;
      if (typeof state !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(state)) { finish('invalid'); return; }
      const stateHash = digest(state);
      const link = [...this.links.values()].find(item => item.attempt?.stateHash === stateHash);
      if (!link && config.relayLogin) {
        // Only forward unexpired locally issued state, never arbitrary URLs or parameters.
        const pending = this.store().database.prepare(
          'SELECT 1 FROM github_browser_attempts WHERE state_hash=? AND expires_at>? UNION ALL SELECT 1 FROM github_verification_attempts WHERE state_hash=? AND expires_at>? LIMIT 1'
        ).get(stateHash, now(), stateHash, now());
        if (pending) {
          const target = new URL(config.callbackUrl);
          target.searchParams.set('state', state);
          if (typeof code === 'string' && code.length <= 1024 && !error) target.searchParams.set('code', code);
          else target.searchParams.set('error', error === 'access_denied' ? 'access_denied' : 'invalid_request');
          res.redirect(303, target.href);
          return;
        }
      }
      const attempt = link?.attempt;
      const bindings = (req.headers.cookie ?? '').split(';').map(s => s.trim()).filter(s => s.startsWith(bindingCookie + '='));
      if (!link || !attempt || link.status !== 'waiting' || now() >= Math.min(link.expiresAt, attempt.expiresAt)
          || bindings.length !== 1 || digest(bindings[0]!.slice(bindingCookie.length + 1)) !== attempt.bindingHash) {
        finish('invalid'); return;
      }
      link.attempt = undefined;
      res.clearCookie(bindingCookie, cookieOptions);
      if (error || typeof code !== 'string' || !code || code.length > 1024 || /[\s\x00-\x1f\x7f]/.test(code)) {
        this.fail(link, error === 'access_denied' ? 'GitHub approval was declined.' : 'GitHub did not approve this comparison.');
        finish(error === 'access_denied' ? 'denied' : 'failed'); return;
      }
      const task = this.authorize(link, code, attempt.verifier, result => {
        if (result === 'approved') {
          const secret = random();
          link.receipt = { hash:digest(secret), until:now()+900000 };
          res.cookie(receiptCookie, secret, {...cookieOptions, maxAge:900000});
        }
        finish(result);
      }).catch(() => {
        this.fail(link, 'GitHub activity could not be collected. Generate a new link to retry.');
        if (!res.headersSent) finish('failed');
      }).finally(() => this.tasks.delete(task));
      this.tasks.add(task);
    });
    app.use((_req, res) => { res.status(404).end(); });
    app.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(400).end(); });
  }

  private db() {
    const db = this.store().database;
    if (!this.initialized) {
      db.exec('CREATE TABLE IF NOT EXISTS collaboration_results (id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, created INTEGER NOT NULL, result TEXT NOT NULL)');
      this.initialized = true;
    }
    return db;
  }

  private expireAttempt(link: Invite) {
    if (link.attempt && link.attempt.expiresAt <= this.now()) {
      link.attempt = undefined;
      link.status = 'pending';
    }
  }

  private readonly confirmations = new Map<string, {
    owner:string; comparison:string; login:string; githubId:string; expires:number;
  }>();

  private prune() {
    for (const [key,entry] of this.confirmations) if (entry.expires <= this.now()) this.confirmations.delete(key);
    for (const [key, invite] of this.links) {
      this.expireAttempt(invite);
      if (invite.expiresAt <= this.now()) { invite.controller.abort(); this.links.delete(key); }
    }
    this.db().prepare('DELETE FROM collaboration_results WHERE created <= ?').run(this.now() - 30 * day);
  }

  private async reachesThisServer(origin: string): Promise<boolean> {
    try {
      const response = await this.fetchPublicPage(new URL('/compare', origin), {
        method: 'HEAD',
        redirect: 'error',
        headers: { 'Cache-Control': 'no-cache', 'ngrok-skip-browser-warning': 'true' },
        signal: AbortSignal.timeout(2500),
      });
      return response.ok && response.headers.get('X-CodePair-Comparison-Instance') === this.instanceId;
    } catch {
      return false;
    }
  }

  async open(): Promise<string> {
    if (this.stopped) throw new Error('Server stopped');
    if (!this.config.comparisonOrigin) throw new Error('No comparison origin configured');
    if (this.opening) return this.opening;
    this.opening = (async () => {
      const current = this.tunnel;
      if (current) {
        if (current.active?.() !== false && await this.reachesThisServer(current.publicUrl)) return current.publicUrl;
        this.tunnel = undefined;
        await current.stop();
      }
      if (this.stopped) throw new Error('Server stopped');
      if (!this.listener?.listening) {
        const server = this.listener = createServer(this.publicApp);
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(0, '127.0.0.1', () => resolve());
        });
      }
      const address = this.listener.address();
      if (!address || typeof address === 'string') throw new Error('No local approval port');
      const tunnel = await this.openTunnel(address.port);
      if (tunnel.publicUrl !== this.config.comparisonOrigin) {
        await tunnel.stop();
        throw new Error('Unexpected public origin');
      }
      // A CLI can report a URL before the edge starts forwarding requests.
      try {
        for (let attempt = 0; attempt < 3 && !this.stopped; attempt++) {
          if (attempt > 0) await delay(700);
          if (await this.reachesThisServer(tunnel.publicUrl)) {
            this.tunnel = tunnel;
            return tunnel.publicUrl;
          }
        }
        throw new Error('The public address did not reach this CodePair approval page');
      } catch (error) {
        await tunnel.stop();
        throw error;
      }
    })();
    try { return await this.opening; } finally { this.opening = undefined; }
  }

  async generate(owner: VerifiedGithubAccount) {
    this.prune();
    let view = this.evidence().view(owner);
    if (!view.snapshot?.complete || view.snapshot.githubId !== owner.githubId) {
      if (!view.connected) throw new AppError(409, 'GITHUB_CONNECTION_REQUIRED', 'Connect GitHub activity on your dashboard first.');
      if (view.status !== 'refreshing') view = this.evidence().refresh(owner);
      throw new AppError(409, 'EVIDENCE_PENDING', 'Collecting your GitHub activity. Try Generate link again shortly.');
    }
    if (view.stale && view.connected && view.nextRefreshAt <= this.now()) {
      try { this.evidence().refresh(owner); } catch { /* Scores include a freshness warning. */ }
    }
    let origin: string;
    try { origin = await this.open(); }
    catch { throw new AppError(503, 'TUNNEL_OFFLINE', 'The public approval page could not reach this CodePair server. Make sure only one CodePair ngrok tunnel is running, then try Generate link again.'); }
    if (this.stopped || this.links.size >= 256) throw new AppError(503, 'BUSY', 'Please try again later.');
    const token = randomBytes(32).toString('base64url');
    const entry: Invite = { id: randomUUID(), owner, status: 'pending', expiresAt: this.now() + day, controller: new AbortController() };
    this.links.set(digest(token), entry);
    return { id: entry.id, expiresAt: entry.expiresAt, url: origin + '/compare#invite=' + token };
  }

  private savedRecipient(owner: VerifiedGithubAccount, id: string) {
    this.prune();
    const row = this.db().prepare('SELECT result FROM collaboration_results WHERE owner=? AND id=?').get(owner.accountId,id) as {result:string}|undefined;
    const data = row && JSON.parse(row.result);
    const login = data?.other?.githubUsername;
    if (typeof login !== 'string' || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(login))
      throw new AppError(404,'RESULT_UNAVAILABLE','This result is unavailable. Refresh your comparisons.');
    return {login:login.toLowerCase(),githubId:data.recipientGithubId ? String(data.recipientGithubId) : null};
  }

  // A historical handle may have changed hands. Confirm the current profile
  // explicitly and bind that choice to a server-resolved ID for five minutes.
  async previewRecipient(owner: VerifiedGithubAccount, id: string) {
    const {login,githubId} = this.savedRecipient(owner,id);
    if (githubId) throw new AppError(409,'ALREADY_IDENTIFIED','Refresh this comparison.');
    let profile: {id?:number;login?:string;type?:string;name?:unknown};
    try {
      const response = await this.fetcher('https://api.github.com/users/'+encodeURIComponent(login), {
        redirect:'error', signal:AbortSignal.timeout(8000),
        headers:{Accept:'application/vnd.github+json','User-Agent':'CodePair'},
      });
      if (response.status===404) throw new AppError(404,'MISSING_PROFILE','This GitHub username is no longer available. Ask your collaborator for their current profile.');
      if (!response.ok) throw Error();
      profile=await response.json() as typeof profile;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(503,'LOOKUP_FAILED','Could not check this profile with GitHub. Try again shortly.');
    }
    if (profile?.type!=='User' || typeof profile.login!=='string' || profile.login.toLowerCase()!==login ||
        !Number.isSafeInteger(profile.id) || Number(profile.id)<=0)
      throw new AppError(409,'PROFILE_CHANGED','The saved username no longer matches this GitHub profile.');
    if (String(profile.id)===owner.githubId) throw new AppError(400,'SELF_REQUEST','Choose another developer.');
    const confirmation=random();
    this.confirmations.set(confirmation,{owner:owner.accountId,comparison:id,login,githubId:String(profile.id),expires:this.now()+300000});
    return {confirmation,login,name:typeof profile.name==='string' ? profile.name.slice(0,100) : null};
  }

  recipient(owner: VerifiedGithubAccount, id: string, confirmation?:unknown) {
    const {login,githubId}=this.savedRecipient(owner,id);
    if (githubId) return {githubId,githubUsername:login};
    const entry=typeof confirmation==='string' && this.confirmations.get(confirmation);
    if (!entry || entry.owner!==owner.accountId || entry.comparison!==id || entry.login!==login)
      throw new AppError(409,'CONFIRM_PROFILE','Please check the current GitHub profile again before sending.');
    this.confirmations.delete(String(confirmation));
    return {githubId:entry.githubId,githubUsername:login};
  }

  private received(githubId: string) {
    const rows = this.db().prepare(`SELECT result FROM collaboration_results
      WHERE created > ? AND json_extract(result,'$.sharedScore') = 1
      AND json_extract(result,'$.recipientGithubId') = ? ORDER BY created DESC LIMIT 20`)
      .all(this.now()-30*day, githubId) as {result:string}[];
    return rows.map(row => summary(JSON.parse(row.result)));
  }

  list(owner: VerifiedGithubAccount) {
    this.prune();
    const active = [...this.links.values()].filter(link => link.owner.accountId === owner.accountId && link.status !== 'ready')
      .map(({ id, status, message, expiresAt }) => ({ id, status, message, expiresAt })).reverse();
    const rows = this.db().prepare('SELECT id, created, result FROM collaboration_results WHERE owner = ? ORDER BY created DESC LIMIT 50')
      .all(owner.accountId) as { id: string; created: number; result: string }[];
    return { active, results: rows.map(row => {
      const {recipientGithubId,sharedScore,...result}=JSON.parse(row.result);
      return {id:row.id,created:row.created,result,canRequest:true,requiresConfirmation:!recipientGithubId};
    }) };
  }

  remove(owner: VerifiedGithubAccount, id: string) {
    for (const [key, link] of this.links) if (link.owner.accountId === owner.accountId && link.id === id) {
      link.controller.abort(); this.links.delete(key);
    }
    this.db().prepare('DELETE FROM collaboration_results WHERE id = ? AND owner = ?').run(id, owner.accountId);
  }

  private fail(invite: Invite, message: string) {
    invite.status = 'failed'; invite.message = message; invite.attempt = undefined;
  }

  private async authorize(link: Invite, code: string, verifier: string, finish: (result: string) => void) {
    const { identity, connection } = await this.client.authenticate(code, verifier);
    const signal = link.controller.signal;
    if (signal.aborted || this.stopped || this.now() >= link.expiresAt) { finish('invalid'); return; }
    if (identity.id === link.owner.githubId) {
      this.fail(link, 'Choose a different GitHub account from the sender.'); finish('self'); return;
    }
    link.status = 'collecting';
    finish('approved');
    const other = await this.collect(identity.id, connection.accessToken, signal);
    if (signal.aborted || this.stopped || this.now() >= link.expiresAt) return;
    this.complete(link, other);
  }

  private complete(link: Invite, other: GithubEvidenceSnapshot) {
    const saved = this.store().githubEvidence.view(link.owner.accountId, true);
    if (saved.snapshot?.githubId !== link.owner.githubId) throw new Error('Account changed');
    const result = { ...calculateCompatibility({ snapshot: saved.snapshot, previous: saved.showingPrevious }, { snapshot: other }, this.now()),
      you: this.store().compatibilityProfile(link.owner.accountId),
      other: { username: other.login, githubUsername: other.login, githubUrl: 'https://github.com/' + other.login } };
    this.db().prepare('INSERT INTO collaboration_results (id,owner,created,result) VALUES (?,?,?,?)')
      .run(link.id, link.owner.accountId, this.now(), JSON.stringify({...result, sharedScore:true, recipientGithubId: other.githubId}));
    link.status = 'ready';
  }

  async close() {
    this.stopped = true;
    for (const link of this.links.values()) link.controller.abort();
    await this.opening?.catch(() => {});
    await this.tunnel?.stop();
    this.listener?.close(); this.listener?.closeAllConnections();
    await Promise.allSettled(this.tasks);
  }
}
