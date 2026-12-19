import { ThemeToggle } from '../ThemeToggle';
import { useEffect, useRef, useState } from 'react';
import { Icon, PairMark } from './Icon';

/** How long every admitted guest sees this card before the workspace mounts. */
export const ENTRY_BUFFER_MS = 4000;

/**
 * The short "you'll appear as" card every guest passes after admission — a
 * direct open and a manual admit both land here — so the display name the other
 * side sees is confirmed before the editor appears. The Host's own tab skips it,
 * and the waiting screen keeps its own name preview.
 */
export function EntrySplash({
  displayName,
  rootName,
  onDone,
}: {
  displayName: string;
  rootName: string;
  onDone: () => void;
}) {
  const [remaining, setRemaining] = useState(Math.ceil(ENTRY_BUFFER_MS / 1000));
  const done = useRef(onDone);
  done.current = onDone;

  useEffect(() => {
    const finish = window.setTimeout(() => done.current(), ENTRY_BUFFER_MS);
    const tick = window.setInterval(() => setRemaining((value) => Math.max(0, value - 1)), 1000);
    return () => {
      window.clearTimeout(finish);
      window.clearInterval(tick);
    };
  }, []);

  return (
    <div className="consent consent--entry">
      <section className="consent__panel" aria-live="polite">
        <div className="consent__brand">
          <span className="consent__mark">
            <PairMark size={26} />
          </span>
          <span className="consent__wordmark">CodePair</span><ThemeToggle />
        </div>

        <p className="consent__eyebrow">
          <span className="lobby__dot" aria-hidden="true" />
          In the room · {rootName}
        </p>
        <h1 className="consent__title">You’ll appear as {displayName}</h1>
        <p className="consent__body">
          That is the name the host and everyone else in this room sees. Your editor opens this project in a few
          seconds; this card shares nothing on its own.
        </p>

        <div className="consent__actions">
          <span className="consent__waiting">
            <Icon name="check" size={14} />
            Opening the workspace · {remaining}s
          </span>
        </div>
        <p className="consent__note">
          Everyone with a link to this room sees {displayName} beside your cursor.
        </p>
      </section>
    </div>
  );
}
