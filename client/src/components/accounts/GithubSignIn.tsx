import { useEffect, useState } from 'react';
import { publicGithubAuthStatus, startGithubSignIn, type GithubVerificationStatus } from '../../lib/accountApi';

export const githubApprovalMessages: Record<string, string> = {
  mismatch: 'The GitHub account you selected does not match this invitation. Choose the invited GitHub account.',
  cancelled: 'GitHub approval was cancelled. You can try again.',
  expired: 'This GitHub approval attempt expired. Please start again.',
  failed: 'GitHub approval could not be completed. Please try again.',
  unavailable: 'GitHub approval is not configured on this host.',
  limited: 'Too many GitHub approval attempts. Please wait 15 minutes.',
  scope: 'GitHub returned broader permissions than CodePair needs. Revoke the previous CodePair authorization in GitHub settings, then try public-only approval again.',
  not_connected: 'No connected CodePair profile exists for this GitHub account. Open an invitation or create an account first.',
  invite_unavailable: 'This invitation expired, was revoked or has already been used. Ask the sender for a new link.',
  self: 'This is your own GitHub account. Invite another collaborator to compare with.',
};
export function GithubSignIn() {
  const [status, setStatus] = useState<(GithubVerificationStatus & { loginUrl?: string }) | null>(null);
  const [busy, setBusy] = useState(false); const [error, setError] = useState(() => githubApprovalMessages[new URLSearchParams(window.location.search).get('github') ?? ''] ?? '');
  useEffect(() => {
    const controller = new AbortController(); void publicGithubAuthStatus(controller.signal).then(value => { if (!controller.signal.aborted) setStatus(value); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not check GitHub sign-in.'); });
    const resume = () => setBusy(false); window.addEventListener('pageshow', resume);
    return () => { controller.abort(); window.removeEventListener('pageshow', resume); };
  }, []);
  const signin = async () => {
    setBusy(true); setError('');
    try { const value = await startGithubSignIn(); const url = new URL(value.authorizationUrl);
      if (url.origin !== 'https://github.com' || url.pathname !== '/login/oauth/authorize') throw new Error('Unexpected GitHub approval address.');
      window.location.assign(url.href);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not start GitHub sign-in.'); setBusy(false); }
  };
  return <div className="github-signin">
    <button className="button button--ghost accounts-submit" type="button" disabled={busy || !status?.available} onClick={() => void signin()} data-testid="github-signin">{busy ? 'Opening GitHub…' : 'Sign in with GitHub'}</button>
    {error && <p className="accounts-error" role="alert">{error}</p>}
    {status && !status.configured && <p className="accounts-help">The host needs to configure GitHub approval.</p>}
    {status?.configured && !status.available && status.loginUrl && <p className="accounts-help">Use the configured <a href={status.loginUrl}>sign-in address</a> for GitHub approval.</p>}
  </div>;
}
