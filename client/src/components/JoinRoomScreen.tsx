import { ThemeToggle } from '../ThemeToggle';
import { useState, type FormEvent } from 'react';
import { PairMark, Icon } from './Icon';

export function JoinRoomScreen({ rootName, name, onAsk, onLeave }: {
  rootName: string; name: string; onAsk: (name: string) => void; onLeave: () => void;
}) {
  const [displayName, setDisplayName] = useState(name);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (displayName.trim()) onAsk(displayName.trim());
  };
  return <div className="lobby lobby--join">
    <section className="lobby__panel">
      <div className="lobby__brand"><span className="lobby__mark"><PairMark size={26} /></span><span className="lobby__wordmark">CodePair</span><ThemeToggle /></div>
      <p className="lobby__eyebrow">Join room</p>
      <h1 className="lobby__title">Ready to join?</h1>
      <p className="lobby__body">You’re joining {rootName}. The host will review your request.</p>
      <form className="join-room-form" onSubmit={submit}>
        <label className="field-label" htmlFor="join-display-name">Your name</label>
        <input id="join-display-name" className="text-input" value={displayName} maxLength={40} required autoFocus
          onChange={(event) => setDisplayName(event.target.value)} autoComplete="name" />
        <button className="button button--primary" type="submit" disabled={!displayName.trim()}><Icon name="users" size={16} /> Ask to join</button>
      </form>
      <p className="lobby__note">Your microphone and camera stay off. Files and room participants become available after approval.</p>
      <button className="button button--ghost" onClick={onLeave}>Use a different link</button>
    </section>
  </div>;
}
