export function comparisonPage(nonce: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>Compare GitHub profiles · CodePair</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;background:#fff8ee;color:#302329;display:grid;place-items:center;min-height:100dvh;padding:18px;font:16px/1.55 system-ui,sans-serif}
main{width:min(100%,490px);min-width:0;padding:clamp(20px,6vw,38px);background:#fffdf9;border:1px solid #ead9cb;border-radius:20px;box-shadow:0 18px 70px #592d2617}
b{color:#963049}h1{font-size:clamp(25px,6vw,34px);line-height:1.15;letter-spacing:-.03em}p{color:#58464b;overflow-wrap:anywhere}
small{display:block;color:#68555a;margin:14px 0}button,a{display:block;text-align:center;background:#f08787;color:#302329;padding:13px 12px;border:0;border-radius:10px;text-decoration:none;font:600 16px system-ui;width:100%;cursor:pointer}button:disabled{opacity:.6}[hidden]{display:none!important}
main{position:relative;overflow:hidden}main:before{content:"";position:absolute;inset:0 0 auto;height:8px;background:linear-gradient(90deg,#f08787 25%,#ffc7a7 25% 50%,#fee2ad 50% 75%,#f8fab4 75%)}button:hover{background:#ffc7a7}button:focus-visible{outline:3px solid #913649;outline-offset:3px}
#mode{float:right;width:auto;padding:7px 12px;font-size:14px;background:#fee2ad}
body.dark{background:#211e24;color:#fff7ec;color-scheme:dark}
.dark main{background:#26232a;border-color:#635864}
.dark b{color:#ffc7a7}.dark p,.dark small{color:#e6dcd5}.dark #mode{background:#f8fab4}
.dark button:focus-visible{outline-color:#ffc7a7}
</style></head>
<body><main><button id="mode" type="button">Dark mode</button><b>CodePair</b><h1>Compare GitHub profiles</h1>
<p id="status" role="status">Checking your invitation…</p>
<h1 id="score" hidden aria-live="polite"></h1><div id="consent" hidden><p>With your approval, CodePair will compare public repository languages and topics, six months of commits and human reviews received. You will both see your compatibility score. The sender also sees your GitHub name and the breakdown.</p>
<small>No private repositories or CodePair signup. Your GitHub token is used only for this check. The result is kept for up to 30 days.</small>
<button id="start">Continue with GitHub</button></div>
<p id="inbox" hidden><a href="/inbox">View collaboration requests</a></p></main>
<script nonce="${nonce}">
const el = id => document.getElementById(id);
function displayMode(dark){
 document.body.classList.toggle('dark',dark);
 el('mode').textContent=dark?'Light mode':'Dark mode';
}
try{displayMode(localStorage.getItem('codepair-theme')==='dark')}catch{}
el('mode').onclick=()=>{
 const dark=!document.body.classList.contains('dark');
 displayMode(dark);
 try{localStorage.setItem('codepair-theme',dark?'dark':'light')}catch{}
};
const token = new URLSearchParams(location.hash.slice(1)).get('invite');
const statusText = text => {el('status').textContent=text};
async function request(action) {
 const response=await fetch('/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token}),credentials:'same-origin',cache:'no-store'});
 if(!response.ok)throw Error('This invitation has expired, was used or was cancelled. Ask for a new link.');
 return response.json();
}
const outcome=new URLSearchParams(location.search).get('result');
const messages={
 approved:'GitHub approved. Calculating your compatibility score… Keep this tab open.',
 denied:'You declined access. No score was shared.',
 self:'This is your own link. Ask the sender for a new link and choose another account.',
 invalid:'This approval expired or is open in another browser. Open the invitation in the same browser and try again.',
 failed:'GitHub verification failed. Ask the sender for another link.'
};
async function check(){
 try {
  const info=await request('preview');
  if(info.status==='pending'){
    el('consent').hidden=false;
    statusText('@'+info.sender+' invited you to check collaboration compatibility.');
  }else statusText(info.status==='waiting'?'Approval is already in progress. Return to the GitHub tab or reopen this link in ten minutes.':'This link has already been used.');
 } catch(e){statusText(e.message)}
}
el('start').onclick=async()=>{
 el('start').disabled=true;
 try{
  const info=await request('begin');
  const dest=new URL(info.authorizationUrl);
  if(dest.origin!=='https://github.com'||dest.pathname!=='/login/oauth/authorize')throw Error('Invalid GitHub address.');
  location.replace(dest.href);
 }catch(e){statusText('Cannot start GitHub approval. Reopen your invitation and try again.');el('start').disabled=false}
};
async function showScore(){
 statusText(messages.approved);
 for(let step=0;step<120;step++){
  try{
   const data=await request('result');
   if(data.status==='ready'){
    statusText('Your compatibility with @'+data.sender+(data.limited?' · Limited data':data.provisional?' · Provisional':''));
    el('score').textContent=data.score===null?'Incomplete GitHub data':data.score+' / 100';
    el('score').hidden=false;
    el('inbox').hidden=false;
    return;
   }
   if(data.status==='failed'){
    statusText('GitHub activity could not be collected. Ask the sender for a new link.');return;
   }
  }catch(e){
   if(step>=2){statusText('Cannot load this result. Sign in to your inbox with the same GitHub account to check saved scores.');el('inbox').hidden=false;return}
  }
  await new Promise(resolve=>setTimeout(resolve,2000));
 }
 statusText('Still collecting GitHub activity. Check your inbox for the score when it is ready.');
 el('inbox').hidden=false;
}
if(token)check();else if(outcome==='approved')showScore();else statusText(Object.hasOwn(messages,outcome)?messages[outcome]:'Open the complete invitation link from your collaborator.');
</script></body></html>`;
}
