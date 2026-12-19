import { Router, json, type NextFunction, type Request, type Response } from 'express';
import { AppError } from '../errors.js';
import { AccountStore, ACCOUNT_SESSION_TTL, GITHUB_ATTEMPT_TTL, sessionHash } from './store.js';
import { GithubOAuthClient, type GithubOAuthConfig } from './githubOAuth.js';
import { GithubEvidenceService } from './githubEvidenceService.js';
import { ComparisonLinks } from './comparisonLinks.js';
import { CompatibilityService } from './compatibilityService.js';
import { DiscoveryService, discoveryQuery, searchPage, searchText } from './discovery.js';
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from './passwords.js';
import { objectBody, parseExistingPassword, parseExistingUsername, parseGithubLink, parsePassword, parseRegistration, parseUsername } from './validation.js';

export const ACCOUNT_COOKIE = 'codepair.account';
export const GITHUB_BINDING_COOKIE = 'codepair.github';
const WINDOW_MS = 15 * 60 * 1000;

class AttemptLimiter {
  private readonly entries = new Map<string, { count: number; until: number }>();
  constructor(private readonly now: () => number) {}
  take(key: string, maximum: number): void {
    const now = this.now();
    for (const [entryKey, value] of this.entries) if (value.until <= now) this.entries.delete(entryKey);
    let entry = this.entries.get(key);
    if (!entry) {
      if (this.entries.size >= 4096) throw new AppError(429, 'AUTH_RATE_LIMITED', 'Too many sign-in attempts. Try again in 15 minutes.');
      entry = { count: 0, until: now + WINDOW_MS };
      this.entries.set(key, entry);
    }
    if (++entry.count > maximum) throw new AppError(429, 'AUTH_RATE_LIMITED', 'Too many attempts. Try again in 15 minutes.');
  }
  clear(key: string): void { this.entries.delete(key); }
}

function browserToken(request: Request, name: string): string | undefined {
  const values = (request.headers.cookie ?? '').split(';').map(part => part.trim())
    .filter(part => part.startsWith(`${name}=`));
  if (values.length !== 1) return undefined;
  const token = values[0]!.slice(name.length + 1);
  return /^[a-zA-Z0-9_-]{43}$/.test(token) ? token : undefined;
}

export function accountToken(request: Request): string | undefined { return browserToken(request, ACCOUNT_COOKIE); }

interface Options {
  dataDir: string;
  now?: () => number;
  devOrigin?: string;
  publicOrigin: () => string | null;
  githubOAuth?: GithubOAuthConfig;
  githubFetch?: typeof fetch;
  workspacePort?: (request: Request) => number | null;
}

