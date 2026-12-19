const KEY = 'codepair.claim-invitation';
const valid = (value: string | null) => value && /^[a-zA-Z0-9_-]{43}$/.test(value) ? value : null;
export function readClaimInvitationToken(): string | null {
  if (window.location.hash) return valid(new URLSearchParams(window.location.hash.slice(1)).get('invite'));
  try { return valid(sessionStorage.getItem(KEY)); } catch { return null; }
}
export function saveClaimInvitationToken(token: string | null): void {
  try { if (valid(token)) sessionStorage.setItem(KEY, token!); else sessionStorage.removeItem(KEY); } catch { /* Reopening the original link still works. */ }
  if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
}
