import './collaborations.css';
import { useEffect, useState } from 'react';
import { previewRecipient, prepareProject, joinProject, changeCollaboration, getCollaborations, workspacePort, type RequestList } from '../../lib/accountApi';
import { copyText } from '../../lib/clipboard';

function useRequests() {
  const [data,setData] = useState<RequestList>();
  const [error,setError] = useState('');
  useEffect(() => {
    let controller: AbortController | undefined;
    const update = () => {
      controller?.abort();
      const { signal } = controller = new AbortController();
      getCollaborations(signal).then(value => {
        if (!signal.aborted) { setData(value); setError(''); }
      }).catch(e => { if (!signal.aborted) setError(e.message); });
    };
    update();
    const timer = window.setInterval(() => { if (!document.hidden) update(); },15000);
    window.addEventListener('focus',update);
    window.addEventListener('collaborations-changed',update);
    return () => {
      controller?.abort(); window.clearInterval(timer);
      window.removeEventListener('focus',update);
      window.removeEventListener('collaborations-changed',update);
    };
  },[]);
  return { data, error };
}

const refresh = () => window.dispatchEvent(new Event('collaborations-changed'));
function useAction() {
  const [busy,setBusy] = useState(false);
  const [message,setMessage] = useState('');
  async function run(body: Record<string,string>, success: string) {
    setBusy(true); setMessage('');
    try { await changeCollaboration(body); setMessage(success); }
    catch (e) { setMessage(e instanceof Error ? e.message : 'Could not update the request.'); }
    finally { setBusy(false); refresh(); }
  }
  return {busy,message,run};
}

export function RequestButton({username,comparisonId,login,confirmProfile=false}: { confirmProfile?:boolean; username?:string; comparisonId?:string; login:string }) {
  const {data} = useRequests();
  const {busy,message,run} = useAction();
  const [profile,setProfile]=useState<Awaited<ReturnType<typeof previewRecipient>>>();
  const [checking,setChecking]=useState(false);
  const [problem,setProblem]=useState('');
  async function send() {
    setProblem('');
    if (comparisonId && confirmProfile) {
      setChecking(true);
      try { setProfile(await previewRecipient(comparisonId)); }
      catch (e) { setProblem(e instanceof Error ? e.message : 'Could not check this profile.'); }
      finally { setChecking(false); }
      return;
    }
    await run(comparisonId ? {comparisonId} : {username:username!},'Request sent.');
  }
  const item = data?.items.find(row => row.login.toLowerCase() === login.toLowerCase());
  const label = item?.status === 'accepted' ? 'Accepted' : item?.status === 'declined' ? 'Declined'
    : item?.direction === 'sent' ? 'Request sent' : 'Request received';
  return <div className="collab-action">
    {item ? <a href="/account?view=github#requests">{label} · View requests</a> :
      profile && comparisonId ? <div>
        <strong>Confirm the recipient</strong>
        <p className="accounts-help">This older comparison saved only the username. Check that the current owner is the person you compared with.</p>
        <a href={'https://github.com/'+profile.login} target="_blank" rel="noopener noreferrer">@{profile.login}{profile.name ? ' · '+profile.name : ''} ↗</a>
        <div className="collab-buttons">
          <button type="button" className="button button--primary" disabled={busy} onClick={()=>{
            const confirmation=profile.confirmation;
            setProfile(undefined);
            void run({comparisonId,confirmation},'Request sent.');
          }}>Confirm and send</button>
          <button type="button" className="button button--ghost" onClick={()=>setProfile(undefined)}>Cancel</button>
        </div>
      </div> :
      <button type="button" className="button button--primary" disabled={busy || checking} onClick={()=>void send()}>
        {checking ? 'Checking GitHub…' : busy ? 'Sending…' : 'Send collaboration request'}
      </button>}
    <p className="accounts-help" role="status">{!item && !profile && (problem || message) || '@'+login+' · Project invitations appear in your inbox.'}</p>
    {item?.direction === 'sent' && item.status === 'pending' && data?.inbox && <InboxLink url={data.inbox} />}
  </div>;
}

function InboxLink({url}:{url:string}) {
  const [copied,setCopied] = useState<boolean>();
  return <div><button className="text-button" type="button" onClick={() => void copyText(url).then(setCopied)}>
    {copied ? 'Inbox link copied' : 'Copy recipient inbox link'}</button>
    {copied === false && <input className="text-input" aria-label="Inbox link" readOnly value={url} onFocus={e=>e.currentTarget.select()} />}
    <p className="accounts-help">Share this link if they’re on another device. They sign in with GitHub to respond.</p></div>;
}

