import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Icon, PairMark } from '../components/Icon';
import { buildInviteUrl } from '../lib/token';
import { FolderPicker } from './FolderPicker';
import { HostQr } from './HostQr';
import {
  HostApi,
  HostApiError,
  type HostEntryMode,
  type HostReach,
  type HostSessionState,
  type HostSetupState,
} from './hostApi';

type SessionKind = 'codeshare' | 'review' | 'interview';

interface KindOption {
  id: SessionKind;
  title: string;
  blurb: string;
}

const KINDS: readonly KindOption[] = [
  {
    id: 'codeshare',
    title: 'Code share',
    blurb: 'One link, one seat: the guest opens this project and edits it with you.',
  },
  {
    id: 'review',
    title: 'Review only',
    blurb: 'The guest reads the project and follows your cursor. No edits, no terminal.',
  },
  {
    id: 'interview',
    title: 'Interview',
    blurb:
      'A separate interview room: the candidate accepts a consent screen, writes only to the candidate folder, and gets a sandboxed terminal.',
  },
];

const REACHES: readonly { id: HostReach; title: string; blurb: string }[] = [
  {
    id: 'loopback',
    title: 'This computer only',
    blurb: 'Bound to 127.0.0.1. Links open on this machine only; nothing leaves it.',
  },
  {
    id: 'lan',
    title: 'Local network',
    blurb: 'Bound to 0.0.0.0. Anyone on this Wi-Fi or VPN can open the link; no internet exposure.',
  },
  {
    id: 'cloudflare',
    title: 'Cloudflare link',
    blurb: 'A public trycloudflare.com URL through cloudflared. Works across the internet, no port forwarding.',
  },
];

const ENTRY: readonly { id: HostEntryMode; title: string; blurb: string; unsafe?: boolean }[] = [
  {
    id: 'anyone',
    title: 'Anyone with the link',
    blurb: 'No email and no waiting room: whoever holds the link is in. No admission step at all.',
    unsafe: true,
  },
  {
    id: 'waiting-room',
    title: 'Waiting room',
    blurb: 'People are accepted into the room one by one: nothing opens until you admit them.',
  },
  {
    id: 'domain',
    title: 'Selected domain only',
    blurb: 'The system checks the email a guest gives: only the allowed domain gets to ask, and you still admit.',
  },
];

/** Kept in step with the server; the setup payload wins when it has one. */
const DEFAULT_DOMAINS: readonly string[] = ['gmail.com', 'vjti.ac.in'];

interface CraftedLink {
  id: string;
  label: string;
  detail: string;
  url: string;
}

/**
 * The Host window the daemon opens first. Nothing is shared until the Host
 * picks a session type and a project folder here and creates the link.
 *
 * Reach and the entry mode are chosen here too, so nothing has to be retyped
 * in a terminal: a tunnel is published live, and the entry mode applies live.
 */
