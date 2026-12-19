export function inboxPage(nonce: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Collaboration requests · CodePair</title><style nonce="${nonce}">
*{box-sizing:border-box}body{background:#fff8ee;color:#302329;margin:0;padding:24px 14px;font:16px/1.55 system-ui}
main{max-width:580px;margin:5vh auto;background:#fffefb;border-radius:20px;overflow:hidden;box-shadow:0 10px 50px #48231e14;padding:clamp(18px,5vw,36px);border-top:7px solid #ffc7a7}
h1{font-size:clamp(22px,5vw,30px);line-height:1.2}article{border-top:1px solid #987e8255;padding:16px 0;overflow-wrap:anywhere}
button{font:600 14px system-ui;border:none;padding:12px 15px;margin:5px 6px 5px 0;border-radius:10px;cursor:pointer;background:#f08787;color:#302329}
button.secondary{background:#fee2ad}button:hover,#mode{background:#f8fab4}button:disabled{opacity:.6}
#mode{float:right;margin:0}body.dark{background:#211e24;color:#fff7ec;color-scheme:dark}.dark main{background:#302c34}
</style></head><body><main><button id="mode">Dark mode</button><b>CodePair</b><h1>Collaboration requests</h1>
<p>Use the GitHub account you compared. A comparison does not send a collaboration request. When the host invites you, select Join project here.</p>
<p id="status" role="status"></p><div id="list"></div><div id="actions"></div></main>
<script nonce="${nonce}">
const el=id=>document.getElementById(id);
function mode(dark){document.body.classList.toggle('dark',dark);el('mode').textContent=dark?'Light mode':'Dark mode'}
try{mode(localStorage.getItem('codepair-theme')==='dark')}catch{}
el('mode').onclick=()=>{const dark=!document.body.classList.contains('dark');mode(dark);try{localStorage.setItem('codepair-theme',dark?'dark':'light')}catch{}};
function button(parent,label,click,secondary=false){
 const b=document.createElement('button');b.textContent=label;b.onclick=click;if(secondary)b.className='secondary';parent.append(b);
}
let busy=false;
async function joinProject(address){
 const target=new URL(address);
 if(target.protocol!=='https:' || !target.hostname.endsWith('.trycloudflare.com') || !target.pathname.startsWith('/room/')) throw Error();
 for(const wait of [0,3000,6000,10000]){
   el('status').textContent='Checking the project connection…';
   if(wait)await new Promise(r=>setTimeout(r,wait));
   try{
     const health=await fetch(target.origin+'/api/health',{credentials:'omit',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(5000)});
     if(health.ok && (await health.json()).ok===true){ location.assign(target.href);return; }
   }catch{}
 }
 el('status').textContent='Your network could not reach Cloudflare. Your invitation has not been used. Wait a moment and try again.';
}
async function run(action,body={}){
 if(busy)return;busy=true;
 try{
 const response=await fetch('/inbox/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 const list=el('list'), actions=el('actions');
 if(action==='join' && response.ok){await joinProject((await response.json()).url);return}
 list.replaceChildren();actions.replaceChildren();
 if(response.status===401||action==='logout'){
 el('status').textContent=location.search?'Sign-in was interrupted. Try again.':'Sign in to see your requests.';
 button(actions,'Sign in with GitHub',()=>run('login'));return;
 }
 if(!response.ok)throw Error();
 const data=await response.json();
 if(action==='login'){location.assign(data.url);return}
 el('status').textContent='Signed in as @'+data.login+(data.items.length?'':' · No requests yet');
 for(const comparison of data.comparisons){
 const card=document.createElement('article');
 const title=document.createElement('strong');
 title.textContent='Compatibility with @'+comparison.sender;
 const score=comparison.score===null?'Incomplete GitHub data':comparison.score+' / 100'+(comparison.limited?' · Limited data':comparison.provisional?' · Provisional':'');
 card.append(title,document.createElement('br'),score);
 list.append(card);
 }
 for(const item of data.items){
 const row=document.createElement('article');list.append(row);
 const name=document.createElement('strong');name.textContent='@'+item.login;row.append(name);
 if(item.status==='pending'){
 row.append(' wants to collaborate.',document.createElement('br'));
 button(row,'Accept',()=>run('decide',{id:item.id,decision:'accepted'}));
 button(row,'Decline',()=>run('decide',{id:item.id,decision:'declined'}),true);
 }else row.append(item.status==='accepted'?' · Accepted':' · Declined');
 }
 for(const project of data.projects.filter(p=>!p.sent)){
 const host=data.items.find(item=>item.id===project.requestId);
 if(!host)continue;
 const row=document.createElement('article');list.prepend(row);
 const title=document.createElement('strong');title.textContent=project.name;row.append(title);
 row.append(' · @'+host.login+' · '+(project.role==='editor'?'Editor':'Read only'),document.createElement('br'));
 row.append('Expires '+new Date(project.expiresAt).toLocaleString(),document.createElement('br'));
 if(project.available)button(row,'Join project',()=>run('join',{id:project.id}));
 else row.append('Waiting for the host to connect this project to Cloudflare. This inbox refreshes automatically.');
 }
 button(actions,'Refresh',()=>run('list'),true);button(actions,'Sign out',()=>run('logout'),true);
 }catch{el('status').textContent='Could not update your requests. Refresh to check the current status.';el('actions').replaceChildren();button(el('actions'),'Refresh',()=>run('list'))}
 finally{busy=false}
}
run('list');
window.addEventListener('focus',()=>{if(el('actions').children.length>1)run('list')});
setInterval(()=>{if(!document.hidden&&el('actions').children.length>1)run('list')},15000);
</script></body></html>`;
}
