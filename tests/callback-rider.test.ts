/**
 * Call-back rider on a successful lock. 2026-12-03 (Brian); v2 2026-12-07.
 *
 * T20261201.0041: the caller rang three times in 19 minutes asking for tech
 * support; on the second and third calls Ivy asked what the issue was again.
 * v2: each lock request prefetches recent Ivy closure notes and their tickets
 * while the contact is being matched; nothing is kept between calls.
 */
import {
  prefetchRecentClosures, pickCallback, callbackRider, callbackRiderFor,
  CLOSURE_NOTE_TITLE, CALLBACK_WINDOW_MINUTES,
} from '../src/utils/callback-rider';

const NOW = Date.parse('2026-12-01T19:49:30Z'); // 11:49:30 PT, Penny's second call
const MIN = 60_000;
const iso = (minAgo: number) => new Date(NOW - minAgo * MIN).toISOString();
const PENNY = 30684640;
const COWORKER = 30684620;

const TICKETS: Record<number, any> = {
  63774: { id: 63774, ticketNumber: 'T20261201.0041', contactID: PENNY, status: 8 },
  63780: { id: 63780, ticketNumber: 'T20261201.0045', contactID: 30690000, status: 1 },
};
const note = (ticketID: number, minAgo: number, title = CLOSURE_NOTE_TITLE) => ({ ticketID, title, createDateTime: iso(minAgo) });

function deps(notes: any[], tickets: Record<number, any> = TICKETS) {
  const calls = { notes: [] as any[], queries: [] as number[][] };
  return {
    calls,
    recentNotes: async (title: string, since: string) => { calls.notes.push({ title, since }); return notes; },
    ticketsByIds: async (ids: number[]) => { calls.queries.push([...ids]); return ids.map(id => tickets[id]).filter(Boolean); },
  };
}

describe('prefetchRecentClosures', () => {
  test('asks for closure notes in the window, then one query for all their tickets', async () => {
    const d = deps([note(63774, 5), note(63774, 20), note(63780, 2)]);
    const out = await prefetchRecentClosures(d, NOW);
    expect(d.calls.notes).toEqual([{ title: CLOSURE_NOTE_TITLE, since: iso(CALLBACK_WINDOW_MINUTES) }]);
    expect(d.calls.queries.length).toBe(1);
    expect(d.calls.queries[0].sort()).toEqual([63774, 63780]);
    expect(out.find(c => c.ticketId === 63774)).toMatchObject({ contactID: PENNY, open: true, at: NOW - 5 * MIN });
  });

  test('no recent closures: no ticket query', async () => {
    const d = deps([]);
    expect(await prefetchRecentClosures(d, NOW)).toEqual([]);
    expect(d.calls.queries).toEqual([]);
  });

  test('ignores other titles and notes outside the window', async () => {
    const d = deps([note(63774, 5, 'Caller details'), note(63780, 45)]);
    expect(await prefetchRecentClosures(d, NOW)).toEqual([]);
    expect(d.calls.queries).toEqual([]);
  });

  test('notes query fails: []', async () => {
    const bad = { recentNotes: async () => { throw new Error('429'); }, ticketsByIds: async () => [] };
    expect(await prefetchRecentClosures(bad, NOW)).toEqual([]);
  });

  test('ticket query fails: []', async () => {
    const d = { recentNotes: async () => [note(63774, 5)], ticketsByIds: async () => { throw new Error('429'); } };
    expect(await prefetchRecentClosures(d, NOW)).toEqual([]);
  });

  test('a ticket missing from the query result is skipped', async () => {
    const d = deps([note(63774, 5), note(63790, 2)]);
    expect((await prefetchRecentClosures(d, NOW)).map(c => c.ticketId)).toEqual([63774]);
  });

  test('at most five tickets, newest closures first', async () => {
    const d = deps([1, 2, 3, 4, 5, 6, 7].map(m => note(70000 + m, m)));
    await prefetchRecentClosures(d, NOW);
    expect(d.calls.queries[0]).toEqual([70001, 70002, 70003, 70004, 70005]);
  });
});

describe('pickCallback', () => {
  const closures = [
    { ticketId: 63774, ticketNumber: 'T20261201.0041', contactID: PENNY, open: true, at: NOW - 5 * MIN },
    { ticketId: 63780, ticketNumber: 'T20261201.0045', contactID: 30690000, open: true, at: NOW - 2 * MIN },
  ];
  test("Penny 11:49: her own ticket from 5 minutes ago", () => {
    expect(pickCallback(closures, PENNY, NOW)).toEqual({ ticketId: 63774, ticketNumber: 'T20261201.0041', minutesAgo: 5 });
  });
  test("another caller's ticket is never returned", () => {
    expect(pickCallback(closures, COWORKER, NOW)).toBeNull();
  });
  test('completed since: no rider', () => {
    expect(pickCallback([{ ...closures[0], open: false }], PENNY, NOW)).toBeNull();
  });
  test('two of her tickets in the window: ambiguous, no rider', () => {
    expect(pickCallback([closures[0], { ...closures[0], ticketId: 63790, ticketNumber: 'T20261201.0050' }], PENNY, NOW)).toBeNull();
  });
  test('no contact: no rider', () => {
    expect(pickCallback(closures, null, NOW)).toBeNull();
  });
});

describe('callbackRider wording', () => {
  const text = callbackRider({ ticketId: 63774, ticketNumber: 'T20261201.0041', minutesAgo: 5 });
  test('carries the number and id, never a topic', () => {
    expect(text).toContain('T20261201.0041');
    expect(text).toContain('id 63774');
    expect(text).toContain("Do not say the ticket's topic");
  });
  test('keeps the binding rule: something different is new work', () => {
    expect(text).toContain('Something different is new work');
  });
  test('keeps the transfer guardrail: a bare request for a person still gets one yes/no ask', () => {
    expect(text).toContain('ask only whether this is about their earlier call; a yes is their reason');
  });
  test('singular minute', () => {
    expect(callbackRider({ ticketId: 1, ticketNumber: 'T1', minutesAgo: 1 })).toContain('about 1 minute ago');
  });
});

describe('callbackRiderFor', () => {
  const ready = Promise.resolve([{ ticketId: 63774, ticketNumber: 'T20261201.0041', contactID: PENNY, open: true, at: NOW - 5 * MIN }]);
  test('hit: rider text', async () => {
    expect(await callbackRiderFor(ready, PENNY, 1000, NOW)).toContain('about 5 minutes ago');
  });
  test('no prefetch: null', async () => {
    expect(await callbackRiderFor(undefined, PENNY, 1000, NOW)).toBeNull();
  });
  test('prefetch still running past the cap: null', async () => {
    const slow = new Promise<any[]>(r => setTimeout(() => r([]), 500));
    expect(await callbackRiderFor(slow, PENNY, 20, NOW)).toBeNull();
  });
  test('prefetch rejects: null', async () => {
    expect(await callbackRiderFor(Promise.reject(new Error('x')), PENNY, 1000, NOW)).toBeNull();
  });
});
