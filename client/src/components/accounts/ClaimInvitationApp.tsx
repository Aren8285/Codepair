import { ThemeToggle } from '../../ThemeToggle';
import { useEffect, useState, type FormEvent } from 'react';
import { ApiError } from '../../lib/api';
import { claimAccountInvitation, previewAccountInvitation, publicGithubAuthStatus, startGithubInvitation, type GithubVerificationStatus } from '../../lib/accountApi';
import type { InvitationPreview } from '../../lib/accountInvitationTypes';
import { readClaimInvitationToken, saveClaimInvitationToken } from '../../lib/claimInvitationToken';
import { useAccountSession } from '../../lib/useAccountSession';
import { PairMark } from '../Icon';
import { githubApprovalMessages } from './GithubSignIn';
import './accounts.css';
import './invitations.css';

export function ClaimInvitationApp() {
  const { account } = useAccountSession(); const [token, setToken] = useState(readClaimInvitationToken); const [invitation, setInvitation] = useState<InvitationPreview | null>(null);
  const [error, setError] = useState(''); const [password, setPassword] = useState(''); const [confirm, setConfirm] = useState(''); const [busy, setBusy] = useState(false); const [retry, setRetry] = useState(0);
  const [authStatus, setAuthStatus] = useState<GithubVerificationStatus | null>(null);
  const [callbackError, setCallbackError] = useState(() => githubApprovalMessages[new URLSearchParams(window.location.search).get('github') ?? ''] ?? '');
  useEffect(() => {
    const changed = () => {
      const next = readClaimInvitationToken(); saveClaimInvitationToken(next);
      setInvitation(null); setError(''); setCallbackError(''); setPassword(''); setConfirm(''); setToken(next); setRetry(value => value + 1);
    };
    window.addEventListener('hashchange', changed); return () => window.removeEventListener('hashchange', changed);
  }, []);
  useEffect(() => { saveClaimInvitationToken(token); }, [token]);
  useEffect(() => {
    if (!token) return; const controller = new AbortController(); setError(''); setInvitation(null);
    void previewAccountInvitation(token, controller.signal).then(value => { if (!controller.signal.aborted) setInvitation(value.invitation); })
      .catch(cause => { if (!controller.signal.aborted) { setError(cause instanceof Error ? cause.message : 'Could not open this invitation.'); if (cause instanceof ApiError && cause.status === 410) { saveClaimInvitationToken(null); setToken(null); } } });
    return () => controller.abort();
  }, [token, retry]);
  useEffect(() => {
    if (invitation?.mode !== 'github') return; const controller = new AbortController();
    void publicGithubAuthStatus(controller.signal).then(value => { if (!controller.signal.aborted) setAuthStatus(value); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not check GitHub approval.'); });
    const resume = () => setBusy(false); window.addEventListener('pageshow', resume);
    return () => { controller.abort(); window.removeEventListener('pageshow', resume); };
  }, [invitation?.mode]);
  const connect = async () => {
    if (!token) return; setBusy(true); setError(''); setCallbackError('');
    try { const value = await startGithubInvitation(token); const url = new URL(value.authorizationUrl);
      if (url.origin !== 'https://github.com' || url.pathname !== '/login/oauth/authorize') throw new Error('Unexpected GitHub approval address.');
      window.location.assign(url.href);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not start GitHub approval.'); if (cause instanceof ApiError && cause.status === 410) { saveClaimInvitationToken(null); setToken(null); setInvitation(null); } setBusy(false); }
  };
  const claim = async (event: FormEvent) => {
    event.preventDefault(); setError('');
    // Ten Unicode characters can occupy twenty HTML input UTF-16 units.
    if ([...password].length < 6 || [...password].length > 10) { setError('Use a password between 6 and 10 characters.'); return; }
    if (password !== confirm) { setError('Your passwords do not match.'); return; }
    if (!token) return; setBusy(true);
    try {
      await claimAccountInvitation(token, password); saveClaimInvitationToken(null); setToken(null); setPassword(''); setConfirm(''); window.location.assign('/account');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not claim this account.');
      if (cause instanceof ApiError && cause.status === 410) { saveClaimInvitationToken(null); setToken(null); setInvitation(null); setPassword(''); setConfirm(''); }
    } finally { setBusy(false); }
  };
  return <div className="accounts-page"><header className="accounts-header"><a className="accounts-brand" href="/" aria-label="CodePair home"><PairMark size={28} /><span>CodePair</span></a><ThemeToggle /><a className="button button--ghost" href="/account">My account</a></header>
    <main className="claim-main"><section className="accounts-card" aria-busy={busy} data-testid="claim-invitation">
      <p className="accounts-eyebrow">Your account, on your device</p><h1>{invitation?.mode === 'github' ? 'Connect your GitHub profile' : 'Claim your invitation'}</h1>
      {(error || callbackError) && <p className="accounts-error" role="alert">{error || callbackError}</p>}
      {!token ? <><p className="accounts-muted">Open the complete invitation link from the sender. An invitation can be used once and expires after seven days.</p><a href="/login">Already claimed? Sign in</a></>
        : !invitation ? <>{!error && <p role="status" className="accounts-muted">Checking your invitation…</p>}{error && <button className="button button--ghost" onClick={() => setRetry(value => value + 1)}>Try again</button>}</>
          : <><p className="accounts-muted">{invitation.mode === 'github' ? `@${invitation.invitedBy} invited you to connect your public GitHub work and check compatibility. Approve GitHub to create your verified profile automatically. No CodePair username or password is needed.` : `@${invitation.invitedBy} invited you to create @${invitation.username}. Choose your own CodePair password, then verify GitHub on this device.`}</p>
            <dl className="account-details">{invitation.mode === 'password' && <div><dt>CodePair username</dt><dd>@{invitation.username}</dd></div>}<div><dt>GitHub profile to verify</dt><dd><a href={invitation.githubUrl} target="_blank" rel="noopener noreferrer">github.com/{invitation.githubUsername}</a></dd></div></dl>
            <p className="accounts-help">Expires {new Date(invitation.expiresAt).toLocaleString()}. This invitation is for the GitHub profile above; verify it before the account appears in discovery.</p>
            {account && <p className="accounts-help">You are signed in as @{account.username}. Claiming will switch this browser to the invited account.</p>}
            {invitation.mode === 'github' ? <><button className="button button--primary accounts-submit" disabled={busy || !authStatus?.available} onClick={() => void connect()} data-testid="approve-invitation-github">{busy ? 'Opening GitHub…' : 'Continue with GitHub'}</button>
              <p className="accounts-help">GitHub may ask you to sign in and approve public-only access. After approval your verified public work can be compared with other collaborators here.</p>
              {authStatus && !authStatus.configured && <p className="accounts-help">The host needs to configure GitHub approval before you can continue.</p>}
              {authStatus?.configured && !authStatus.available && <p className="accounts-help">Ask the sender for an invitation using the configured CodePair address.</p>}</>
              : <form className="accounts-form" onSubmit={event => void claim(event)}><div><label className="field-label" htmlFor="claim-password">Choose your CodePair password</label><input id="claim-password" className="text-input" type="password" autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} minLength={6} maxLength={20} required disabled={busy} /><p className="accounts-help">6–10 characters. This is separate from your GitHub password.</p></div>
              <div><label className="field-label" htmlFor="claim-confirm">Confirm your password</label><input id="claim-confirm" className="text-input" type="password" autoComplete="new-password" value={confirm} onChange={event => setConfirm(event.target.value)} minLength={6} maxLength={20} required disabled={busy} /></div>
              <button type="submit" className="button button--primary accounts-submit" disabled={busy} data-testid="claim-account">{busy ? 'Creating your account…' : 'Claim account & continue'}</button></form>}
          </>}
    </section></main><footer className="accounts-footer">The sender does not receive your password or a session for your claimed account.</footer></div>;
}
