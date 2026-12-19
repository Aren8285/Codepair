import { randomBytes } from 'node:crypto';
import os from 'node:os';
import { parseGithubOAuthConfig, type GithubOAuthConfig } from './accounts/githubOAuth.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_STARTUP_RULES,
  parseRuleArgument,
  rulesUnhideDefaults,
  type Rule,
} from './security/accessPolicy.js';
import type { OidcProvider } from './auth/oidc.js';
import type { TokenGrant } from './security/auth.js';
import { capabilitiesForRole, type Role } from './security/principal.js';

export type AccessMode = 'read-only' | 'read-write';
export type TunnelProvider = 'cloudflare' | 'ngrok';

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface OidcSettings {
  /** When set, guests must complete OIDC verification for this domain before token/lobby auth. */
  allowDomain?: string;
  oidcProvider?: OidcProvider;
  oidcClientId?: string;
  /** Server-only OAuth client secret; never send or log this. */
  oidcClientSecret?: string;
  /** Registered callback URL; defaults to the configured/public origin plus /api/oidc/callback. */
  oidcRedirectUri?: string;
}

export interface ServerConfig extends OidcSettings {
  dataDir: string;
  githubOAuth?: GithubOAuthConfig;
  /** Absolute path of the shared directory. */
  root: string;
  host: string;
  port: number;
  /** Loopback-only Host console port. Never configurable to anything but loopback. */
  adminPort: number;
  /** Primary token: `--token`, or the generated owner token. */
  token: string;
  /** Every token this session accepts, each mapped to one role. */
  tokens: TokenGrant[];
  tokenWasGenerated: boolean;
  /** Stable room identifier for this session (signalling + share links). */
  roomId: string;
  /** Dev-only: origin of the Vite server, used in the printed link and WS origin checks. */
  devClientUrl?: string;
  /** Extra browser origins accepted by the WebSocket upgrade. */
  allowedOrigins: string[];
  saveDebounceMs: number;
  maxFileBytes: number;
  terminalEnabled: boolean;
  /** GO 1 stub: candidate interview terminal sandbox opt-in. */
  interviewSandbox: boolean;
  /** Docker image used by the candidate interview sandbox. */
  interviewSandboxImage: string;
  /** Host path rules given at startup with `--rule`, already parsed. */
  rules: Rule[];
  /** The Host confirmed lifting a built-in secret default (`--confirm-unhide`). */
  confirmUnhide: boolean;
  /** Join approval is on unless `--no-lobby`. */
  lobbyEnabled: boolean;
  /** Guests are admitted immediately (`--open-lobby`), but the room stays selectable. */
  lobbyOpen: boolean;
  /**
   * Unverified claim gate: guests must give an email on this domain before
   * they can ask to join. It filters the queue, it never admits anyone.
   */
  claimDomain?: string;
  /** A pending lobby entry expires after this long (`--lobby-timeout`). */
  lobbyTimeoutMs: number;
  iceServers: IceServerConfig[];
  /** TURN shared secret; server-only. When set, a fresh credential is minted per session response. */
  turnSecret?: string;
  /** TURN service addresses configured by the Host. */
  turnUrls: string[];
  /** Lifetime of a minted TURN credential, in seconds. */
  turnCredentialTtl: number;
  tunnelProvider?: TunnelProvider;
  clientDist: string;
  quiet: boolean;
  /** Open the Host console in the browser at startup (`--no-open` disables it). */
  openConsole: boolean;
}

export class ConfigError extends Error {
  readonly code = 'CONFIG_ERROR';
}

const DEFAULT_PORT = 7420;
const MAX_TOKEN_BYTES = 512;
const DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/**
 * Validate the all-or-nothing OIDC gate before either listener binds. Keeping
 * this separate lets programmatic callers enforce the same rules as the CLI.
 */
