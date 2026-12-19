import { currentConnectionId } from './connection';
import { currentOidcMarker } from './oidc';

export type AccessMode = 'read-only' | 'read-write';

export type Role = 'owner' | 'editor' | 'viewer' | 'candidate';

export type Capability = 'fs.read' | 'fs.write' | 'fs.delete' | 'term.use' | 'call.join' | 'call.moderate' | 'session.admin';

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface ConsentItem {
  id: string;
  label: string;
  detail: string;
}

export interface CandidateInterview {
  consentRequired: boolean;
  consent: ConsentItem[];
  /** Convenience/fairness only; not a security boundary. */
  monacoSuggestions: boolean;
  sandboxTerminalAvailable: boolean;
}

export interface SessionInfo {
  /** Derived server-side from the principal; kept for display labels. */
  mode: AccessMode;
  role: Role;
  /** Effective capabilities: the terminal feature flag can remove `term.use`. */
  capabilities: Capability[];
  rootName: string;
  roomId: string;
  /** Present on interview rooms; the candidate panel is interviewer-only. */
  profile?: 'interview' | null;
  version: string;
  startedAt: number;
  limits: { maxFileBytes: number };
  rtc: { iceServers: IceServer[] };
  /** Candidate-only consent and interview flags. */
  interview?: CandidateInterview;
  /** How a guest may get in; absent on an older daemon. */
  entry?: { lobbyEnabled: boolean; open: boolean; claimDomain: string | null };
}

export type LobbyState = 'none' | 'waiting' | 'admitted' | 'denied' | 'expired' | 'withdrawn' | 'removed';

export interface LobbyStatus {
  enabled: boolean;
  locked: boolean;
  state: LobbyState;
  displayName?: string;
  seat?: 'editor' | 'viewer' | 'candidate';
  expiresAt?: number;
}

export interface LobbyEntry {
  id: string;
  connectionId: string;
  displayName: string;
  requestedAt: number;
  state: string;
  tokenRole: 'owner' | 'editor' | 'viewer' | 'candidate';
  grantedRole?: 'editor' | 'viewer' | 'candidate';
  /** Self-declared email for a domain gate; never verified. */
  claimedEmail?: string;
}

export interface LobbySnapshot {
  enabled: boolean;
  locked: boolean;
  pending: LobbyEntry[];
  admitted: Array<{
    connectionId: string;
    displayName: string;
    role: 'owner' | 'editor' | 'viewer' | 'candidate';
    connectedSince: number;
  }>;
}

export interface FileEntry {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
  mtime?: number;
  symlink?: boolean;
  blocked?: boolean;
}

export interface TreeResponse {
  path: string;
  entries: FileEntry[];
  truncated: boolean;
}

export interface SearchResponse {
  query: string;
  entries: Array<Pick<FileEntry, 'name' | 'path' | 'type'>>;
  truncated: boolean;
}

