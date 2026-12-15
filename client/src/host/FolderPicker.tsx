import { useCallback, useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { Icon } from '../components/Icon';
import { HostApi, type HostDirectoryListing } from './hostApi';

/**
 * A folder picker, not a breadcrumb list: shortcuts, a breadcrumb trail, a
 * typed path, a filter and keyboard navigation. Only directories are offered —
 * the Host console lists no file contents — and unreadable entries are shown
 * as unavailable instead of being silently hidden.
 */
export function FolderPicker({
  api,
  start,
  onSelect,
  onClose,
}: {
  api: HostApi;
  start: string;
  onSelect: (path: string) => void;
  onClose: () => void;
}) {
  const [listing, setListing] = useState<HostDirectoryListing | null>(null);
  const [current, setCurrent] = useState(start);
  const [draft, setDraft] = useState(start);
  const [filter, setFilter] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [active, setActive] = useState(0);

  const open = useCallback(
    async (target: string, hidden: boolean) => {
      setLoading(true);
      setError('');
      try {
        const next = await api.directories(target, hidden);
        setListing(next);
        setCurrent(next.path);
        setDraft(next.path);
        setFilter('');
        setActive(0);
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : 'Could not read that folder.');
      } finally {
        setLoading(false);
      }
    },
    [api],
  );

  useEffect(() => {
    void open(start, false);
  }, [open, start]);

  const up = listing?.parent ?? null;

  const goUp = useCallback(() => {
    if (up) void open(up, showHidden);
  }, [open, showHidden, up]);

  const crumbs = useMemo(() => {
    const path = listing?.path ?? current;
    const items = [{ name: '/', path: '/' }];
    let accumulated = '';
    for (const part of path.split('/').filter(Boolean)) {
      accumulated += `/${part}`;
      items.push({ name: part, path: accumulated });
    }
    return items;
  }, [current, listing]);

  const entries = useMemo(() => {
    const all = listing?.entries ?? [];
    const needle = filter.trim().toLowerCase();
    return needle ? all.filter((entry) => entry.name.toLowerCase().includes(needle)) : all;
  }, [filter, listing]);

  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive((index) => Math.min(index + 1, Math.max(entries.length - 1, 0)));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((index) => Math.max(index - 1, 0));
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const entry = entries[active];
      if (entry) void open(entry.path, showHidden);
      else onSelect(current);
      return;
    }
    if (event.key === 'Backspace' && filter.length === 0) {
      event.preventDefault();
      goUp();
    }
  };

  return (
    <div className="picker" role="dialog" aria-modal="true" aria-label="Choose a project folder">
      <div className="picker__panel">
        <header className="picker__head">
          <div>
            <p className="host__eyebrow">Project folder</p>
            <h2 className="picker__title">Choose the folder to share</h2>
          </div>
          <button type="button" className="button button--ghost button--small" onClick={onClose}>
            Cancel
          </button>
        </header>

        <div className="picker__body">
          <nav className="picker__side" aria-label="Folder shortcuts">
            <button type="button" className="picker__shortcut" onClick={() => void open('', showHidden)}>
              <Icon name="users" size={14} />
              Home folder
            </button>
            <button
              type="button"
              className="picker__shortcut"
              onClick={() => void open(start, showHidden)}
            >
              <Icon name="folder" size={14} />
              Project folder
            </button>
            <button type="button" className="picker__shortcut" onClick={() => void open('/', showHidden)}>
              <Icon name="folder-open" size={14} />
              Computer
            </button>
            <label className="picker__toggle">
              <input
                type="checkbox"
                checked={showHidden}
                onChange={(event) => {
                  setShowHidden(event.target.checked);
                  void open(current, event.target.checked);
                }}
              />
              <span>Show hidden</span>
            </label>
          </nav>

          <div className="picker__main">
            <div className="picker__toolbar">
              <button
                type="button"
                className="button button--ghost button--small"
                onClick={goUp}
                disabled={!up || loading}
                aria-label="Parent folder"
              >
                <Icon name="chevron-right" size={14} className="picker__up-icon" />
                Up
              </button>
              <ol className="picker__crumbs">
                {crumbs.map((crumb, index) => (
                  <li key={crumb.path}>
                    <button
                      type="button"
                      className="picker__crumb"
                      onClick={() => void open(crumb.path, showHidden)}
                      disabled={loading || index === crumbs.length - 1}
                    >
                      {crumb.name}
                    </button>
                  </li>
                ))}
              </ol>
            </div>

            <form
              className="picker__path"
              onSubmit={(event) => {
                event.preventDefault();
                void open(draft.trim() || current, showHidden);
              }}
            >
              <label className="picker__path-field">
                <span className="field-label">Path</span>
                <input
                  className="text-input text-input--mono"
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                  aria-label="Folder path"
                />
              </label>
              <button type="submit" className="button button--ghost button--small" disabled={loading}>
                Go
              </button>
            </form>

            <label className="picker__filter">
              <Icon name="search" size={14} />
              <input
                className="text-input"
                value={filter}
                onChange={(event) => {
                  setFilter(event.target.value);
                  setActive(0);
                }}
                placeholder="Filter folders"
                aria-label="Filter folders"
              />
            </label>

            {error ? (
              <p className="host__error" role="alert">
                <Icon name="alert" size={14} />
                {error}
              </p>
            ) : null}

            <div
              className="picker__list"
              tabIndex={0}
              role="listbox"
              aria-label="Folders"
              onKeyDown={onListKeyDown}
            >
              {loading && !listing ? <p className="host__empty-text">Reading the folder…</p> : null}
              {!loading && entries.length === 0 ? (
                <p className="host__empty-text">
                  {filter ? 'No folder matches that filter.' : 'This folder has no subfolders.'}
                </p>
              ) : null}
              <ul className="picker__entries">
                {entries.map((entry, index) => (
                  <li key={entry.path}>
                    <button
                      type="button"
                      className={`picker__entry${index === active ? ' is-active' : ''}`}
                      onClick={() => void open(entry.path, showHidden)}
                      onDoubleClick={() => onSelect(entry.path)}
                      onMouseEnter={() => setActive(index)}
                      disabled={!entry.readable}
                      title={entry.readable ? entry.path : `${entry.path} is not readable`}
                    >
                      <Icon name="folder" size={15} />
                      <span className="picker__entry-name">{entry.name}</span>
                      {entry.isSymlink ? <span className="picker__entry-tag">symlink</span> : null}
                      {!entry.readable ? <span className="picker__entry-tag">no access</span> : null}
                    </button>
                  </li>
                ))}
              </ul>
            </div>

            {listing?.truncated ? (
              <p className="host__empty-text">Only the first entries in this folder are listed.</p>
            ) : null}
          </div>
        </div>

        <footer className="picker__foot">
          <code className="picker__chosen" title={current}>
            {current}
          </code>
          <div className="picker__foot-actions">
            <button type="button" className="button button--ghost" onClick={onClose}>
              Cancel
            </button>
            <button type="button" className="button button--primary" onClick={() => onSelect(current)}>
              Use this folder
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