export function HostSetup({
  api,
  info,
  onEnter,
}: {
  api: HostApi;
  info: HostSessionState;
  onEnter: () => void;
}) {
  const [kind, setKind] = useState<SessionKind>('codeshare');
  const [folder, setFolder] = useState(info.session.rootPath);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [candidateDir, setCandidateDir] = useState('solution');
  const [ttl, setTtl] = useState('');
  const [uses, setUses] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [links, setLinks] = useState<CraftedLink[]>([]);
  const [origin, setOrigin] = useState(info.guestOrigin);
  const [copied, setCopied] = useState<string | null>(null);

  const [setup, setSetup] = useState<HostSetupState | null>(null);
  const [setupError, setSetupError] = useState('');
  const [reachBusy, setReachBusy] = useState<string | null>(null);
  const [reachNote, setReachNote] = useState('');

  const [entryMode, setEntryMode] = useState<HostEntryMode>(
    info.entry?.open || info.entry?.lobbyEnabled === false ? 'anyone' : 'waiting-room',
  );
  const [entryDomain, setEntryDomain] = useState<string>(DEFAULT_DOMAINS[1] ?? 'vjti.ac.in');
  const [entryBusy, setEntryBusy] = useState<HostEntryMode | null>(null);
  const [entryNote, setEntryNote] = useState('');

  useEffect(() => {
    let cancelled = false;
    api
      .setup()
      .then((state) => {
        if (cancelled) return;
        setSetup(state);
        setEntryMode(state.effective.entry.mode);
        setEntryDomain(
          state.effective.entry.allowedDomain ?? state.saved.allowedDomain ?? DEFAULT_DOMAINS[1] ?? 'vjti.ac.in',
        );
      })
      .catch((caught: unknown) => {
        if (!cancelled) setSetupError(caught instanceof Error ? caught.message : 'Could not read the saved setup.');
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  const copy = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(key);
      window.setTimeout(() => setCopied((current) => (current === key ? null : current)), 2000);
    } catch {
      setError('Could not copy to the clipboard. Select the link and copy it manually.');
    }
  };

  const chooseEntry = async (mode: HostEntryMode, domain?: string) => {
    if (entryBusy !== null) return;
    const target = mode === 'domain' ? (domain ?? entryDomain) : null;
    if (mode === 'domain' && !target) return;
    setError('');
    setEntryNote('');
    setEntryBusy(mode);
    try {
      const { entry } = await api.setEntry({ mode, ...(target ? { domain: target } : {}) });
      setSetup((previous) =>
        previous ? { ...previous, effective: { ...previous.effective, entry } } : previous,
      );
      if (target) setEntryDomain(target);
      setEntryMode(entry.mode);
      // The route already remembers the choice for the next start.
      if (mode === 'anyone') {
        setEntryNote('Applied now and remembered: anyone who gets a link is in, with no admission step.');
      } else if (mode === 'domain') {
        setEntryNote(
          `Applied now: a guest must give a @${target} email before asking, and you still admit them.`,
        );
      } else {
        setEntryNote(
          entry.lobbyEnabled
            ? 'Applied now: you admit every guest in the waiting room.'
            : 'Saved, but this daemon started with --no-lobby: restart CodePair to bring the waiting room back.',
        );
      }
    } catch (caught) {
      setError(describeSetupError(caught));
    } finally {
      setEntryBusy(null);
    }
  };

  const chooseReach = async (reach: HostReach) => {
    if (reachBusy !== null) return;
    setError('');
    setReachNote('');
    setReachBusy(reach);
    try {
      if (reach === 'cloudflare') {
        const { status } = await api.setTunnel('cloudflare');
        setSetup((previous) =>
          previous
            ? { ...previous, effective: { ...previous.effective, reach: 'cloudflare', tunnel: status } }
            : previous,
        );
        setReachNote('Published. New links use the public URL.');
        return;
      }
      const next = await api.saveSetup({ reach });
      setSetup(next);
      setReachNote(
        next.effective.reach === reach
          ? next.effective.tunnel.running
            ? 'The public tunnel is still running.'
            : 'Already the reach in use.'
          : 'Saved. Restart CodePair to move the listener.',
      );
    } catch (caught) {
      setError(describeSetupError(caught));
    } finally {
      setReachBusy(null);
    }
  };

  const stopTunnel = async () => {
    if (reachBusy !== null) return;
    setError('');
    setReachBusy('stop');
    try {
      await api.setTunnel(null);
      setSetup(await api.setup());
      setReachNote('Stopped. Nothing is published now.');
    } catch (caught) {
      setError(describeSetupError(caught));
    } finally {
      setReachBusy(null);
    }
  };

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError('');
    const ttlMinutes = ttl.trim() === '' ? null : Number(ttl);
    const maxUses = uses.trim() === '' ? null : Number(uses);
    if (
      (ttlMinutes !== null && (!Number.isInteger(ttlMinutes) || ttlMinutes < 1)) ||
      (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1))
    ) {
      setError('Expiry and use limit must be whole numbers, or left blank.');
      return;
    }

    const target = folder.trim() || info.session.rootPath;
    setBusy('create');
    setLinks([]);
    try {
      // Read the origin now: a tunnel published a moment ago must be in it.
      const state = await api.sessionState();
      setOrigin(state.guestOrigin);

      if (kind === 'interview') {
        const solution = candidateDir.trim() || 'solution';
        const created = await broadOrConfirm((confirmBroad) =>
          api.createRoom({ path: target, confirmBroad, profile: 'interview', candidateDir: solution }),
        );
        const candidate = await api.createRoomInvite(created.room.id, {
          role: 'candidate',
          ttlMinutes,
          maxUses,
        });
        const interviewer = await api.createRoomInvite(created.room.id, {
          role: 'editor',
          ttlMinutes,
          maxUses,
        });
        setLinks([
          {
            id: 'candidate',
            label: 'Candidate link',
            detail: `interview room ${created.room.id} · writes only to ${solution}/`,
            url: buildInviteUrl(state.guestOrigin, created.room.id, candidate.invite.id),
          },
          {
            id: 'interviewer',
            label: 'Interviewer link',
            detail: 'an editor seat in the same room, for a colleague',
            url: buildInviteUrl(state.guestOrigin, created.room.id, interviewer.invite.id),
          },
        ]);
        return;
      }

      const role = kind === 'review' ? 'viewer' : 'editor';
      if (target !== state.session.rootPath) {
        await broadOrConfirm((confirmBroad) => api.switchRoot(target, confirmBroad));
      }
      // A plain start only has the owner token. Give this role its first token
      // so the invite has something to redeem into.
      await api.ensureRole(role);
      const invite = await api.createInvite({
        role,
        ttlMinutes: ttlMinutes,
        maxUses: maxUses,
      });
      setLinks([
        {
          id: 'guest',
          label: kind === 'review' ? 'Reviewer link' : 'Editor link',
          detail: `${target} · ${role === 'viewer' ? 'read-only' : 'read and write'}`,
          url: buildInviteUrl(state.guestOrigin, state.session.roomId, invite.invite.id),
        },
      ]);
    } catch (caught) {
      setError(describeSetupError(caught));
    } finally {
      setBusy(null);
    }
  };

  const selected = KINDS.find((option) => option.id === kind) ?? KINDS[0]!;
  const reach = setup?.effective.reach ?? null;
  const tunnel = setup?.effective.tunnel ?? null;
  const effectiveEntry = setup?.effective.entry.mode ?? entryMode;
  const domains = setup?.effective.entryDomains ?? DEFAULT_DOMAINS;
  const loopbackOrigin = /^(https?:\/\/)?(127\.0\.0\.1|localhost|\[::1\])/.test(origin);

  return (
    <div className="host">
      <a className="host__skip" href="#host-setup">
        Skip to session setup
      </a>
      <header className="host__bar">
        <div className="host__brand">
          <span className="host__brand-mark">
            <PairMark size={24} />
          </span>
          <div className="host__brand-text">
            <span className="host__wordmark">CodePair</span>
            <span className="host__console">Host setup</span>
          </div>
        </div>
        <div className="host__session">
          <span className="host__root">{info.session.rootName}</span>
          <code className="host__path" title={info.session.rootPath}>
            {info.session.rootPath}
          </code>
        </div>
        <div className="host__bar-right">
          <span className="host__stream host__stream--live" title="Host console on loopback">
            <span className="host__stream-dot" aria-hidden="true" />
            Host only
          </span>
        </div>
      </header>

      <main className="setup" id="host-setup">
        <section className="setup__intro">
          <p className="host__eyebrow">Start here</p>
          <h1 className="setup__title">Set the session up before you share it.</h1>
          <p className="setup__lede">
            Pick what this session is for, choose the project folder, decide how it is reached and who may get
            in, then create the link. Nothing is shared until you hand a link out, and the link opens the
            editor here, with the room controls one click away in its navbar.
          </p>
        </section>

        {error ? (
          <p className="host__error" role="alert">
            <Icon name="alert" size={14} />
            {error}
          </p>
        ) : null}

        <form className="setup__form" onSubmit={create}>
          <fieldset className="setup__fieldset">
            <legend className="setup__legend">1 · What kind of session?</legend>
            <div className="setup__kinds" role="radiogroup" aria-label="Session type">
              {KINDS.map((option) => (
                <label key={option.id} className={`setup__kind${kind === option.id ? ' is-selected' : ''}`}>
                  <input
                    type="radio"
                    name="session-kind"
                    value={option.id}
                    checked={kind === option.id}
                    onChange={() => {
                      setKind(option.id);
                      setLinks([]);
                      setError('');
                    }}
                  />
                  <span className="setup__kind-title">{option.title}</span>
                  <span className="setup__kind-blurb">{option.blurb}</span>
                </label>
              ))}
            </div>
            {kind === 'interview' ? (
              <label className="host__field setup__candidate-dir">
                <span>Candidate folder</span>
                <input
                  name="candidate-dir"
                  value={candidateDir}
                  onChange={(event) => setCandidateDir(event.target.value)}
                  placeholder="solution"
                  autoComplete="off"
                  spellCheck={false}
                />
                <small>
                  The candidate writes only here. Everything else in the project is read-only for them, and the
                  interview room keeps this project to itself.
                </small>
              </label>
            ) : null}
          </fieldset>

          <fieldset className="setup__fieldset">
            <legend className="setup__legend">2 · Which project folder?</legend>
            <div className="setup__chosen setup__chosen--card">
              <div className="setup__chosen-line">
                <span className="setup__chosen-label">Folder</span>
                <code className="setup__chosen-path">{folder}</code>
              </div>
              <div className="setup__chosen-actions">
                <button
                  type="button"
                  className="button button--ghost button--small"
                  onClick={() => setPickerOpen(true)}
                >
                  <Icon name="folder-open" size={14} />
                  Browse…
                </button>
                <span className="setup__chosen-note">
                  {kind === 'interview'
                    ? 'The interview room gets its own copy of this folder, so the main room keeps it.'
                    : folder === info.session.rootPath
                      ? 'Already the main room’s folder.'
                      : 'The main room moves here before anyone joins.'}
                </span>
              </div>
            </div>
          </fieldset>

          <fieldset className="setup__fieldset">
            <legend className="setup__legend">3 · Where does it run?</legend>
            <div className="setup__kinds" role="radiogroup" aria-label="Reach">
              {REACHES.map((option) => {
                const isCurrent = reach === option.id;
                const active =
                  option.id === 'cloudflare'
                    ? reach === 'cloudflare'
                    : setup?.saved.reach === option.id && reach !== 'cloudflare';
                return (
                  <label
                    key={option.id}
                    className={`setup__kind${active ? ' is-selected' : ''}${isCurrent ? ' is-current' : ''}`}
                  >
                    <input
                      type="radio"
                      name="reach"
                      value={option.id}
                      checked={active}
                      disabled={reachBusy !== null}
                      onChange={() => void chooseReach(option.id)}
                    />
                    <span className="setup__kind-title">
                      {option.title}
                      {isCurrent ? <span className="setup__tag">in use</span> : null}
                    </span>
                    <span className="setup__kind-blurb">{option.blurb}</span>
                  </label>
                );
              })}
            </div>

            {reachNote ? <p className="setup__note">{reachNote}</p> : null}
            {setupError ? <p className="setup__note">{setupError}</p> : null}

            {reach === 'cloudflare' || tunnel?.running ? (
              <div className="setup__tunnel">
                <span className="setup__tunnel-label">
                  <Icon name="users" size={14} />
                  {tunnel?.running ? 'Public tunnel running' : 'Tunnel configured'}
                </span>
                {tunnel?.publicUrl ? (
                  <>
                    <code className="setup__tunnel-url">{tunnel.publicUrl}</code>
                    <div className="setup__chosen-actions">
                      <button
                        type="button"
                        className="button button--ghost button--small"
                        onClick={() => void copy('tunnel', tunnel.publicUrl ?? '')}
                      >
                        {copied === 'tunnel' ? 'Copied' : 'Copy URL'}
                      </button>
                      <button
                        type="button"
                        className="button button--ghost button--small"
                        onClick={() => void stopTunnel()}
                        disabled={reachBusy !== null}
                      >
                        {reachBusy === 'stop' ? 'Stopping…' : 'Stop tunnel'}
                      </button>
                    </div>
                  </>
                ) : (
                  <p className="host__instructions">
                    {tunnel?.installInstructions ??
                      'cloudflared is not installed. Install it (brew install cloudflared), then pick Cloudflare again.'}
                  </p>
                )}
              </div>
            ) : null}

            <p className="setup__note">
              Choosing Local network or This computer only saves the bind address for the next start — copy the
              command below into a terminal when CodePair stops.
            </p>
          </fieldset>

          <fieldset className="setup__fieldset">
            <legend className="setup__legend">4 · Who can get in?</legend>
            <div className="setup__kinds" role="radiogroup" aria-label="Entry mode">
              {ENTRY.map((option) => {
                const isCurrent = effectiveEntry === option.id;
                const active = entryMode === option.id;
                return (
                  <label
                    key={option.id}
                    className={`setup__kind${active ? ' is-selected' : ''}${isCurrent ? ' is-current' : ''}${
                      option.unsafe ? ' is-unsafe' : ''
                    }`}
                  >
                    <input
                      type="radio"
                      name="entry-mode"
                      value={option.id}
                      checked={active}
                      disabled={entryBusy !== null}
                      onChange={() => void chooseEntry(option.id)}
                    />
                    <span className="setup__kind-title">
                      {option.title}
                      {isCurrent ? <span className="setup__tag">in use</span> : null}
                    </span>
                    <span className="setup__kind-blurb">{option.blurb}</span>
                    {option.unsafe ? (
                      <span className="setup__kind-warning">
                        <Icon name="alert" size={12} />
                        Unsafe: no admission step and no email check
                      </span>
                    ) : null}
                  </label>
                );
              })}
            </div>

            {entryMode === 'domain' ? (
              <div className="setup__domains" role="radiogroup" aria-label="Allowed domain">
                {domains.map((domain) => (
                  <button
                    key={domain}
                    type="button"
                    className={`setup__domain${entryDomain === domain ? ' is-selected' : ''}`}
                    onClick={() => void chooseEntry('domain', domain)}
                    disabled={entryBusy !== null}
                  >
                    @{domain}
                  </button>
                ))}
                <span className="setup__note">Only these two domains are offered for now.</span>
              </div>
            ) : null}

            {entryNote ? <p className="setup__note">{entryNote}</p> : null}

            <p className="setup__note">
              The domain check is a claim, not a sign-in: the guest types the email, the server checks its
              domain, and you still admit every request. Real accounts will replace the claim.
              {info.access.allowedDomain
                ? ` Verified sign-in for ${info.access.allowedDomain} is also on, so only those accounts pass.`
                : ''}
            </p>
          </fieldset>

          <fieldset className="setup__fieldset">
            <legend className="setup__legend">5 · Create the link</legend>
            <div className="setup__limits">
              <label className="host__field">
                <span>Link expires in (min)</span>
                <input
                  name="link-ttl"
                  type="number"
                  min={1}
                  max={10080}
                  value={ttl}
                  onChange={(event) => setTtl(event.target.value)}
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="No expiry"
                />
              </label>
              <label className="host__field">
                <span>Use limit</span>
                <input
                  name="link-uses"
                  type="number"
                  min={1}
                  max={1000}
                  value={uses}
                  onChange={(event) => setUses(event.target.value)}
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="Unlimited"
                />
              </label>
            </div>
            <div className="setup__actions">
              <button className="button button--primary" type="submit" disabled={busy !== null}>
                {busy === 'create'
                  ? 'Creating the link…'
                  : `Create ${kind === 'interview' ? 'interview' : 'guest'} link`}
              </button>
              <span className="setup__actions-note">{selected.blurb}</span>
              {links.length > 0 ? (
                <button type="button" className="button button--ghost" onClick={onEnter}>
                  Open the host IDE
                </button>
              ) : null}
            </div>
          </fieldset>
        </form>

        {links.length > 0 ? (
          <section className="setup__links" aria-labelledby="setup-links">
            <div className="host__tools-head">
              <div>
                <p className="host__eyebrow">Ready to share</p>
                <h2 id="setup-links">Links for this session</h2>
              </div>
              <p>The console is the only place these exist. Revoke one and its token stops working.</p>
            </div>
            {loopbackOrigin ? (
              <p className="host__error" role="alert">
                <Icon name="alert" size={14} />
                This link only opens on this computer. Switch the reach to Local network or Cloudflare before
                sharing it.
              </p>
            ) : null}
            {links.map((link, index) => (
              <div className="setup__link" key={link.id}>
                <div className="setup__link-body">
                  <span className="setup__link-label">{link.label}</span>
                  <p className="setup__link-detail">{link.detail}</p>
                  <code className="setup__link-url">{link.url}</code>
                  <div className="setup__link-actions">
                    <button
                      type="button"
                      className="button button--primary button--small"
                      onClick={() => void copy(link.id, link.url)}
                    >
                      {copied === link.id ? 'Copied' : 'Copy link'}
                    </button>
                  </div>
                </div>
                {index === 0 ? (
                  <HostQr url={link.url} label={`QR code for the ${link.label.toLowerCase()}`} />
                ) : null}
              </div>
            ))}
            <p className="host__panel-note">
              Create another link for a second guest, or switch to review-only for a different audience.
            </p>
          </section>
        ) : null}
      </main>

      <footer className="host__foot">
        <span>Loopback only</span>
        <span className="host__foot-sep" aria-hidden="true" />
        <span>Tunnel and entry mode apply now; bind changes on the next start.</span>
        <span className="host__foot-sep" aria-hidden="true" />
        <span>No secret is saved in the setup file.</span>
      </footer>

      {pickerOpen ? (
        <FolderPicker
          api={api}
          start={folder}
          onSelect={(path) => {
            setFolder(path);
            setPickerOpen(false);
            setLinks([]);
          }}
          onClose={() => setPickerOpen(false)}
        />
      ) : null}
    </div>
  );
}

