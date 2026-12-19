import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ACCOUNT_CHANGED, ACCOUNT_EXPIRED, deleteUnverifiedAccount, fetchAccount, loginAccount, logoutAccount } from '../src/lib/accountApi';
let expired: ReturnType<typeof vi.fn>; let storage: ReturnType<typeof vi.fn>;
beforeEach(() => {
  expired = vi.fn(); storage = vi.fn(); const target = new EventTarget(); target.addEventListener(ACCOUNT_EXPIRED, expired);
  vi.stubGlobal('window', target); vi.stubGlobal('localStorage', { setItem: storage }); vi.stubGlobal('sessionStorage', { removeItem: vi.fn() });
});
afterEach(() => vi.unstubAllGlobals());
it('signals an expired account session, while an invalid password remains a form error', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ error: { code: 'ACCOUNT_AUTH_REQUIRED', message: 'Sign in again.' } }, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ error: { code: 'INVALID_CREDENTIALS', message: 'Incorrect password.' } }, { status: 401 })));
  await expect(fetchAccount()).rejects.toMatchObject({ code: 'ACCOUNT_AUTH_REQUIRED' }); expect(expired).toHaveBeenCalledTimes(1);
  await expect(loginAccount({ username: 'anuj', password: 'incorrect password' })).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' }); expect(expired).toHaveBeenCalledTimes(1);
});
it('does not let an aborted old request invalidate a newer session', async () => {
  const controller = new AbortController(); controller.abort();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: { code: 'ACCOUNT_AUTH_REQUIRED' } }, { status: 401 })));
  await expect(fetchAccount(controller.signal)).rejects.toBeDefined(); expect(expired).not.toHaveBeenCalled();
});
it('notifies other tabs after login and logout without putting credentials in browser storage', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ account: { username: 'anuj' } })).mockResolvedValueOnce(new Response(null, { status: 204 })));
  await loginAccount({ username: 'anuj', password: 'private-password-do-not-store' }); await logoutAccount();
  expect(storage).toHaveBeenCalledTimes(2); expect(storage.mock.calls.every(call => call[0] === ACCOUNT_CHANGED)).toBe(true);
  expect(JSON.stringify(storage.mock.calls)).not.toContain('private-password-do-not-store'); expect(JSON.stringify(storage.mock.calls)).not.toContain('anuj');
});
it('announces successful deletion without storing its password, and explains an outdated server', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(Response.json({ error: { code: 'NOT_FOUND', message: 'Unknown account route.' } }, { status: 404 })));
  await deleteUnverifiedAccount('anuj123', 'private-deletion-password'); expect(storage).toHaveBeenCalledTimes(1); expect(JSON.stringify(storage.mock.calls)).not.toContain('private-deletion-password');
  await expect(deleteUnverifiedAccount('anuj123', 'private-deletion-password')).rejects.toMatchObject({ code: 'SERVER_RESTART_REQUIRED' }); expect(storage).toHaveBeenCalledTimes(1);
});
