export type OidcProvider = 'google' | 'microsoft';

export interface OidcStatus {
  required: boolean;
  provider?: OidcProvider;
  domain?: string;
}

const STORAGE_KEY = 'codepair.oidc';
const MARKER_PATTERN = /^[A-Za-z0-9._~-]{16,2048}$/;
const ERROR_HASH = '#oidc_error=';
const DEFAULT_ERROR = 'The identity could not be verified for this domain.';

/**
 * Read a marker returned in `#oidc=` (never the raw ID token), store it for
 * this tab, and strip it from the address bar. The daemon's marker is signed
 * and short-lived; it is not reusable across daemon restarts.
 */
export function loadOidcMarker(): string | null {
  const hash = window.location.hash;
  if (hash.startsWith('#oidc=')) {
    const marker = decodeURIComponent(hash.slice('#oidc='.length));
    if (MARKER_PATTERN.test(marker)) {
      storeOidcMarker(marker);
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
      return marker;
    }
  }
  return currentOidcMarker();
}

/** Read a server-side sign-in failure delivered as a fragment, never as JSON. */
export function loadOidcCallbackError(): string | null {
  const hash = window.location.hash;
  if (!hash.startsWith(ERROR_HASH)) return null;
  let message = '';
  try {
    message = decodeURIComponent(hash.slice(ERROR_HASH.length)).trim();
  } catch {
    message = '';
  }
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  return message ? message.slice(0, 300) : DEFAULT_ERROR;
}

export function currentOidcMarker(): string | null {
  try {
    const stored = sessionStorage.getItem(STORAGE_KEY);
    return stored && MARKER_PATTERN.test(stored) ? stored : null;
  } catch {
    return null;
  }
}

export function clearOidcMarker(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage can be unavailable; the in-memory gate still works.
  }
}

function storeOidcMarker(marker: string): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, marker);
  } catch {
    // Ignore: the marker simply will not survive a reload.
  }
}

/** Browser WebSockets cannot set headers, so the marker is a third protocol. */
export function websocketProtocols(token: string): string[] {
  const marker = currentOidcMarker();
  return ['codepair', token, ...(marker ? [`oidc.${marker}`] : [])];
}

/** The status probe stays unauthenticated and returns only display metadata. */
export async function fetchOidcStatus(signal?: AbortSignal): Promise<OidcStatus> {
  const response = await fetch('/api/oidc/status', {
    method: 'GET',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    signal,
  });
  if (response.status === 404) return { required: false };
  if (!response.ok) throw new Error(`OIDC status failed with ${response.status}.`);
  const body = (await response.json()) as {
    required?: unknown;
    provider?: unknown;
    domain?: unknown;
  };
  if (body.required !== true) return { required: false };
  if (body.provider !== 'google' && body.provider !== 'microsoft') {
    throw new Error('The host returned an invalid OIDC provider.');
  }
  return {
    required: true,
    provider: body.provider,
    ...(typeof body.domain === 'string' ? { domain: body.domain } : {}),
  };
}
