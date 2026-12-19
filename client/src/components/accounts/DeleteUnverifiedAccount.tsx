import { useEffect, useRef, useState, type FormEvent } from 'react';
import { deleteUnverifiedAccount } from '../../lib/accountApi';

export function DeleteUnverifiedAccount({ username }: { username: string }) {
  const [open, setOpen] = useState(false); const [confirmation, setConfirmation] = useState(''); const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const cancel = () => { setOpen(false); setConfirmation(''); setPassword(''); setError(''); };
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setError('');
    if (confirmation.trim().toLowerCase() !== username.toLowerCase()) { setError(`Type ${username} to confirm which account to delete.`); return; }
    setBusy(true);
    try {
      await deleteUnverifiedAccount(confirmation.trim(), password);
      setPassword(''); window.location.assign('/login?deleted=1');
    } catch (cause) { if (alive.current) { setError(cause instanceof Error ? cause.message : 'Could not delete your account.'); setPassword(''); } }
    finally { if (alive.current) setBusy(false); }
  };
  return <div className="account-delete" data-testid="delete-unverified-account">
    {!open ? <button className="text-button account-delete-toggle" onClick={() => setOpen(true)} aria-expanded={false}>Delete this unverified account</button>
      : <><h3>Delete @{username}?</h3><p>This permanently removes this CodePair account, its sign-in sessions and invitations it created. The username becomes available again. Accounts other people already claimed from your invitations stay independent.</p>
        <form onSubmit={event => void submit(event)} className="accounts-form">
          <div><label className="field-label" htmlFor="delete-account-username">Type your username to confirm</label><input id="delete-account-username" className="text-input" value={confirmation} onChange={event => setConfirmation(event.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={32} required disabled={busy} /></div>
          <div><label className="field-label" htmlFor="delete-account-password">Your current CodePair password</label><input id="delete-account-password" className="text-input" type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" maxLength={256} required disabled={busy} /></div>
          {error && <p className="accounts-error" role="alert">{error}</p>}
          <div className="account-delete-actions"><button type="submit" className="button account-delete-confirm" disabled={busy} data-testid="confirm-delete-account">{busy ? 'Deleting…' : 'Permanently delete account'}</button><button type="button" className="button button--ghost" disabled={busy} onClick={cancel}>Cancel</button></div>
        </form></>}
  </div>;
}
