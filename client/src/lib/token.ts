const STORAGE_KEY = 'codepair.token';
const TOKEN_PATTERN = /^[A-Za-z0-9._~-]{16,512}$/;
const INVITE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
let tabToken: string | null = null;

function decodeFragment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

/** Read the token from `#token=` (stripping it from the address bar) or sessionStorage. */
export function loadToken(): string | null {
  const hash = window.location.hash;
  if (hash.startsWith('#token=')) {
    const token = decodeFragment(hash.slice('#token='.length));
    if (TOKEN_PATTERN.test(token)) {
      storeToken(token);
      const clean = `${window.location.pathname}${window.location.search}`;
      window.history.replaceState(null, '', clean);
      return token;
    }
  }
  try {
    const stored = sessionStorage.getItem(STORAGE_KEY);
    return stored && TOKEN_PATTERN.test(stored) ? stored : tabToken;
  } catch {
    return tabToken;
  }
}

export function storeToken(token: string): void {
  tabToken = token;
  try { sessionStorage.setItem(STORAGE_KEY, token); } catch { /* Use the in-memory token. */ }
}

export function clearStoredToken(): void {
  tabToken = null;
  try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* The in-memory token was cleared above. */ }
}

export function buildShareUrl(token: string, roomId?: string, origin = window.location.origin): string {
  const path = roomId ? `/room/${encodeURIComponent(roomId)}` : '/';
  return `${origin.replace(/\/+$/, '')}${path}#token=${encodeURIComponent(token)}`;
}

/** Read `#invite=` without stripping it: a failed redeem must keep the link. */
export function inviteFromHash(): string | null {
  const hash = window.location.hash;
  if (!hash.startsWith('#invite=')) return null;
  const id = decodeFragment(hash.slice('#invite='.length));
  return INVITE_PATTERN.test(id) ? id : null;
}

export function clearInviteHash(): void {
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
}

const SEAT_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/** Read `?seat=` once; it is stripped only after the seat is spent. */
export function seatFromSearch(): string | null {
  const seat = new URLSearchParams(window.location.search).get('seat');
  return seat && SEAT_PATTERN.test(seat) ? seat : null;
}

export function clearSeatSearch(): void {
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.hash}`);
}

export function buildInviteUrl(origin: string, roomId: string, inviteId: string): string {
  return `${origin.replace(/\/+$/, '')}/room/${encodeURIComponent(roomId)}#invite=${encodeURIComponent(inviteId)}`;
}

/** Accepts a raw token for the current host. Full links are handled separately. */
export function parseAccessInput(input: string): string | null {
  const value = input.trim();
  return TOKEN_PATTERN.test(value) ? value : null;
}

export function accessLinkFromInput(input: string): string | null {
  try {
    const url = new URL(input.trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    if (url.pathname !== '/' && url.pathname !== '/join' && !roomFromPath(url.pathname)) return null;
    const hash = url.hash;
    if (hash.startsWith('#token=') && TOKEN_PATTERN.test(decodeFragment(hash.slice('#token='.length)))) return url.href;
    if (hash.startsWith('#invite=') && INVITE_PATTERN.test(decodeFragment(hash.slice('#invite='.length)))) return url.href;
  } catch {
    // Raw tokens and invalid URLs are handled by the form.
  }
  return null;
}

/** `/room/ab12-cd34` → `ab12-cd34`; anything else → null. */
export function roomFromPath(pathname: string): string | null {
  const match = /^\/room\/([a-z0-9]{1,8}-[a-z0-9]{1,8})\/?$/.exec(pathname);
  return match?.[1] ?? null;
}
