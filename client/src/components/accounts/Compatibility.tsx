import { RequestButton } from './Collaborations';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { compareCompatibility } from '../../lib/accountApi';
import type { CompatibilityResult } from '../../lib/compatibilityTypes';

const number = (value: number | null) => value === null ? 'Unavailable' : value.toLocaleString();
const date = (value: string | number) => new Date(value).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });

export function Compatibility() {
  const [username, setUsername] = useState('');
  const [result, setResult] = useState<CompatibilityResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const compare = async (event: FormEvent) => {
    event.preventDefault(); controller.current?.abort();
    const request = new AbortController(); controller.current = request;
    setBusy(true); setError(''); setResult(null);
    try {
      const value = await compareCompatibility(username.trim(), request.signal);
      if (!request.signal.aborted) setResult(value);
    } catch (cause) {
      if (!request.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not compare these profiles.');
    } finally { if (!request.signal.aborted) setBusy(false); }
  };
  return <section className="compatibility-panel" aria-labelledby="compatibility-title" data-testid="compatibility-panel">
    <p className="accounts-eyebrow">Find your fit</p><h2 id="compatibility-title">Compare with a collaborator</h2>
    <p className="accounts-muted">Get one compatibility estimate for you and another verified CodePair user, based on public GitHub evidence saved on this host.</p>
    <form className="compatibility-form" onSubmit={event => void compare(event)}>
      <div><label className="field-label" htmlFor="compatibility-username">Other user’s CodePair username</label>
        <input id="compatibility-username" className="text-input" value={username} onChange={event => { setUsername(event.target.value); setResult(null); setError(''); }}
          placeholder="e.g. anuj" minLength={3} maxLength={32} pattern="[A-Za-z0-9][A-Za-z0-9_-]{2,31}" autoComplete="off" autoCapitalize="none" spellCheck={false}
          aria-describedby="compatibility-help" required disabled={busy} />
        <p id="compatibility-help" className="accounts-help">Use their CodePair username on this host. Both accounts must have verified GitHub ownership.</p></div>
      <button type="submit" className="button button--primary" disabled={busy} data-testid="compare-compatibility">{busy ? 'Comparing…' : 'Compare compatibility'}</button>
    </form>
    {error && <p className="accounts-error" role="alert">{error}</p>}
    {busy && <p role="status" className="accounts-muted">Comparing saved public evidence…</p>}
    {result && <CompatibilityResultView result={result} />}
  </section>;
}

// Older comparisons with no public activity store a null estimate but record the earned points.
export function overallPoints(result: CompatibilityResult): number | null {
  if (result.score !== null || result.status !== 'insufficient_evidence') return result.score;
  return Math.round(result.factors.reduce((sum, factor) => sum + (factor.points ?? 0), 0));
}

export function CompatibilityResultView({ result, shared = false, action }: { result: CompatibilityResult; shared?: boolean; action?: React.ReactNode }) {
  const requestAction = action ?? (!shared && <RequestButton key={result.other.username} username={result.other.username} login={result.other.githubUsername} />);
  if (result.status === 'insufficient_evidence' && result.score === null) {
    const sides = ['you', 'other'] as const;
    const empty = sides.filter(side => {
      const data = result.evidence[side];
      return data && data.publicRepositories === 0 && data.commits === 0 && data.humanReviews === 0;
    });
    return <section className="compatibility-result" data-testid="compatibility-result" aria-live="polite">
      <p className="accounts-eyebrow">GitHub authentication successful</p>
      <div className="compatibility-result-heading">
        <div><h3>@{result.you.username} &amp; @{result.other.username}</h3>
          <p className="accounts-help">Overall compatibility · Limited public data</p>
        </div>
        <strong className="compatibility-score" data-testid="compatibility-score">{overallPoints(result)}<span> / 100</span></strong>
      </div>
      {requestAction}
      <p className="compatibility-notice">
        {empty.length
          ? `GitHub reported no public repositories, commits or reviews for ${empty.map(side => '@' + result[side].githubUsername).join(' and ')} in this comparison.`
          : 'One or both accounts have no public language or topic data, qualifying commits or human reviews to compare.'}
        {' '}The score counts points earned from public activity. With so little data, it cannot reliably predict how well you’ll work together.
      </p>
      <div className="compatibility-evidence">{sides.map(side => {
        const data = result.evidence[side];
        const profile = result[side];
        return <article key={side}>
          <a href={profile.githubUrl} target="_blank" rel="noopener noreferrer">@{profile.githubUsername}</a>
          {data && <>
            <p>Public repositories owned · {number(data.publicRepositories)}</p>
            <p>{date(data.from)} – {date(data.to)} (UTC)</p>
            <p>Public commit contributions · {number(data.commits)}<br />Human reviews received · {number(data.humanReviews)}</p>
          </>}
        </article>;
      })}</div>
      <details className="compatibility-details"><summary>What counts toward the score?</summary>
        <p>Technology overlap accounts for 70%, commit activity for 20% and human reviews received for 10%. Private work stays private. The technology check uses public repositories each account owns, excluding copies forked from other repositories.</p>
        <p>CodePair saved this comparison on {date(result.computedAt)}. A profile can be genuine even if all of its work is private.</p>
      </details>
      <p className="accounts-muted">{shared
        ? 'If your teammate has new public work or used a different GitHub account, send a new link. They can choose the account they want to compare.'
        : 'After new public activity is available, refresh both profiles and compare again.'}</p>
    </section>;
  }
  return <div className="compatibility-result" data-testid="compatibility-result" aria-live="polite">
      <div className="compatibility-result-heading"><div><h3>@{result.you.username} &amp; @{result.other.username}</h3>
        <p className="accounts-help">{result.status === 'provisional' ? 'Provisional compatibility' : result.score === null ? 'More evidence needed' : 'Compatibility estimate'}</p></div>
        <strong className="compatibility-score" data-testid="compatibility-score">{result.score === null ? 'Not available' : <>{result.score}<span> / 100</span></>}</strong></div>
      {requestAction}
      {result.score === null && <p className="compatibility-notice">GitHub data collection was incomplete. {shared ? 'Send a new invitation to retry.' : 'Refresh both profiles and compare again.'}</p>}
      {result.warnings.length > 0 && <ul className="compatibility-notice" data-testid="compatibility-warnings">{result.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>}
      <div className="compatibility-factors">{result.factors.map(factor => <article key={factor.key} data-testid={`compatibility-${factor.key}`}>
        <div><h4>{factor.label}</h4><span>{factor.weight}% weight</span></div>
        <strong>{factor.points === null ? 'Unavailable' : `${factor.points} / ${factor.weight} points`}</strong>
        {factor.points !== null && <progress max={factor.weight} value={factor.points} aria-label={`${factor.label} contribution`} />}
        <p>{factor.similarity === null ? '' : `${factor.similarity}% similarity. `}{factor.explanation}</p>
      </article>)}</div>
      <div className="compatibility-shared"><div><h4>Shared languages</h4><p>{result.technology.languageSimilarity === null ? 'Language evidence is incomplete.'
        : result.technology.sharedLanguages.length ? result.technology.sharedLanguages.slice(0, 20).join(' · ') : 'No shared language bytes found.'}</p></div>
        <div><h4>Shared topics</h4><p>{result.technology.topicSimilarity === null ? 'Topic evidence is incomplete.'
          : result.technology.sharedTopics.length ? result.technology.sharedTopics.slice(0, 20).join(' · ') : 'No shared repository topics found.'}</p></div></div>
      <details className="compatibility-details"><summary>Evidence and scoring method</summary>
        <p>Technology overlap contributes 70%, commit activity 20%, and human reviews received 10%. Language overlap compares the share of language bytes in non-fork repositories; topics compare shared topics with all distinct topics across the pair.</p>
        <p>Activity similarity divides the smaller count by the larger count. When both counts are zero, that factor earns zero points. Automated and unknown-author reviews contribute no review points. Counts describe participation; reviews are not star ratings.</p>
        <div className="compatibility-evidence">{(['you', 'other'] as const).map(side => {
          const evidence = result.evidence[side]; const profile = result[side];
          return <article key={side}><h4>@{profile.username}</h4><a href={profile.githubUrl} target="_blank" rel="noopener noreferrer">github.com/{profile.githubUsername}</a>
            {evidence ? <><p>{date(evidence.from)} – {date(evidence.to)} (UTC)</p><p>Collected {date(evidence.fetchedAt)}</p>
              <p>{number(evidence.publicRepositories)} public repositories · {number(evidence.commits)} commits · {number(evidence.humanReviews)} human reviews received</p></>
              : <p>No usable public snapshot yet.</p>}</article>;
        })}</div>
        <p>Scoring version {result.version}. Calculated {new Date(result.computedAt).toLocaleString()}. Compare again after either profile refreshes. This estimate compares technology and participation patterns.</p>
      </details>
    </div>;
}
