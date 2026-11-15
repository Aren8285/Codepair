import { afterEach, describe, expect, it } from 'vitest';
import { ActivityTracker } from '../src/activity/activityTracker.js';
import { TestDocClient } from './helpers/docClient.js';
import { startTestServer, waitFor, type TestServer } from './helpers/testServer.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let current: TestServer | undefined;
const clients: TestDocClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  await current?.cleanup();
  current = undefined;
});

function makeTracker(
  admitted: Set<string>,
  clock: { now: number },
): ActivityTracker {
  return new ActivityTracker({
    admittedConnections: () => admitted,
    now: () => clock.now,
  });
}

describe('local activity tracking', () => {
  it('accrues a minute when two distinct connections are present and one edits', () => {
    const admitted = new Set(['connection-a', 'connection-b']);
    const clock = { now: Date.UTC(2026, 0, 1, 10, 0, 0) };
    const tracker = makeTracker(admitted, clock);

    tracker.recordDocumentUpdate('connection-a', 'participant-a');

    expect(tracker.snapshot()).toEqual({
      activeMinutes: 1,
      // Only the connection that produced the real edit is credited. Mere
      // presence is the gate for whether the minute counts, not a credit.
      distinctParticipants: 1,
      streakDays: 1,
      sessionsCounted: 1,
    });
  });

  it('does not accrue when a single connection edits, however long it stays', () => {
    const admitted = new Set(['connection-a']);
    const clock = { now: Date.UTC(2026, 0, 1, 10, 0, 0) };
    const tracker = makeTracker(admitted, clock);

    clock.now += 10 * MINUTE;
    tracker.recordDocumentUpdate('connection-a');
    clock.now += 30 * MINUTE;
    tracker.recordAwarenessUpdate('connection-a');

    expect(tracker.snapshot()).toEqual({
      activeMinutes: 0,
      distinctParticipants: 0,
      streakDays: 0,
      sessionsCounted: 0,
    });

    // Positive control: the same tracker must count once a second connection
    // is present and produces a real event.
    admitted.add('connection-b');
    tracker.recordDocumentUpdate('connection-b');
    expect(tracker.snapshot().activeMinutes).toBeGreaterThan(0);
  });

  it('does not accrue for two admitted connections that only idle', () => {
    const admitted = new Set(['connection-a', 'connection-b']);
    const clock = { now: Date.UTC(2026, 0, 1, 10, 0, 0) };
    const tracker = makeTracker(admitted, clock);

    clock.now += 5 * MINUTE;
    expect(tracker.snapshot()).toEqual({
      activeMinutes: 0,
      distinctParticipants: 0,
      streakDays: 0,
      sessionsCounted: 0,
    });

    // A heartbeat/clock advance alone is not activity. A real edit is.
    tracker.recordDocumentUpdate('connection-a');
    expect(tracker.snapshot().activeMinutes).toBe(1);
  });

  it('counts distinct connection ids, not repeated events from one tab', () => {
    const admitted = new Set(['connection-a', 'connection-b']);
    const clock = { now: Date.UTC(2026, 0, 1, 10, 0, 0) };
    const tracker = makeTracker(admitted, clock);

    tracker.recordDocumentUpdate('connection-a');
    tracker.recordDocumentUpdate('connection-a');
    tracker.recordDocumentUpdate('connection-b');

    expect(tracker.snapshot().distinctParticipants).toBe(2);
  });

  it('deduplicates two tabs with the same verified OIDC subject', () => {
    const admitted = new Set(['connection-a', 'connection-b']);
    const clock = { now: Date.UTC(2026, 0, 1, 10, 0, 0) };
    const tracker = new ActivityTracker({
      admittedConnections: () => admitted,
      participantIdFor: () => 'oidc-subject-1',
      now: () => clock.now,
    });

    tracker.recordDocumentUpdate('connection-a');
    tracker.recordAwarenessUpdate('connection-b');

    expect(tracker.snapshot().distinctParticipants).toBe(1);
  });

  it('does not credit an idle admitted tab in a minute that qualifies', () => {
    const admitted = new Set(['connection-a', 'connection-b', 'connection-idle']);
    const clock = { now: Date.UTC(2026, 0, 1, 10, 0, 0) };
    const tracker = makeTracker(admitted, clock);

    // Three tabs are present; only two produce qualifying events. The idle tab
    // must not inherit credit just because the room became active.
    tracker.recordDocumentUpdate('connection-a');
    tracker.recordAwarenessUpdate('connection-b');

    expect(tracker.snapshot()).toEqual({
      activeMinutes: 1,
      distinctParticipants: 2,
      streakDays: 1,
      sessionsCounted: 1,
    });
  });

  it('counts a UTC day once even when qualifying activity spans several sessions', () => {
    const admitted = new Set(['connection-a', 'connection-b']);
    const clock = { now: Date.UTC(2026, 0, 1, 1, 0, 0) };
    const tracker = makeTracker(admitted, clock);

    tracker.recordDocumentUpdate('connection-a');
    clock.now = Date.UTC(2026, 0, 1, 23, 0, 0);
    tracker.recordAwarenessUpdate('connection-b');
    expect(tracker.snapshot().streakDays).toBe(1);

    clock.now += DAY;
    tracker.recordDocumentUpdate('connection-a');
    const snapshot = tracker.snapshot();
    expect(snapshot.streakDays).toBe(2);
    expect(snapshot.activeMinutes).toBe(3);
  });

  it('clears activity state on disposal', () => {
    const admitted = new Set(['connection-a', 'connection-b']);
    const clock = { now: Date.UTC(2026, 0, 1, 10, 0, 0) };
    const tracker = makeTracker(admitted, clock);

    tracker.recordDocumentUpdate('connection-a');
    expect(tracker.snapshot().activeMinutes).toBe(1);

    tracker.dispose();

    expect(tracker.snapshot()).toEqual({
      activeMinutes: 0,
      distinctParticipants: 0,
      streakDays: 0,
      sessionsCounted: 0,
    });
  });
});

