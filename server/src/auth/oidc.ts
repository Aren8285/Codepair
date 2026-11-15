import { randomBytes } from 'node:crypto';
import {
  SignJWT,
  createRemoteJWKSet,
  decodeJwt,
  jwtVerify,
  type JWTVerifyGetKey,
} from 'jose';

export type OidcProvider = 'google' | 'microsoft';

export interface OidcProviderMetadata {
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
  readonly issuer: string;
}

export const OIDC_PROVIDER_METADATA: Record<OidcProvider, OidcProviderMetadata> = {
  google: {
    authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenEndpoint: 'https://oauth2.googleapis.com/token',
    jwksUri: 'https://www.googleapis.com/oauth2/v3/certs',
    issuer: 'https://accounts.google.com',
  },
  microsoft: {
    authorizationEndpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenEndpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    jwksUri: 'https://login.microsoftonline.com/common/discovery/v2.0/keys',
    // Microsoft issues tenant-specific issuers; the verifier derives the
    // expected issuer from the token's tid claim before verifying the signature.
    issuer: 'https://login.microsoftonline.com/common/v2.0',
  },
};

/** A verified OIDC identity. The raw ID token is never returned. */
export interface OidcIdentity {
  readonly provider: OidcProvider;
  readonly subject: string;
  readonly email: string;
  readonly domain: string;
}

export interface OidcVerifierOptions {
  readonly provider: OidcProvider;
  readonly allowedDomain: string;
  readonly clientId: string;
  /** Test seam; production uses jose's createRemoteJWKSet for the provider. */
  readonly jwks?: JWTVerifyGetKey;
  readonly now?: () => number;
}

export interface OidcVerifier {
  /** expectedNonce binds the ID token to this authorization request. */
  verify(idToken: string, expectedNonce?: string): Promise<OidcIdentity>;
}

/**
 * Verify a provider ID token with jose's intended JWKS flow.
 *
 * The only unverified read is the Microsoft tid, used to select the expected
 * tenant issuer before jwtVerify performs the real signature, issuer, audience
 * and expiry checks. Every failure — including a network/JWKS failure — becomes
 * an OidcError, so callers can only fail closed.
 */
export function createOidcVerifier(options: OidcVerifierOptions): OidcVerifier {
  const metadata = OIDC_PROVIDER_METADATA[options.provider];
  const jwks = options.jwks ?? createRemoteJWKSet(new URL(metadata.jwksUri));
  const now = options.now ?? (() => Date.now());
  const allowedDomain = options.allowedDomain.trim().toLowerCase();

  return {
    async verify(idToken: string, expectedNonce?: string): Promise<OidcIdentity> {
      try {
        let expectedIssuer = metadata.issuer;
        if (options.provider === 'microsoft') {
          // decodeJwt is only routing here. The tid is checked again after the
          // signature is verified; no claim is trusted before jwtVerify returns.
          const unverified = decodeJwt(idToken);
          const tid = unverified.tid;
          if (typeof tid !== 'string' || tid.trim().length === 0) {
            throw new OidcError('Microsoft token has no tenant id.');
          }
          expectedIssuer = `https://login.microsoftonline.com/${tid}/v2.0`;
        }

        const { payload } = await jwtVerify(idToken, jwks, {
          algorithms: ['RS256'],
          issuer: expectedIssuer,
          audience: options.clientId,
          currentDate: new Date(now()),
        });

        if (payload.email_verified !== true) {
          throw new OidcError('The provider did not assert a verified email.');
        }
        if (expectedNonce !== undefined && payload.nonce !== expectedNonce) {
          throw new OidcError('The token nonce does not match this sign-in request.');
        }
        if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
          throw new OidcError('The token has no subject.');
        }
        if (typeof payload.email !== 'string' || payload.email.length === 0) {
          throw new OidcError('The token has no email address.');
        }

        let identityDomain: string;
        if (options.provider === 'google') {
          // hd is asserted by Google about the Workspace account. Checking an
          // email suffix instead would allow a non-hosted account whose address
          // happens to end in the domain to pass.
          const hostedDomain = payload.hd;
          if (typeof hostedDomain !== 'string' || hostedDomain.trim().toLowerCase() !== allowedDomain) {
            throw new OidcError('The Google hosted-domain claim does not match.');
          }
          identityDomain = hostedDomain.trim().toLowerCase();
        } else {
          if (typeof payload.tid !== 'string' || payload.tid.trim().length === 0) {
            throw new OidcError('The Microsoft token has no tenant id.');
          }
          identityDomain = domainFromEmail(payload.email);
          if (identityDomain !== allowedDomain) {
            throw new OidcError('The Microsoft email domain does not match.');
          }
        }

        return {
          provider: options.provider,
          subject: payload.sub,
          email: payload.email,
          domain: identityDomain,
        };
      } catch (error) {
        if (error instanceof OidcError) throw error;
        throw new OidcError();
      }
    },
  };
}

function domainFromEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1) throw new OidcError('The email address is malformed.');
  return email.slice(at + 1).trim().toLowerCase();
}

export class OidcError extends Error {
  readonly code = 'OIDC_DENIED';

  constructor(message = 'OIDC verification failed.') {
    super(message);
    this.name = 'OidcError';
  }
}

/**
 * A short-lived, signed domain-verification marker kept in the browser tab.
 * It is deliberately not the raw ID token: it carries only the verified
 * identity fields the daemon needs, and it is signed with a key generated at
 * daemon startup. Restarting the daemon therefore invalidates every marker.
 *
 * There is no live revocation: a marker remains valid until its own expiry or
 * daemon restart, whichever comes first.
 */
export interface OidcMarkerCodec {
  sign(identity: OidcIdentity): Promise<string>;
  verify(marker: string): Promise<OidcIdentity>;
}

export interface OidcMarkerCodecOptions {
  /** Test seam only; production generates a fresh 32-byte key per daemon. */
  key?: Uint8Array;
  now?: () => number;
  ttlSeconds?: number;
}

const MARKER_ISSUER = 'codepair-oidc-marker';
const MARKER_AUDIENCE = 'codepair';
const DEFAULT_MARKER_TTL_SECONDS = 12 * 60 * 60;

export function createOidcMarkerCodec(options: OidcMarkerCodecOptions = {}): OidcMarkerCodec {
  const key = options.key ?? randomBytes(32);
  const now = options.now ?? (() => Date.now());
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_MARKER_TTL_SECONDS;

  return {
    sign(identity: OidcIdentity): Promise<string> {
      const issuedAt = Math.floor(now() / 1000);
      return new SignJWT({
        email: identity.email,
        domain: identity.domain,
        provider: identity.provider,
      })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setIssuer(MARKER_ISSUER)
        .setAudience(MARKER_AUDIENCE)
        .setSubject(identity.subject)
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + ttlSeconds)
        .sign(key);
    },

    async verify(marker: string): Promise<OidcIdentity> {
      try {
        const { payload } = await jwtVerify(marker, key, {
          algorithms: ['HS256'],
          issuer: MARKER_ISSUER,
          audience: MARKER_AUDIENCE,
          currentDate: new Date(now()),
        });
        if (
          typeof payload.sub !== 'string' ||
          typeof payload.email !== 'string' ||
          typeof payload.domain !== 'string' ||
          (payload.provider !== 'google' && payload.provider !== 'microsoft')
        ) {
          throw new OidcMarkerError();
        }
        return {
          provider: payload.provider,
          subject: payload.sub,
          email: payload.email,
          domain: payload.domain,
        };
      } catch (error) {
        if (error instanceof OidcMarkerError) throw error;
        throw new OidcMarkerError();
      }
    },
  };
}

export class OidcMarkerError extends Error {
  readonly code = 'OIDC_MARKER_INVALID';

  constructor() {
    super('The OIDC session marker is invalid or expired.');
    this.name = 'OidcMarkerError';
  }
}
