/**
 * Per-room activity metrics. This is deliberately local and ephemeral: no
 * persistence, no cross-daemon identity, no points.
 */
export interface ActivitySnapshot {
  activeMinutes: number;
  distinctParticipants: number;
  /** Distinct UTC calendar days with at least one qualifying active session. */
  streakDays: number;
  sessionsCounted: number;
}

export interface ActivityTrackerOptions {
  /** Connection ids that are currently admitted to the room. */
  admittedConnections: () => Iterable<string>;
  /**
   * Map a connection to the identity used for participant counting. With OIDC
   * this is the verified subject; otherwise the connection id is used.
   */
  participantIdFor?: (connectionId: string) => string | undefined;
  /** Injectable clock for minute/day bucketing. */
  now?: () => number;
  /**
   * A quiet gap this long ends the current activity session. The default
   * matches the existing two-minute default lobby timeout; the server passes
   * the configured lobby timeout so the two lifecycle notions stay aligned.
   */
  sessionGapMs?: number;
}

const DEFAULT_SESSION_GAP_MS = 120_000;
const MINUTE_MS = 60_000;

/**
 * Tracks "real collaborative time" for one room.
 *
 * A UTC minute qualifies only when at least two distinct admitted connections
 * are present at the moment of a real event AND at least one of them sends a
 * document update or a meaningful awareness update. Merely being connected, or
 * idling in an already-active room, earns nothing. Participants are credited
 * only for the minutes in which they themselves produced an event.
 */
export class ActivityTracker {
  private readonly admittedConnections: () => Iterable<string>;
  private readonly participantIdFor: (connectionId: string) => string | undefined;
  private readonly now: () => number;
  private readonly sessionGapMs: number;
  private activeMinutes = new Set<number>();
  private participants = new Set<string>();
  private activeDays = new Set<string>();
  private sessionsCounted = 0;
  private lastEventAt: number | undefined;
  private disposed = false;

  constructor(options: ActivityTrackerOptions) {
    this.admittedConnections = options.admittedConnections;
    this.participantIdFor = options.participantIdFor ?? ((connectionId) => connectionId);
    this.now = options.now ?? (() => Date.now());
    this.sessionGapMs = options.sessionGapMs ?? DEFAULT_SESSION_GAP_MS;
  }

  recordDocumentUpdate(connectionId: string, participantId?: string, at?: number): void {
    this.record(connectionId, participantId, at);
  }

  recordAwarenessUpdate(connectionId: string, participantId?: string, at?: number): void {
    this.record(connectionId, participantId, at);
  }

  snapshot(): ActivitySnapshot {
    return {
      activeMinutes: this.activeMinutes.size,
      distinctParticipants: this.participants.size,
      streakDays: this.activeDays.size,
      sessionsCounted: this.sessionsCounted,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.activeMinutes = new Set();
    this.participants = new Set();
    this.activeDays = new Set();
    this.sessionsCounted = 0;
    this.lastEventAt = undefined;
  }

  private record(connectionId: string, participantId?: string, at?: number): void {
    if (this.disposed) return;
    const admitted = new Set(this.admittedConnections());
    // The event source must itself be admitted; a stale or forged connection id
    // can never create a qualifying minute.
    if (!admitted.has(connectionId)) return;

    // The presence gate is evaluated at event time. Two tabs that are merely
    // present do not qualify until one of them actually does something.
    if (admitted.size < 2) return;

    const timestamp = at ?? this.now();
    this.activeMinutes.add(Math.floor(timestamp / MINUTE_MS));
    this.activeDays.add(new Date(timestamp).toISOString().slice(0, 10));
    this.participants.add(participantId ?? this.participantIdFor(connectionId) ?? connectionId);

    // A quiet period longer than the configured lobby timeout ends the current
    // activity session. Successive active minutes remain one session.
    if (this.lastEventAt === undefined || timestamp - this.lastEventAt > this.sessionGapMs) {
      this.sessionsCounted += 1;
    }
    this.lastEventAt = this.lastEventAt === undefined ? timestamp : Math.max(this.lastEventAt, timestamp);
  }
}
