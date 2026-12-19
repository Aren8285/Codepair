import { useCallback, useEffect, useRef, useState } from 'react';
import { connectGithubActivity, fetchGithubEvidence, githubVerificationStatus, refreshGithubEvidence,
  type GithubVerificationStatus } from '../../lib/accountApi';
import type { GithubEvidenceView } from '../../lib/githubEvidenceTypes';
import { Icon } from '../Icon';

const number = (value: number) => value.toLocaleString();
const date = (value: string | number) => new Date(value).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
const time = (value: number) => new Date(value).toLocaleString();
function metric(value: number | null | undefined, coverage?: string): string {
  if (value === null || value === undefined || coverage === 'unavailable') return 'Unavailable';
  if (coverage !== 'complete') return value > 0 ? `${number(value)}+` : 'Incomplete';
  return number(value);
}

export function GithubEvidence() {
  const [view, setView] = useState<GithubEvidenceView | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [config, setConfig] = useState<GithubVerificationStatus | null>(null);
  const [clock, setClock] = useState(Date.now());
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [expanded, setExpanded] = useState(false);
  const autoStarted = useRef(false);
  const alive = useRef(true);
  const loadVersion = useRef(0);
  const load = useCallback(async (signal?: AbortSignal) => {
    const version = ++loadVersion.current;
    try {
      const value = await fetchGithubEvidence(signal);
      if (!alive.current || signal?.aborted || version !== loadVersion.current) return;
      setView(value); setError('');
    } catch (cause) {
      if (alive.current && !signal?.aborted && version === loadVersion.current) setError(cause instanceof Error ? cause.message : 'Could not load your GitHub evidence.');
    }
  }, []);
  useEffect(() => {
    alive.current = true;
    const controller = new AbortController(); void load(controller.signal);
    const focus = () => void load(controller.signal);
    const resume = () => { setBusy(false); void load(controller.signal); };
    window.addEventListener('focus', focus);
    window.addEventListener('pageshow', resume);
    const timer = window.setInterval(() => setClock(Date.now()), 10_000);
    return () => { alive.current = false; controller.abort(); window.removeEventListener('focus', focus); window.removeEventListener('pageshow', resume); window.clearInterval(timer); };
  }, [load]);
  useEffect(() => {
    if (view?.status !== 'refreshing') return;
    const controller = new AbortController();
    const timer = window.setInterval(() => void load(controller.signal), 1500);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [view?.status, load]);
  useEffect(() => {
    if (!view?.connected || view.status === 'refreshing' || view.lastError || autoStarted.current || view.nextRefreshAt > Date.now()) return;
    if (view.snapshot?.complete && !view.stale) return;
    autoStarted.current = true;
    void refreshGithubEvidence().then(value => { if (alive.current) setView(value); })
      .catch(async cause => { await load(); if (alive.current) setError(cause instanceof Error ? cause.message : 'Could not start the refresh.'); });
  }, [view, load]);
  useEffect(() => {
    if (view?.status !== 'connect_required') return;
    const controller = new AbortController();
    void githubVerificationStatus(controller.signal).then(value => { if (!controller.signal.aborted) setConfig(value); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not check the GitHub connection.'); });
    return () => controller.abort();
  }, [view?.status]);
  useEffect(() => { setPage(1); }, [view?.snapshot?.fetchedAt]);

  const refresh = async () => {
    setBusy(true); setError(''); autoStarted.current = true;
    try { const value = await refreshGithubEvidence(); if (alive.current) setView(value); }
    catch (cause) { await load(); if (alive.current) setError(cause instanceof Error ? cause.message : 'Could not refresh GitHub evidence.'); }
    finally { if (alive.current) setBusy(false); }
  };
  const connect = async () => {
    setBusy(true); setError('');
    try {
      const result = await connectGithubActivity(); const target = new URL(result.authorizationUrl);
      if (target.origin !== 'https://github.com' || target.pathname !== '/login/oauth/authorize') throw new Error('Unexpected GitHub authorization address.');
      window.location.assign(target.href);
    } catch (cause) { setBusy(false); setError(cause instanceof Error ? cause.message : 'Could not connect GitHub activity.'); }
  };
  const snapshot = view?.snapshot;
  const query = search.trim().toLowerCase();
  const repos = snapshot?.repositories.filter(repo => !query || [repo.fullName, repo.description, ...repo.topics, ...repo.languages.map(language => language.name)].some(value => value.toLowerCase().includes(query))) ?? [];
  const pages = Math.max(1, Math.ceil(repos.length / 12));
  const currentPage = Math.min(page, pages);
  return <section className="github-evidence" aria-labelledby="evidence-title" data-testid="github-evidence">
    <header className="evidence-heading"><div><p className="accounts-eyebrow">Your public GitHub work</p><h2 id="evidence-title">Activity &amp; repositories</h2>
      <p>Public evidence used for collaborator compatibility. Activity counts describe participation, rather than a code-quality rating.</p></div>
      {view?.connected && <button className="button button--ghost" onClick={() => void refresh()} disabled={busy || view.status === 'refreshing' || clock < view.nextRefreshAt} data-testid="refresh-evidence">
        {view.status === 'refreshing' ? <><span className="spinner spinner--small" /> Refreshing…</> : 'Refresh evidence'}</button>}</header>
    {!view && !error && <p role="status" className="accounts-muted">Loading your saved GitHub evidence…</p>}
    {error && <p className="accounts-error" role="alert">{error} <button className="text-button" onClick={() => void load()}>Check again</button></p>}
    {view?.status === 'connect_required' && <div className="evidence-connection" data-testid="activity-connection-required"><h3>Connect GitHub activity</h3>
      <p>Your ownership verification is saved. Connect GitHub once to collect public repositories, commit contributions and received reviews, then refresh them without signing in every time.</p>
      <button className="button button--primary" onClick={() => void connect()} disabled={busy || !config?.available} data-testid="connect-github-activity">{busy ? 'Opening GitHub…' : 'Connect GitHub activity'}</button>
      {config && !config.configured && <p className="accounts-help">The host needs to configure GitHub OAuth before activity can be connected.</p>}
      {config?.configured && !config.available && config.accountUrl && <p className="accounts-help">Use the configured <a href={config.accountUrl}>account address</a> to connect GitHub.</p>}
    </div>}
    {view?.status === 'refreshing' && <p role="status" className="evidence-notice">Collecting public evidence from GitHub. You can leave this page; the host will keep the refresh running.</p>}
    {view?.lastError && <div className="evidence-notice evidence-notice--warning" role="status"><strong>{view.showingPrevious ? 'Showing a previously saved snapshot.' : 'The latest refresh needs attention.'}</strong>
      <p>{view.lastError.message}</p>{view.latestIssues.length > 0 && <ul>{view.latestIssues.map(issue => <li key={`${issue.section}:${issue.code}`}>{issue.section}: {issue.message}</li>)}</ul>}</div>}
    {snapshot ? <>
      <div className="evidence-window"><span>{date(snapshot.from)} – {date(snapshot.to)} (UTC)</span>
        <span>Collected {time(snapshot.fetchedAt)}</span><strong className={snapshot.complete && !view?.stale ? 'evidence-complete' : 'evidence-incomplete'}>
          {!snapshot.complete ? 'Incomplete snapshot' : view?.stale ? 'Stale snapshot' : 'Complete snapshot'}</strong></div>
      {view?.stale && <p className="accounts-help">This snapshot is over 24 hours old. Refresh it to update the six-month window.</p>}
      <div className="evidence-metrics">
        <article><span>Public commit contributions</span><strong data-testid="evidence-commits">{metric(snapshot.commits, snapshot.coverage.commits)}</strong><p>GitHub-attributed commits in the six-month window.</p></article>
        <article><span>Reviews received</span><strong data-testid="evidence-reviews">{metric(snapshot.reviews?.total, snapshot.coverage.reviews)}</strong><p>{snapshot.reviews ? `${number(snapshot.reviews.human)} human · ${number(snapshot.reviews.automated)} automated · ${number(snapshot.reviews.unknownAuthor)} unknown author` : 'Review information is unavailable.'}</p></article>
        <article><span>Public repositories collected</span><strong data-testid="evidence-repositories">{metric(snapshot.repositories.length, snapshot.coverage.repositories)}</strong><p>{snapshot.repositoryTotal !== null ? `${number(snapshot.repositoryTotal)} reported by GitHub. ` : ''}{number(snapshot.repositories.filter(repo => repo.fork).length)} forks included.</p></article>
      </div>
      <p className="accounts-help">Received reviews are submitted pull-request reviews from other accounts, including recent reviews on older pull requests. Pending and self-reviews are excluded. An incomplete count is shown as a lower bound or unavailable.</p>
      {snapshot.reviews && <p className="accounts-help">{number(snapshot.reviews.uniqueHumanReviewers)} distinct human reviewers across {number(snapshot.reviews.reviewedPullRequests)} reviewed pull requests.</p>}
      <div className="evidence-summaries"><article><h3>Languages</h3><p className="accounts-help">Language bytes in non-fork public repositories.</p>
        {snapshot.languages.length ? <ul className="evidence-language-list">{(expanded ? snapshot.languages : snapshot.languages.slice(0, 8)).map(language => <li key={language.name}><span>{language.name}</span><strong>{(language.share * 100).toFixed(1)}%</strong></li>)}</ul> : <p className="accounts-muted">{snapshot.coverage.languages === 'complete' ? 'No language bytes found in original public repositories.' : 'Language information is incomplete.'}</p>}
        {snapshot.languages.length > 8 && <button className="text-button" onClick={() => setExpanded(value => !value)}>{expanded ? 'Show fewer languages' : `Show all ${snapshot.languages.length} languages`}</button>}</article>
        <article><h3>Repository topics</h3><p className="accounts-help">Topics from non-fork public repositories.</p>
          {snapshot.topics.length ? <div className="evidence-topics">{snapshot.topics.slice(0, expanded ? undefined : 40).map(topic => <span key={topic}>{topic}</span>)}</div> : <p className="accounts-muted">{snapshot.coverage.repositories === 'complete' ? 'No topics found.' : 'Topic information is incomplete.'}</p>}
          {snapshot.topics.length > 40 && <button className="text-button" onClick={() => setExpanded(value => !value)}>{expanded ? 'Show fewer topics' : `Show all ${snapshot.topics.length} topics`}</button>}</article></div>
      <div className="evidence-repo-heading"><h3>Public repositories</h3><input className="text-input" type="search" aria-label="Filter collected repositories" placeholder="Filter by name, topic or language" value={search} onChange={event => { setSearch(event.target.value); setPage(1); }} /></div>
      {repos.length ? <div className="evidence-repository-list">{repos.slice((currentPage - 1) * 12, currentPage * 12).map(repo => <article key={repo.id}>
        <h4><a href={repo.url} target="_blank" rel="noopener noreferrer">{repo.fullName}<Icon name="external" size={13} /></a></h4>
        <div className="evidence-repo-flags">{repo.fork && <span>Fork</span>}{repo.archived && <span>Archived</span>}</div>
        {repo.description && <p>{repo.description}</p>}
        <p className="accounts-help">{repo.languages.length ? repo.languages.map(language => language.name).join(' · ') : 'No language metadata available'}</p>
        {repo.topics.length > 0 && <p className="accounts-help">{repo.topics.join(' · ')}</p>}
      </article>)}</div> : <p className="accounts-muted">{query ? 'No collected repositories match your filter.' : snapshot.coverage.repositories === 'complete' ? 'No public repositories found.' : 'No repository records could be collected yet.'}</p>}
      {pages > 1 && <nav className="evidence-pagination" aria-label="Collected repository pages"><button className="button button--ghost" disabled={currentPage <= 1} onClick={() => setPage(value => value - 1)}>Previous</button>
        <span>Page {currentPage} of {pages}</span><button className="button button--ghost" disabled={currentPage >= pages} onClick={() => setPage(value => value + 1)}>Next</button></nav>}
    </> : view?.connected && view.status !== 'refreshing' && <p className="accounts-muted">No saved evidence yet. A successful collection will appear here.</p>}
    {view && clock < view.nextRefreshAt && view.status !== 'refreshing' && <p className="accounts-help">Next refresh available {time(view.nextRefreshAt)}.</p>}
  </section>;
}