export function assertOidcConfig(settings: OidcSettings): void {
  if (settings.oidcProvider !== undefined && settings.oidcProvider !== 'google' && settings.oidcProvider !== 'microsoft') {
    throw new ConfigError('--oidc-provider must be "google" or "microsoft".');
  }
  if (settings.oidcClientSecret !== undefined && settings.oidcClientSecret.length === 0) {
    throw new ConfigError('--oidc-client-secret must not be empty.');
  }
  if (settings.oidcRedirectUri !== undefined) {
    let redirect: URL;
    try {
      redirect = new URL(settings.oidcRedirectUri);
    } catch {
      throw new ConfigError('--oidc-redirect-uri must be an absolute http(s) URL.');
    }
    if ((redirect.protocol !== 'http:' && redirect.protocol !== 'https:') || redirect.hash) {
      throw new ConfigError('--oidc-redirect-uri must be an absolute http(s) URL without a fragment.');
    }
  }
  if (settings.allowDomain === undefined) return;
  if (!DOMAIN_PATTERN.test(settings.allowDomain)) {
    throw new ConfigError('--allow-domain must be a bare domain such as "example.com".');
  }
  if (settings.oidcProvider === undefined) {
    throw new ConfigError('--allow-domain requires --oidc-provider google|microsoft.');
  }
  if (!settings.oidcClientId) {
    throw new ConfigError('--allow-domain requires --oidc-client-id.');
  }
}

export function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Room links look like `/room/xyz-123`; ids are random, short and URL-safe. */
export function generateRoomId(): string {
  const hex = randomBytes(4).toString('hex');
  return `${hex.slice(0, 4)}-${hex.slice(4)}`;
}

export interface TurnSettings {
  turnSecret?: string;
  turnUrls: string[];
  turnCredentialTtl: number;
}

/**
 * Validate TURN settings eagerly. This is called by parseConfig before the
 * daemon binds either port, and by createCodepairServer for callers that
 * construct a ServerConfig without going through the CLI parser.
 */
export function assertTurnConfig(settings: TurnSettings): void {
  if (
    !Number.isInteger(settings.turnCredentialTtl) ||
    settings.turnCredentialTtl < 1 ||
    settings.turnCredentialTtl > 86_400
  ) {
    throw new ConfigError('--turn-credential-ttl must be an integer between 1 and 86400 seconds.');
  }
  if (settings.turnSecret === undefined) return;
  if (!settings.turnSecret.trim()) {
    throw new ConfigError('--turn-secret must not be empty.');
  }
  if (settings.turnUrls.length === 0) {
    throw new ConfigError('--turn-secret requires at least one --turn-urls entry.');
  }
  const malformed = settings.turnUrls.find((url) => !/^turns?:\S+$/i.test(url));
  if (malformed !== undefined) {
    throw new ConfigError(`Invalid TURN URL "${malformed}". Expected a turn: or turns: URL.`);
  }
}

