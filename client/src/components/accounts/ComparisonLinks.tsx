import { RequestButton } from './Collaborations';
import { useCallback, useEffect, useRef, useState } from 'react';
import { generateComparison, listComparisons, removeComparison, type ComparisonList, type SharedComparison } from '../../lib/accountApi';
import { copyText } from '../../lib/clipboard';
import { CompatibilityResultView, overallPoints } from './Compatibility';
import { Icon } from '../Icon';
import './comparisonLinks.css';

const labels = { pending: 'Waiting for your collaborator', waiting: 'Waiting for GitHub approval',
  collecting: 'Approved · Comparing public activity…', failed: 'Comparison stopped' };

export function ComparisonLinks({ verified }: { verified: boolean }) {
  const [items, setItems] = useState<ComparisonList>({ active: [], results: [] });
  const [link, setLink] = useState<SharedComparison | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [selected, setSelected] = useState('');
  const request = useRef<AbortController>();
  const latest = useRef<string>();
  const refresh = useCallback(async () => {
    if (!verified) return;
    request.current?.abort();
    const controller = request.current = new AbortController();
    try {
      const value = await listComparisons(controller.signal);
      if (controller.signal.aborted) return;
      const first = value.results[0]?.id;
      if (first && latest.current !== first) setSelected(first);
      latest.current = first;
      setItems(value);
      setLink(prev => prev && value.active.some(i => i.id === prev.id && i.status === 'pending') ? prev : null);
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not refresh comparisons.');
    }
  }, [verified]);
  const polling = items.active.some(item => item.status !== 'failed') || Boolean(link);
  useEffect(() => {
    void refresh();
    const timer = verified ? window.setInterval(() => { if (!document.hidden) void refresh(); }, polling ? 2500 : 15000) : undefined;
    window.addEventListener('focus', refresh);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', refresh); request.current?.abort(); };
  }, [refresh, polling, verified]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true); setError(''); setCopied(false);
    try { await action(); await refresh(); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not update comparisons.'); }
    finally { setBusy(false); }
  };
  const create = () => run(async () => {
    const created = await generateComparison();
    request.current?.abort();
    setLink(created); setSelected('');
  });
  const remove = (id: string) => run(async () => { await removeComparison(id); });
  const chosen = items.results.find(i => i.id === selected) ?? items.results[0];
  const share = async () => {
    if (!link) return;
    try { await navigator.share({ title: 'CodePair', text: 'Compare our public GitHub profiles on CodePair', url: link.url }); }
    catch (e) { if (!(e instanceof DOMException && e.name === 'AbortError')) setError('Use Copy link to share manually.'); }
  };
  return <section className="compatibility-panel comparison-links" aria-labelledby="comparison-heading">
    <p className="accounts-eyebrow">Collaboration</p>
    <h2 id="comparison-heading">Check compatibility</h2>
    <p className="accounts-muted">Send a private link to one person. Once they approve on GitHub, you both see the score automatically. Your breakdown appears below.</p>
    <div className="comparison-weights"><span>Technology <b>70%</b></span><span>Commits <b>20%</b></span><span>Human reviews <b>10%</b></span></div>
    {!verified ? <p className="accounts-help">Verify your GitHub profile above to generate a link.</p> : <>
      <button type="button" className="button button--primary accounts-submit" onClick={() => void create()} disabled={busy} data-testid="generate-comparison">
        <Icon name="share" size={16} />{busy ? 'Working…' : 'Generate link'}
      </button>
      {error && <p className="accounts-error" role="alert">{error}</p>}
      {link && <div className="comparison-share">
        <label className="field-label" htmlFor="comparison-link">Single-use link</label>
        <input id="comparison-link" readOnly className="text-input" value={link.url} onFocus={e => e.currentTarget.select()} />
        <div className="account-actions">
          <button className="button button--ghost" onClick={() => void copyText(link.url).then(ok => { setCopied(ok); if (!ok) setError('Select and copy the link above.'); })}>{copied ? 'Copied' : 'Copy link'}</button>
          <a className="button button--ghost" target="_blank" rel="noopener noreferrer" href={'https://wa.me/?text=' + encodeURIComponent('Compare our GitHub profiles on CodePair: ' + link.url)}>WhatsApp</a>
          {typeof navigator.share === 'function' && <button className="button button--ghost" onClick={() => void share()}>Share…</button>}
        </div>
        <p className="accounts-help">Only share with the intended person. Copy now, before leaving this page. Keep CodePair running until approval. Expires {new Date(link.expiresAt).toLocaleString()} or when the server stops.</p>
      </div>}
      {items.active.map(item => <div className="comparison-row" key={item.id}>
        <span role="status">{item.message || labels[item.status]}<small>Link {item.id.slice(0, 6)} · {new Date(item.expiresAt - 86400000).toLocaleString()}</small></span>
        <button className="text-button" disabled={busy} onClick={() => void remove(item.id)}>{item.status === 'failed' ? 'Dismiss' : 'Cancel'}</button>
      </div>)}
      <div className="comparison-row"><strong>Results</strong><button className="text-button" onClick={() => {setError(''); void refresh();}}>Refresh</button></div>
      {!chosen && <p className="accounts-help">No approved comparisons yet.</p>}
      {chosen && <>
        {items.results.length > 1 && <select className="text-input" aria-label="Choose comparison" value={chosen.id} onChange={e => setSelected(e.target.value)}>
          {items.results.map(i => <option key={i.id} value={i.id}>@{i.result.other.githubUsername} · {overallPoints(i.result) === null ? 'Incomplete data' : `${overallPoints(i.result)}/100${i.result.status === 'insufficient_evidence' ? ' (limited data)' : ''}`} · {new Date(i.created).toLocaleString()}</option>)}
        </select>}
        <CompatibilityResultView result={chosen.result} shared action={
          <RequestButton key={chosen.id} comparisonId={chosen.id} login={chosen.result.other.githubUsername}
            confirmProfile={chosen.requiresConfirmation ?? !chosen.canRequest} />
        } />
        {chosen.result.score === null && !link && verified && <button type="button" className="button button--ghost" disabled={busy}
          onClick={() => void create().then(() => document.getElementById('comparison-heading')?.scrollIntoView({block: 'start'}))}>
          Generate a fresh comparison link
        </button>}
        <p className="accounts-help">Results are available for 30 days.</p>
        <button className="text-button" disabled={busy} onClick={() => { if (window.confirm('Remove this comparison result?')) void remove(chosen.id); }}>Remove result</button>
      </>}
    </>}
  </section>;
}
