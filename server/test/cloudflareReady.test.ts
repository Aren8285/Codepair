import { expect,it,vi } from 'vitest';
import {readyCloudflare,waitForCloudflare} from '../src/cloudflareReady.js';
const fake=()=>({provider:'cloudflare' as const,publicUrl:'https://room.trycloudflare.com',stop:vi.fn(async()=>{}),active:()=>true});
const pause=async (_ms:number)=>{};
it('waits for DNS then requires an actual healthy response',async()=>{
  const fetcher=vi.fn().mockRejectedValueOnce(new Error('DNS')).mockResolvedValueOnce(new Response('',{status:503}))
    .mockResolvedValueOnce(Response.json({ok:true}));
  const sleep=vi.fn(pause);
  await waitForCloudflare(fake(),fetcher,sleep);
  expect(sleep.mock.calls[0]![0]).toBeGreaterThan(0);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(fetcher.mock.calls[0]![0]).toBe('https://room.trycloudflare.com/api/health');
});
it('closes an unreachable tunnel before replacing it',async()=>{
 const bad=fake(),good=fake();
 const open=vi.fn().mockResolvedValueOnce(bad).mockResolvedValueOnce(good);
 const test=vi.fn().mockRejectedValueOnce(Error('DNS')).mockResolvedValueOnce(undefined);
 expect(await readyCloudflare(open,test)).toBe(good);
 expect(bad.stop).toHaveBeenCalledOnce();
 expect(good.stop).not.toHaveBeenCalled();
});
it('closes both failed attempts and never publishes an unverified address',async()=>{
 const dead=fake();
 await expect(readyCloudflare(async()=>dead,async()=>{throw Error('DNS')})).rejects.toThrow('DNS');
 expect(dead.stop).toHaveBeenCalledTimes(2);
});
it('rejects a stopped tunnel and a different domain',async()=>{
 const fetcher=vi.fn();
 await expect(waitForCloudflare({...fake(),active:()=>false},fetcher,pause)).rejects.toThrow();
 await expect(waitForCloudflare({...fake(),publicUrl:'https://other.example'},fetcher,pause)).rejects.toThrow();
 expect(fetcher).not.toHaveBeenCalled();
});
