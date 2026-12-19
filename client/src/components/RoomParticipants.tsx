import { useEffect, useState } from 'react';
import { Icon } from './Icon';
import { ApiClient, describeApiError, type LobbyEntry, type LobbySnapshot } from '../lib/api';
import type { HostApi } from '../host/hostApi';
type RoomState = Omit<LobbySnapshot, 'admitted'> & {
  participants: LobbySnapshot['admitted'];
  selfConnectionId?: string;
};

export function useRoomParticipants(api: ApiClient) {
  const [state, setState] = useState<RoomState | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      try {
        const next = await api.roomParticipants(controller.signal);
        if (controller.signal.aborted) return;
        setState(next);
        setError('');
      } catch (cause) {
        if (!controller.signal.aborted) setError(describeApiError(cause));
      }
      if (!controller.signal.aborted) timer = window.setTimeout(() => void poll(), 2000);
    };
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [api]);
  return { state, error };
}

export function RoomParticipantsPanel({ api, state, error, isHost, onClose, onRefresh }: {
  api?: HostApi; state: RoomState | null; error: string; isHost?: boolean; onClose: () => void; onRefresh?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [removeId, setRemoveId] = useState<string | null>(null);
  const run = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true); setActionError('');
    try { await action(); setRemoveId(null); onRefresh?.(); }
    catch (cause) { setActionError(cause instanceof Error ? cause.message : 'Could not update participants.'); onRefresh?.(); }
    finally { setBusy(false); }
  };
  useEffect(() => {
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [onClose]);
  return <aside className="room-people" aria-label="Room participants">
    <header className="room-people__head">
      <h2>Participants <span>({state?.participants.length ?? 0})</span></h2>
      <button className="icon-button" onClick={onClose} aria-label="Close participants"><Icon name="close" size={18} /></button>
    </header>
    {(error || actionError) && <p role="alert" className="room-people__error">{actionError || error}</p>}
    {!state && !error && <p role="status">Loading participants…</p>}
    {isHost && <section className="room-people__waiting" aria-label="Waiting room">
      <h3>Waiting room <span>({state?.pending.length ?? 0})</span></h3>
      <p>Review requests before admitting guests.</p>
      {state?.pending.length === 0 && <p>No one is waiting.</p>}
      {state?.pending.map((entry) => <WaitingGuest key={entry.id} entry={entry} busy={busy}
        onDecide={(decision, role) => void run(() => decision === 'deny' ? api!.deny(entry.id) : api!.admit(entry.id, role!))} />)}
    </section>}
    <section className="room-people__joined" aria-label="In this room">
      <h3>{isHost ? 'In this room' : 'Active participants'}</h3>
      {state?.participants.map((person) => <div className="room-person" key={person.connectionId}>
        <span className="room-person__avatar" aria-hidden="true">{person.displayName.slice(0, 2).toUpperCase()}</span>
        <div className="room-person__identity"><strong>{person.displayName}{person.connectionId === state.selfConnectionId ? ' (You)' : ''}</strong>
          <span>{person.role === 'owner' ? 'Host' : person.role === 'viewer' ? 'Viewer' : person.role === 'candidate' ? 'Candidate' : 'Collaborator'}</span></div>
        {isHost && person.role !== 'owner' && <button className="button button--ghost" disabled={busy}
          onClick={() => removeId === person.connectionId ? void run(() => api!.kick(person.connectionId)) : setRemoveId(person.connectionId)}>
          {removeId === person.connectionId ? 'Confirm remove' : 'Remove'}
        </button>}
      </div>)}
    </section>
    {isHost && state?.enabled && <footer className="room-people__foot">
      <button className="button button--ghost" disabled={busy} onClick={() => void run(() => api!.lock(!state.locked))}>
        <Icon name="lock" size={15} /> {state.locked ? 'Unlock room' : 'Lock room'}
      </button>
      <p>{state.locked ? 'New join requests are paused.' : 'New join requests are allowed.'}</p>
    </footer>}
  </aside>;
}

function WaitingGuest({ entry, busy, onDecide }: {
  entry: LobbyEntry; busy: boolean; onDecide: (decision: 'admit' | 'deny', role?: 'editor' | 'viewer' | 'candidate') => void;
}) {
  const initial = entry.tokenRole === 'candidate' ? 'candidate' : entry.tokenRole === 'viewer' ? 'viewer' : 'editor';
  const [role, setRole] = useState<'editor' | 'viewer' | 'candidate'>(initial);
  return <div className="room-waiting-person" data-request-id={entry.id}>
    <strong>{entry.displayName}</strong>{entry.claimedEmail && <span>{entry.claimedEmail} (unverified)</span>}
    <div className="room-waiting-person__actions">
      <select value={role} onChange={(event) => setRole(event.target.value as typeof role)} disabled={busy} aria-label={`Access for ${entry.displayName}`}>
        {entry.tokenRole === 'editor' && <option value="editor">Collaborator</option>}
        {entry.tokenRole !== 'candidate' && <option value="viewer">Viewer</option>}
        {entry.tokenRole === 'candidate' && <option value="candidate">Candidate</option>}
      </select>
      <button className="button button--primary" onClick={() => onDecide('admit', role)} disabled={busy}>Admit</button>
      <button className="button button--ghost" onClick={() => onDecide('deny')} disabled={busy}>Deny</button>
    </div>
  </div>;
}
