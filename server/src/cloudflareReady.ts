import type { Tunnel } from './tunnel.js';

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

// Quick Tunnel prints its URL before DNS and the edge connection are ready.
// Waiting before the first lookup avoids seeding negative resolver caches.
export async function waitForCloudflare(
  tunnel: Tunnel, fetcher: typeof fetch = fetch, pause: typeof delay = delay, fresh = true,
): Promise<void> {
  if (tunnel.provider !== 'cloudflare' || !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(tunnel.publicUrl))
    throw new Error('Expected a Cloudflare project tunnel.');
  for (const ms of (fresh ? [15000,4000,7000,10000,15000] : [0,3000,6000])) {
    if (ms) await pause(ms);
    if (tunnel.active?.() === false) break;
    try {
      const res = await fetcher(tunnel.publicUrl + '/api/health', {
        signal: AbortSignal.timeout(5000), redirect:'error', headers:{'Cache-Control':'no-cache'},
      });
      if (res.ok && (await res.json() as {ok?:boolean}).ok === true && tunnel.active?.() !== false) return;
    } catch { /* The OS resolver or Cloudflare edge may still be catching up. */ }
  }
  throw new Error('Cloudflare is not reachable yet. No invitation was sent. Retry in a minute or check your connection.');
}

export async function readyCloudflare(
  open: () => Promise<Tunnel>, verify: (candidate:Tunnel)=>Promise<void> = waitForCloudflare,
): Promise<Tunnel> {
  // One replacement for an unusable hostname. Never replace an active room here.
  for (let attempt=0; ; attempt++) {
    const candidate=await open();
    try {
      await verify(candidate);
      return candidate;
    } catch (error) {
      await candidate.stop();
      if (attempt) throw error;
    }
  }
}
