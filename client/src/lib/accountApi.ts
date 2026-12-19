import { ApiError } from './api';
import type { GithubEvidenceView } from './githubEvidenceTypes';
import type { CompatibilityResult } from './compatibilityTypes';
import type { CollaboratorProfile, DiscoveryResult } from './discoveryTypes';
import { clearAccountNavigation } from './accountNavigation';
import type { AccountInvitation, InvitationLink, InvitationPreview } from './accountInvitationTypes';

export const ACCOUNT_EXPIRED = 'codepair-account-expired';
export const ACCOUNT_CHANGED = 'codepair.account-change';
function announceAccountChange() { try { localStorage.setItem(ACCOUNT_CHANGED, `${Date.now()}:${Math.random()}`); } catch { /* Other tabs also recheck on focus. */ } }

export interface Account {
  username: string;
  githubUsername: string;
  githubUrl: string;
  verification: 'pending' | 'verified';
  searchable: boolean;
  verifiedAt?: number;
  createdAt: number;
  invited?: boolean;
  githubOnly?: boolean;
}

async function request<T>(route: string, body?: Record<string, string>, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/accounts${route}`, {
      method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', signal,
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json', 'X-CodePair-Account': '1' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError(0, 'NETWORK', 'Cannot reach CodePair. Check your connection and try again.');
  }
  if (response.status === 204) return undefined as T;
  const payload = await response.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
  if (!response.ok) {
    if (!signal?.aborted && response.status === 401 && payload?.error?.code === 'ACCOUNT_AUTH_REQUIRED') window.dispatchEvent(new Event(ACCOUNT_EXPIRED));
    throw new ApiError(response.status, payload?.error?.code ?? 'HTTP_ERROR', payload?.error?.message ?? 'The request failed. Please try again.');
  }
  if (!payload) throw new ApiError(502, 'INVALID_RESPONSE', 'CodePair returned an unexpected response. Try again.');
  return payload as T;
}

export async function workspacePort(signal: AbortSignal): Promise<number | null> {
  const { port } = await request<{ port: number | null }>('/workspace', undefined, signal);
  return port && Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

export async function fetchAccount(signal?: AbortSignal): Promise<Account> {
  return (await request<{ account: Account }>('/me', undefined, signal)).account;
}

export async function registerAccount(input: { username: string; password: string; githubUrl: string }): Promise<Account> {
  const value = (await request<{ account: Account }>('/register', input)).account; announceAccountChange(); return value;
}

export async function loginAccount(input: { username: string; password: string }): Promise<Account> {
  const value = (await request<{ account: Account }>('/login', input)).account; announceAccountChange(); return value;
}

export async function logoutAccount(): Promise<void> { await request('/logout', {}); clearAccountNavigation(); announceAccountChange(); }
export async function deleteUnverifiedAccount(username: string, password: string): Promise<void> {
  try { await request('/delete-unverified', { username, password }); }
  catch (cause) {
    if (cause instanceof ApiError && cause.status === 404 && cause.code === 'NOT_FOUND') throw new ApiError(404, 'SERVER_RESTART_REQUIRED', 'Restart CodePair to enable account deletion: stop the running server with Ctrl+C, then run npm run start:github again.');
    throw cause;
  }
  clearAccountNavigation(); announceAccountChange();
}

export interface GithubVerificationStatus { configured: boolean; available: boolean; accountUrl?: string }
export function githubVerificationStatus(signal?: AbortSignal): Promise<GithubVerificationStatus> {
  return request('/github/status', undefined, signal);
}
export function startGithubVerification(): Promise<{ authorizationUrl: string }> {
  return request('/github/start', {});
}
export async function changeGithubProfile(githubUrl: string): Promise<Account> {
  return (await request<{ account: Account }>('/github/profile', { githubUrl })).account;
}
export function fetchGithubEvidence(signal?: AbortSignal): Promise<GithubEvidenceView> {
  return request('/github/evidence', undefined, signal);
}
export function refreshGithubEvidence(): Promise<GithubEvidenceView> { return request('/github/evidence/refresh', {}); }
export function connectGithubActivity(): Promise<{ authorizationUrl: string }> { return request('/github/start', { purpose: 'activity' }); }
export interface ComparisonList {
  active: Array<{id: string; status: 'pending' | 'waiting' | 'collecting' | 'failed'; message?: string; expiresAt: number}>;
  results: Array<{id: string; canRequest?: boolean; requiresConfirmation?: boolean; created: number; result: CompatibilityResult}>;
}
export interface SharedComparison { id: string; expiresAt: number; url: string }
export const generateComparison = () => request<SharedComparison>('/comparisons', {});
export const listComparisons = (signal?: AbortSignal) => request<ComparisonList>('/comparisons', undefined, signal);
export const removeComparison = (id: string) => request<void>('/comparisons/remove', { id });

export function compareCompatibility(username: string, signal?: AbortSignal): Promise<CompatibilityResult> { return request('/compatibility', { username }, signal); }
export function searchCollaborators(query: URLSearchParams, signal?: AbortSignal): Promise<DiscoveryResult> { return request(`/collaborators?${query}`, undefined, signal); }
export function fetchCollaborator(username: string, query: URLSearchParams, signal?: AbortSignal): Promise<CollaboratorProfile> { return request(`/collaborators/${encodeURIComponent(username)}?${query}`, undefined, signal); }
export function listAccountInvitations(signal?: AbortSignal): Promise<{ invitations: AccountInvitation[] }> { return request('/invitations', undefined, signal); }
export function createAccountInvitation(username: string, githubUrl: string): Promise<InvitationLink> { return request('/invitations', { username, githubUrl }); }
export function createGithubInvitation(githubUrl: string): Promise<InvitationLink> { return githubApprovalRequest('/invitations', { githubUrl, mode: 'github' }); }
export function renewAccountInvitation(id: string): Promise<InvitationLink> { return request(`/invitations/${encodeURIComponent(id)}/renew`, {}); }
export function revokeAccountInvitation(id: string): Promise<{ invitation: AccountInvitation }> { return request(`/invitations/${encodeURIComponent(id)}/revoke`, {}); }
export function previewAccountInvitation(token: string, signal?: AbortSignal): Promise<{ invitation: InvitationPreview }> { return request('/invitations/preview', { token }, signal); }
export async function claimAccountInvitation(token: string, password: string): Promise<Account> {
  const result = await request<{ account: Account }>('/invitations/claim', { token, password }); clearAccountNavigation(); announceAccountChange(); return result.account;
}
async function githubApprovalRequest<T>(route: string, body?: Record<string, string>, signal?: AbortSignal): Promise<T> {
  try { return await request<T>(route, body, signal); }
  catch (cause) {
    if (cause instanceof ApiError && ((cause.status === 404 && cause.code === 'NOT_FOUND') || (route === '/invitations' && cause.code === 'INVALID_INPUT' && cause.message.includes('unsupported field')))) {
      throw new ApiError(409, 'SERVER_RESTART_REQUIRED', 'Restart CodePair to enable GitHub-only invitations: stop the running server with Ctrl+C, then run npm run start:github again.');
    }
    throw cause;
  }
}
export function publicGithubAuthStatus(signal?: AbortSignal): Promise<GithubVerificationStatus & { loginUrl?: string }> { return githubApprovalRequest('/github/auth-status', undefined, signal); }
export function startGithubSignIn(): Promise<{ authorizationUrl: string }> { return githubApprovalRequest('/github/signin/start', {}); }
export function startGithubInvitation(token: string): Promise<{ authorizationUrl: string }> { return githubApprovalRequest('/github/invitation/start', { token }); }

export const prepareProject = (id:string) => request<{ticket:string;login:string}>('/collaborations/prepare',{id});
export const joinProject = (id:string) => request<{url:string}>('/collaborations/join',{id});
export interface RequestList {
  projects: Array<{id:string;requestId:string;name:string;sent:boolean;role:'editor'|'viewer';expiresAt:number}>;
  items: Array<{id:string;login:string;direction:'received'|'sent';status:'pending'|'accepted'|'declined';updated:number}>;
  inbox: string | null;
}
export const getCollaborations = (signal:AbortSignal) => request<RequestList>('/collaborations',undefined,signal);
export const changeCollaboration = (body:Record<string,string>) => request<void>('/collaborations',body);

export const previewRecipient = (id:string) => request<{login:string;name:string|null;confirmation:string}>('/comparisons/recipient',{id});