export function createAccountRoutes(options: Options) {
  const router = Router();
  const now = options.now ?? Date.now;
  const limiter = new AttemptLimiter(now);
  let store: AccountStore | undefined;
  let evidenceService: GithubEvidenceService | undefined;
  const accounts = () => store ??= new AccountStore(options.dataDir, now);
  const evidence = () => evidenceService ??= new GithubEvidenceService(accounts(), options.githubFetch, now);
  const local = options.githubOAuth;
  // Account sessions and their binding cookies remain on the local origin.
  const loginConfig = local?.relayLogin && local.comparisonOrigin
    ? { ...local, callbackUrl: local.comparisonOrigin + '/api/accounts/github/callback' } : local;
  const github = loginConfig ? new GithubOAuthClient(loginConfig, options.githubFetch, now) : undefined;
  const comparisons = options.githubOAuth ? new ComparisonLinks(accounts, evidence, options.githubOAuth, options.githubFetch, now) : null;
  const originMatchesHost = (origin: string | undefined | null, request: Request) => {
    if (!origin) return false;
    try { return new URL(origin).host === request.headers.host; } catch { return false; }
  };
  const secureRequest = (request: Request): boolean => request.secure ||
    (options.devOrigin?.startsWith('https://') === true && originMatchesHost(options.devOrigin, request)) ||
    (options.publicOrigin()?.startsWith('https://') === true && originMatchesHost(options.publicOrigin(), request) && request.headers['x-forwarded-proto'] === 'https');
  const setCookie = (request: Request, response: Response, token: string, clear = false) => {
    response.cookie(ACCOUNT_COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: secureRequest(request),
      path: '/api/accounts', maxAge: clear ? 0 : ACCOUNT_SESSION_TTL });
  };
  const bindingCookie = (request: Request, response: Response, value: string) => {
    // GitHub's cross-site top-level GET callback needs Lax. The main account
    // cookie remains Strict; the one-use attempt also requires a live session.
    response.cookie(GITHUB_BINDING_COOKIE, value, { httpOnly: true, sameSite: 'lax', secure: secureRequest(request),
      path: '/api/accounts/github', maxAge: value ? GITHUB_ATTEMPT_TTL : 0 });
  };
  const requireAccountToken = (request: Request): string => {
    const token = accountToken(request);
    if (!token || !accounts().account(token)) throw new AppError(401, 'ACCOUNT_AUTH_REQUIRED', 'Sign in to your CodePair account.');
    return token;
  };
  const asyncRoute = (handler: (request: Request, response: Response) => Promise<void>) =>
    (request: Request, response: Response, next: NextFunction) => { void handler(request, response).catch(next); };

  router.use((_request, response, next) => { response.setHeader('Cache-Control', 'no-store'); next(); });
  router.use((request, _response, next) => {
    if (request.method === 'GET' || request.method === 'HEAD') { next(); return; }
    // A non-simple header plus strict origin checks prevent cross-site account
    // creation, login CSRF, and forced logout. Proxy headers are not trusted.
    if (request.headers['x-codepair-account'] !== '1' || !request.is('application/json') ||
        request.headers['sec-fetch-site'] === 'cross-site') {
      next(new AppError(403, 'ACCOUNT_REQUEST_REJECTED', 'Use the CodePair account form on this host.')); return;
    }
    const origin = request.headers.origin;
    if (origin) {
      const local = `${request.secure ? 'https' : 'http'}://${request.headers.host}`;
      const allowed = [local, options.devOrigin, options.publicOrigin()].filter(Boolean);
      if (!allowed.includes(origin) || !originMatchesHost(origin, request)) {
        next(new AppError(403, 'ACCOUNT_REQUEST_REJECTED', 'Use the CodePair account form on this host.')); return;
      }
    }
    next();
  });
  router.use(json({ limit: '16kb', strict: true }));

  router.post('/register', asyncRoute(async (request, response) => {
    limiter.take(`register:${request.socket.remoteAddress}`, 10);
    const input = parseRegistration(request.body);
    const result = accounts().register(input, await hashPassword(input.password), accountToken(request));
    setCookie(request, response, result.token);
    response.status(201).json({ account: result.account });
  }));

  router.post('/login', asyncRoute(async (request, response) => {
    limiter.take(`login-ip:${request.socket.remoteAddress}`, 60);
    const body = objectBody(request.body, ['username', 'password']);
    const username = parseExistingUsername(body.username);
    const password = parseExistingPassword(body.password);
    const key = `login-account:${username}`;
    limiter.take(key, 10);
    const credentials = accounts().credentials(username);
    const valid = await verifyPassword(password, credentials && !credentials.github_only ? credentials.password_hash : DUMMY_PASSWORD_HASH);
    if (!credentials || credentials.github_only || !valid) throw new AppError(401, 'INVALID_CREDENTIALS', 'The username or password is incorrect.');
    const result = accounts().login(credentials, accountToken(request));
    limiter.clear(key);
    setCookie(request, response, result.token);
    response.json({ account: result.account });
  }));

  const invitationLink = (result: { invitation: unknown; token: string }) => {
    const configured = options.githubOAuth ? new URL(options.githubOAuth.callbackUrl) : null;
    return { invitation: result.invitation, claimPath: `/claim#invite=${result.token}`, claimOrigin: configured?.protocol === 'https:' ? configured.origin : null };
  };
  const invitationCreator = (request: Request) => accounts().invitationCreator(requireAccountToken(request));
  const invitationWriteLimit = (request: Request, creator: string) => {
    limiter.take(`invite-write:${creator}`, 10); limiter.take(`invite-write-ip:${request.socket.remoteAddress}`, 20);
  };
  router.get('/invitations', (request, response) => {
    const creator = invitationCreator(request); limiter.take(`invite-list:${creator}`, 120);
    response.json({ invitations: accounts().invitations.list(creator) });
  });
  router.post('/invitations', (request, response) => {
    const creator = invitationCreator(request); invitationWriteLimit(request, creator);
    const body = objectBody(request.body, ['username', 'githubUrl', 'mode']);
    if (body.mode !== undefined && body.mode !== 'password' && body.mode !== 'github') throw new AppError(400, 'INVALID_INPUT', 'Unknown invitation mode.');
    const githubProfile = parseGithubLink(body.githubUrl);
    const result = body.mode === 'github' ? accounts().invitations.createGithub(creator, githubProfile)
      : accounts().invitations.create(creator, { username: parseUsername(body.username), ...githubProfile });
    response.status(201).json(invitationLink(result));
  });
  router.post('/invitations/preview', (request, response) => {
    limiter.take(`invite-preview:${request.socket.remoteAddress}`, 60);
    const body = objectBody(request.body, ['token']);
    response.json({ invitation: accounts().invitations.preview(typeof body.token === 'string' ? body.token : '') });
  });
  router.post('/invitations/claim', asyncRoute(async (request, response) => {
    limiter.take(`invite-claim:${request.socket.remoteAddress}`, 12);
    const body = objectBody(request.body, ['token', 'password']);
    const token = typeof body.token === 'string' ? body.token : '';
    const preview = accounts().invitations.preview(token);
    if (preview.mode === 'github') throw new AppError(409, 'INVITATION_GITHUB_REQUIRED', 'Approve GitHub to claim this invitation. No CodePair password is needed.');
    limiter.take(`invite-claim-token:${sessionHash(token)}`, 8);
    const password = parsePassword(body.password);
    const result = accounts().claimInvitation(token, await hashPassword(password), accountToken(request));
    bindingCookie(request, response, ''); setCookie(request, response, result.token);
    response.status(201).json({ account: result.account });
  }));
  router.post('/invitations/:id/renew', (request, response) => {
    const creator = invitationCreator(request); invitationWriteLimit(request, creator); objectBody(request.body, []);
    response.json(invitationLink(accounts().invitations.renew(String(request.params.id), creator)));
  });
  router.post('/invitations/:id/revoke', (request, response) => {
    const creator = invitationCreator(request); limiter.take(`invite-revoke:${creator}`, 30); objectBody(request.body, []);
    response.json({ invitation: accounts().invitations.revoke(String(request.params.id), creator) });
  });

  router.get('/workspace', (request, response) => {
    requireAccountToken(request);
    response.json({ port: options.workspacePort?.(request) ?? null });
  });

  router.get('/me', (request, response) => {
    const token = accountToken(request);
    const account = token ? accounts().account(token) : null;
    if (!account) throw new AppError(401, 'ACCOUNT_AUTH_REQUIRED', 'Sign in to your CodePair account.');
    response.json({ account });
  });

  router.post('/logout', (request, response) => {
    objectBody(request.body, []);
    const token = accountToken(request);
    if (token) accounts().logout(token);
    setCookie(request, response, '', true);
    bindingCookie(request, response, '');
    response.status(204).end();
  });

  router.post('/delete-unverified', asyncRoute(async (request, response) => {
    const token = requireAccountToken(request);
    limiter.take(`delete-account-ip:${request.socket.remoteAddress}`, 10);
    limiter.take(`delete-account-session:${sessionHash(token)}`, 5);
    const body = objectBody(request.body, ['username', 'password']);
    const current = accounts().unverifiedDeletionCredentials(token);
    if (parseExistingUsername(body.username) !== current.username.toLowerCase()) throw new AppError(400, 'ACCOUNT_CONFIRMATION_REQUIRED', 'Type the username of the account you are signed into to confirm deletion.');
    if (!await verifyPassword(parseExistingPassword(body.password), current.passwordHash)) throw new AppError(401, 'INVALID_CREDENTIALS', 'The password is incorrect. Your account has not been deleted.');
    accounts().deleteUnverifiedAccount(token, current);
    setCookie(request, response, '', true); bindingCookie(request, response, '');
    response.status(204).end();
  }));

  router.get('/github/status', (request, response) => {
    requireAccountToken(request);
    const config = options.githubOAuth;
    const origin = config ? new URL(config.callbackUrl).origin : undefined;
    response.json({ configured: Boolean(config), available: Boolean(config && originMatchesHost(origin, request) &&
      (new URL(config.callbackUrl).protocol === 'https:') === secureRequest(request)),
      ...(origin ? { accountUrl: `${origin}/account` } : {}) });
  });

  const requireGithub = (request: Request) => {
    const config = options.githubOAuth;
    if (!config || !github) throw new AppError(503, 'GITHUB_NOT_CONFIGURED', 'GitHub approval has not been configured on this host.');
    if (!originMatchesHost(config.callbackUrl, request) || (new URL(config.callbackUrl).protocol === 'https:') !== secureRequest(request)) {
      throw new AppError(409, 'GITHUB_ORIGIN_MISMATCH', 'Open this page at the configured GitHub approval address.');
    }
    return { config, client: github };
  };
  router.get('/github/auth-status', (request, response) => {
    const config = options.githubOAuth; const origin = config ? new URL(config.callbackUrl).origin : undefined;
    response.json({ configured: Boolean(config), available: Boolean(config && originMatchesHost(origin, request) && (new URL(config.callbackUrl).protocol === 'https:') === secureRequest(request)),
      ...(origin ? { accountUrl: `${origin}/account`, loginUrl: `${origin}/login` } : {}) });
  });
  router.post('/github/signin/start', (request, response) => {
    objectBody(request.body, []); limiter.take(`github-signin:${request.socket.remoteAddress}`, 10);
    const { config, client } = requireGithub(request);
    const attempt = accounts().browserGithub.begin('signin', config.callbackUrl, undefined, accountToken(request), browserToken(request, GITHUB_BINDING_COOKIE));
    bindingCookie(request, response, attempt.binding); response.json({ authorizationUrl: client.authorize(attempt.state, attempt.verifier, attempt.login) });
  });
  router.post('/github/invitation/start', (request, response) => {
    const body = objectBody(request.body, ['token']); limiter.take(`github-invitation:${request.socket.remoteAddress}`, 20);
    const { config, client } = requireGithub(request);
    const attempt = accounts().browserGithub.begin('invitation', config.callbackUrl, typeof body.token === 'string' ? body.token : '', accountToken(request), browserToken(request, GITHUB_BINDING_COOKIE));
    bindingCookie(request, response, attempt.binding); response.json({ authorizationUrl: client.authorize(attempt.state, attempt.verifier, attempt.login) });
  });

  router.post('/github/profile', (request, response) => {
    const token = requireAccountToken(request);
    limiter.take(`github-link:${sessionHash(token)}`, 12);
    const body = objectBody(request.body, ['githubUrl']);
    const account = accounts().changeGithub(token, parseGithubLink(body.githubUrl));
    bindingCookie(request, response, '');
    response.json({ account });
  });

  router.post('/github/start', (request, response) => {
    const body = objectBody(request.body, ['purpose']);
    if (body.purpose !== undefined && body.purpose !== 'activity') throw new AppError(400, 'INVALID_INPUT', 'Unknown GitHub connection purpose.');
    const token = requireAccountToken(request);
    limiter.take(`github-start:${sessionHash(token)}`, 12);
    const config = options.githubOAuth;
    if (!config || !github) throw new AppError(503, 'GITHUB_NOT_CONFIGURED', 'GitHub verification has not been configured on this CodePair host.');
    if (!originMatchesHost(config.callbackUrl, request) || (new URL(config.callbackUrl).protocol === 'https:') !== secureRequest(request)) {
      throw new AppError(409, 'GITHUB_ORIGIN_MISMATCH', 'Open your account at the configured GitHub verification address.');
    }
    const attempt = accounts().beginGithub(token, config.callbackUrl, body.purpose === 'activity' ? 'activity' : 'verify');
    bindingCookie(request, response, attempt.binding);
    response.json({ authorizationUrl: github.authorize(attempt.state, attempt.verifier, attempt.login) });
  });

  router.get('/github/callback', asyncRoute(async (request, response) => {
    let landing: 'account' | 'claim' | 'login' = 'account';
    const finish = (result: string) => { response.redirect(303, landing === 'account' ? `/account#github=${result}` : `/${landing}?github=${result}`); };
    try {
      limiter.take(`github-callback:${request.socket.remoteAddress}`, 60);
      const config = options.githubOAuth;
      if (!config || !github) { finish('unavailable'); return; }
      if (!originMatchesHost(config.callbackUrl, request) || (new URL(config.callbackUrl).protocol === 'https:') !== secureRequest(request)) {
        finish('expired'); return;
      }
      const state = request.query.state;
      const binding = browserToken(request, GITHUB_BINDING_COOKIE);
      if (typeof state !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(state) || !binding) { finish('expired'); return; }
      const attempt = accounts().consumeGithub(state, binding);
      const browserAttempt = attempt ? null : accounts().browserGithub.consume(state, binding);
      if (!attempt && !browserAttempt) { finish('expired'); return; }
      if (browserAttempt) landing = browserAttempt.purpose === 'invitation' ? 'claim' : 'login';
      bindingCookie(request, response, '');
      const currentToken = accountToken(request);
      const session = attempt?.session_hash ?? browserAttempt?.origin_session_hash ?? null;
      if ((attempt ?? browserAttempt)!.callback_url !== config.callbackUrl || (currentToken && sessionHash(currentToken) !== session)) {
        finish('expired'); return;
      }
      if (request.query.error) { finish(request.query.error === 'access_denied' ? 'cancelled' : 'failed'); return; }
      const code = request.query.code;
      if (typeof code !== 'string' || !code || code.length > 1024 || /[\s\x00-\x1f\x7f]/.test(code)) { finish('failed'); return; }
      const authenticated = await github.authenticate(code, (attempt ?? browserAttempt)!.code_verifier);
      if (browserAttempt) {
        const signedIn = accounts().finishBrowserGithub(browserAttempt, authenticated.identity, authenticated.connection);
        setCookie(request, response, signedIn.token);
        const owner = accounts().verifiedIdentity(signedIn.token); await evidence().reconnected(owner);
        const saved = evidence().view(owner);
        if (!saved.snapshot?.complete || saved.stale) {
          try { evidence().refresh(owner); } catch { /* The account view exposes refresh limits and retry controls. */ }
        }
        landing = 'account'; finish(browserAttempt.purpose === 'invitation' ? 'invitation_connected' : 'signed_in');
      } else {
        accounts().verifyGithub(attempt!, authenticated.identity, authenticated.connection);
        await evidence().reconnected(accounts().verifiedSessionHash(attempt!.session_hash));
        finish(attempt!.purpose === 'activity' ? 'activity_connected' : 'verified');
      }
    } catch (error) {
      const code = error instanceof AppError ? error.code : '';
      finish(code === 'GITHUB_PROFILE_MISMATCH' ? 'mismatch' : code === 'GITHUB_ALREADY_LINKED' ? 'already_linked' :
        code === 'ACCOUNT_AUTH_REQUIRED' || code === 'GITHUB_STATE_EXPIRED' ? 'expired' : code === 'AUTH_RATE_LIMITED' ? 'limited' :
        code === 'GITHUB_PUBLIC_SCOPE_REQUIRED' ? 'scope' : code === 'GITHUB_ACCOUNT_NOT_FOUND' ? 'not_connected' :
        code === 'INVITATION_UNAVAILABLE' ? 'invite_unavailable' : code === 'INVITATION_SELF' ? 'self' : 'failed');
    }
  }));

  router.get('/github/evidence', (request, response) => {
    const token = requireAccountToken(request);
    const owner = accounts().verifiedIdentity(token);
    response.json(evidence().view(owner));
  });
  router.post('/github/evidence/refresh', (request, response, next) => {
    objectBody(request.body, []);
    const token = requireAccountToken(request);
    const owner = accounts().verifiedIdentity(token);
    try { response.status(202).json(evidence().refresh(owner)); }
    catch (error) {
      if (error instanceof AppError && error.code === 'GITHUB_REFRESH_COOLDOWN') {
        response.setHeader('Retry-After', String(Math.max(1, Math.ceil((evidence().view(owner).nextRefreshAt - now()) / 1000))));
      }
      next(error);
    }
  });

  router.get('/collaborators', (request, response) => {
    const owner = accounts().verifiedIdentity(requireAccountToken(request));
    limiter.take(`discovery:${owner.accountId}`, 120);
    response.json(new DiscoveryService(accounts(), now).search(owner, discoveryQuery(request.query)));
  });
  router.get('/collaborators/:username', (request, response) => {
    const owner = accounts().verifiedIdentity(requireAccountToken(request));
    limiter.take(`discovery:${owner.accountId}`, 120);
    if (Object.keys(request.query).some(key => !['q', 'page'].includes(key))) throw new AppError(400, 'INVALID_SEARCH', 'Unknown repository filter.');
    response.json(new DiscoveryService(accounts(), now).profile(owner, parseExistingUsername(request.params.username), searchText(request.query.q, 'Repository filter'), searchPage(request.query.page)));
  });

  router.get('/collaborations', (request,response) => {
    const owner = accounts().verifiedIdentity(requireAccountToken(request));
    limiter.take('request-list:'+owner.accountId,1200);
    const origin = options.githubOAuth?.comparisonOrigin;
    response.json({items:accounts().collaborations.list(owner.githubId), projects:accounts().collaborations.projects.list(owner.githubId),inbox:origin ? origin+'/inbox' : null});
  });
  router.post('/collaborations/prepare', (request,response) => {
    const owner=accounts().verifiedIdentity(requireAccountToken(request));
    if (!options.workspacePort?.(request)) throw new AppError(403,'LOCAL_ONLY','Invite from the host computer.');
    limiter.take('prepare-project:'+owner.accountId,60);
    response.json(accounts().collaborations.prepareProject(owner.githubId,objectBody(request.body,['id']).id));
  });
  router.post('/collaborations/join', (request,response) => {
    const owner=accounts().verifiedIdentity(requireAccountToken(request));
    response.json(accounts().collaborations.projects.join(owner.githubId,objectBody(request.body,['id']).id));
  });

  router.post('/collaborations', (request,response) => {
    const owner = accounts().verifiedIdentity(requireAccountToken(request));
    const body = objectBody(request.body,['username','comparisonId','id','decision','confirmation']);
    if ('decision' in body) {
      limiter.take('request-decision:'+owner.accountId,100);
      accounts().collaborations.decide(owner.githubId,body.id,body.decision);
    } else {
      limiter.take('request-send:'+owner.accountId,30);
      const recipient = typeof body.comparisonId === 'string'
        ? comparisons?.recipient(owner,body.comparisonId,body.confirmation)
        : accounts().compatibilityTarget(parseExistingUsername(body.username));
      if (!recipient) throw new AppError(404,'RECIPIENT_NOT_FOUND','Choose a verified collaborator.');
      accounts().collaborations.send(owner,recipient);
    }
    response.status(204).end();
  });

  const comparisonOwner = (request: Request) => {
    const owner = accounts().verifiedIdentity(requireAccountToken(request));
    if (!comparisons) throw new AppError(503, 'GITHUB_NOT_CONFIGURED', 'Configure GitHub before sharing a comparison.');
    return { owner, service: comparisons };
  };
  router.post('/comparisons/recipient', asyncRoute(async (request,response) => {
    const {owner,service}=comparisonOwner(request);
    limiter.take('preview-recipient:'+owner.accountId,30);
    const {id}=objectBody(request.body,['id']);
    if (typeof id!=='string') throw new AppError(400,'INVALID_INPUT','Choose a comparison.');
    response.json(await service.previewRecipient(owner,id));
  }));
  router.get('/comparisons', (request, response) => {
    const { owner, service } = comparisonOwner(request);
    limiter.take('comparisons:' + owner.accountId, 600);
    response.json(service.list(owner));
  });
  router.post('/comparisons', asyncRoute(async (request, response) => {
    const { owner, service } = comparisonOwner(request);
    if (!options.workspacePort?.(request)) throw new AppError(403, 'LOCAL_ONLY', 'Generate a comparison on your host computer.');
    objectBody(request.body, []);
    limiter.take('create-comparison:' + owner.accountId, 12);
    response.status(201).json(await service.generate(owner));
  }));
  router.post('/comparisons/remove', (request, response) => {
    const { owner, service } = comparisonOwner(request);
    const body = objectBody(request.body, ['id']);
    if (typeof body.id !== 'string') throw new AppError(400, 'INVALID_INPUT', 'Choose a comparison.');
    service.remove(owner, body.id);
    response.status(204).end();
  });

  router.post('/compatibility', (request, response) => {
    const token = requireAccountToken(request);
    const owner = accounts().verifiedIdentity(token);
    limiter.take(`compatibility:${owner.accountId}`, 60);
    const body = objectBody(request.body, ['username']);
    response.json(new CompatibilityService(accounts(), now).compare(owner, parseExistingUsername(body.username)));
  });

  router.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
    if (error instanceof AppError && error.status === 429 && !response.hasHeader('Retry-After')) response.setHeader('Retry-After', '900');
    if (error instanceof AppError && error.code === 'AUTH_BUSY') response.setHeader('Retry-After', '3');
    if (error instanceof AppError && error.code === 'GITHUB_REFRESH_BUSY') response.setHeader('Retry-After', '5');
    next(error);
  });
  router.use((_request, _response, next) => next(new AppError(404, 'NOT_FOUND', 'Unknown account route.')));
  return { router, projects: () => accounts().collaborations.projects, openComparisons: () => comparisons?.open(), close: async () => { await comparisons?.close(); await evidenceService?.close(); store?.close(); } };
}
