import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createAccountInvitation, createGithubInvitation, listAccountInvitations, renewAccountInvitation, revokeAccountInvitation } from '../../lib/accountApi';
import type { AccountInvitation, InvitationLink } from '../../lib/accountInvitationTypes';
import { copyText } from '../../lib/clipboard';
import './invitations.css';

export function AccountInvitations({ hidden }: { hidden: boolean }) {
  const [invitations, setInvitations] = useState<AccountInvitation[] | null>(null); const [username, setUsername] = useState(''); const [githubUrl, setGithubUrl] = useState('');
  const [mode, setMode] = useState<'github' | 'password'>('github');
  const [link, setLink] = useState<InvitationLink | null>(null); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [copied, setCopied] = useState(false);
  const alive = useRef(true);
  const loadVersion = useRef(0);
  const load = useCallback(async (signal?: AbortSignal) => {
    const version = ++loadVersion.current;
    try { const value = await listAccountInvitations(signal); if (alive.current && !signal?.aborted && version === loadVersion.current) {
      setInvitations(value.invitations); setLink(current => current && value.invitations.find(invitation => invitation.id === current.invitation.id)?.status !== 'pending' ? null : current);
    } }
    catch (cause) { if (alive.current && !signal?.aborted && version === loadVersion.current) setError(cause instanceof Error ? cause.message : 'Could not load invitations.'); }
  }, []);
  useEffect(() => {
    alive.current = true; const controller = new AbortController(); void load(controller.signal);
    const focus = () => void load(controller.signal); window.addEventListener('focus', focus);
    return () => { alive.current = false; controller.abort(); window.removeEventListener('focus', focus); };
  }, [load]);
  const acceptLink = (value: InvitationLink) => { if (alive.current) { setLink(value); setCopied(false); } };
  const create = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError(''); setLink(null);
    try { acceptLink(await (mode === 'github' ? createGithubInvitation(githubUrl) : createAccountInvitation(username, githubUrl))); if (alive.current) { setUsername(''); setGithubUrl(''); } await load(); }
    catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : 'Could not create this invitation.'); }
    finally { if (alive.current) setBusy(false); }
  };
  const manage = async (id: string, action: 'renew' | 'revoke') => {
    setBusy(true); setError(''); if (link?.invitation.id === id) setLink(null);
    try { if (action === 'renew') acceptLink(await renewAccountInvitation(id)); else await revokeAccountInvitation(id); await load(); }
    catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : 'Could not update this invitation.'); }
    finally { if (alive.current) setBusy(false); }
  };
  const shareUrl = link ? new URL(link.claimPath, link.claimOrigin ?? window.location.origin).href : '';
  const loopback = shareUrl && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(shareUrl).hostname);
  return <section id="account-invitations" className="account-invitations" hidden={hidden} aria-labelledby="invitation-heading" data-testid="account-invitations">
    <p className="accounts-eyebrow">Invite a teammate</p><h2 id="invitation-heading">Your invitations</h2>
    <p className="accounts-muted">Paste their GitHub profile and share a link. They approve GitHub on their own device; CodePair assigns a profile automatically, with no username or password form.</p>
    <h3>Invite someone</h3>
    <form className="invitation-form" onSubmit={event => void create(event)}>
      <div><label className="field-label" htmlFor="invite-mode">Recipient access</label><select id="invite-mode" className="text-input" value={mode} onChange={event => setMode(event.target.value as 'github' | 'password')} disabled={busy}><option value="github">Approve GitHub only</option><option value="password">Choose a CodePair password</option></select></div>
      {mode === 'password' && <div><label className="field-label" htmlFor="invite-username">Their CodePair username</label><input id="invite-username" className="text-input" value={username} onChange={event => setUsername(event.target.value)} minLength={7} maxLength={15} pattern="[A-Za-z0-9][A-Za-z0-9_-]{6,14}" autoCapitalize="none" autoComplete="off" spellCheck={false} required disabled={busy} /><p className="accounts-help">7–15 letters, numbers, hyphens or underscores.</p></div>}
      <div><label className="field-label" htmlFor="invite-github">Their GitHub profile link</label><input id="invite-github" className="text-input" type="url" value={githubUrl} onChange={event => setGithubUrl(event.target.value)} maxLength={300} placeholder="https://github.com/anuj" autoCapitalize="none" spellCheck={false} required disabled={busy} /></div>
      <button type="submit" className="button button--primary" disabled={busy} data-testid="create-account-invitation">{busy ? 'Working…' : 'Create invitation link'}</button>
    </form>
    {error && <p className="accounts-error" role="alert">{error}</p>}
    {link && <div className="invitation-share" data-testid="invitation-share"><h3>Invitation for @{link.invitation.username}</h3><p>Share this single-use link privately with the intended owner. It expires {new Date(link.invitation.expiresAt).toLocaleString()}.</p>
      <label className="field-label" htmlFor="invitation-link">Invitation link</label><input id="invitation-link" className="text-input" value={shareUrl} readOnly onFocus={event => event.currentTarget.select()} />
      <button className="button button--ghost" onClick={() => { void copyText(shareUrl).then(success => { if (alive.current) setCopied(success); }); }}>{copied ? 'Copied' : 'Copy invitation link'}</button>
      {loopback && <p className="accounts-help">This is a localhost link. For another device, open CodePair through a reachable HTTPS address and configure the matching GitHub callback before sharing.</p>}
      <p className="accounts-help">The link is shown when created. If you lose it, generate a new link below; the previous link will stop working.</p>
    </div>}
    <div className="invitation-list-heading"><h3>Manage sent invitations</h3><button className="text-button" onClick={() => { setError(''); void load(); }}>Refresh list</button></div>
    <p className="accounts-help">Only invitations you created are listed here. Revoke releases an unclaimed invitation's username; it does not delete a registered account.</p>
    {!invitations ? <p className="accounts-muted" role="status">Loading invitations…</p> : invitations.length === 0 ? <p className="accounts-muted">No invitations yet.</p> : <ul className="invitation-list">{invitations.map(invitation => <li key={invitation.id} data-testid="account-invitation-row">
      <div><strong>@{invitation.username}</strong><a href={invitation.githubUrl} target="_blank" rel="noopener noreferrer">github.com/{invitation.githubUsername}</a><p>{invitation.mode === 'github' ? 'GitHub approval only' : 'CodePair password + GitHub verification'} · {invitation.status === 'claimed' ? `Claimed ${new Date(invitation.claimedAt!).toLocaleString()}` : `Expires ${new Date(invitation.expiresAt).toLocaleString()}`}</p></div>
      <div className="invitation-row-actions"><span className="invitation-status">{invitation.status}</span>{invitation.status === 'claimed' && invitation.mode === 'github' && <a className="button button--ghost" href={`/u/${encodeURIComponent(invitation.username)}`}>View compatibility</a>}{invitation.status !== 'claimed' && <><button className="button button--ghost" disabled={busy} onClick={() => void manage(invitation.id, 'renew')}>Generate new link</button>{invitation.status === 'pending' && <button className="text-button" disabled={busy} onClick={() => void manage(invitation.id, 'revoke')}>Revoke</button>}</>}</div>
    </li>)}</ul>}
    <p className="accounts-help">Up to 20 active invitations. Active invitations and recent history are shown, up to 50 entries. GitHub-only profiles appear after matching GitHub approval; password-based profiles still need verification after claim.</p>
  </section>;
}
