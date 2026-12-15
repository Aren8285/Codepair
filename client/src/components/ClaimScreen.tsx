import { useState, type FormEvent } from 'react';
import { Icon, PairMark } from './Icon';

/**
 * The email a guest declares when the Host asked for a domain. It is checked
 * against the allowed domain on the server, and the Host still approves the
 * request in the waiting room — this screen never lets anyone in by itself.
 */
export function ClaimScreen({
  domain,
  rootName,
  error,
  onSubmit,
  onLeave,
}: {
  domain: string;
  rootName: string;
  error?: string;
  onSubmit: (email: string) => void;
  onLeave: () => void;
}) {
  const [value, setValue] = useState('');
  const [localError, setLocalError] = useState('');

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const email = value.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setLocalError('Enter your email address.');
      return;
    }
    if (!email.endsWith(`@${domain}`)) {
      setLocalError(`That address is not on ${domain}.`);
      return;
    }
    setLocalError('');
    onSubmit(email);
  };

  return (
    <div className="bootScreen">
      <div className="bootScreen__mark">
        <PairMark size={34} />
      </div>
      <p className="bootScreen__title">This session is for {domain}</p>
      <p className="bootScreen__text">
        {rootName} only accepts guests whose email is on {domain}. The host still approves you in the waiting
        room, and this email is not verified yet.
      </p>
      <form className="claimForm" onSubmit={submit}>
        <label className="field-label" htmlFor="claim-email">
          Your {domain} email
        </label>
        <input
          id="claim-email"
          className="text-input"
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            setLocalError('');
          }}
          placeholder={`you@${domain}`}
          autoComplete="email"
          inputMode="email"
          spellCheck={false}
          autoFocus
        />
        {localError || error ? (
          <p className="field-error" role="alert">
            <Icon name="alert" size={14} />
            {localError || error}
          </p>
        ) : null}
        <div className="bootScreen__actions">
          <button className="button button--primary" type="submit">
            Continue
          </button>
          <button className="button button--ghost" type="button" onClick={onLeave}>
            Use a different link
          </button>
        </div>
      </form>
    </div>
  );
}