export function parseConfig(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): ServerConfig {
  const flags = parseFlags(argv);
  const dataDirInput = flagValue(flags, 'data-dir') ?? env.CODE_PAIR_DATA_DIR ?? path.join(os.homedir(), '.codepair-final');
  if (!dataDirInput.trim()) throw new ConfigError('--data-dir must not be empty.');
  const dataDir = path.resolve(cwd, dataDirInput);
  let githubOAuth: GithubOAuthConfig | undefined;
  try { githubOAuth = parseGithubOAuthConfig(env); }
  catch (error) { throw new ConfigError(error instanceof Error ? error.message : 'Invalid GitHub OAuth configuration.'); }
  const rootInput = flagValue(flags, 'root') ?? cwd;
  const root = path.resolve(cwd, rootInput);

  const modeRaw = (flagValue(flags, 'mode') ?? env.CODE_PAIR_MODE ?? 'read-write').toLowerCase();
  if (modeRaw !== 'read-only' && modeRaw !== 'read-write' && modeRaw !== 'ro' && modeRaw !== 'rw') {
    throw new ConfigError(`Invalid mode "${modeRaw}". Use "read-only" or "read-write".`);
  }
  const mode: AccessMode = modeRaw === 'read-only' || modeRaw === 'ro' ? 'read-only' : 'read-write';

  const portRaw = flagValue(flags, 'port') ?? env.CODE_PAIR_PORT ?? String(DEFAULT_PORT);
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError(`Invalid port "${portRaw}".`);
  }

  const host = flagValue(flags, 'host') ?? env.CODE_PAIR_HOST ?? '127.0.0.1';
  if (!host.trim()) throw new ConfigError('Host must not be empty.');

  // The admin listener is loopback-only; only its port is configurable.
  const adminPortRaw = flagValue(flags, 'admin-port') ?? env.CODE_PAIR_ADMIN_PORT;
  let adminPort: number;
  if (adminPortRaw !== undefined) {
    adminPort = Number(adminPortRaw);
    if (!Number.isInteger(adminPort) || adminPort < 0 || adminPort > 65535) {
      throw new ConfigError(`Invalid admin port "${adminPortRaw}".`);
    }
  } else if (port === 0) {
    // Tests ask for an ephemeral guest port; the admin port follows suit.
    adminPort = 0;
  } else if (port === 65535) {
    throw new ConfigError('--port 65535 leaves no room for the admin port; pass --admin-port <n>.');
  } else {
    adminPort = port + 1;
  }
  if (adminPort !== 0 && adminPort === port) {
    throw new ConfigError('The admin port must differ from the guest port.');
  }

  // `--token` keeps its historical meaning: full access in read-write mode and a
  // read-only viewer in `--mode read-only`. Extra roles are opt-in.
  const primaryRole: Role = mode === 'read-only' ? 'viewer' : 'owner';
  const envToken = flagValue(flags, 'token') ?? env.CODE_PAIR_TOKEN;
  const token = envToken ?? generateToken();
  assertToken(token);

  const tokens: TokenGrant[] = [{ token, role: primaryRole }];
  for (const [role, value] of [
    ['editor', flagValue(flags, 'editor-token')],
    ['viewer', flagValue(flags, 'viewer-token')],
  ] as const) {
    if (value === undefined) continue;
    assertToken(value);
    tokens.push({ token: value, role });
  }
  assertDistinctTokens(tokens);

  const devClientUrl = flagValue(flags, 'dev-client') ?? env.CODE_PAIR_DEV_CLIENT;
  if (devClientUrl) assertOrigin(devClientUrl, 'dev client URL');

  const allowedOrigins = [
    ...(flagValue(flags, 'allow-origin') ?? env.CODE_PAIR_ALLOW_ORIGINS ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    ...(devClientUrl ? [new URL(devClientUrl).origin] : []),
  ];
  for (const origin of allowedOrigins) assertOrigin(origin, 'allowed origin');

  const tunnelRaw = flagValue(flags, 'tunnel') ?? env.CODE_PAIR_TUNNEL;
  if (tunnelRaw && tunnelRaw !== 'cloudflare' && tunnelRaw !== 'ngrok') {
    throw new ConfigError('--tunnel must be "cloudflare" or "ngrok".');
  }

  // Repeatable `--rule "<glob>=<hidden|r|rw>"`: a bad rule is a startup error,
  // and lifting a built-in secret default requires --confirm-unhide.
  const ruleRaw = flagValue(flags, 'rule');
  const ruleValues = ruleRaw === undefined ? [] : ruleRaw.split('\u001f');
  if (ruleValues.length > MAX_STARTUP_RULES) {
    throw new ConfigError(`--rule may be given at most ${MAX_STARTUP_RULES} times.`);
  }
  let rules: Rule[];
  try {
    rules = ruleValues.map((value) => parseRuleArgument(value));
  } catch (error) {
    throw new ConfigError(error instanceof Error ? error.message : 'Invalid --rule.');
  }
  const claimRaw = (flagValue(flags, 'claim-domain') ?? env.CODE_PAIR_CLAIM_DOMAIN)?.trim().toLowerCase();
  if (claimRaw !== undefined && !DOMAIN_PATTERN.test(claimRaw)) {
    throw new ConfigError('--claim-domain must be a bare domain such as "vjti.ac.in".');
  }
  const lobbyEnabled = flags['no-lobby'] !== true;
  const lobbyOpen = flags['open-lobby'] === true;
  const lobbyTimeoutRaw = flagValue(flags, 'lobby-timeout');
  let lobbyTimeoutMs = 120_000;
  if (lobbyTimeoutRaw !== undefined) {
    const seconds = Number(lobbyTimeoutRaw);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) {
      throw new ConfigError(`Invalid lobby timeout "${lobbyTimeoutRaw}". Use 1-3600 seconds.`);
    }
    lobbyTimeoutMs = seconds * 1000;
  }

  const confirmUnhide = flags['confirm-unhide'] === true;
  if (rulesUnhideDefaults(rules) && !confirmUnhide) {
    throw new ConfigError('A --rule exposes a built-in secret default; pass --confirm-unhide to allow it.');
  }

  if (flags['turn-secret'] === true) throw new ConfigError('--turn-secret requires a value.');
  if (flags['turn-urls'] === true) throw new ConfigError('--turn-urls requires a value.');
  if (flags['turn-credential-ttl'] === true) throw new ConfigError('--turn-credential-ttl requires a value.');
  const turnSecret = flagValue(flags, 'turn-secret') ?? env.CODE_PAIR_TURN_SECRET;
  const turnUrls = (flagValue(flags, 'turn-urls') ?? env.CODE_PAIR_TURN_URLS ?? '')
    .split(',')
    .map((url) => url.trim())
    .filter(Boolean);
  const turnCredentialTtl = Number(
    flagValue(flags, 'turn-credential-ttl') ?? env.CODE_PAIR_TURN_CREDENTIAL_TTL ?? 3600,
  );
  assertTurnConfig({ turnSecret, turnUrls, turnCredentialTtl });

  if (flags['allow-domain'] === true) throw new ConfigError('--allow-domain requires a value.');
  if (flags['oidc-provider'] === true) throw new ConfigError('--oidc-provider requires a value.');
  if (flags['oidc-client-id'] === true) throw new ConfigError('--oidc-client-id requires a value.');
  if (flags['oidc-client-secret'] === true) throw new ConfigError('--oidc-client-secret requires a value.');
  if (flags['oidc-redirect-uri'] === true) throw new ConfigError('--oidc-redirect-uri requires a value.');
  const allowDomainRaw = flagValue(flags, 'allow-domain') ?? env.CODE_PAIR_ALLOW_DOMAIN;
  const allowDomain = allowDomainRaw?.trim().toLowerCase();
  const providerRaw = flagValue(flags, 'oidc-provider') ?? env.CODE_PAIR_OIDC_PROVIDER;
  const oidcProvider = providerRaw?.trim().toLowerCase() as OidcProvider | undefined;
  const oidcClientId = (flagValue(flags, 'oidc-client-id') ?? env.CODE_PAIR_OIDC_CLIENT_ID)?.trim();
  const oidcClientSecret = flagValue(flags, 'oidc-client-secret') ?? env.CODE_PAIR_OIDC_CLIENT_SECRET;
  const oidcRedirectUri = (
    flagValue(flags, 'oidc-redirect-uri') ?? env.CODE_PAIR_OIDC_REDIRECT_URI
  )?.trim();
  assertOidcConfig({ allowDomain, oidcProvider, oidcClientId, oidcClientSecret, oidcRedirectUri });

  return {
    root,
    dataDir,
    githubOAuth,
    host,
    port,
    adminPort,
    token,
    tokens,
    tokenWasGenerated: envToken === undefined,
    roomId: generateRoomId(),
    devClientUrl: devClientUrl ? devClientUrl.replace(/\/$/, '') : undefined,
    allowedOrigins: [...new Set(allowedOrigins)],
    saveDebounceMs: Number(env.CODE_PAIR_SAVE_DEBOUNCE_MS ?? 300),
    maxFileBytes: Number(env.CODE_PAIR_MAX_FILE_BYTES ?? 5 * 1024 * 1024),
    terminalEnabled: !flags['no-terminal'] && env.CODE_PAIR_TERMINAL !== 'off',
    interviewSandbox: flags['interview-sandbox'] === true,
    interviewSandboxImage:
      flagValue(flags, 'interview-sandbox-image') ??
      env.CODE_PAIR_INTERVIEW_SANDBOX_IMAGE ??
      'node:22-bookworm-slim',
    rules,
    confirmUnhide,
    lobbyEnabled,
    lobbyOpen,
    claimDomain: claimRaw,
    lobbyTimeoutMs,
    iceServers: parseIceServers(flagValue(flags, 'ice-servers') ?? env.CODE_PAIR_ICE_SERVERS),
    turnSecret,
    turnUrls,
    turnCredentialTtl,
    allowDomain,
    oidcProvider,
    oidcClientId,
    oidcClientSecret,
    oidcRedirectUri,
    tunnelProvider: tunnelRaw as TunnelProvider | undefined,
    clientDist: path.resolve(
      env.CODE_PAIR_CLIENT_DIST ??
        path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'client', 'dist'),
    ),
    quiet: Boolean(flags.quiet),
    openConsole: flags['no-open'] !== true && env.CODE_PAIR_OPEN !== 'off',
  };
}

