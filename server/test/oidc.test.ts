import WebSocket from 'ws';
import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWTVerifyGetKey,
} from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildBanner } from '../src/banner.js';
import { ConfigError, parseConfig } from '../src/config.js';
import { createOidcMarkerCodec, createOidcVerifier, OidcError, OidcMarkerError } from '../src/auth/oidc.js';
import { startTestServer, TEST_TOKEN, type TestServer } from './helpers/testServer.js';

const CLIENT_ID = 'codepair-test-client';
const NOW = 1_800_000_000_000;
const GOOGLE_ISSUER = 'https://accounts.google.com';
const MICROSOFT_ISSUER = 'https://login.microsoftonline.com/tenant-123/v2.0';

type GeneratedPrivateKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
let privateKey: GeneratedPrivateKey;
let attackerKey: GeneratedPrivateKey;
let jwks: JWTVerifyGetKey;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  const attacker = await generateKeyPair('RS256', { extractable: true });
  privateKey = pair.privateKey;
  attackerKey = attacker.privateKey;
  const publicJwk = await exportJWK(pair.publicKey);
  jwks = createLocalJWKSet({
    keys: [{ ...publicJwk, kid: 'test-key', use: 'sig', alg: 'RS256' }],
  });
});

let current: TestServer | undefined;

afterEach(async () => {
  await current?.cleanup();
  current = undefined;
});

