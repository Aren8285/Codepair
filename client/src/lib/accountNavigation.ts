const NEXT = 'codepair.account-next';
const SEARCH = 'codepair.discovery-return';
/** Only local community routes can be resumed after authentication. */
export function safeCommunityPath(value: string | null): string | null {
  if (!value || value.length > 2048 || !value.startsWith('/') || value.startsWith('//') || /[\\\x00-\x1f\x7f#]/.test(value)) return null;
  try {
    const url = new URL(value, 'https://codepair.invalid');
    if (url.origin !== 'https://codepair.invalid' || (url.pathname !== '/discover' && !/^\/u\/[a-z0-9][a-z0-9_-]{2,31}$/i.test(url.pathname))) return null;
    const allowed = url.pathname === '/discover' ? ['q', 'language', 'topic', 'sort', 'page'] : ['q', 'page'];
    if ([...url.searchParams.keys()].some(key => !allowed.includes(key))) return null;
    return `${url.pathname}${url.search}`;
  } catch { return null; }
}
function read(key: string): string | null { try { return safeCommunityPath(sessionStorage.getItem(key)); } catch { return null; } }
function write(key: string, value: string): void { try { sessionStorage.setItem(key, value); } catch { /* Navigation still works without storage. */ } }
export function rememberAccountNext(value: string | null): string | null { const safe = safeCommunityPath(value); if (safe) write(NEXT, safe); return safe; }
export function accountNext(): string | null { return read(NEXT); }
export function rememberDiscovery(value: string): void { const safe = safeCommunityPath(value); if (safe?.startsWith('/discover')) write(SEARCH, safe); }
export function discoveryReturn(): string { const safe = read(SEARCH); return safe?.startsWith('/discover') ? safe : '/discover'; }
export function clearAccountNavigation(): void { try { sessionStorage.removeItem(NEXT); sessionStorage.removeItem(SEARCH); } catch { /* Storage is optional. */ } }
export function accountLink(path: '/login' | '/signup' | '/account', next: string | null): string { const safe = safeCommunityPath(next); return safe ? `${path}?${new URLSearchParams({ next: safe })}` : path; }