function flagValue(flags: Record<string, string | true>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === 'string' ? value : undefined;
}

function parseFlags(argv: string[]): Record<string, string | true> {
  const result: Record<string, string | true> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg || !arg.startsWith('--')) continue;
    const equals = arg.indexOf('=');
    if (equals !== -1) {
      result[arg.slice(2, equals)] = arg.slice(equals + 1);
      continue;
    }
    const name = arg.slice(2);
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith('--')) {
      if (name === 'allow-origin' && typeof result[name] === 'string') {
        result[name] = `${result[name]},${next}`;
      } else if (name === 'rule' && typeof result[name] === 'string') {
        // Repeatable: join with a separator no rule can contain.
        result[name] = `${result[name]}\u001f${next}`;
      } else {
        result[name] = next;
      }
      index += 1;
    } else {
      result[name] = true;
    }
  }
  return result;
}

function assertOrigin(value: string, label: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError(`Invalid ${label}: ${value}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(`${label} must use http(s): ${value}`);
  }
  if (parsed.origin === 'null') throw new ConfigError(`Invalid ${label}: ${value}`);
}

const MAX_ICE_SERVERS = 8;

function parseIceServers(raw: string | undefined): IceServerConfig[] {
  const fallback: IceServerConfig[] = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (!raw) return fallback;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError('CODE_PAIR_ICE_SERVERS must be a JSON array of RTCIceServer objects.');
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_ICE_SERVERS) {
    throw new ConfigError(`CODE_PAIR_ICE_SERVERS must be an array with 1..${MAX_ICE_SERVERS} entries.`);
  }
  return parsed.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new ConfigError(`CODE_PAIR_ICE_SERVERS[${index}] must be an object.`);
    }
    const candidate = entry as Record<string, unknown>;
    const urls = candidate.urls;
    const validUrls =
      (typeof urls === 'string' && urls.length > 0) ||
      (Array.isArray(urls) && urls.length > 0 && urls.every((url) => typeof url === 'string' && url.length > 0));
    if (!validUrls) {
      throw new ConfigError(`CODE_PAIR_ICE_SERVERS[${index}].urls must be a non-empty string or string array.`);
    }
    const server: IceServerConfig = { urls: urls as string | string[] };
    if (candidate.username !== undefined) {
      if (typeof candidate.username !== 'string') {
        throw new ConfigError(`CODE_PAIR_ICE_SERVERS[${index}].username must be a string.`);
      }
      server.username = candidate.username;
    }
    if (candidate.credential !== undefined) {
      if (typeof candidate.credential !== 'string') {
        throw new ConfigError(`CODE_PAIR_ICE_SERVERS[${index}].credential must be a string.`);
      }
      server.credential = candidate.credential;
    }
    return server;
  });
}

function assertToken(token: string): void {
  if (token.length < 16 || Buffer.byteLength(token) > MAX_TOKEN_BYTES) {
    throw new ConfigError('Access token must be between 16 and 512 bytes.');
  }
  if (!/^[A-Za-z0-9._~-]+$/.test(token)) {
    throw new ConfigError(
      'Access token may only contain letters, digits, dot, underscore, tilde or hyphen (it is sent as a WebSocket subprotocol).',
    );
  }
}

/** Two roles sharing a token would silently collapse into one access level. */
function assertDistinctTokens(tokens: TokenGrant[]): void {
  const seen = new Map<string, Role>();
  for (const grant of tokens) {
    const existing = seen.get(grant.token);
    if (existing !== undefined) {
      throw new ConfigError(`Access tokens must be distinct: the ${existing} and ${grant.role} tokens are identical.`);
    }
    seen.set(grant.token, grant.role);
  }
}

export function normalizeMode(value: string | undefined): AccessMode {
  return value === 'read-only' ? 'read-only' : 'read-write';
}

/** Banner line printed when a shell can read files the path policy hides. */
export const TERMINAL_BYPASS_WARNING = 'Terminal access bypasses path rules; hidden files are readable from a shell.';

/** Is a shell available to any configured role? Then path rules do not apply to it. */
export function terminalBypassesRules(config: Pick<ServerConfig, 'terminalEnabled' | 'tokens'>): boolean {
  if (!config.terminalEnabled) return false;
  return config.tokens.some((grant) => capabilitiesForRole(grant.role).has('term.use'));
}
