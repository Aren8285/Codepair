export interface AccountInvitation {
  id: string; username: string; githubUsername: string; githubUrl: string;
  status: 'pending' | 'expired' | 'revoked' | 'claimed'; createdAt: number; expiresAt: number; claimedAt: number | null;
  mode: 'password' | 'github';
}
export interface InvitationPreview { username: string; githubUsername: string; githubUrl: string; invitedBy: string; expiresAt: number; mode: 'password' | 'github' }
export interface InvitationLink { invitation: AccountInvitation; claimPath: string; claimOrigin: string | null }
