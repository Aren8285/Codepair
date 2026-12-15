import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppError } from '../errors.js';

/**
 * The Host's saved startup choices.
 *
 * The console writes this file so the Host never retypes flags: how the session
 * is reached (loopback, LAN or a Cloudflare tunnel) and how guests may get in.
 * It is applied by `index.ts` on the next start; explicit flags and
 * environment variables always win over it.
 *
 * No secret is stored here, so the file is safe to keep on disk.
 */
export type Reach = 'loopback' | 'lan' | 'cloudflare';

/**
 * `anyone` admits every authenticated guest, `waiting-room` makes the Host
 * approve each one, and `domain` asks for an email on an allowed domain before
 * the request reaches the Host. The claim is self-declared: the Host still
 * approves every request, so the claim filters the queue and never admits.
 */
export type EntryMode = 'anyone' | 'waiting-room' | 'domain';

/** The only domains offered for now; a real account check replaces this. */
export const ENTRY_DOMAINS = ['gmail.com', 'vjti.ac.in'] as const;
export type EntryDomain = (typeof ENTRY_DOMAINS)[number];

export interface SetupProfile {
  reach: Reach;
  entry: EntryMode;
  /** One of `ENTRY_DOMAINS` when entry is `domain`; null otherwise. */
  allowedDomain: EntryDomain | null;
  /** When the console last saved a choice; null for a file that never existed. */
  updatedAt: number | null;
}

export function setupProfilePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.CODE_PAIR_SETUP_FILE;
  if (override && override.trim().length > 0) return path.resolve(override.trim());
  return path.join(os.homedir(), '.codepair', 'setup.json');
}

export function emptySetupProfile(): SetupProfile {
  return { reach: 'loopback', entry: 'waiting-room', allowedDomain: null, updatedAt: null };
}

/** A saved profile, or the defaults. A corrupt file never blocks startup. */
export async function readSetupProfile(): Promise<SetupProfile> {
  try {
    const text = await fsp.readFile(setupProfilePath(), 'utf8');
    return normalize(JSON.parse(text));
  } catch {
    return emptySetupProfile();
  }
}

/**
 * Merge a console edit into the saved profile and write it for the next start.
 * Every value is validated before anything is written, so a rejected edit
 * leaves the previous file untouched.
 */
export async function writeSetupProfile(raw: unknown): Promise<SetupProfile> {
  const body =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const saved = await readSetupProfile();
  const next: SetupProfile = { ...saved, updatedAt: Date.now() };

  if (body.reach !== undefined) {
    if (body.reach !== 'loopback' && body.reach !== 'lan' && body.reach !== 'cloudflare') {
      throw new AppError(400, 'BAD_REQUEST', '"reach" must be "loopback", "lan" or "cloudflare".');
    }
    next.reach = body.reach;
  }

  if (body.entry !== undefined) {
    if (body.entry !== 'anyone' && body.entry !== 'waiting-room' && body.entry !== 'domain') {
      throw new AppError(400, 'BAD_REQUEST', '"entry" must be "anyone", "waiting-room" or "domain".');
    }
    next.entry = body.entry;
  }

  if (body.allowedDomain !== undefined) {
    const domain = typeof body.allowedDomain === 'string' ? body.allowedDomain.trim().toLowerCase() : null;
    if (domain !== null && !isEntryDomain(domain)) {
      throw new AppError(
        400,
        'BAD_REQUEST',
        `"allowedDomain" must be one of: ${ENTRY_DOMAINS.join(', ')}, or null.`,
      );
    }
    next.allowedDomain = domain;
  }

  if (!isEntryDomain(next.allowedDomain)) next.allowedDomain = null;
  // The claim is the domain mode's whole point: refuse a half choice here
  // rather than failing the Host's next start.
  if (next.entry === 'domain') {
    if (body.allowedDomain === undefined && next.allowedDomain === null) {
      throw new AppError(
        400,
        'BAD_REQUEST',
        `The domain mode needs an email domain: ${ENTRY_DOMAINS.join(' or ')}.`,
      );
    }
  } else {
    next.allowedDomain = null;
  }
  const target = setupProfilePath();
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.writeFile(target, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return next;
}

export function isEntryDomain(value: unknown): value is EntryDomain {
  return typeof value === 'string' && (ENTRY_DOMAINS as readonly string[]).includes(value);
}

/**
 * Turn saved choices into the flags the daemon understood before this file
 * existed. Explicit flags and environment variables always win, so a saved
 * choice can never override what was typed.
 */
export function applyProfileToArgv(
  argv: readonly string[],
  profile: SetupProfile,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const has = (flag: string): boolean =>
    argv.includes(`--${flag}`) || argv.some((argument) => argument.startsWith(`--${flag}=`));
  const extra: string[] = [];

  if (profile.reach === 'lan' && !has('host') && !env.CODE_PAIR_HOST) {
    extra.push('--host', '0.0.0.0');
  }
  if (profile.reach === 'cloudflare' && !has('tunnel') && !env.CODE_PAIR_TUNNEL) {
    extra.push('--tunnel', 'cloudflare');
  }
  // "Anyone" opens the room, it does not disable the lobby: `--no-lobby` would
  // make every other entry mode unselectable until the file is edited by hand.
  if (profile.entry === 'anyone' && !has('no-lobby') && !has('open-lobby')) {
    extra.push('--open-lobby');
  }
  if (
    profile.entry === 'domain' &&
    profile.allowedDomain !== null &&
    !has('claim-domain') &&
    !env.CODE_PAIR_CLAIM_DOMAIN
  ) {
    extra.push('--claim-domain', profile.allowedDomain);
  }

  return [...argv, ...extra];
}

/** Read the file defensively: a hand-edited value is dropped, never trusted. */
function normalize(raw: unknown): SetupProfile {
  const profile = emptySetupProfile();
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return profile;
  const body = raw as Record<string, unknown>;

  if (body.reach === 'lan' || body.reach === 'cloudflare' || body.reach === 'loopback') {
    profile.reach = body.reach;
  }
  if (body.entry === 'anyone' || body.entry === 'waiting-room' || body.entry === 'domain') {
    profile.entry = body.entry;
  }
  if (isEntryDomain(body.allowedDomain)) {
    profile.allowedDomain = body.allowedDomain;
  }
  // Older files only stored a domain gate; they mean the domain entry mode.
  if (body.entry === undefined && profile.allowedDomain !== null) {
    profile.entry = 'domain';
  }
  if (profile.entry === 'domain' && profile.allowedDomain === null) {
    profile.entry = 'waiting-room';
  }
  if (profile.entry !== 'domain') profile.allowedDomain = null;
  if (typeof body.updatedAt === 'number' && Number.isFinite(body.updatedAt)) {
    profile.updatedAt = body.updatedAt;
  }
  return profile;
}
