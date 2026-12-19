import { afterEach, describe, expect, it, vi } from 'vitest';
import { ComparisonLinks } from '../src/accounts/comparisonLinks.js';
import { AccountStore } from '../src/accounts/store.js';
import { GithubEvidenceService } from '../src/accounts/githubEvidenceService.js';
import { compatibilityEvidence } from './helpers/compatibilityFixture.js';
import { startTestServer, type TestServer } from './helpers/testServer.js';

let server: TestServer, store: AccountStore, service: ComparisonLinks;
let now = Date.now();
const comparisonOrigin = 'https://test.ngrok-free.dev';
const config = { comparisonOrigin, relayLogin: true, clientId: 'app', clientSecret: 'test', callbackUrl: 'http://127.0.0.1:7420/api/accounts/github/callback' };
afterEach(async () => { await service?.close(); store?.close(); await server?.cleanup(); });
async function setup(mode = 'ok') {
  now = Date.now();
  server = await startTestServer();
  store = new AccountStore(server.config.dataDir, () => now);
  const account = store.register({ username:'sender1', githubUsername:'sender1', githubUrl:'https://github.com/sender1', password:'unused' }, 'unused');
  const auth = store.beginGithub(account.token, config.callbackUrl);
  store.verifyGithub(store.consumeGithub(auth.state, auth.binding)!, {id:'42',login:'sender1'});
  const owner = store.verifiedIdentity(account.token);
  store.githubEvidence.complete(owner.accountId, store.githubEvidence.begin(owner.accountId)!, compatibilityEvidence('42', now));
  const calls: string[] = [];
  const fetcher: typeof fetch = async (url,init) => {
    if (String(url).endsWith('/access_token')) {
      const params = new URLSearchParams(String(init?.body));
      calls.push(params.get('redirect_uri')!);
      if (!params.get('code_verifier') || params.get('code') !== 'approved') throw new Error('Missing verifier');
      return Response.json({access_token:'private-token', token_type:'bearer', scope:mode === 'scope' ? 'repo' : ''});
    }
    return Response.json({type:'User',id:mode === 'self' ? 42 : 85,login:'recipient'});
  };
  let address = '';
  const openTunnel = vi.fn(async (port: number) => {
    address = 'http://127.0.0.1:' + port;
    return { provider: 'ngrok' as const, publicUrl: comparisonOrigin, stop: async () => {} };
  });
  const fetchPublicPage: typeof fetch = vi.fn(async (url, options) =>
    fetch(String(url).replace(comparisonOrigin, address), options));
  service = new ComparisonLinks(() => store, () => new GithubEvidenceService(store),config,fetcher,()=>now,
    openTunnel,
    async id => compatibilityEvidence(id,now,{commits:50,login:'recipient'}), fetchPublicPage);
  const link = await service.generate(owner);
  const url = new URL(link.url.replace(comparisonOrigin,address));
  const token = url.hash.slice(8);
  const send = async (route: string, origin = comparisonOrigin) => fetch(url.origin+'/'+route,{method:'POST',headers:{'Content-Type':'application/json', Origin:origin},body:JSON.stringify({token})});
  const begin = async () => {
    const res = await send('begin');
    const {authorizationUrl} = await res.json() as {authorizationUrl:string};
    const parsed = new URL(authorizationUrl);
    expect(parsed.origin + parsed.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(parsed.searchParams.get('redirect_uri')).toBe(comparisonOrigin+'/api/accounts/github/callback');
    expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
    expect(res.headers.get('set-cookie')).toMatch(/HttpOnly; Secure; SameSite=Lax/i);
    const state = parsed.searchParams.get('state');
    const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
    return (query = 'code=approved', binding = cookie) => fetch(address+'/api/accounts/github/callback?state='+state+'&'+query,
      {redirect:'manual', headers:{Cookie:binding}});
  };
  return {owner,link,url,send,calls,begin,openTunnel,fetchPublicPage};
}
describe('GitHub web approval for compatibility', () => {
  it('rejects an unreachable approval page and recovers on retry', async () => {
    const { owner, openTunnel, fetchPublicPage } = await setup();
    vi.mocked(fetchPublicPage).mockImplementationOnce(async () => new Response(null, {
      headers: { 'X-CodePair-Comparison-Instance': 'stale-instance' },
    }));
    await expect(service.generate(owner)).resolves.toHaveProperty('url');
    expect(openTunnel).toHaveBeenCalledTimes(2);
    const activeBeforeFailure = service.list(owner).active.length;
    for (let attempt = 0; attempt < 4; attempt++)
      vi.mocked(fetchPublicPage).mockResolvedValueOnce(new Response(null, { status: 502 }));
    await expect(service.generate(owner)).rejects.toMatchObject({ code: 'TUNNEL_OFFLINE' });
    expect(service.list(owner).active).toHaveLength(activeBeforeFailure);
    await expect(service.generate(owner)).resolves.toHaveProperty('url');
  });
  it('shares only the overall score with the approving browser',async()=>{
    const {owner,link,url,send,calls,begin}=await setup();
    for (const path of ['/host','/admin/api/lobby','/api/accounts/me','/api/tree','/ws/terminal','/api/accounts/comparisons']) {
      expect((await fetch(url.origin+path)).status).toBe(404);
    }
    const html=await (await fetch(url)).text();
    expect(html).toContain('Continue with GitHub');
    expect(html).not.toContain('login/device');
    expect((await send('begin','https://wrong.example')).status).toBe(409);
    const finish=await begin();
    expect((await finish('code=approved','bad=value')).headers.get('location')).toContain('invalid');
    expect(calls).toEqual([]);
    const approved = await finish();
    expect(approved.headers.get('location')).toContain('approved');
    const receipt=approved.headers.getSetCookie().find(s=>s.startsWith('__Host-cp-result='))!.split(';')[0]!;
    const read=(cookie:string)=>fetch(url.origin+'/result',{method:'POST',headers:{Origin:comparisonOrigin,Cookie:cookie}});
    expect((await send('result')).status).toBe(401);
    expect((await read('__Host-cp-result=fake')).status).toBe(410);
    await vi.waitFor(async()=>expect(await (await read(receipt)).json()).toEqual({
      status:'ready',sender:'sender1',score:90,limited:false,provisional:false
    }));
    expect((await finish()).headers.get('location')).toContain('invalid');
    expect(calls).toEqual([comparisonOrigin+'/api/accounts/github/callback']);
    expect(service.list(owner).results[0]?.result.score).toBe(90);
    expect(service.list({...owner,accountId:'elsewhere'}).results).toHaveLength(0);
    expect(JSON.stringify(service.list(owner))).not.toContain('private-token');
    expect((await send('begin')).status).toBe(409);
    service.remove(owner,link.id);
    expect((await read(receipt)).status).toBe(410);
    expect(service.list(owner).results).toHaveLength(0);
    expect((await send('begin')).status).toBe(410);
  });
  it.each(['self','denied','scope'])('does not create a score for %s', async mode=>{
    const {owner,begin}=await setup(mode);
    const finish=await begin();
    await finish(mode==='denied'?'error=access_denied':'code=approved');
    expect(service.list(owner).active[0]?.status).toBe('failed');
    expect(service.list(owner).results).toEqual([]);
  });
  it('expires attempts, permits a retry, then rejects cancelled links',async()=>{
    const {owner,link,begin,send}=await setup();
    const first=await begin();
    now+=600001;
    expect((await first()).headers.get('location')).toContain('invalid');
    const second=await begin();
    service.remove(owner,link.id);
    expect((await second()).headers.get('location')).toContain('invalid');
    expect((await send('begin')).status).toBe(410);
  });
  it('relays only registered local login attempts to the configured local callback',async()=>{
    const {url}=await setup();
    const local=store.browserGithub.begin('signin',config.callbackUrl);
    const result=await fetch(url.origin+'/api/accounts/github/callback?state='+local.state+'&code=approved&next=https://other.example',{redirect:'manual'});
    expect(result.headers.get('location')).toBe(config.callbackUrl+'?state='+local.state+'&code=approved');
    const invalid=await fetch(url.origin+'/api/accounts/github/callback?state='+'a'.repeat(43)+'&code=other',{redirect:'manual'});
    expect(invalid.headers.get('location')).toBe('/compare?result=invalid');
  });
  it('rejects expired links',async()=>{
    const {send}=await setup();
    now+=86400001;
    expect((await send('begin')).status).toBe(410);
  });
});

describe('Collaboration requests', () => {
  it('binds requests to the verified recipient and isolates the remote inbox',async()=>{
    const {owner,link,url,begin}=await setup();
    await (await begin())();
    await vi.waitFor(()=>expect(service.list(owner).results[0]?.canRequest).toBe(true));
    expect(()=>service.recipient({...owner,accountId:'other'},link.id)).toThrow();
    const target=service.recipient(owner,link.id);
    const requests=store.collaborations;
    requests.send(owner,target);
    expect(()=>requests.send(owner,target)).toThrow();
    expect(()=>requests.send(owner,{githubId:owner.githubId,githubUsername:owner.login})).toThrow();
    expect(requests.list('99')).toEqual([]);
    const id=requests.list('85')[0]!.id;
    expect(()=>requests.decide('42',id,'accepted')).toThrow();
    expect(()=>requests.decide('99',id,'accepted')).toThrow();
    const post=(action:string,cookie='',body={},origin=comparisonOrigin)=>fetch(url.origin+'/inbox/'+action,{
      method:'POST',headers:{Cookie:cookie,Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)});
    expect((await post('list')).status).toBe(401);
    expect((await post('login','',{},'https://example.com')).ok).toBe(false);
    const login=await post('login');
    const binding=login.headers.get('set-cookie')!.split(';')[0]!;
    const state=new URL((await login.json() as {url:string}).url).searchParams.get('state');
    const callback=(cookie:string)=>fetch(url.origin+'/api/accounts/github/callback?state='+state+'&code=approved',
      {redirect:'manual',headers:{Cookie:cookie}});
    expect((await callback('')).headers.get('location')).toContain('retry');
    const signed=await callback(binding);
    const session=signed.headers.getSetCookie().find(v=>v.startsWith('__Host-cp-inbox='))!.split(';')[0]!;
    expect((await callback(binding)).headers.get('location')).toContain('invalid');
    expect(await (await post('list',session)).json()).toMatchObject({login:'recipient',comparisons:[{sender:'sender1',score:90}],items:[{id,status:'pending',direction:'received'}]});
    expect((await post('decide',session,{id,decision:'accepted'})).ok).toBe(true);
    expect(requests.list('42')[0]?.status).toBe('accepted');
    expect(()=>requests.decide('85',id,'declined')).toThrow();
    expect((await post('logout',session)).ok).toBe(true);
    expect((await post('list',session)).status).toBe(401);
  });
  it('preserves a decline across database reopen',async()=>{
    const {owner}=await setup();
    store.collaborations.send(owner,{githubId:'123',githubUsername:'recipient'});
    const id=store.collaborations.list('123')[0]!.id;
    store.collaborations.decide('123',id,'declined');
    const reopened=new AccountStore(server.config.dataDir,()=>now);
    try { expect(reopened.collaborations.list('42')[0]).toMatchObject({status:'declined',direction:'sent'}); }
    finally { reopened.close(); }
  });
});


describe('Requests from historical comparisons',()=>{
  it('requires current profile confirmation, scoped to one owner and result',async()=>{
    const {owner,begin,link}=await setup();
    await (await begin())();
    await vi.waitFor(()=>expect(service.list(owner).results.length).toBe(1));
    const saved=service.list(owner).results[0]!;
    expect(saved.requiresConfirmation).toBe(false);
    store.database.prepare('UPDATE collaboration_results SET result=? WHERE id=?').run(JSON.stringify(saved.result),link.id);
    const old=service.list(owner).results[0]!;
    expect(old.requiresConfirmation).toBe(true);
    expect(old.canRequest).toBe(true);
    expect(()=>service.recipient(owner,link.id)).toThrow();
    await expect(service.previewRecipient({...owner,accountId:'someone-else'},link.id)).rejects.toThrow();
    const preview=await service.previewRecipient(owner,link.id);
    expect(preview.login).toBe('recipient');
    expect(()=>service.recipient(owner,link.id,'forged')).toThrow();
    expect(store.collaborations.list('85')).toHaveLength(0);
    const target=service.recipient(owner,link.id,preview.confirmation);
    expect(target.githubId).toBe('85');
    store.collaborations.send(owner,target);
    expect(store.collaborations.list('85')[0]?.status).toBe('pending');
    expect(()=>service.recipient(owner,link.id,preview.confirmation)).toThrow();
    const retry=await service.previewRecipient(owner,link.id);
    now+=300001;
    expect(()=>service.recipient(owner,link.id,retry.confirmation)).toThrow();
  });
});
