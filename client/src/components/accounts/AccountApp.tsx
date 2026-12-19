import { Requests } from './Collaborations';
import { ThemeToggle } from '../../ThemeToggle';
import { useEffect, useState, type FormEvent } from 'react';
import { loginAccount, logoutAccount, registerAccount } from '../../lib/accountApi';
import { useAccountSession } from '../../lib/useAccountSession';
import { accountLink, accountNext, clearAccountNavigation, rememberAccountNext, safeCommunityPath } from '../../lib/accountNavigation';
import { Icon, PairMark } from '../Icon';
import { GithubResultNotice, GithubVerification } from './GithubVerification';
import { GithubEvidence } from './GithubEvidence';
import { Compatibility } from './Compatibility';
import { ComparisonLinks } from './ComparisonLinks';
import { AccountInvitations } from './AccountInvitations';
import { DeleteUnverifiedAccount } from './DeleteUnverifiedAccount';
import { GithubSignIn } from './GithubSignIn';
import { saveClaimInvitationToken } from '../../lib/claimInvitationToken';
import { WorkspaceLinks } from './WorkspaceLinks';
import './accounts.css';

export function isAccountPath(pathname: string): boolean {
  return ['/signup', '/login', '/account'].includes(pathname);
}

export function AccountApp() {
  const signup = window.location.pathname === '/signup';
  const accountPage = window.location.pathname === '/account';
  const githubView = accountPage && new URLSearchParams(window.location.search).get('view') === 'github';
  const { account, setAccount, loading, error, setError, reload } = useAccountSession();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [githubUrl, setGithubUrl] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [next] = useState(() => safeCommunityPath(new URLSearchParams(window.location.search).get('next')) ?? (accountPage ? accountNext() : null));
  const [githubResult] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get('github'));

  useEffect(() => {
    rememberAccountNext(next);
    if (window.location.hash.startsWith('#github=')) window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    if (githubResult === 'invitation_connected') saveClaimInvitationToken(null);
  }, []);

  useEffect(() => {
    if (!loading && account && window.location.hash === '#account-invitations') {
      document.getElementById('account-invitations')?.scrollIntoView({ block: 'start' });
    }
  }, [loading, account?.username]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError('');
    // Count Unicode characters; HTML maxlength counts UTF-16 units (up to two per character).
    if (signup && ([...password].length < 6 || [...password].length > 10)) {
      setError('Use a password between 6 and 10 characters.'); return;
    }
    setBusy(true);
    try {
      const value = signup ? await registerAccount({ username, password, githubUrl }) : await loginAccount({ username, password });
      setPassword('');
      if (next && value.verification === 'verified') { clearAccountNavigation(); window.location.assign(next); }
      else window.location.assign(accountLink('/account', next));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not complete your request.');
    } finally { setBusy(false); }
  };

  const signOut = async () => {
    setBusy(true); setError('');
    try {
      await logoutAccount(); setPassword(''); setAccount(null);
      window.location.assign('/login?signedout=1');
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not sign out.'); }
    finally { setBusy(false); }
  };

  return <div className={account ? 'accounts-page is-signed-in' : 'accounts-page'}>
    <header className="accounts-header">
      <a className="accounts-brand" href={account ? '/account' : '/'} aria-label="CodePair home"><PairMark size={28} /><span>CodePair</span></a><ThemeToggle />
      {githubView ? <a className="button button--ghost" href="/account">Back to dashboard</a> :
      <a className="button button--ghost" href="/join" target={account ? "_blank" : undefined} rel="noopener noreferrer"><Icon name="room" size={16} /> Join a room</a>}
    </header>
    <main className={githubView ? 'accounts-main accounts-main--github' : 'accounts-main'}>
      {githubView ? null : account ? <WorkspaceLinks /> : <section className="accounts-intro">
        <p className="accounts-eyebrow">Collaborative coding</p>
        <h1>{signup ? 'Build with\na teammate.' : accountPage ? 'Your CodePair\naccount.' : 'One workspace.\nTwo perspectives.'}</h1>
        <p>Share an editor, talk through changes and find collaborators through GitHub.</p>
        <div className="pair-preview" aria-hidden="true">
          <div className="pair-preview__bar"><i/><i/><i/><span>session.ts</span></div>
          <div className="pair-preview__code">
            <div><em>const</em> team = [<b>'you'</b>, <b>'me'</b>];</div>
            <div><em>await</em> room.<strong>join</strong>(team);<i/></div>
            <div><span>// Ready to build together</span></div>
          </div>
          <div className="pair-preview__tag"><Icon name="users" size={16}/> Pair programming</div>
        </div>
      </section>}
      <section className="accounts-card" aria-labelledby="account-heading" aria-busy={busy || loading}>
        {!loading && <GithubResultNotice result={githubResult} verified={account?.verification === 'verified'} invited={account?.invited} />}
        {loading ? <div className="accounts-loading" role="status"><span className="spinner" /><p>Checking your account…</p></div> : account ? <>
          <p className="accounts-eyebrow">{githubView ? 'CodePair account' : 'Your account'}</p>
          <h2 id="account-heading">{githubView ? 'GitHub Account' : `Hello, ${account.username}`}</h2>

          {account.githubOnly && <p className="accounts-help">You sign in with GitHub. No CodePair password was created.</p>}
          <dl className="account-details">
            <div><dt>CodePair username</dt><dd>@{account.username}</dd></div>
            <div><dt>GitHub profile</dt><dd><a href={account.githubUrl} target="_blank" rel="noopener noreferrer">github.com/{account.githubUsername}<Icon name="external" size={13} /></a></dd></div>
          </dl>
          {!githubView && account.verification==='verified' && <Requests key={account.username} summary />}
          <GithubVerification account={account} onUpdated={setAccount} />
          {account.invited && account.verification === 'pending' && <p className="accounts-help">Your invitation has been claimed. Verify the saved GitHub profile on this device to finish setting up your account.</p>}
          {!githubView && next && account.verification === 'verified' && <a className="button button--primary" data-testid="continue-community" href={next} onClick={() => clearAccountNavigation()}>Continue to your requested page</a>}
          {error && <p className="accounts-error" role="alert">{error}</p>}
          <div className="account-actions">{!githubView && <>{account.verification === 'verified' && <><a className="button button--primary" href="/discover">Find collaborators</a><a className="button button--ghost" href={`/u/${encodeURIComponent(account.username)}`}>My public profile</a></>}<a className="button button--ghost" href="#account-invitations">Your invitations</a></>}
            <button className="button button--ghost" onClick={() => void signOut()} disabled={busy}>{busy ? 'Signing out…' : 'Sign out'}</button></div>
          {account.verification === 'pending' && <DeleteUnverifiedAccount key={account.username} username={account.username} />}
        </> : accountPage ? <>
          <p className="accounts-eyebrow">Your account</p><h2 id="account-heading">{error ? 'Account unavailable' : 'Sign in to continue'}</h2>
          <p className="accounts-muted">{error ? 'We could not check your session. Try again when the host is reachable.' : 'Access your saved CodePair account and GitHub profile link.'}</p>
          {error && <p className="accounts-error" role="alert">{error}</p>}
          <div className="account-actions">{error ? <button className="button button--primary" onClick={reload}>Try again</button> : <>
            <a className="button button--primary" href={accountLink('/login', next)}>Sign in</a><a className="button button--ghost" href={accountLink('/signup', next)}>Create account</a></>}</div>
        </> : <>
          <p className="accounts-eyebrow">{signup ? 'Get started' : 'Your workspace'}</p>
          <h2 id="account-heading">{signup ? 'Create your account' : 'Sign in to CodePair'}</h2>
          <p className="accounts-muted">{signup ? 'Choose a username, a password, and add your GitHub profile.' : 'Use your CodePair credentials or a connected GitHub account.'}</p>
          {!signup && new URLSearchParams(window.location.search).get('signedout') === '1' && <p className="accounts-success" role="status">You have signed out.</p>}
          {!signup && new URLSearchParams(window.location.search).get('deleted') === '1' && <p className="accounts-success" role="status">Your unverified account was deleted and its username is available again. Sign in to another account to send a new invitation, or create a new account.</p>}
          {error && <p className="accounts-error" role="alert">{error}</p>}
          {!signup && <><GithubSignIn /><div className="login-divider">or use your username</div></>}
          <form className="accounts-form" onSubmit={event => void submit(event)}>
            <div><label className="field-label" htmlFor="account-username">CodePair username</label>
              <input id="account-username" className="text-input" value={username} onChange={event => setUsername(event.target.value)}
                autoComplete="username" autoCapitalize="none" spellCheck={false} minLength={signup ? 7 : 3} maxLength={signup ? 15 : 32}
                pattern={signup ? '[A-Za-z0-9][A-Za-z0-9_-]{6,14}' : '[A-Za-z0-9][A-Za-z0-9_-]{2,31}'} aria-describedby={signup ? 'username-help' : undefined} required disabled={busy} />
              {signup && <p className="accounts-help" id="username-help">7–15 letters, numbers, hyphens or underscores. Usernames ignore letter case.</p>}</div>
            <div><label className="field-label" htmlFor="account-password">CodePair password</label>
              <div className="accounts-password"><input id="account-password" className="text-input" type={showPassword ? 'text' : 'password'}
                value={password} onChange={event => setPassword(event.target.value)} autoComplete={signup ? 'new-password' : 'current-password'}
                minLength={signup ? 6 : undefined} maxLength={signup ? 20 : 256} required disabled={busy} aria-describedby={signup ? 'password-help' : undefined} />
                <button type="button" className="text-button" onClick={() => setShowPassword(value => !value)} aria-label={showPassword ? 'Hide password' : 'Show password'} aria-pressed={showPassword}>{showPassword ? 'Hide' : 'Show'}</button></div>
              {signup && <p className="accounts-help" id="password-help">6–10 characters.</p>}</div>
            {signup && <div><label className="field-label" htmlFor="account-github">GitHub profile link</label>
              <input id="account-github" className="text-input" type="url" value={githubUrl} onChange={event => setGithubUrl(event.target.value)}
                placeholder="https://github.com/your-username" autoCapitalize="none" autoComplete="url" spellCheck={false}
                maxLength={300} required disabled={busy} aria-describedby="github-help" />
              <p className="accounts-help" id="github-help">Paste your profile link, rather than a repository link. Your profile stays private until ownership is verified.</p></div>}
            <button className="button button--primary accounts-submit" type="submit" disabled={busy}>{busy ? <><span className="spinner spinner--small" />{signup ? 'Creating account…' : 'Signing in…'}</> : signup ? 'Create account' : 'Sign in'}</button>
          </form>

          <p className="accounts-switch">{signup ? 'Already have an account?' : 'New to CodePair?'} <a href={accountLink(signup ? '/login' : '/signup', next)}>{signup ? 'Sign in' : 'Create an account'}</a></p>
        </>}
      </section>
      {githubView && account?.verification==='verified' && <Requests key={'requests:'+account.username} />}
      {githubView && account && <ComparisonLinks key={account.username} verified={account.verification === 'verified'} />}
      {!githubView && account && <AccountInvitations key={`invitations:${account.username}`} hidden={loading} />}
      {!githubView && !loading && account?.verification === 'verified' && <Compatibility key={`compatibility:${account.username}`} />}
      {!githubView && !loading && account?.verification === 'verified' && <GithubEvidence key={account.username} />}
    </main>
    {!githubView && <footer className="accounts-footer">Accounts belong to this CodePair host. Signing in does not grant access to a shared room.</footer>}
  </div>;
}
