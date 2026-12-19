import { ThemeToggle } from '../../ThemeToggle';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { fetchCollaborator, searchCollaborators } from '../../lib/accountApi';
import { useAccountSession } from '../../lib/useAccountSession';
import { accountLink, discoveryReturn, rememberDiscovery } from '../../lib/accountNavigation';
import type { CollaboratorProfile, DiscoveryResult } from '../../lib/discoveryTypes';
import { PairMark } from '../Icon';
import { CompatibilityResultView } from './Compatibility';
import './accounts.css';
import './community.css';

export function isCommunityPath(path: string) { return path === '/discover' || /^\/u\/[a-z0-9][a-z0-9_-]{2,31}$/i.test(path); }
const date = (value: string | number) => new Date(value).toLocaleString(undefined, { timeZone: 'UTC', timeZoneName: 'short' });
const metric = (value: number | null | undefined, coverage: string) => value === null || value === undefined || coverage === 'unavailable' ? 'Unavailable'
  : coverage === 'complete' ? value.toLocaleString() : value > 0 ? `${value.toLocaleString()}+` : 'Incomplete';

function useQuery() {
  const [search, setSearch] = useState(window.location.search); const [revision, setRevision] = useState(0);
  useEffect(() => { const pop = () => setSearch(window.location.search); window.addEventListener('popstate', pop); return () => window.removeEventListener('popstate', pop); }, []);
  const query = useMemo(() => new URLSearchParams(search), [search]);
  const navigate = useCallback((next: URLSearchParams) => {
    const suffix = next.size ? `?${next}` : '';
    if (suffix !== window.location.search) window.history.pushState(null, '', `${window.location.pathname}${suffix}`);
    setSearch(suffix); setRevision(value => value + 1);
  }, []);
  return { query, navigate, revision };
}
function Pagination({ page, pages, onPage, label }: { page: number; pages: number; onPage: (page: number) => void; label: string }) {
  if (pages <= 1 && page === 1) return null;
  return <nav className="evidence-pagination" aria-label={label}><button className="button button--ghost" disabled={page <= 1} onClick={() => onPage(page - 1)}>Previous</button>
    <span>Page {page} of {pages}</span><button className="button button--ghost" disabled={page >= pages} onClick={() => onPage(page + 1)}>Next</button>
    {page > pages && <button className="text-button" onClick={() => onPage(1)}>First page</button>}</nav>;
}

export function CommunityApp() {
  const { account, loading, error, reload } = useAccountSession();
  const next = `${window.location.pathname}${window.location.search}`;
  return <div className="accounts-page"><header className="accounts-header community-header">
    <a className="accounts-brand" href="/" aria-label="CodePair home"><PairMark size={28} /><span>CodePair</span></a><ThemeToggle />
    <nav aria-label="Community"><a href="/discover">Find collaborators</a><a href="/account">My account</a><a href="/join">Join a room</a></nav>
  </header><main className="community-main">
    {loading ? <p className="accounts-muted" role="status">Checking your account…</p> : error ? <section className="accounts-card"><h1>Community unavailable</h1><p role="alert">{error}</p><button className="button button--primary" onClick={reload}>Try again</button></section>
      : !account ? <section className="accounts-card" data-testid="community-signin"><h1>Sign in to find collaborators</h1><p className="accounts-muted">Browse verified CodePair profiles and compare your public GitHub work.</p><div className="account-actions"><a className="button button--primary" href={accountLink('/login', next)}>Sign in</a><a className="button button--ghost" href={accountLink('/signup', next)}>Create account</a></div></section>
        : account.verification !== 'verified' ? <section className="accounts-card" data-testid="community-verification"><h1>Verify your GitHub profile</h1><p className="accounts-muted">Verify ownership on your account page to browse collaborators. Your pending profile stays private.</p><a className="button button--primary" href={accountLink('/account', next)}>Open my account</a></section>
          : window.location.pathname === '/discover' ? <Discovery key={account.username} /> : <Profile key={`${account.username}:${window.location.pathname}`} />}
  </main><footer className="accounts-footer">Profiles belong to this CodePair host. A compatibility score does not grant access to shared rooms.</footer></div>;
}

