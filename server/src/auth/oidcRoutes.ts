import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { AppError } from '../errors.js';
import type { ServerConfig } from '../config.js';
import {
  OIDC_PROVIDER_METADATA,
  OidcError,
  type OidcIdentity,
  type OidcMarkerCodec,
  type OidcVerifier,
} from './oidc.js';

export type OidcTokenExchange = (input: {
  code: string;
  codeVerifier: string;
  redirectUri: string;
}) => Promise<string>;

export interface OidcRouteOptions {
  config: Pick<
    ServerConfig,
    'allowDomain' | 'oidcProvider' | 'oidcClientId' | 'oidcClientSecret' | 'oidcRedirectUri'
  >;
  verifier: OidcVerifier;
  markerCodec: OidcMarkerCodec;
  /** Test seam; production uses the provider's token endpoint. */
  exchange?: OidcTokenExchange;
  guestOrigin: () => string;
  now?: () => number;
}

const STATE_COOKIE = 'codepair_oidc_state';
const FLOW_TTL_MS = 10 * 60_000;
// Bound the unauthenticated start route's in-memory state even under abuse.
const MAX_PENDING_FLOWS = 256;
const STATE_COOKIE_PATH = '/api/oidc';
const OIDC_ERROR = 'OIDC_REQUIRED';

interface Flow {
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
  returnTo: string;
  expiresAt: number;
}

/**
 * The public OIDC surface: start, callback and a tiny status probe. This router
 * is mounted before the guest API authenticator; it is the one deliberate
 * unauthenticated carve-out (the invite route is the other).
 *
 * The authorization-code exchange and ID-token verification happen only on the
 * server. The browser receives a signed identity marker in a URL fragment, not
 * the raw ID token and never the client secret.
 */
export function createOidcRouter(options: OidcRouteOptions): express.Router {
  const router = express.Router();
  const now = options.now ?? (() => Date.now());
  const flows = new Map<string, Flow>();

  router.use((_request: Request, response: Response, next: NextFunction) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  if (!options.config.allowDomain) {
    router.use((_request: Request, response: Response) => {
      response.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found.' } });
    });
    return router;
  }

  const provider = options.config.oidcProvider;
  const clientId = options.config.oidcClientId;
  if (!provider || !clientId) {
    // assertOidcConfig prevents this; fail closed for programmatic callers.
    router.use((_request: Request, response: Response) => {
      response.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found.' } });
    });
    return router;
  }
  const metadata = OIDC_PROVIDER_METADATA[provider];
  // Resolve per start: a tunnel URL may only become available after the server
  // is constructed. The configured value, when present, always wins.
  const resolveRedirectUri = (): string =>
    options.config.oidcRedirectUri ?? `${options.guestOrigin().replace(/\/+$/, '')}/api/oidc/callback`;
  const exchange = options.exchange ?? productionExchange(options);

  const sweep = (): void => {
    const timestamp = now();
    for (const [state, flow] of flows) {
      if (flow.expiresAt <= timestamp) flows.delete(state);
    }
  };

  router.get('/status', (_request, response) => {
    response.json({ required: true, provider, domain: options.config.allowDomain });
  });

  router.get('/start', (request, response) => {
    sweep();
    const state = randomBytes(32).toString('base64url');
    const nonce = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
    const returnTo = safeReturnTo(request.query.next);
    const redirectUri = resolveRedirectUri();
    if (flows.size >= MAX_PENDING_FLOWS) {
      const oldest = flows.keys().next().value;
      if (oldest !== undefined) flows.delete(oldest);
    }
    flows.set(state, {
      nonce,
      codeVerifier,
      redirectUri,
      returnTo,
      expiresAt: now() + FLOW_TTL_MS,
    });

    const secure = redirectUri.startsWith('https:');
    response.setHeader(
      'Set-Cookie',
      `${STATE_COOKIE}=${state}; Path=${STATE_COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(
        FLOW_TTL_MS / 1000,
      )}${secure ? '; Secure' : ''}`,
    );

    const authorization = new URL(metadata.authorizationEndpoint);
    authorization.searchParams.set('client_id', clientId);
    authorization.searchParams.set('redirect_uri', redirectUri);
    authorization.searchParams.set('response_type', 'code');
    authorization.searchParams.set('scope', 'openid email profile');
    authorization.searchParams.set('state', state);
    authorization.searchParams.set('nonce', nonce);
    authorization.searchParams.set('code_challenge', codeChallenge);
    authorization.searchParams.set('code_challenge_method', 'S256');
    response.redirect(302, authorization.toString());
  });

  router.get('/callback', (request, response, next) => {
    void (async () => {
      sweep();
      const state = typeof request.query.state === 'string' ? request.query.state : undefined;
      const cookieState = readCookie(request.headers.cookie, STATE_COOKIE);
      if (!state || !cookieState || !constantTimeEqual(state, cookieState)) {
        throw new AppError(400, OIDC_ERROR, 'The sign-in request could not be verified.');
      }
      const flow = flows.get(state);
      flows.delete(state);
      response.setHeader(
        'Set-Cookie',
        `${STATE_COOKIE}=; Path=${STATE_COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=0`,
      );
      if (!flow || flow.expiresAt <= now()) {
        throw new AppError(400, OIDC_ERROR, 'The sign-in request has expired. Try again.');
      }
      if (request.query.error !== undefined) {
        throw new AppError(400, OIDC_ERROR, 'The identity provider refused the sign-in.');
      }
      const code = typeof request.query.code === 'string' ? request.query.code : undefined;
      if (!code) throw new AppError(400, OIDC_ERROR, 'The sign-in callback has no authorization code.');

      let idToken: string;
      try {
        idToken = await exchange({
          code,
          codeVerifier: flow.codeVerifier,
          redirectUri: flow.redirectUri,
        });
      } catch {
        throw new AppError(400, OIDC_ERROR, 'The identity provider exchange failed.');
      }

      let identity: OidcIdentity;
      try {
        identity = await options.verifier.verify(idToken, flow.nonce);
      } catch {
        // Do not strand the browser on a raw JSON error page. The fragment is
        // display-only; access still requires a valid marker, which is never
        // issued on this path.
        response.redirect(
          302,
          `${flow.returnTo}#oidc_error=${encodeURIComponent(
            'The identity could not be verified for this domain.',
          )}`,
        );
        return;
      }

      const marker = await options.markerCodec.sign(identity);
      response.redirect(302, `${flow.returnTo}#oidc=${encodeURIComponent(marker)}`);
    })().catch(next);
  });

  return router;
}

function productionExchange(options: OidcRouteOptions): OidcTokenExchange {
  return async ({ code, codeVerifier, redirectUri }) => {
    const provider = options.config.oidcProvider;
    if (!provider) throw new OidcError();
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: options.config.oidcClientId ?? '',
      code_verifier: codeVerifier,
    });
    if (options.config.oidcClientSecret) body.set('client_secret', options.config.oidcClientSecret);
    const response = await fetch(OIDC_PROVIDER_METADATA[provider].tokenEndpoint, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
    });
    if (!response.ok) throw new OidcError();
    const payload = (await response.json()) as { id_token?: unknown };
    if (typeof payload.id_token !== 'string' || payload.id_token.length === 0) throw new OidcError();
    return payload.id_token;
  };
}

function safeReturnTo(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '/';
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return '/';
  if (value === '/') return '/';
  return /^\/room\/[a-z0-9]{1,8}-[a-z0-9]{1,8}\/?$/.test(value) ? value : '/';
}

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=') || undefined;
  }
  return undefined;
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
