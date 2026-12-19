import { useSyncExternalStore } from 'react';

type Mode = 'light' | 'dark';
const key = 'codepair-theme';
const listeners = new Set<() => void>();

// The host and workspace use separate ports on the same hostname.
function readMode(): Mode {
  try {
    const saved = document.cookie.split('; ').find(part => part.startsWith(key + '='))?.split('=')[1]
      ?? localStorage.getItem(key);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch { /* Storage may be blocked in private browsing. */ }
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

function apply(mode: Mode) {
  if (document.documentElement.dataset.theme === mode) return;
  document.documentElement.dataset.theme = mode;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', mode === 'dark' ? '#211e24' : '#fff8ee');
  listeners.forEach(listener => listener());
}

const refresh = () => apply(readMode());
if (typeof window !== 'undefined') {
  refresh();
  window.addEventListener('focus', refresh);
  window.addEventListener('pageshow', refresh);
  window.addEventListener('storage', event => { if (event.key === key) refresh(); });
  window.addEventListener('message', event => {
    if (event.data === 'codepair-theme-changed' && event.source === window.parent) refresh();
  });
}

export function currentMode(): Mode {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useMode() {
  return useSyncExternalStore(subscribe, currentMode);
}

function toggle() {
  const mode = currentMode() === 'dark' ? 'light' : 'dark';
  apply(mode);
  try { document.cookie = key + '=' + mode + '; Path=/; Max-Age=31536000; SameSite=Lax'; } catch {}
  try { localStorage.setItem(key, mode); } catch {}
  const frame = document.querySelector<HTMLIFrameElement>('#host-ide');
  if (frame?.src) frame.contentWindow?.postMessage('codepair-theme-changed', new URL(frame.src).origin);
}

export function ThemeToggle() {
  const dark = useMode() === 'dark';
  const label = dark ? 'Switch to light mode' : 'Switch to dark mode';
  return <button type="button" className="theme-toggle" onClick={toggle} aria-label={label} title={label}>
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {dark ? <><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></>
        : <path d="M20.8 14A9 9 0 0 1 10 3.2 9 9 0 1 0 20.8 14Z"/>}
    </svg>
  </button>;
}