function Discovery() {
  const { query, navigate, revision } = useQuery(); const [q, setQ] = useState(query.get('q') ?? ''); const [language, setLanguage] = useState(query.get('language') ?? '');
  const [topic, setTopic] = useState(query.get('topic') ?? ''); const [sort, setSort] = useState(query.get('sort') ?? 'compatibility');
  const [data, setData] = useState<DiscoveryResult | null>(null); const [error, setError] = useState('');
  useEffect(() => { rememberDiscovery(`/discover${query.size ? `?${query}` : ''}`); }, [query]);
  useEffect(() => { setQ(query.get('q') ?? ''); setLanguage(query.get('language') ?? ''); setTopic(query.get('topic') ?? ''); setSort(query.get('sort') ?? 'compatibility'); }, [query]);
  useEffect(() => {
    const controller = new AbortController(); setData(null); setError('');
    void searchCollaborators(query, controller.signal).then(value => { if (!controller.signal.aborted) setData(value); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not load collaborators.'); });
    return () => controller.abort();
  }, [query, revision]);
  const search = (event: FormEvent) => {
    event.preventDefault(); const next = new URLSearchParams();
    if (q.trim()) next.set('q', q.trim()); if (language.trim()) next.set('language', language.trim()); if (topic.trim()) next.set('topic', topic.trim());
    if (sort !== 'compatibility') next.set('sort', sort); navigate(next);
  };
  const page = (value: number) => { const next = new URLSearchParams(query); next.set('page', String(value)); navigate(next); };
  return <><p className="accounts-eyebrow">Build together</p><h1>Find collaborators</h1><p className="accounts-muted">Explore verified developers on this host. Compatibility compares their saved public GitHub work with yours.</p>
    <form className="discovery-form" onSubmit={search}><div className="discovery-search"><label className="field-label" htmlFor="discover-q">Search collaborators</label><input id="discover-q" className="text-input" value={q} onChange={event => setQ(event.target.value)} maxLength={80} placeholder="Username, language or topic" /></div>
      <div><label className="field-label" htmlFor="discover-language">Language</label><input id="discover-language" className="text-input" value={language} onChange={event => setLanguage(event.target.value)} maxLength={80} placeholder="e.g. TypeScript" /></div>
      <div><label className="field-label" htmlFor="discover-topic">Topic</label><input id="discover-topic" className="text-input" value={topic} onChange={event => setTopic(event.target.value)} maxLength={100} placeholder="e.g. web" /></div>
      <div><label className="field-label" htmlFor="discover-sort">Sort by</label><select id="discover-sort" className="text-input" value={sort} onChange={event => setSort(event.target.value)}><option value="compatibility">Compatibility: high to low</option><option value="username">Username: A–Z</option></select></div>
      <div className="discovery-form-actions"><button type="submit" className="button button--primary">Search</button><button type="button" className="button button--ghost" onClick={() => navigate(new URLSearchParams())}>Clear filters</button></div>
    </form>
    <p className="accounts-help">Language and topic filters use exact matches and ignore letter case. Search matches part of a username, language or topic.</p>
    {error ? <p className="accounts-error" role="alert">{error} <button className="text-button" onClick={() => navigate(query)}>Try again</button></p> : !data ? <p role="status" className="accounts-muted">Finding collaborators…</p> : <>
      {!data.viewerEvidenceReady && <p className="community-notice">Collect complete GitHub evidence on <a href="/account">your account page</a> to see compatibility scores.</p>}
      <p role="status" className="discovery-count">{data.total} {data.total === 1 ? 'collaborator' : 'collaborators'} found</p>
      {data.items.length ? <div className="discovery-grid">{data.items.map(card => <article className="collaborator-card" key={card.profile.username} data-testid="collaborator-card">
        <div className="collaborator-card-heading"><div><h2><a href={`/u/${encodeURIComponent(card.profile.username)}`}>@{card.profile.username}</a></h2><a className="collaborator-github" href={card.profile.githubUrl} target="_blank" rel="noopener noreferrer">github.com/{card.profile.githubUsername}</a></div>
          <div className="collaborator-score"><strong>{card.score === null ? '—' : `${card.score}%`}</strong><span>{card.status === 'provisional' ? 'Provisional' : card.score === null ? 'More evidence needed' : 'Compatibility'}</span></div></div>
        <p className="collaborator-verified">GitHub ownership verified</p>
        <p className="accounts-help">{card.languages.length ? card.languages.join(' · ') : 'No language summary yet'}</p>
        {card.topics.length > 0 && <div className="evidence-topics">{card.topics.map(topic => <span key={topic}>{topic}</span>)}</div>}
        {(card.sharedLanguages.length > 0 || card.sharedTopics.length > 0) && <p className="accounts-help">Shared with you: {[...card.sharedLanguages, ...card.sharedTopics].join(' · ')}</p>}
        <p className="accounts-help">{card.publicRepositories === null ? 'Repositories incomplete' : `${card.publicRepositories} public repositories`} · {card.commits === null ? 'Commit data unavailable' : `${card.commits} commits`} · {card.humanReviews === null ? 'Review data unavailable' : `${card.humanReviews} human reviews received`}</p>
        <p className="accounts-help">{card.fetchedAt === null ? 'No usable public snapshot yet.' : `${card.stale ? 'Stale' : card.complete ? 'Complete' : 'Incomplete'} snapshot · ${date(card.fetchedAt)}`}</p>
        <a className="button button--ghost collaborator-open" href={`/u/${encodeURIComponent(card.profile.username)}`}>View profile &amp; compatibility</a>
      </article>)}</div> : <div className="community-empty"><h2>No collaborators found</h2><p>Try another username, language or topic, or clear your filters. Only other verified accounts on this host appear here.</p></div>}
      <Pagination page={data.page} pages={data.pages} onPage={page} label="Collaborator pages" />
    </>}
  </>;
}

function Profile() {
  const username = window.location.pathname.slice(3); const { query, navigate, revision } = useQuery();
  const [data, setData] = useState<CollaboratorProfile | null>(null); const [error, setError] = useState(''); const [q, setQ] = useState(query.get('q') ?? '');
  useEffect(() => setQ(query.get('q') ?? ''), [query]);
  useEffect(() => {
    const controller = new AbortController(); setData(null); setError('');
    void fetchCollaborator(username, query, controller.signal).then(value => { if (!controller.signal.aborted) setData(value); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not load this profile.'); });
    return () => controller.abort();
  }, [username, query, revision]);
  if (error) return <section className="accounts-card"><h1>Profile unavailable</h1><p role="alert">{error}</p><div className="account-actions"><a className="button button--primary" href="/discover">Find collaborators</a><button className="button button--ghost" onClick={() => navigate(query)}>Try again</button></div></section>;
  if (!data) return <p role="status" className="accounts-muted">Loading public profile…</p>;
  const evidence = data.evidence;
  const search = (event: FormEvent) => { event.preventDefault(); const next = new URLSearchParams(); if (q.trim()) next.set('q', q.trim()); navigate(next); };
  const page = (value: number) => { const next = new URLSearchParams(query); next.set('page', String(value)); navigate(next); };
  return <><a className="community-back" href={discoveryReturn()}>← Back to collaborators</a>
    <section className="profile-heading" data-testid="public-profile"><div><p className="accounts-eyebrow">Verified GitHub profile</p><h1>@{data.profile.username}</h1><a href={data.profile.githubUrl} target="_blank" rel="noopener noreferrer">github.com/{data.profile.githubUsername}</a><p className="collaborator-verified">GitHub ownership verified</p></div>
      <button className="button button--ghost" onClick={() => navigate(query)}>Reload saved profile</button></section>
    {data.self ? <p className="community-notice">This is your public profile. <a href="/discover">Find another collaborator</a> to see compatibility, or <a href="/account">open your account</a> to refresh your evidence.</p>
      : data.compatibility && <section className="compatibility-panel profile-compatibility"><h2>Compatibility with you</h2><CompatibilityResultView result={data.compatibility} /></section>}
    {!evidence ? <p className="community-notice">No public GitHub evidence has been collected for this profile yet.</p> : <section className="github-evidence public-evidence">
      <h2>Public GitHub work</h2><p className="accounts-help">{date(evidence.from)} – {date(evidence.to)} · Collected {date(evidence.fetchedAt)}</p>
      <p className={evidence.complete && !evidence.stale && !evidence.previousSnapshot ? 'evidence-complete' : 'evidence-incomplete'}>{evidence.stale ? 'Stale snapshot' : evidence.complete ? 'Complete snapshot' : 'Incomplete snapshot'}{evidence.previousSnapshot ? ' · Previously saved evidence' : ''}</p>
      <div className="evidence-metrics"><article><span>Public commit contributions</span><strong>{metric(evidence.commits, evidence.coverage.commits)}</strong><p>GitHub-attributed commits in the six-month window.</p></article>
        <article><span>Reviews received</span><strong>{metric(evidence.reviews?.total, evidence.coverage.reviews)}</strong><p>{evidence.reviews ? `${evidence.reviews.human} human · ${evidence.reviews.automated} automated · ${evidence.reviews.unknownAuthor} unknown author` : 'Review information is unavailable.'}</p></article>
        <article><span>Public repositories collected</span><strong>{metric(evidence.publicRepositories, evidence.coverage.repositories)}</strong><p>Includes forks and archived repositories.</p></article></div>
      <div className="evidence-summaries"><article><h3>Languages</h3><p className="accounts-help">Language bytes from non-fork public repositories.</p><ul className="evidence-language-list">{evidence.languages.map(language => <li key={language.name}><span>{language.name}</span><strong>{(language.share * 100).toFixed(1)}%</strong></li>)}</ul>{!evidence.languages.length && <p className="accounts-muted">No language metadata collected.</p>}</article>
        <article><h3>Repository topics</h3><div className="evidence-topics">{evidence.topics.map(topic => <span key={topic}>{topic}</span>)}</div>{!evidence.topics.length && <p className="accounts-muted">No topic metadata collected.</p>}</article></div>
      <form className="profile-repo-search" onSubmit={search}><div><label className="field-label" htmlFor="profile-repo-q">Filter public repositories</label><input id="profile-repo-q" className="text-input" value={q} onChange={event => setQ(event.target.value)} maxLength={80} placeholder="Name, language or topic" /></div><button className="button button--ghost" type="submit">Filter repositories</button><button className="text-button" type="button" onClick={() => navigate(new URLSearchParams())}>Clear</button></form>
      <p className="accounts-help">{data.repositories.total} collected repositories match</p><div className="evidence-repository-list">{data.repositories.items.map(repo => <article key={repo.id}><h4><a href={repo.url} target="_blank" rel="noopener noreferrer">{repo.fullName}</a></h4><div className="evidence-repo-flags">{repo.fork && <span>Fork</span>}{repo.archived && <span>Archived</span>}</div><p>{repo.description}</p><p className="accounts-help">{repo.languages.map(language => language.name).join(' · ')}</p><p className="accounts-help">{repo.topics.join(' · ')}</p></article>)}</div>
      {data.repositories.items.length === 0 && <p className="accounts-muted">No collected repositories match this filter.</p>}
      <Pagination page={data.repositories.page} pages={data.repositories.pages} onPage={page} label="Public repository pages" />
    </section>}
  </>;
}