function signToken(
  claims: Record<string, unknown> = {},
  options: {
    issuer?: string;
    audience?: string;
    expiresAt?: number;
    key?: GeneratedPrivateKey;
  } = {},
): Promise<string> {
  return new SignJWT({
    email: 'alice@example.com',
    email_verified: true,
    hd: 'example.com',
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(options.issuer ?? GOOGLE_ISSUER)
    .setAudience(options.audience ?? CLIENT_ID)
    .setSubject('subject-1')
    .setIssuedAt(Math.floor(NOW / 1000))
    .setExpirationTime(Math.floor((options.expiresAt ?? NOW + 60 * 60 * 1000) / 1000))
    .sign(options.key ?? privateKey);
}

function googleVerifier(overrides: Partial<Parameters<typeof createOidcVerifier>[0]> = {}) {
  return createOidcVerifier({
    provider: 'google',
    allowedDomain: 'example.com',
    clientId: CLIENT_ID,
    jwks,
    now: () => NOW,
    ...overrides,
  });
}

function microsoftVerifier() {
  return createOidcVerifier({
    provider: 'microsoft',
    allowedDomain: 'example.com',
    clientId: CLIENT_ID,
    jwks,
    now: () => NOW,
  });
}

async function expectGoodGoogle(verifier = googleVerifier()): Promise<void> {
  await expect(verifier.verify(await signToken())).resolves.toMatchObject({
    provider: 'google',
    subject: 'subject-1',
    email: 'alice@example.com',
    domain: 'example.com',
  });
}

describe('OIDC token verification', () => {
  it('accepts a Google token with matching hd, verified email and audience', async () => {
    await expectGoodGoogle();
  });

  it('denies a Google token whose hd is a different domain', async () => {
    const verifier = googleVerifier();
    await expectGoodGoogle(verifier);

    await expect(verifier.verify(await signToken({ hd: 'other.example' }))).rejects.toBeInstanceOf(OidcError);
  });

  it('denies a Google token with the wrong audience or issuer', async () => {
    const verifier = googleVerifier();
    await expectGoodGoogle(verifier);

    await expect(
      verifier.verify(await signToken({}, { audience: 'some-other-client' })),
    ).rejects.toBeInstanceOf(OidcError);
    await expect(
      verifier.verify(await signToken({}, { issuer: 'https://evil.example' })),
    ).rejects.toBeInstanceOf(OidcError);
  });

  it('denies a Google token with email_verified false or absent', async () => {
    const verifier = googleVerifier();
    await expectGoodGoogle(verifier);

    await expect(verifier.verify(await signToken({ email_verified: false }))).rejects.toBeInstanceOf(OidcError);
    await expect(verifier.verify(await signToken({ email_verified: undefined }))).rejects.toBeInstanceOf(
      OidcError,
    );
  });

  it('denies an expired Google token', async () => {
    const verifier = googleVerifier();
    await expectGoodGoogle(verifier);

    await expect(
      verifier.verify(await signToken({}, { expiresAt: NOW - 1_000 })),
    ).rejects.toBeInstanceOf(OidcError);
  });

  it('denies a token with a malformed or unverifiable signature', async () => {
    const verifier = googleVerifier();
    await expectGoodGoogle(verifier);

    await expect(
      verifier.verify(await signToken({}, { key: attackerKey })),
    ).rejects.toBeInstanceOf(OidcError);
    await expect(verifier.verify('not-a-jwt')).rejects.toBeInstanceOf(OidcError);
  });

  it('denies when the JWKS fetch fails instead of failing open', async () => {
    const failingJwks = (async () => {
      throw new Error('network unavailable');
    }) as JWTVerifyGetKey;
    const verifier = googleVerifier({ jwks: failingJwks });

    await expect(verifier.verify(await signToken())).rejects.toBeInstanceOf(OidcError);
  });

  it('accepts a Microsoft token with a non-empty tid and matching email domain', async () => {
    const verifier = microsoftVerifier();
    const token = await signToken(
      { email: 'alice@example.com', tid: 'tenant-123' },
      { issuer: MICROSOFT_ISSUER },
    );

    await expect(verifier.verify(token)).resolves.toMatchObject({
      provider: 'microsoft',
      subject: 'subject-1',
      email: 'alice@example.com',
      domain: 'example.com',
    });
  });

  it('denies a Microsoft token with a missing tid', async () => {
    const verifier = microsoftVerifier();
    const good = await signToken(
      { email: 'alice@example.com', tid: 'tenant-123' },
      { issuer: MICROSOFT_ISSUER },
    );
    await expect(verifier.verify(good)).resolves.toBeDefined();

    const missingTid = await signToken(
      { email: 'alice@example.com', tid: undefined },
      { issuer: MICROSOFT_ISSUER },
    );
    await expect(verifier.verify(missingTid)).rejects.toBeInstanceOf(OidcError);

    const wrongEmailDomain = await signToken(
      { email: 'alice@other.example', tid: 'tenant-123' },
      { issuer: MICROSOFT_ISSUER },
    );
    await expect(verifier.verify(wrongEmailDomain)).rejects.toBeInstanceOf(OidcError);
  });
});

describe('OIDC marker lifecycle', () => {
  it('rejects a marker after a daemon restart because the signing key is ephemeral', async () => {
    const first = createOidcMarkerCodec();
    const marker = await first.sign({
      provider: 'google',
      subject: 'subject-1',
      email: 'alice@example.com',
      domain: 'example.com',
    });

    await expect(first.verify(marker)).resolves.toMatchObject({ subject: 'subject-1' });

    const restarted = createOidcMarkerCodec();
    await expect(restarted.verify(marker)).rejects.toBeInstanceOf(OidcMarkerError);
  });

  it('expires a marker without a restart', async () => {
    const clock = { now: 1_800_000_000_000 };
    const codec = createOidcMarkerCodec({ now: () => clock.now, ttlSeconds: 60 });
    const marker = await codec.sign({
      provider: 'microsoft',
      subject: 'subject-1',
      email: 'alice@example.com',
      domain: 'example.com',
    });

    clock.now += 61_000;
    await expect(codec.verify(marker)).rejects.toBeInstanceOf(OidcMarkerError);
  });
});

describe('OIDC startup and route behaviour', () => {
  it('requires provider and client id when --allow-domain is set', () => {
    const base = ['--root', '/tmp', '--token', TEST_TOKEN];

    expect(() => parseConfig([...base, '--allow-domain', 'example.com'], {})).toThrow(ConfigError);
    expect(() =>
      parseConfig([...base, '--allow-domain', 'example.com', '--oidc-provider', 'google'], {}),
    ).toThrow(ConfigError);
  });

  it('does not expose the OIDC routes when --allow-domain is absent', async () => {
    current = await startTestServer({ files: { 'a.txt': 'x\n' } });

    const response = await fetch(`${current.base}/api/oidc/start`);
    const status = await fetch(`${current.base}/api/oidc/status`);

    expect(response.status).toBe(404);
    expect(status.status).toBe(200);
    await expect(status.json()).resolves.toEqual({ required: false });
  });

  it('does not let a token alone through an OIDC-gated daemon', async () => {
    current = await startTestServer({
      files: { 'a.txt': 'x\n' },
      env: {
        CODE_PAIR_ALLOW_DOMAIN: 'example.com',
        CODE_PAIR_OIDC_PROVIDER: 'google',
        CODE_PAIR_OIDC_CLIENT_ID: CLIENT_ID,
        CODE_PAIR_OIDC_REDIRECT_URI: 'http://127.0.0.1:7420/api/oidc/callback',
      },
    });

    const response = await fetch(`${current.base}/api/session`, {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    const body = (await response.json()) as { error?: { code?: string } };

    expect(response.status).toBe(401);
    expect(body.error?.code).toBe('OIDC_REQUIRED');

    const wsStatus = await new Promise<number | undefined>((resolve) => {
      const socket = new WebSocket(`${current!.wsUrl}?path=a.txt`, ['codepair', TEST_TOKEN]);
      socket.once('open', () => {
        socket.close();
        resolve(undefined);
      });
      socket.once('unexpected-response', (_request, upgrade) => {
        upgrade.resume();
        resolve(upgrade.statusCode);
      });
      socket.once('error', () => undefined);
    });
    expect(wsStatus).toBe(401);
  });

  it('rejects a callback without a valid state cookie', async () => {
    current = await startTestServer({
      files: { 'a.txt': 'x\n' },
      env: {
        CODE_PAIR_ALLOW_DOMAIN: 'example.com',
        CODE_PAIR_OIDC_PROVIDER: 'google',
        CODE_PAIR_OIDC_CLIENT_ID: CLIENT_ID,
        CODE_PAIR_OIDC_REDIRECT_URI: 'http://127.0.0.1:7420/api/oidc/callback',
      },
    });

    const response = await fetch(`${current.base}/api/oidc/callback?code=fake&state=forged`, {
      redirect: 'manual',
    });

    expect(response.status).toBe(400);
  });

  it('completes the callback and admits a token only with the signed marker', async () => {
    const identity = {
      provider: 'google' as const,
      subject: 'subject-1',
      email: 'alice@example.com',
      domain: 'example.com',
    };
    let sawNonce = false;
    current = await startTestServer({
      files: { 'a.txt': 'x\n' },
      env: {
        CODE_PAIR_ALLOW_DOMAIN: 'example.com',
        CODE_PAIR_OIDC_PROVIDER: 'google',
        CODE_PAIR_OIDC_CLIENT_ID: CLIENT_ID,
        CODE_PAIR_OIDC_REDIRECT_URI: 'http://127.0.0.1:7420/api/oidc/callback',
      },
      oidcVerifier: {
        async verify(idToken, nonce) {
          expect(idToken).toBe('fake-id-token');
          sawNonce = typeof nonce === 'string' && nonce.length >= 16;
          return identity;
        },
      },
      oidcExchange: async ({ code, codeVerifier }) => {
        expect(code).toBe('fake-code');
        expect(codeVerifier.length).toBeGreaterThanOrEqual(16);
        return 'fake-id-token';
      },
    });

    const start = await fetch(
      `${current.base}/api/oidc/start?next=${encodeURIComponent(`/room/${current.config.roomId}`)}`,
      { redirect: 'manual' },
    );
    expect(start.status).toBe(302);
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
    const cookie = start.headers.get('set-cookie')?.split(';')[0];
    expect(state).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect(cookie).toContain('codepair_oidc_state=');

    const callback = await fetch(
      `${current.base}/api/oidc/callback?code=fake-code&state=${encodeURIComponent(state ?? '')}`,
      { headers: { Cookie: cookie ?? '' }, redirect: 'manual' },
    );
    expect(callback.status).toBe(302);
    expect(sawNonce).toBe(true);
    const returned = new URL(callback.headers.get('location') ?? '', current.base);
    expect(returned.pathname).toBe(`/room/${current.config.roomId}`);
    const marker = new URLSearchParams(returned.hash.slice(1)).get('oidc');
    expect(marker).toMatch(/^[A-Za-z0-9._~-]{16,}$/);
    expect(marker).not.toContain('fake-id-token');

    const withoutMarker = await fetch(`${current.base}/api/session`, {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(withoutMarker.status).toBe(401);

    const withMarker = await fetch(`${current.base}/api/session`, {
      headers: { Authorization: `Bearer ${TEST_TOKEN}`, 'X-CodePair-OIDC': marker ?? '' },
    });
    expect(withMarker.status).toBe(200);

    const wsStatus = await new Promise<number>((resolve) => {
      const socket = new WebSocket(
        `${current!.wsUrl}?path=a.txt&cid=oidc-marker-connection-01`,
        ['codepair', TEST_TOKEN, `oidc.${marker ?? ''}`],
      );
      socket.once('open', () => {
        socket.close();
        resolve(200);
      });
      socket.once('unexpected-response', (_request, upgrade) => {
        upgrade.resume();
        resolve(upgrade.statusCode ?? 0);
      });
      socket.once('error', () => resolve(0));
    });
    expect(wsStatus).toBe(200);
  });

  it('redirects a verifier denial back to the gate instead of returning raw JSON', async () => {
    current = await startTestServer({
      files: { 'a.txt': 'x\n' },
      env: {
        CODE_PAIR_ALLOW_DOMAIN: 'example.com',
        CODE_PAIR_OIDC_PROVIDER: 'google',
        CODE_PAIR_OIDC_CLIENT_ID: CLIENT_ID,
        CODE_PAIR_OIDC_REDIRECT_URI: 'http://127.0.0.1:7420/api/oidc/callback',
      },
      oidcVerifier: {
        async verify() {
          throw new OidcError('Mock domain denial.');
        },
      },
      oidcExchange: async () => 'fake-id-token',
    });

    const start = await fetch(
      `${current.base}/api/oidc/start?next=${encodeURIComponent(`/room/${current.config.roomId}`)}`,
      { redirect: 'manual' },
    );
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
    const cookie = start.headers.get('set-cookie')?.split(';')[0];
    const callback = await fetch(
      `${current.base}/api/oidc/callback?code=fake-code&state=${encodeURIComponent(state ?? '')}`,
      { headers: { Cookie: cookie ?? '' }, redirect: 'manual' },
    );

    expect(callback.status).toBe(302);
    const returned = new URL(callback.headers.get('location') ?? '', current.base);
    expect(returned.pathname).toBe(`/room/${current.config.roomId}`);
    const fragment = new URLSearchParams(returned.hash.slice(1));
    expect(fragment.get('oidc_error')).toMatch(/could not be verified/i);
    expect(fragment.get('oidc')).toBeNull();
  });

  it('redirects to the provider without leaking the client secret', async () => {
    const marker = 'OIDC_CLIENT_SECRET_MARKER_4c91';
    const redirectUri = 'http://127.0.0.1:7420/api/oidc/callback';
    const captured: string[] = [];
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      captured.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
      captured.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const spies = [
      stdout,
      stderr,
      vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        captured.push(args.map(String).join(' '));
      }),
      vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        captured.push(args.map(String).join(' '));
      }),
    ];
    const bodies: string[] = [];

    try {
      current = await startTestServer({
        files: { 'a.txt': 'x\n' },
        env: {
          CODE_PAIR_ALLOW_DOMAIN: 'example.com',
          CODE_PAIR_OIDC_PROVIDER: 'google',
          CODE_PAIR_OIDC_CLIENT_ID: CLIENT_ID,
          CODE_PAIR_OIDC_CLIENT_SECRET: marker,
          CODE_PAIR_OIDC_REDIRECT_URI: redirectUri,
        },
      });

      const start = await fetch(`${current.base}/api/oidc/start`, { redirect: 'manual' });
      bodies.push(start.headers.toString());
      bodies.push(await start.text());
      expect(start.status).toBe(302);
      const location = start.headers.get('location') ?? '';
      expect(location.startsWith('https://accounts.google.com/o/oauth2/v2/auth?')).toBe(true);
      const authorization = new URL(location);
      expect(authorization.searchParams.get('client_id')).toBe(CLIENT_ID);
      expect(authorization.searchParams.get('redirect_uri')).toBe(redirectUri);
      expect(authorization.searchParams.get('response_type')).toBe('code');
      expect(authorization.searchParams.get('scope')).toContain('openid');
      expect(authorization.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{16,}$/);
      expect(authorization.searchParams.get('nonce')).toMatch(/^[A-Za-z0-9_-]{16,}$/);
      expect(authorization.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{16,}$/);
      expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
      expect(start.headers.get('set-cookie')).toMatch(/HttpOnly/i);
      expect(location).not.toContain(marker);

      const admin = await current.requestAdmin('/admin/api/state');
      bodies.push(admin.headers.toString());
      bodies.push(await admin.text());

      bodies.push(
        buildBanner(current.config, {
          root: current.root,
          port: 7420,
          adminPort: 7421,
          adminToken: current.adminToken,
        }),
      );
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    expect(captured.join('\n')).not.toContain(marker);
    expect(bodies.join('\n')).not.toContain(marker);
  });
});
