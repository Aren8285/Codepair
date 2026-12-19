import { beforeEach, afterEach, expect, it, vi } from 'vitest';

let storage: Map<string, string>;
let replaceState: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.resetModules();
  storage = new Map();
  replaceState = vi.fn();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal('window', {
    location: new URL('https://codepair.example/'),
    history: { replaceState },
  });
});
afterEach(() => vi.unstubAllGlobals());

it('opens a root workspace link, stores its token, and strips the secret from the URL', async () => {
  window.location.hash = '#token=valid-session-token-1234567890';
  const { loadToken } = await import('../src/lib/token');
  expect(loadToken()).toBe('valid-session-token-1234567890');
  expect(storage.get('codepair.token')).toBe('valid-session-token-1234567890');
  expect(replaceState).toHaveBeenCalledWith(null, '', '/');
});

it('restores a tab token and clears it when leaving the workspace', async () => {
  storage.set('codepair.token', 'valid-session-token-1234567890');
  const { loadToken, clearStoredToken } = await import('../src/lib/token');
  expect(loadToken()).toBe('valid-session-token-1234567890');
  clearStoredToken();
  expect(loadToken()).toBeNull();
});

it('accepts direct room and invite links and rejects unrelated routes and unsafe URLs', async () => {
  const { accessLinkFromInput, roomFromPath } = await import('../src/lib/token');
  const token = 'valid-session-token-1234567890';
  expect(accessLinkFromInput(`https://codepair.example/#token=${token}`)).toContain('#token=');
  expect(accessLinkFromInput(`https://codepair.example/room/ab12-cd34#token=${token}`)).toContain('/room/ab12-cd34');
  expect(accessLinkFromInput('https://codepair.example/room/ab12-cd34#invite=valid-invite-1234567890')).toContain('#invite=');
  expect(accessLinkFromInput(`https://codepair.example/settings/profile#token=${token}`)).toBeNull();
  expect(accessLinkFromInput('javascript:alert(1)')).toBeNull();
  expect(accessLinkFromInput(`https://user:secret@codepair.example/#token=${token}`)).toBeNull();
  expect(roomFromPath('/room/ab12-cd34')).toBe('ab12-cd34');
});

it('rejects malformed token fragments without saving them', async () => {
  window.location.hash = '#token=%E0%A4';
  const { loadToken } = await import('../src/lib/token');
  expect(loadToken()).toBeNull();
  expect(storage.size).toBe(0);
  expect(replaceState).not.toHaveBeenCalled();
});