/** A broad/system folder is refused once; an explicit yes retries with it. */
async function broadOrConfirm<T>(run: (confirmBroad: boolean) => Promise<T>): Promise<T> {
  try {
    return await run(false);
  } catch (caught) {
    if (!(caught instanceof HostApiError) || caught.code !== 'BROAD_ROOT') throw caught;
    if (!window.confirm(`${caught.message}\n\nUse that folder anyway?`)) {
      throw new Error('That folder was not used.');
    }
    return run(true);
  }
}

function describeSetupError(caught: unknown): string {
  if (caught instanceof HostApiError) {
    switch (caught.code) {
      case 'ROOM_ROOT_IN_USE':
        return 'That folder is already open in another room. Pick a different folder for the interview room.';
      case 'INVALID_CANDIDATE_DIR':
        return 'The candidate folder must be a relative path inside the project.';
      case 'CANDIDATE_DIR_UNAVAILABLE':
        return 'The candidate folder could not be created. Check that the project folder is writable.';
      case 'ROLE_NOT_CONFIGURED':
        return 'This host has no token for that role, so that link cannot be created.';
      case 'INVITE_LIMIT':
        return 'Too many live invites. Revoke one in the room controls, or wait for one to expire.';
      case 'TUNNEL_UNAVAILABLE':
        return caught.message;
      default:
        return caught.message;
    }
  }
  return caught instanceof Error ? caught.message : 'The session setup request failed.';
}
