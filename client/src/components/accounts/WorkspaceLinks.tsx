import { useEffect, useState } from 'react';
import { workspacePort } from '../../lib/accountApi';
import { Icon } from '../Icon';

const actions = [
  ['setup', 'folder-open', 'Set up a session', 'Share a project, review code or run an interview.'],
  ['ide', 'terminal', 'Open host IDE', 'Edit files, use the terminal and start a call.'],
] as const;

export function WorkspaceLinks() {
  const [port, setPort] = useState<number | null>();
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    void workspacePort(controller.signal).then(value => {
      if (!controller.signal.aborted) setPort(value);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [attempt]);

  return <section className="workspace-links" aria-labelledby="workspace-title">
    <p className="accounts-eyebrow">Dashboard</p>
    <h1 id="workspace-title">Your workspace</h1>
    <nav aria-label="Workspace actions">
      {port && actions.map(([view, icon, title, detail]) =>
        <a key={view} href={`http://127.0.0.1:${port}/host?view=${view}`} data-testid={`workspace-${view}`}>
          <Icon name={icon} size={21} /><span><strong>{title}</strong><small>{detail}</small></span>
          <Icon name="chevron-right" size={16} />
        </a>)}
      <a href="/account?view=github" data-testid="workspace-github">
        <Icon name="user" size={21} /><span><strong>GitHub Account</strong>
          <small>Manage your profile and check compatibility.</small></span>
        <Icon name="chevron-right" size={16} />
      </a>
      <a href="/join" target="_blank" rel="noopener noreferrer"><Icon name="room" size={21} /><span><strong>Join a room</strong>
        <small>Enter a guest link or access token in a new tab.</small></span><Icon name="chevron-right" size={16} /></a>
    </nav>
    <p className="workspace-note" role="status">
      {failed ? <>Couldn’t load host options. <button className="button button--ghost button--small" onClick={() => setAttempt(n => n + 1)}>Retry</button></>
        : port === undefined ? 'Checking for local host tools…'
        : port ? 'If host tools ask for a token, open the private link printed at startup.'
        : 'Open the dashboard on the host computer using its local address to manage sessions.'}
    </p>
  </section>;
}