export function Requests({summary=false}:{summary?:boolean}) {
  const {data,error} = useRequests();
  const {busy,message,run} = useAction();
  const [port,setPort] = useState<number|null>(null);
  const [projectError,setProjectError]=useState('');
  const [opening,setOpening]=useState(false);
  const projects=data?.projects ?? [];
  const incoming=projects.filter(p=>!p.sent);
  async function open(id:string,invite:boolean) {
    setOpening(true);setProjectError('');
    try {
      if (invite && port) {
        const {ticket,login}=await prepareProject(id);
        location.assign('http://127.0.0.1:'+port+'/host?view=setup#'+new URLSearchParams({ticket,login}));
      } else if (!invite) {
        const {url}=await joinProject(id);
        location.assign(url);
      }
    } catch(e) {setProjectError(e instanceof Error ? e.message : 'Please refresh and try again.'); refresh();}
    finally {setOpening(false);}
  }
  const items=data?.items ?? [];
  const pending=items.filter(i=>i.direction==='received' && i.status==='pending').length;
  const accepted=items.filter(i=>i.status==='accepted').length;
  useEffect(() => {
    const ctrl = new AbortController();
    if (!summary && accepted) void workspacePort(ctrl.signal).then(setPort).catch(()=>{});
    return () => ctrl.abort();
  },[summary,accepted]);
  useEffect(() => {
    if (!summary && location.hash==='#requests') document.getElementById('requests')?.scrollIntoView();
  },[summary]);
  if(summary) return items.length ? <a className="collab-summary" href="/account?view=github#requests">{incoming.length>0 && <strong>{incoming.length} project invitation(s) · </strong>}Collaboration requests · {pending} incoming · {accepted} accepted · {items.length} total</a> : null;
  return <section id="requests" className="compatibility-panel collab-inbox" aria-labelledby="requests-title">
    <div className="comparison-row"><h2 id="requests-title">Collaboration requests</h2>
      <button type="button" className="text-button" onClick={refresh}>Refresh</button></div>
    <p className="accounts-help">Invite an accepted collaborator to a project, or join a project they shared with you.</p>
    <p role="status" className="accounts-help">{projectError || error || message || (!data ? 'Checking requests…' : !items.length ? 'No requests yet. Send one from a compatibility result.' : '')}</p>
    {items.map(item=><article className="comparison-row" key={item.id}>
      <span><strong>@{item.login}</strong><small>{item.direction==='sent'?'Sent':'Received'} · {new Date(item.updated).toLocaleDateString()}</small></span>
      {item.status==='pending' && item.direction==='received' ? <div className="collab-buttons">
        <button className="button button--primary" disabled={busy} onClick={()=>void run({id:item.id,decision:'accepted'},'Collaboration accepted.')}>Accept</button>
        <button className="button button--ghost" disabled={busy} onClick={()=>void run({id:item.id,decision:'declined'},'Request declined.')}>Decline</button>
      </div> : <strong className={'collab-state '+item.status}>{item.status==='pending'?'Pending':item.status==='accepted'?'Accepted':'Declined'}</strong>}
      {item.status==='accepted' && port && <button className="button button--primary invite-project" disabled={opening}
        onClick={()=>void open(item.id,true)}>Invite to project</button>}
      {projects.filter(p=>p.requestId===item.id).map(p=><div key={p.id} className="project-invite">
        <span><strong>{p.name}</strong><small>{p.sent?'Invitation sent · ':''}{p.role==='viewer'?'Read only':'Editor'} · Expires {new Date(p.expiresAt).toLocaleString()}</small></span>
        {!p.sent && <button className="button button--primary join-project" disabled={opening} onClick={()=>void open(p.id,false)}>Join project</button>}
      </div>)}
    </article>)}
    {data?.inbox && (projects.some(p=>p.sent) || items.some(i=>i.direction==='sent' && i.status==='pending')) && <InboxLink url={data.inbox} />}
    {accepted>0 && <div className="account-actions">
      {port && <a className="button button--primary" href={'http://127.0.0.1:'+port+'/host?view=setup'}>Set up a project</a>}
      <a className="button button--ghost" href="/join" target="_blank" rel="noopener noreferrer">Join a project</a>
    </div>}
  </section>;
}
