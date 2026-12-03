/**
 * Call-back rider on a successful lock. 2026-12-03 (Brian).
 *
 * T20261201.0041: the caller rang three times in 19 minutes asking for tech
 * support; on the second and third calls Ivy asked what the issue was again.
 * The lock now tells her when this contact's last Ivy call, minutes ago, is on
 * one of their own open tickets.
 */
import {
  findRecentCallback, callbackRider, callbackRiderFor,
  CLOSURE_NOTE_TITLE, CALLBACK_WINDOW_MINUTES,
} from '../src/utils/callback-rider';

const NOW = Date.parse('2026-12-01T19:49:30Z'); // 11:49:30 PT, Penny's second call
const iso = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString();
const PENNY = 30684640;

function deps(tickets: any[], notes: Record<number, any[]>) {
  const calls = { tickets: [] as any[], notes: [] as number[] };
  return {
    calls,
    searchTickets: async (q: any) => { calls.tickets.push(q); return tickets; },
    searchTicketNotes: async (id: number) => { calls.notes.push(id); return notes[id] ?? []; },
  };
}
const ticket = (id: number, number: string, contactID = PENNY) => ({ id, ticketNumber: number, contactID });
const closure = (minAgo: number) => ({ title: CLOSURE_NOTE_TITLE, createDateTime: iso(minAgo) });

describe('findRecentCallback', () => {
  test('Penny 11:49: closure note 5 minutes ago on her own ticket', async () => {
    const d = deps([ticket(63774, 'T20261201.0041')], { 63774: [closure(5)] });
    expect(await findRecentCallback(d, PENNY, NOW))
      .toEqual({ ticketId: 63774, ticketNumber: 'T20261201.0041', minutesAgo: 5 });
    const q = d.calls.tickets[0];
    expect(q.contactID).toBe(PENNY);
    expect(q.excludeClosed).toBe(true);
    expect(Date.parse(q.lastActivityAfter)).toBe(NOW - CALLBACK_WINDOW_MINUTES * 60_000);
  });

  test('closure note older than the window: no rider', async () => {
    const d = deps([ticket(63774, 'T20261201.0041')], { 63774: [closure(31)] });
    expect(await findRecentCallback(d, PENNY, NOW)).toBeNull();
  });

  test('recent activity that is not an Ivy closure (staff note, email): no rider', async () => {
    const d = deps([ticket(63774, 'T20261201.0041')], {
      63774: [{ title: 'Remote session', createDateTime: iso(3) }, closure(90)],
    });
    expect(await findRecentCallback(d, PENNY, NOW)).toBeNull();
  });

  test('a coworker ticket the search returns is ignored', async () => {
    const d = deps([ticket(62731, 'T20261113.0048', 30684620)], { 62731: [closure(2)] });
    expect(await findRecentCallback(d, PENNY, NOW)).toBeNull();
    expect(d.calls.notes).toEqual([]);
  });

  test('two tickets closed onto in the window: ambiguous, no rider', async () => {
    const d = deps(
      [ticket(1, 'T20261116.0014'), ticket(2, 'T20261116.0015')],
      { 1: [closure(10)], 2: [closure(4)] },
    );
    expect(await findRecentCallback(d, PENNY, NOW)).toBeNull();
  });

  test('latest closure note on the ticket sets the minutes', async () => {
    const d = deps([ticket(63774, 'T20261201.0041')], { 63774: [closure(18), closure(6)] });
    expect((await findRecentCallback(d, PENNY, NOW))?.minutesAgo).toBe(6);
  });

  test('no contact, no lookup', async () => {
    const d = deps([ticket(63774, 'T20261201.0041')], { 63774: [closure(5)] });
    expect(await findRecentCallback(d, null, NOW)).toBeNull();
    expect(await findRecentCallback(d, 0, NOW)).toBeNull();
    expect(d.calls.tickets).toEqual([]);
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

describe('callbackRiderFor fails soft', () => {
  test('lookup error: null', async () => {
    const bad = { searchTickets: async () => { throw new Error('429'); }, searchTicketNotes: async () => [] };
    expect(await callbackRiderFor(bad, PENNY, 1500, NOW)).toBeNull();
  });
  test('slow lookup: null at the timeout', async () => {
    const slow = { searchTickets: () => new Promise<any[]>(r => setTimeout(() => r([]), 500)), searchTicketNotes: async () => [] };
    expect(await callbackRiderFor(slow, PENNY, 20, NOW)).toBeNull();
  });
  test('hit: rider text', async () => {
    const d = deps([ticket(63774, 'T20261201.0041')], { 63774: [closure(5)] });
    expect(await callbackRiderFor(d, PENNY, 1500, NOW)).toContain('about 5 minutes ago');
  });
});
