import { randomBytes, createHash } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import express from 'express';
import { GITHUB_CALLBACK_PATH, type GithubOAuthClient } from './githubOAuth.js';
import type { AccountStore } from './store.js';
import { inboxPage } from './inboxPage.js';

const random = () => randomBytes(32).toString('base64url');
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const binding = '__Host-cp-inbox-bind';
const session = '__Host-cp-inbox';
const options = { secure: true, httpOnly: true, sameSite: 'lax' as const, path: '/' };
function cookie(req: Request, key: string) {
  const values = (req.headers.cookie ?? '').split(';').map(v => v.trim()).filter(v => v.startsWith(key + '='));
  return values.length === 1 ? values[0]!.slice(key.length+1) : '';
}

// These short-lived sessions authorize only inbox operations on the public listener.
export function mountInbox(app: Express, origin: string, client: GithubOAuthClient, store: () => AccountStore, now: () => number, received: (githubId:string) => unknown[]) {
  const attempts = new Map<string,{binding:string; verifier:string; until:number}>();
  const sessions = new Map<string,{id:string; login:string; until:number}>();
  function prune() {
    for (const entries of [attempts,sessions]) for (const [key,value] of entries) if (value.until <= now()) entries.delete(key);
  }
  app.get('/inbox', (_req,res) => {
    const nonce = random();
    res.set('Content-Security-Policy', `default-src 'none'; connect-src 'self' https://*.trycloudflare.com; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
    res.type('html').send(inboxPage(nonce));
  });
  app.post('/inbox/:action', express.json({limit:'1kb'}), (req,res) => {
    if (req.headers.origin !== origin || !req.is('application/json')) { res.status(403).end(); return; }
    prune();
    const action = req.params.action;
    if (action === 'login') {
      if (attempts.size >= 256 || sessions.size >= 512) { res.status(429).end(); return; }
      const state = random(), secret = random(), verifier = randomBytes(48).toString('base64url');
      attempts.set(hash(state),{binding:hash(secret),verifier,until:now()+600000});
      res.cookie(binding,secret,{...options,maxAge:600000});
      res.json({url:client.authorize(state,verifier,'')}); return;
    }
    const key = hash(cookie(req,session)), user = sessions.get(key);
    if (!user) { res.status(401).end(); return; }
    if (action === 'logout') {
      sessions.delete(key); res.clearCookie(session,options); res.json({}); return;
    }
    if (action === 'join') { res.json(store().collaborations.projects.join(user.id,req.body?.id,true)); return; }
    if (action === 'decide') store().collaborations.decide(user.id,req.body?.id,req.body?.decision);
    else if (action !== 'list') { res.status(404).end(); return; }
    res.json({login:user.login,comparisons:received(user.id),projects:store().collaborations.projects.list(user.id,true),items:store().collaborations.list(user.id).filter(item => item.direction === 'received' || item.status === 'accepted')});
  });
  app.get(GITHUB_CALLBACK_PATH,(req: Request,res: Response,next) => {
    const {state,code,error} = req.query;
    const key = typeof state === 'string' ? hash(state) : '';
    const attempt = attempts.get(key);
    if (!attempt) { next(); return; }
    const fail = () => res.redirect(303,'/inbox?retry=1');
    if (attempt.until <= now() || hash(cookie(req,binding)) !== attempt.binding) { fail(); return; }
    attempts.delete(key);
    res.clearCookie(binding,options);
    if (error || typeof code !== 'string' || !code || code.length > 1024 || /[\s\x00-\x1f\x7f]/.test(code)) { fail(); return; }
    void client.identity(code,attempt.verifier).then(identity => {
      const token = random();
      sessions.delete(hash(cookie(req,session)));
      sessions.set(hash(token),{id:identity.id,login:identity.login,until:now()+1800000});
      res.cookie(session,token,{...options,maxAge:1800000});
      res.redirect(303,'/inbox');
    }).catch(fail);
  });
}
