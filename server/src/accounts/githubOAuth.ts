import { createHash } from 'node:crypto';
import { AppError } from '../errors.js';
import { parseGithubLink } from './validation.js';
import type { GithubConnection } from './githubEvidenceTypes.js';

export const GITHUB_CALLBACK_PATH = '/api/accounts/github/callback';
export interface GithubOAuthConfig { clientId: string; clientSecret: string; callbackUrl: string; comparisonOrigin?: string; relayLogin?: boolean }
export interface GithubIdentity { id: string; login: string }

export function parseGithubOAuthConfig(env: NodeJS.ProcessEnv): GithubOAuthConfig | undefined {
  const clientId = env.CODE_PAIR_GITHUB_CLIENT_ID?.trim();
  const clientSecret = env.CODE_PAIR_GITHUB_CLIENT_SECRET?.trim();
  const callback = env.CODE_PAIR_GITHUB_CALLBACK_URL?.trim();
  if (!clientId && !clientSecret && !callback) return undefined;
  if (!clientId || !clientSecret || !callback) throw new Error('Set CODE_PAIR_GITHUB_CLIENT_ID, CODE_PAIR_GITHUB_CLIENT_SECRET and CODE_PAIR_GITHUB_CALLBACK_URL together.');
  if (clientId.length > 200 || clientSecret.length > 1024 || callback.length > 2048 || /\s/.test(clientId)) {
    throw new Error('The GitHub OAuth configuration is invalid. Check the client ID, secret and callback URL.');
  }
  let url: URL;
  try { url = new URL(callback); } catch { throw new Error('CODE_PAIR_GITHUB_CALLBACK_URL must be an absolute URL.'); }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
      url.pathname !== GITHUB_CALLBACK_PATH || url.username || url.password || url.hash || url.search) {
    throw new Error(`CODE_PAIR_GITHUB_CALLBACK_URL must end with ${GITHUB_CALLBACK_PATH} and use HTTPS (HTTP is allowed only on localhost).`);
  }
  const comparisonOrigin = env.CODE_PAIR_COMPARISON_ORIGIN?.trim();
  if (comparisonOrigin) {
    if (!/^https:\/\/[a-z0-9-]+\.ngrok(?:-free)?\.(?:dev|app)$/.test(comparisonOrigin) || !loopback) {
      throw new Error('Use the assigned HTTPS ngrok origin and a local CodePair callback.');
    }
    return { clientId, clientSecret, callbackUrl: url.href, comparisonOrigin, relayLogin: env.CODE_PAIR_GITHUB_RELAY === '1' };
  }
  return { clientId, clientSecret, callbackUrl: url.href };
}

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/** Fixed GitHub endpoints; never follow redirects with client secrets or tokens. */
export class GithubOAuthClient {
  constructor(private readonly config: GithubOAuthConfig, private readonly fetcher: typeof fetch = fetch, private readonly now: () => number = Date.now) {}

  authorize(state: string, verifier: string, login: string): string {
    const url = new URL('https://github.com/login/oauth/authorize');
    url.search = new URLSearchParams({ client_id: this.config.clientId, redirect_uri: this.config.callbackUrl,
      state, scope: '', login, prompt: 'select_account', code_challenge: pkceChallenge(verifier), code_challenge_method: 'S256' }).toString();
    return url.href;
  }

  async identity(code: string, verifier: string): Promise<GithubIdentity> {
    return (await this.authenticate(code, verifier)).identity;
  }

  async authenticate(code: string, verifier: string): Promise<{ identity: GithubIdentity; connection: GithubConnection }> {
    const token = await this.json('https://github.com/login/oauth/access_token', {
      method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.config.clientId, client_secret: this.config.clientSecret,
        redirect_uri: this.config.callbackUrl, code, code_verifier: verifier }).toString(),
    });
    return this.validatePublicToken(token);
  }

  async validatePublicToken(token: Record<string, unknown>): Promise<{ identity: GithubIdentity; connection: GithubConnection }> {
    if (token.error || typeof token.access_token !== 'string' || !token.access_token || token.access_token.length > 4096 ||
        /[\s\x00-\x1f\x7f]/.test(token.access_token) || typeof token.token_type !== 'string' || token.token_type.toLowerCase() !== 'bearer') {
      throw new AppError(502, 'GITHUB_EXCHANGE_FAILED', 'GitHub could not complete verification. Please try again.');
    }
    if (typeof token.scope !== 'string') throw new AppError(502, 'GITHUB_EXCHANGE_FAILED', 'GitHub did not confirm public-only permissions. Please reconnect.');
    if (token.scope.trim() !== '') {
      throw new AppError(403, 'GITHUB_PUBLIC_SCOPE_REQUIRED', 'Reconnect GitHub with public-only permissions.');
    }
    let expiresAt: number | null = null;
    if (token.expires_in !== undefined) {
      if (!Number.isSafeInteger(token.expires_in) || Number(token.expires_in) <= 0 || Number(token.expires_in) > 31_536_000) {
        throw new AppError(502, 'GITHUB_EXCHANGE_FAILED', 'GitHub returned an invalid credential expiry.');
      }
      expiresAt = this.now() + Number(token.expires_in) * 1000;
    }
    const user = await this.json('https://api.github.com/user', { headers: {
      Accept: 'application/vnd.github+json', Authorization: `Bearer ${token.access_token}`,
      'X-GitHub-Api-Version': '2026-03-10', 'User-Agent': 'CodePair',
    } });
    if (!Number.isSafeInteger(user.id) || Number(user.id) <= 0 || typeof user.login !== 'string' || user.type !== 'User') {
      throw new AppError(502, 'GITHUB_IDENTITY_INVALID', 'GitHub returned an unexpected account identity.');
    }
    let login: string;
    try { login = parseGithubLink(`https://github.com/${user.login}`).githubUsername; }
    catch { throw new AppError(502, 'GITHUB_IDENTITY_INVALID', 'GitHub returned an unexpected account identity.'); }
    return { identity: { id: String(user.id), login }, connection: { accessToken: token.access_token, scope: '', expiresAt } };
  }

  private async json(url: string, init: RequestInit): Promise<Record<string, unknown>> {
    try {
      const response = await this.fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error('GitHub request failed.');
      const value: unknown = await response.json();
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid GitHub response.');
      return value as Record<string, unknown>;
    } catch {
      // Never expose provider response bodies, request credentials or auth codes.
      throw new AppError(502, 'GITHUB_UNAVAILABLE', 'GitHub is unavailable right now. Please try again.');
    }
  }
}
