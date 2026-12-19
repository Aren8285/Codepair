import type { LobbySnapshot } from '../lib/api';

export type HostReach = 'loopback' | 'lan' | 'cloudflare';
export type HostEntryMode = 'anyone' | 'waiting-room' | 'domain';

/** What the Host asked for at the next start; no secret is ever stored. */
export interface HostSetupProfile {
  reach: HostReach;
  entry: HostEntryMode;
  allowedDomain: string | null;
  updatedAt: number | null;
}

/** What the room does right now. */
export interface HostEntryState {
  mode: HostEntryMode;
  allowedDomain: string | null;
  lobbyEnabled: boolean;
  open: boolean;
  domains: readonly string[];
}

export interface HostSetupState {
  saved: HostSetupProfile;
  effective: {
    reach: HostReach;
    entry: HostEntryState;
    tunnel: HostTunnelStatus;
    profilePath: string;
    entryDomains: readonly string[];
  };
}

export interface HostSessionState {
  session: { id: string; rootName: string; rootPath: string; createdAt: number; roomId: string };
  openDocuments: number;
  documentConnections: number;
  terminals: number;
  terminalBypassesRules: boolean;
  guestOrigin: string;
  /**
   * The guest listener on loopback. The console frames this origin for the
   * Host's own IDE: a LAN or tunnel origin is another address space and the
   * browser refuses to load it as a frame.
   */
  localGuestOrigin?: string;
  /** Join gate fixed at startup; the setup screen only reports it. */
  access: { allowedDomain: string | null; oidcProvider: string | null; lobbyEnabled: boolean };
  /** How a guest may get in right now. */
  entry: { lobbyEnabled: boolean; open: boolean; claimDomain: string | null };
  /** True while the console controls the main room, false for a session room. */
  isDefaultRoom?: boolean;
}

export interface HostDirectoryEntry {
  name: string;
  path: string;
  isSymlink: boolean;
  readable: boolean;
}

export interface HostDirectoryListing {
  path: string;
  parent: string | null;
  entries: HostDirectoryEntry[];
  truncated: boolean;
}

export interface HostRoomSummary {
  id: string;
  rootName: string;
  rootPath: string;
  createdAt: number;
  isDefault: boolean;
}

export interface HostCreatedRoom {
  room: HostRoomSummary & { profile?: 'interview'; candidateDir?: string };
}

export interface HostSwitchedSession {
  changed: boolean;
  session: { id: string; rootName: string; rootPath: string; createdAt: number; roomId: string };
  flushErrors: string[];
}

export interface HostInvite {
  id: string;
  role: 'editor' | 'viewer' | 'candidate';
  createdAt: number;
  expiresAt: number | null;
  maxUses: number | null;
  usedCount: number;
  revoked: boolean;
}

export interface HostTokenRole {
  role: 'owner' | 'editor' | 'viewer' | 'candidate';
  configured: boolean;
}

export interface HostTunnelStatus {
  configured: boolean;
  provider: 'cloudflare' | 'ngrok' | null;
  running: boolean;
  publicUrl: string | null;
  cloudflaredInstalled: boolean;
  installInstructions: string | null;
}

export class HostApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HostApiError';
  }
}

/** The loopback Host console API. Every call carries the admin Bearer token. */
export class HostApi {
  constructor(private readonly token: string) {}

  /** Streams one room's lobby events, so the console follows the room it controls. */
  eventsUrl(roomId?: string): string {
    const route = roomId ? `/admin/api/rooms/${encodeURIComponent(roomId)}/events` : '/admin/api/events';
    return `${route}?token=${encodeURIComponent(this.token)}`;
  }