export interface FileResponse {
  path: string;
  content: string;
  size: number;
  mtime: number;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export interface RedeemedInvite {
  token: string;
  role: 'editor' | 'viewer' | 'candidate';
}

export type IntegrityEventType =
  | 'visibility'
  | 'blur'
  | 'focus'
  | 'fullscreen-enter'
  | 'fullscreen-exit'
  | 'paste'
  | 'copy'
  | 'file-open'
  | 'screen-share-surface';

export interface IntegrityEvent {
  type: IntegrityEventType;
  /** Server-stamped time; absent from the tab's own outgoing reports. */
  at?: number;
  path?: string;
  /** Character count only; never the pasted or copied content. */
  size?: number;
  surface?: 'monitor' | 'window' | 'browser' | 'unknown';
}

export type FileActivityKind = 'opened' | 'edited' | 'copied' | 'pasted';

/** One path the candidate has touched, with read and write counts. */
export interface EvidenceFile {
  path: string;
  lastAt: number;
  kind: FileActivityKind;
  reads: number;
  writes: number;
}

/** Interviewer-only view: paths, sizes and events, never file content. */
export interface InterviewEvidence {
  consent: { connectionId: string; acceptedAt: number }[];
  current: EvidenceFile | null;
  files: EvidenceFile[];
  events: IntegrityEvent[];
  truncated: { events: boolean; updates: boolean; snapshots: boolean };
}

/** Exchange an invite link for a real guest token. Unauthenticated by design. */
export async function redeemInvite(
  id: string,
  roomId?: string | null,
  signal?: AbortSignal,
): Promise<RedeemedInvite> {
  let response: Response;
  try {
    response = await fetch(`/api/invites/${encodeURIComponent(id)}/redeem`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        ...(roomId ? { 'X-CodePair-Room': roomId } : {}),
      },
      signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError(0, 'NETWORK', 'Could not reach the host to redeem this invite.');
  }

  const text = await response.text();
  let body: unknown;
  try {
    body = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }

  if (!response.ok) {
    const payload = body as { error?: { code?: string; message?: string } } | undefined;
    throw new ApiError(
      response.status,
      payload?.error?.code ?? 'HTTP_ERROR',
      payload?.error?.message ?? 'This invite link is not valid or has expired.',
    );
  }

  const redeemed = body as RedeemedInvite | undefined;
  if (
    !redeemed ||
    typeof redeemed.token !== 'string' ||
    (redeemed.role !== 'editor' && redeemed.role !== 'viewer' && redeemed.role !== 'candidate')
  ) {
    throw new ApiError(500, 'INVALID_RESPONSE', 'The host returned an invalid invite response.');
  }
  return redeemed;
}

export interface RedeemedSeat {
  token: string;
  role: Role;
  roomId: string;
}

/**
 * Exchange the Host's one-use IDE seat for the room's owner token. Minted only
 * on the loopback console; the seat is spent by its first redeem.
 */
export async function redeemHostSeat(id: string, signal?: AbortSignal): Promise<RedeemedSeat> {
  let response: Response;
  try {
    response = await fetch(`/api/seats/${encodeURIComponent(id)}/redeem`, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError(0, 'NETWORK', 'Could not reach the host to open that editor.');
  }

  const text = await response.text();
  let body: unknown;
  try {
    body = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }

  if (!response.ok) {
    const payload = body as { error?: { code?: string; message?: string } } | undefined;
    throw new ApiError(
      response.status,
      payload?.error?.code ?? 'HTTP_ERROR',
      payload?.error?.message ?? 'That editor seat is no longer valid. Open the host IDE again.',
    );
  }

  const redeemed = body as RedeemedSeat | undefined;
  if (!redeemed || typeof redeemed.token !== 'string') {
    throw new ApiError(500, 'INVALID_RESPONSE', 'The host returned an invalid seat response.');
  }
  return redeemed;
}

export class ApiClient {
  constructor(
    private readonly token: string,
    private readonly roomId?: string,
  ) {}

  session(signal?: AbortSignal): Promise<SessionInfo> {
    return this.request<SessionInfo>('/api/session', { signal });
  }

  /** Ask the Host to let this tab in; idempotent while a request is pending. */
  joinLobby(displayName: string, consent = false, email?: string): Promise<LobbyStatus> {
    return this.request<LobbyStatus>('/api/lobby/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName, ...(consent ? { consent: true } : {}), ...(email ? { email } : {}) }),
    });
  }

  /** Candidate-only integrity evidence. Content is never sent. */
  reportIntegrity(events: IntegrityEvent[]): Promise<{ accepted: number }> {
    return this.request('/api/integrity', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events }),
    });
  }

  lobbyStatus(): Promise<LobbyStatus> {
    return this.request<LobbyStatus>('/api/lobby/status');
  }

  /** Interviewer-only side panel: paths and events, never file content. */
  interviewEvidence(since: number): Promise<InterviewEvidence> {
    const query = since > 0 ? `?since=${encodeURIComponent(since)}` : '';
    return this.request<InterviewEvidence>(`/api/interview/evidence${query}`);
  }

  roomParticipants(signal: AbortSignal) {
    return this.request<Omit<LobbySnapshot, 'admitted'> & {
      participants: LobbySnapshot['admitted']; selfConnectionId: string;
    }>('/api/room/participants', { signal });
  }

  tree(path = '', signal?: AbortSignal): Promise<TreeResponse> {
    return this.request<TreeResponse>(`/api/tree?path=${encodeURIComponent(path)}`, { signal });
  }

  readFile(path: string): Promise<FileResponse> {
    return this.request<FileResponse>(`/api/file?path=${encodeURIComponent(path)}`);
  }

  search(query: string, signal?: AbortSignal): Promise<SearchResponse> {
    return this.request<SearchResponse>(`/api/search?q=${encodeURIComponent(query)}`, { signal });
  }

  createFile(path: string, type: 'file' | 'directory', content = ''): Promise<{ entry: FileEntry }> {
    return this.request('/api/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, type, content }),
    });
  }

  rename(from: string, to: string): Promise<{ entry: FileEntry }> {
    return this.request('/api/files/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to }),
    });
  }

  remove(path: string): Promise<{ path: string }> {
    return this.request(`/api/files?path=${encodeURIComponent(path)}`, { method: 'DELETE' });
  }

  private async request<T>(route: string, init: RequestInit = {}): Promise<T> {
    let response: Response;
    const oidcMarker = currentOidcMarker();
    try {
      response = await fetch(route, {
        ...init,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${this.token}`,
          // The selector is not a credential: the token is checked against this
          // room's store. Omitting it targets the default room.
          ...(this.roomId ? { 'X-CodePair-Room': this.roomId } : {}),
          // One id per tab: the Host's admission (and its seat) is keyed on it.
          'X-CodePair-Connection': currentConnectionId(),
          // Signed domain-verification marker. It is not the provider ID token.
          ...(oidcMarker ? { 'X-CodePair-OIDC': oidcMarker } : {}),
          ...(init.headers ?? {}),
        },
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      throw new ApiError(0, 'NETWORK', 'Cannot reach the CodePair host. Check the connection.');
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
      throw new ApiError(
        response.status,
        payload?.error?.code ?? 'HTTP_ERROR',
        payload?.error?.message ?? `Request failed with ${response.status}.`,
      );
    }

    return body as T;
  }
}

export function describeApiError(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'PATH_ESCAPE':
      case 'INVALID_PATH':
        return 'Blocked: that path is outside the shared project.';
      case 'FORBIDDEN':
        return 'You do not have permission to do that in this session.';
      case 'PROTECTED_PATH':
        return error.message;
      case 'FILE_TOO_LARGE':
      case 'BINARY_FILE':
        return error.message;
      case 'UNAUTHORIZED':
        return 'Your access token was rejected. Reconnect with a valid link.';
      case 'OIDC_REQUIRED':
        return 'Sign in with the required identity provider before opening this room.';
      case 'ROOM_NOT_FOUND':
        return 'That room is no longer open on this host.';
      case 'ROOM_MISMATCH':
        return 'This tab is already connected to a different room. Open a fresh tab for this link.';
      default:
        return error.message;
    }
  }
  if (error instanceof Error) return error.message;
  return 'Something went wrong.';
}