describe('activity admin route', () => {
  it('wires two real document clients into the room activity route', async () => {
    current = await startTestServer({ files: { 'live.md': 'hello\n' }, lobby: false });
    const first = await TestDocClient.connect({
      wsUrl: current.wsUrl,
      token: current.token,
      path: 'live.md',
      connectionId: 'activity-connection-0001',
    });
    clients.push(first);
    const second = await TestDocClient.connect({
      wsUrl: current.wsUrl,
      token: current.token,
      path: 'live.md',
      connectionId: 'activity-connection-0002',
    });
    clients.push(second);

    await waitFor(
      () => first.text.toString() === 'hello\n' && second.text.toString() === 'hello\n',
      3000,
      'initial sync',
    );
    first.text.insert(0, 'real edit ');
    await waitFor(() => second.text.toString().includes('real edit'), 3000, 'remote update');
    second.text.insert(0, 'second edit ');
    await waitFor(() => first.text.toString().includes('second edit'), 3000, 'second remote update');

    const route = `/admin/api/rooms/${encodeURIComponent(current.config.roomId)}/activity`;
    let activity: { activeMinutes: number; distinctParticipants: number } | undefined;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const response = await current.requestAdmin(route);
      if (response.status === 200) {
        const body = (await response.json()) as {
          activeMinutes: number;
          distinctParticipants: number;
        };
        if (body.activeMinutes > 0) {
          activity = body;
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    expect(activity?.distinctParticipants ?? -1).toBe(2);
  });

  it('serves zeroed activity for a fresh room and is admin-gated', async () => {
    current = await startTestServer({ files: { 'a.txt': 'x\n' } });
    const route = `/admin/api/rooms/${encodeURIComponent(current.config.roomId)}/activity`;

    const unauthenticated = await fetch(`${current.adminBase}${route}`);
    expect(unauthenticated.status).toBe(401);

    const response = await current.requestAdmin(route);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      activeMinutes: 0,
      distinctParticipants: 0,
      streakDays: 0,
      sessionsCounted: 0,
    });
  });
});