  /** Point the console at a session room, or back at the main room with null. */
  setActiveRoom(roomId: string | null): Promise<HostSessionState> {
    return this.request<HostSessionState>('/admin/api/active', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId }),
    });
  }

  snapshot(): Promise<LobbySnapshot> {
    return this.request<LobbySnapshot>('/admin/api/lobby');
  }

  sessionState(): Promise<HostSessionState> {
    return this.request<HostSessionState>('/admin/api/state');
  }

  admit(id: string, role: 'editor' | 'viewer' | 'candidate'): Promise<unknown> {
    return this.request(`/admin/api/lobby/${encodeURIComponent(id)}/admit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role }),
    });
  }

  deny(id: string): Promise<unknown> {
    return this.request(`/admin/api/lobby/${encodeURIComponent(id)}/deny`, { method: 'POST' });
  }

  lock(locked: boolean): Promise<LobbySnapshot> {
    return this.request<LobbySnapshot>('/admin/api/lobby/lock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ locked }),
    });
  }

  /** Folder picker for the setup screen: directories only, never contents. */
  directories(target: string, showHidden = false): Promise<HostDirectoryListing> {
    const query = new URLSearchParams({ path: target });
    if (showHidden) query.set('showHidden', '1');
    return this.request<HostDirectoryListing>(`/admin/api/fs/list?${query.toString()}`);
  }

  /** Move the main room to another project folder, before anyone joins. */
  switchRoot(target: string, confirmBroad = false): Promise<HostSwitchedSession> {
    return this.request<HostSwitchedSession>('/admin/api/session/root', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: target, confirmBroad }),
    });
  }

  /** Interview mode: a separate room with its own candidate seat and rules. */
  createRoom(input: {
    path: string;
    confirmBroad?: boolean;
    profile?: 'interview';
    candidateDir?: string;
  }): Promise<HostCreatedRoom> {
    return this.request<HostCreatedRoom>('/admin/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  createRoomInvite(
    roomId: string,
    input: { role: 'editor' | 'viewer' | 'candidate'; ttlMinutes: number | null; maxUses: number | null },
  ): Promise<{ invite: HostInvite }> {
    return this.request(`/admin/api/rooms/${encodeURIComponent(roomId)}/invites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  lockRoom(roomId: string, locked: boolean): Promise<LobbySnapshot> {
    return this.request<LobbySnapshot>(`/admin/api/rooms/${encodeURIComponent(roomId)}/lobby/lock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ locked }),
    });
  }

  kick(connectionId: string): Promise<void> {
    return this.request<void>(`/admin/api/connections/${encodeURIComponent(connectionId)}/kick`, {
      method: 'POST',
    });
  }

  /** One-use seat for the Host's own IDE tab (the default room's owner). */
  hostSeat(): Promise<{ seat: string; roomId: string; expiresAt: number }> {
    return this.request('/admin/api/host-seat', { method: 'POST' });
  }

  invites(): Promise<{ invites: HostInvite[] }> {
    return this.request('/admin/api/invites');
  }

  createInvite(input: { project?: {ticket:string;login:string;sessionId:string;online?:boolean}; role: 'editor' | 'viewer' | 'candidate'; ttlMinutes: number | null; maxUses: number | null }): Promise<{
    invite: HostInvite;
  }> {
    return this.request('/admin/api/invites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  revokeInvite(id: string): Promise<{ invite: HostInvite }> {
    return this.request(`/admin/api/invites/${encodeURIComponent(id)}/revoke`, { method: 'POST' });
  }

  tokenRoles(): Promise<{ roles: HostTokenRole[] }> {
    return this.request('/admin/api/tokens');
  }

  /** Give a role its first token, so the setup can mint a link for it. */
  ensureRole(role: 'editor' | 'viewer' | 'candidate'): Promise<{ role: string; created: boolean; configured: boolean }> {
    return this.request(`/admin/api/tokens/${encodeURIComponent(role)}/ensure`, { method: 'POST' });
  }

  rotateToken(role: 'owner' | 'editor' | 'viewer' | 'candidate'): Promise<{ role: string; token: string }> {
    return this.request(`/admin/api/tokens/${role}/rotate`, { method: 'POST' });
  }

  tunnel(): Promise<HostTunnelStatus> {
    return this.request('/admin/api/tunnel');
  }

  /** Saved reach and join gate, plus what the running daemon actually does. */
  setup(): Promise<HostSetupState> {
    return this.request<HostSetupState>('/admin/api/setup');
  }

  /** Live entry mode: nobody has to restart to open or close the room. */
  setEntry(input: { mode: HostEntryMode; domain?: string }): Promise<{ entry: HostEntryState }> {
    return this.request('/admin/api/entry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  saveSetup(patch: Partial<HostSetupProfile>): Promise<HostSetupState> {
    return this.request<HostSetupState>('/admin/api/setup', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
  }

  /** Publish or stop a tunnel now; no restart, no flags. */
  setTunnel(provider: 'cloudflare' | 'ngrok' | null): Promise<{ status: HostTunnelStatus }> {
    return this.request('/admin/api/tunnel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider }),
    });
  }

  private async request<T>(route: string, init: RequestInit = {}): Promise<T> {
    let response: Response;
    try {
      response = await fetch(route, {
        ...init,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${this.token}`,
          ...(init.headers ?? {}),
        },
      });
    } catch {
      throw new HostApiError(0, 'NETWORK', 'Cannot reach the host console listener.');
    }

    const text = await response.text();
    let body: unknown = undefined;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
    }
    if (!response.ok) {
      const payload = body as { error?: { code?: string; message?: string } } | undefined;
      throw new HostApiError(
        response.status,
        payload?.error?.code ?? 'HTTP_ERROR',
        payload?.error?.message ?? `Request failed with ${response.status}.`,
      );
    }
    return body as T;
  }
}
