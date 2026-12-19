import { useEffect, useState, type FormEvent } from 'react';
import { changeGithubProfile, githubVerificationStatus, startGithubVerification,
  type Account, type GithubVerificationStatus } from '../../lib/accountApi';
import { Icon } from '../Icon';

export function GithubResultNotice({ result, verified, invited }: { result: string | null; verified: boolean; invited?: boolean }) {
  if (!result) return null;
  if (result === 'invitation_connected' && verified) return <p className="accounts-success" role="status">GitHub approved. Your verified profile is connected and public evidence is being collected.</p>;
  if (result === 'signed_in' && verified) return <p className="accounts-success" role="status">Signed in with GitHub.</p>;
  if (result === 'verified' && verified) return <p className="accounts-success" role="status">GitHub ownership verified successfully.</p>;
  if (result === 'activity_connected' && verified) return <p className="accounts-success" role="status">GitHub activity connected. Your public evidence can now be refreshed.</p>;
  if (result === 'mismatch' && invited) return <p className="accounts-error" role="alert">The GitHub account you selected does not match the invited profile. Choose the matching GitHub account. If the invitation names the wrong profile, ask the sender for a new invitation.</p>;
  const messages: Record<string, string> = {
    verified: 'Verification did not complete. Please sign in and try again.',
    cancelled: 'GitHub verification was cancelled. Your profile is still unverified; you can try again whenever you are ready.',
    mismatch: 'The GitHub account you selected does not match your saved profile. Choose the correct GitHub account or correct your profile link below.',
    already_linked: 'This GitHub account is already verified by another CodePair account. Sign in to that CodePair account instead.',
    expired: 'This verification attempt expired or your sign-in session changed. Sign in and start a new verification attempt.',
    unavailable: 'GitHub verification is not configured on this CodePair host yet.',
    limited: 'Too many verification attempts. Please wait 15 minutes before trying again.',
    failed: 'GitHub verification could not be completed. Your saved account is unchanged. Please try again.',
    scope: 'GitHub returned broader permissions than CodePair needs. Revoke the previous CodePair authorization in GitHub settings, then reconnect with public-only access.',
  };
  return messages[result] ? <p className="accounts-error" role="alert">{messages[result]}</p> : null;
}

export function GithubVerification({ account, onUpdated }: { account: Account; onUpdated: (account: Account) => void }) {
  const verified = account.verification === 'verified';
  const [status, setStatus] = useState<GithubVerificationStatus | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'verify' | 'save' | null>(null);
  const [editing, setEditing] = useState(false);
  const [githubUrl, setGithubUrl] = useState(account.githubUrl);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (verified) return;
    const controller = new AbortController();
    setStatus(null); setError('');
    void githubVerificationStatus(controller.signal).then(value => { if (!controller.signal.aborted) setStatus(value); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not check GitHub verification.'); });
    const resume = () => setBusy(null);
    window.addEventListener('pageshow', resume);
    return () => { controller.abort(); window.removeEventListener('pageshow', resume); };
  }, [account.username, verified, retry]);

  const verify = async () => {
    setBusy('verify'); setError('');
    try {
      const result = await startGithubVerification();
      const target = new URL(result.authorizationUrl);
      if (target.origin !== 'https://github.com' || target.pathname !== '/login/oauth/authorize') throw new Error('CodePair returned an unexpected GitHub address.');
      window.location.assign(target.href);
    } catch (cause) { setBusy(null); setError(cause instanceof Error ? cause.message : 'Could not start GitHub verification.'); }
  };
  const saveLink = async (event: FormEvent) => {
    event.preventDefault(); setBusy('save'); setError('');
    try {
      const updated = await changeGithubProfile(githubUrl);
      setGithubUrl(updated.githubUrl); setEditing(false); onUpdated(updated);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not update your GitHub profile link.'); }
    finally { setBusy(null); }
  };

  if (verified) return <div className="account-verified" data-testid="verification-verified">
    <Icon name="check" size={19} /><div><strong>GitHub ownership verified</strong>
      <p>You have proved ownership of @{account.githubUsername}. Your account is eligible for collaborator matching.</p>
      {account.verifiedAt !== undefined && <p className="accounts-help">Verified {new Date(account.verifiedAt).toLocaleDateString()}</p>}</div>
  </div>;
  return <section className="github-verification" aria-label="Verify GitHub ownership">
    <div className="account-pending" data-testid="verification-pending">
      <Icon name="lock" size={18} /><div><strong>GitHub verification pending</strong>
        <p>Your link is saved. Ownership has not been verified, so this profile is private and does not appear in collaborator searches.</p></div>
    </div>
    <p className="accounts-help">Continue to GitHub and choose the account matching @{account.githubUsername}. We request your public identity, without repository write permissions.</p>
    <button className="button button--primary accounts-submit" type="button" onClick={() => void verify()}
      disabled={!status?.available || busy !== null} data-testid="verify-github">
      {busy === 'verify' ? <><span className="spinner spinner--small" /> Opening GitHub…</> : <><Icon name="external" size={15} /> Verify with GitHub</>}
    </button>
    {!status && !error && <p className="accounts-help" role="status">Checking GitHub verification…</p>}
    {status && !status.configured && <div className="github-setup"><p>GitHub verification has not been enabled on this CodePair host. Ask the host to configure it, then check again.</p>
      <button className="text-button" onClick={() => setRetry(value => value + 1)}>Check again</button></div>}
    {status?.configured && !status.available && <div className="github-setup"><p>Verification uses a different CodePair address. Open the configured account page and sign in there.</p>
      {status.accountUrl && <a href={status.accountUrl}>Open account page</a>}</div>}
    {error && <p className="accounts-error" role="alert">{error} <button className="text-button" onClick={() => setRetry(value => value + 1)}>Retry</button></p>}
    {account.invited ? <p className="accounts-help">This invitation is for @{account.githubUsername}. If the link is incorrect, ask the sender for a new invitation.</p> : editing ? <form className="github-link-form" onSubmit={event => void saveLink(event)}>
      <label className="field-label" htmlFor="correct-github-link">Your GitHub profile link</label>
      <input id="correct-github-link" className="text-input" type="url" value={githubUrl} onChange={event => setGithubUrl(event.target.value)}
        maxLength={300} autoCapitalize="none" spellCheck={false} required disabled={busy !== null} />
      <p className="accounts-help">Saving a different link cancels previous verification attempts. You will still need to prove ownership.</p>
      <div className="account-actions"><button className="button button--ghost" type="submit" disabled={busy !== null}>{busy === 'save' ? 'Saving…' : 'Save profile link'}</button>
        <button className="text-button" type="button" onClick={() => setEditing(false)} disabled={busy !== null}>Cancel</button></div>
    </form> : <button className="text-button github-correct-link" type="button" onClick={() => { setGithubUrl(account.githubUrl); setEditing(true); }} disabled={busy !== null}>Correct GitHub profile link</button>}
  </section>;
}
