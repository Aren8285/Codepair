import { expect, it } from 'vitest';
import { ProjectInvites } from '../src/accounts/projectInvites.js';
import { Collaborations } from '../src/accounts/collaborations.js';
import Database from 'better-sqlite3';

it('allows only accepted partners to prepare an invitation',()=>{
  const db=new Database(':memory:');
  try {
    db.exec("CREATE TABLE accounts(id TEXT PRIMARY KEY,github_user_id TEXT,github_username TEXT); INSERT INTO accounts VALUES ('a','42','sender')");
    const requests=new Collaborations(db,Date.now);
    requests.send({githubId:'42',accountId:'a',login:'sender'},{githubId:'85',githubUsername:'recipient'});
    const id=requests.list('85')[0]!.id;
    expect(()=>requests.prepareProject('42',id)).toThrow();
    requests.decide('85',id,'accepted');
    expect(()=>requests.prepareProject('other',id)).toThrow();
    expect(requests.prepareProject('42',id).login).toBe('recipient');
    expect(requests.prepareProject('85',id).login).toBe('sender');
  } finally { db.close(); }
});

it.each(['expired','redeemed','revoked','switched'])('hides %s grants from both inboxes',reason=>{
  let now=100, active=true, origin='http://127.0.0.1:7420';
  const projects=new ProjectInvites(()=>now);
  const grant={id:'private',role:'viewer' as const,createdAt:now,expiresAt:5000,usedCount:0,maxUses:1,revoked:false};
  const room={name:'Demo',roomId:'main',origin:()=>origin,create:()=>grant,current:()=>active?grant:undefined};
  const {ticket}=projects.prepare('42','85','recipient','pair');
  expect(()=>projects.deliver(ticket,'wrong',room)).toThrow();
  projects.deliver(ticket,'recipient',room);
  expect(()=>projects.deliver(ticket,'recipient',room)).toThrow();
  const inbox=projects.list('85',true);
  expect(JSON.stringify(inbox)).not.toContain('private');
  expect(inbox[0]!.available).toBe(false);
  const id=inbox[0]!.id;
  expect(projects.list('third')).toEqual([]);
  expect(()=>projects.join('third',id)).toThrow();
  expect(()=>projects.join('42',id)).toThrow();
  expect(()=>projects.join('85',id,true)).toThrow();
  expect(projects.join('85',id).url).toBe('/room/main#invite=private');
  origin='https://guest.example';
  expect(()=>projects.join('85',id,true)).toThrow();
  origin='https://guest.trycloudflare.com';
  expect(projects.join('85',id,true).url).toBe('https://guest.trycloudflare.com/room/main#invite=private');
  if(reason==='expired') now=5000;
  if(reason==='redeemed') grant.usedCount=1;
  if(reason==='revoked') grant.revoked=true;
  if(reason==='switched') active=false;
  expect(projects.list('42')).toEqual([]);
  expect(projects.list('85')).toEqual([]);
  expect(()=>projects.join('85',id,true)).toThrow();
});
