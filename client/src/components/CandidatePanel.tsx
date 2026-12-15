import { useEffect, useState } from 'react';
import type { ApiClient, EvidenceFile, FileActivityKind, InterviewEvidence } from '../lib/api';
import { Icon } from './Icon';

const POLL_MS = 2000;
const MAX_EVENTS = 40;

const KIND_LABEL: Record<FileActivityKind, string> = {
  opened: 'open',
  edited: 'editing',
  copied: 'copied',
  pasted: 'pasted',
};

const EVENT_LABEL: Record<string, string> = {
  visibility: 'Tab hidden or shown',
  blur: 'Window lost focus',
  focus: 'Window regained focus',
  'fullscreen-enter': 'Went fullscreen',
  'fullscreen-exit': 'Left fullscreen',
  paste: 'Pasted text',
  copy: 'Copied text',
  'file-open': 'Opened file',
  'screen-share-surface': 'Shared screen',
};

/**
 * The interviewer's side panel for an interview room: which file the candidate
 * has open or touched, with read and write counts, and the integrity events
 * since the last poll. Paths and sizes only — file content never reaches it.
 */
export function CandidatePanel({ api }: { api: ApiClient }) {
  const [evidence, setEvidence] = useState<InterviewEvidence | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    let since = 0;
    let loaded = false;
    const load = async () => {
      try {
        const next = await api.interviewEvidence(since);
        if (cancelled) return;
        for (const event of next.events) since = Math.max(since, event.at ?? 0);
        if (next.current) since = Math.max(since, next.current.lastAt);
        setEvidence((previous) =>
          previous === undefined || previous === null || !loaded
            ? next
            : {
                ...next,
                events: [...previous.events, ...next.events].slice(-MAX_EVENTS),
              },
        );
        loaded = true;
        setError('');
      } catch (caught) {
        if (cancelled) return;
        setError(caught instanceof Error ? caught.message : 'Could not read the candidate activity.');
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [api]);

  const now = Date.now();
  const files: EvidenceFile[] = evidence?.files ?? [];
  const events = [...(evidence?.events ?? [])].sort((left, right) => (right.at ?? 0) - (left.at ?? 0));

  return (
    <aside className="activity" aria-labelledby="activity-title">
      <div className="activity__head">
        <h2 id="activity-title">Candidate activity</h2>
        <span className="activity__live">
          <span className="activity__dot" aria-hidden="true" />
          live
        </span>
      </div>

      {error ? (
        <p className="activity__error" role="alert">
          <Icon name="alert" size={14} />
          {error}
        </p>
      ) : null}

      {!evidence ? (
        <p className="activity__note">Reading the candidate’s activity…</p>
      ) : (
        <>
          <div className="activity__now">
            <p className="activity__eyebrow">Now</p>
            {evidence.current ? (
              <>
                <code className="activity__path" title={evidence.current.path}>
                  {evidence.current.path}
                </code>
                <p className="activity__meta">
                  {KIND_LABEL[evidence.current.kind]} · {relative(evidence.current.lastAt, now)}
                </p>
              </>
            ) : (
              <p className="activity__note">No file touched yet.</p>
            )}
          </div>

          <p className="activity__eyebrow">Files accessed</p>
          {files.length === 0 ? (
            <p className="activity__note">Files the candidate opens or edits are listed here.</p>
          ) : (
            <ul className="activity__files">
              {files.map((file) => (
                <li key={file.path} className="activity__file">
                  <code className="activity__path" title={file.path}>
                    {file.path}
                  </code>
                  <span className="activity__counts">
                    {file.writes > 0 ? `${file.writes} write${file.writes === 1 ? '' : 's'}` : ''}
                    {file.writes > 0 && file.reads > 0 ? ' · ' : ''}
                    {file.reads > 0 ? `${file.reads} read${file.reads === 1 ? '' : 's'}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}

          <p className="activity__eyebrow">Log</p>
          {events.length === 0 ? (
            <p className="activity__note">
              Tab switches, focus, fullscreen, copy and paste events appear here.
            </p>
          ) : (
            <ol className="activity__log">
              {events.slice(0, MAX_EVENTS).map((event, index) => (
                <li key={`${event.at ?? 0}-${event.type}-${index}`} className="activity__event">
                  <span className="activity__event-label">{EVENT_LABEL[event.type] ?? event.type}</span>
                  {event.path ? (
                    <code className="activity__path" title={event.path}>
                      {event.path}
                    </code>
                  ) : null}
                  {event.size !== undefined ? (
                    <span className="activity__size">{event.size} chars</span>
                  ) : null}
                  {event.surface ? <span className="activity__size">{event.surface}</span> : null}
                  <span className="activity__when">{relative(event.at ?? 0, now)}</span>
                </li>
              ))}
            </ol>
          )}

          <p className="activity__note">
            Evidence for the interviewer, not a verdict. {evidence.consent.length} candidate
            {evidence.consent.length === 1 ? ' tab has' : ' tabs have'} accepted the notice.
            {evidence.truncated.events || evidence.truncated.updates ? ' Older events were dropped.' : ''}
          </p>
        </>
      )}
    </aside>
  );
}

function relative(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s ago`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ago`;
}
