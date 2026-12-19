import { randomUUID } from 'node:crypto';
import { AppError } from '../errors.js';
import type { Invite } from '../invites/invites.js';

export interface ProjectRoom {
  roomId: string;
  name: string;
  origin: () => string;
  create: () => Invite;
  current: (id: string) => Invite | undefined;
}
function cloudflareOrigin(url:string) {
  return /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(url);
}
type Ticket = { sender:string; recipient:string; login:string; requestId:string; until:number };
type Delivery = Ticket & { room:ProjectRoom; invite:Invite };

// The underlying room grants are process-local. Never persist their bearer URLs.
export class ProjectInvites {
  private tickets = new Map<string,Ticket>();
  private deliveries = new Map<string,Delivery>();
  constructor(private now:()=>number) {}

  private prune() {
    const now=this.now();
    for (const [key,t] of this.tickets) if (t.until<=now) this.tickets.delete(key);
    for (const [key,d] of this.deliveries) {
      const grant=d.room.current(d.invite.id);
      if (!grant || grant.revoked || grant.usedCount>0 || !grant.expiresAt || grant.expiresAt<=now) this.deliveries.delete(key);
    }
  }

  prepare(sender:string,recipient:string,login:string,requestId:string) {
    this.prune();
    const ticket=randomUUID();
    this.tickets.set(ticket,{sender,recipient,login,requestId,until:this.now()+30*60000});
    return {ticket,login};
  }

  deliver(ticket:unknown,login:unknown,room:ProjectRoom) {
    this.prune();
    const target=typeof ticket==='string' && this.tickets.get(ticket);
    if (!target || target.login!==login) throw new AppError(409,'INVITATION_EXPIRED','Open the accepted collaborator again to start a new invitation.');
    const invite=room.create();
    this.tickets.delete(String(ticket));
    this.deliveries.set(randomUUID(),{...target,room,invite});
    return invite;
  }

  list(user:string,remote=false) {
    this.prune();
    return [...this.deliveries].filter(([,d])=>d.sender===user || d.recipient===user)
      .map(([id,d])=>({id,requestId:d.requestId,name:d.room.name,role:d.invite.role,expiresAt:d.invite.expiresAt,
        sent:d.sender===user,available:!remote || cloudflareOrigin(d.room.origin())}));
  }

  join(user:string,id:unknown,remote=false) {
    this.prune();
    const d=typeof id==='string' && this.deliveries.get(id);
    if (!d || d.recipient!==user) throw new AppError(404,'PROJECT_UNAVAILABLE','This invitation expired, was revoked or has already been used.');
    const origin=remote ? d.room.origin() : '';
    if (remote && !cloudflareOrigin(origin)) throw new AppError(409,'PROJECT_LOCAL','Ask the host to publish the project first.');
    return {url:origin+'/room/'+encodeURIComponent(d.room.roomId)+'#invite='+encodeURIComponent(d.invite.id)};
  }
}
