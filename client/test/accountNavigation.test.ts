import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { accountLink, accountNext, clearAccountNavigation, discoveryReturn, rememberAccountNext, rememberDiscovery, safeCommunityPath } from '../src/lib/accountNavigation';
let storage: Map<string, string>;
beforeEach(() => { storage = new Map(); vi.stubGlobal('sessionStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) }); });
afterEach(() => vi.unstubAllGlobals());
it('preserves local profile and search destinations without including authentication fragments', () => {
  const path = '/discover?q=anuj&language=TypeScript&page=2';
  expect(safeCommunityPath(path)).toBe(path); expect(safeCommunityPath('/u/Anuj?q=web&page=2')).toBe('/u/Anuj?q=web&page=2');
  expect(new URL(accountLink('/login', path), 'https://example.test').searchParams.get('next')).toBe(path);
  rememberAccountNext(path); expect(accountNext()).toBe(path); rememberDiscovery(path); expect(discoveryReturn()).toBe(path);
  clearAccountNavigation(); expect(accountNext()).toBeNull(); expect(discoveryReturn()).toBe('/discover');
});
it.each(['https://evil.test/discover', '//evil.test/discover', '/\\evil.test/discover', 'javascript:alert(1)', '/host', '/room/abc', '/discover#token=secret', '/discover?next=https://evil.test', '/u/anuj?code=secret', '/u/%2f%2fevil', '/discover\n', '/discover?q=' + 'x'.repeat(2048)])('rejects unsafe or unrelated return destinations: %s', value => {
  expect(safeCommunityPath(value)).toBeNull(); expect(accountLink('/login', value)).toBe('/login'); expect(rememberAccountNext(value)).toBeNull();
});
it('treats disabled browser storage as optional and revalidates stored destinations', () => {
  storage.set('codepair.account-next', '//evil.test'); storage.set('codepair.discovery-return', '/u/anuj');
  expect(accountNext()).toBeNull(); expect(discoveryReturn()).toBe('/discover');
  vi.stubGlobal('sessionStorage', { getItem: () => { throw new Error('disabled'); }, setItem: () => { throw new Error('disabled'); }, removeItem: () => { throw new Error('disabled'); } });
  expect(rememberAccountNext('/discover')).toBe('/discover'); expect(accountNext()).toBeNull(); expect(() => clearAccountNavigation()).not.toThrow();
});
