import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readClaimInvitationToken, saveClaimInvitationToken } from '../src/lib/claimInvitationToken';
let storage: Map<string, string>; let location: URL; let replaceState: ReturnType<typeof vi.fn>;
const TOKEN = 'a'.repeat(43);
beforeEach(() => {
  storage = new Map(); location = new URL(`https://codepair.example/claim#invite=${TOKEN}`); replaceState = vi.fn((_state, _title, path) => { location.hash = ''; location.pathname = path; });
  vi.stubGlobal('window', { location, history: { replaceState } }); vi.stubGlobal('sessionStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
});
afterEach(() => vi.unstubAllGlobals());
it('keeps the claim token out of HTTP URLs, retains it only in the recipient tab, and removes it after claim', () => {
  expect(readClaimInvitationToken()).toBe(TOKEN); expect(location.hash).toContain(TOKEN);
  saveClaimInvitationToken(TOKEN); expect(replaceState).toHaveBeenCalledWith(null, '', '/claim'); expect(location.hash).toBe(''); expect(readClaimInvitationToken()).toBe(TOKEN);
  saveClaimInvitationToken(null); expect(readClaimInvitationToken()).toBeNull();
});
it('does not reuse an earlier invitation when opening a malformed new link', () => {
  saveClaimInvitationToken(TOKEN); location.hash = '#invite=bad'; expect(readClaimInvitationToken()).toBeNull(); saveClaimInvitationToken(null); expect(storage.size).toBe(0);
});
it('works without browser storage and leaves the fragment intact until React has captured it', () => {
  vi.stubGlobal('sessionStorage', { getItem: () => { throw new Error('disabled'); }, setItem: () => { throw new Error('disabled'); }, removeItem: () => { throw new Error('disabled'); } });
  expect(readClaimInvitationToken()).toBe(TOKEN); expect(readClaimInvitationToken()).toBe(TOKEN); expect(() => saveClaimInvitationToken(TOKEN)).not.toThrow(); expect(readClaimInvitationToken()).toBeNull();
});
