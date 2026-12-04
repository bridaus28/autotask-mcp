/**
 * Unanswered earlier transfers in the closure report. 2026-12-03 (Brian).
 *
 * Shapes follow 1Stream GetCallLogs rows from 2026-12-01 (T20261201.0041):
 * transfers at 11:43 and 11:50 rang 241 s unanswered, 12:03 was answered.
 * Phone numbers here are placeholders.
 */
import { missedTransferLine, pacific, e164, missedTransferLineFor } from '../src/utils/missed-transfers';

const CALLER = '+19095550143';
const row = (h: number, m: number, status: string, wait = 241, from = CALLER, queue = '8002 Business Support') =>
  ({ Inbound: 'True', OriginatedBy: from, QueueName: queue, Status: status, QueueWaitSeconds: wait, HourNumber: h, MinuteNumber: m });
const at = (iso: string) => Date.parse(iso);
const DAY = [
  row(11, 43, 'unanswered'),
  row(11, 50, 'unanswered'),
  row(12, 3, 'answered', 17),
  row(11, 45, 'unanswered', 200, '+16265550199'),          // someone else
  { ...row(11, 30, 'unanswered'), Inbound: 'False' },       // outbound
  { ...row(11, 31, 'unanswered'), QueueName: '' },          // not a queue
];

describe('pacific', () => {
  test('UTC to Pacific date and minute', () => {
    expect(pacific(at('2026-12-01T19:49:30Z'))).toEqual({ date: '2026-12-01', minute: 11 * 60 + 49 });
    expect(pacific(at('2026-12-02T07:30:00Z')).date).toBe('2026-12-01'); // 11:30 PM PT
  });
});

describe('e164', () => {
  test('normalizes', () => {
    expect(e164('(909) 555-0143')).toBe(CALLER);
    expect(e164('19095550143')).toBe(CALLER);
    expect(e164('Unknown')).toBe('');
  });
});

describe('missedTransferLine', () => {
  test('second call (11:49): one earlier unanswered transfer', () => {
    expect(missedTransferLine(DAY, CALLER, at('2026-12-01T19:49:30Z')))
      .toBe('Earlier transfer today not answered: 11:43 AM (rang 4 min).');
  });
  test('third call (12:02): both, the answered one is not listed', () => {
    expect(missedTransferLine(DAY, CALLER, at('2026-12-01T20:02:10Z')))
      .toBe('Earlier transfers today not answered: 11:43 AM (rang 4 min), 11:50 AM (rang 4 min).');
  });
  test('first call of the day: nothing', () => {
    expect(missedTransferLine(DAY, CALLER, at('2026-12-01T19:43:00Z'))).toBeNull();
  });
  test('only answered transfers: nothing', () => {
    expect(missedTransferLine([row(9, 0, 'answered', 20)], CALLER, at('2026-12-01T20:00:00Z'))).toBeNull();
  });
  test('unknown caller phone: nothing', () => {
    expect(missedTransferLine(DAY, 'Unknown', at('2026-12-01T20:02:10Z'))).toBeNull();
  });
  test('keeps the last three', () => {
    const rows = [8, 9, 10, 11].map(h => row(h, 0, 'unanswered', 30));
    expect(missedTransferLine(rows, CALLER, at('2026-12-01T20:30:00Z')))
      .toBe('Earlier transfers today not answered: 9:00 AM, 10:00 AM, 11:00 AM.');
  });
  test('afternoon clock', () => {
    expect(missedTransferLine([row(13, 5, 'unanswered')], CALLER, at('2026-12-01T22:00:00Z')))
      .toBe('Earlier transfer today not answered: 1:05 PM (rang 4 min).');
  });
});

describe('missedTransferLineFor fails soft', () => {
  test('no key: null without a request', async () => {
    expect(await missedTransferLineFor('', CALLER, Date.now())).toBeNull();
  });
  test('request error: null', async () => {
    const orig = global.fetch;
    (global as any).fetch = async () => { throw new Error('ECONNRESET'); };
    try {
      expect(await missedTransferLineFor('k', CALLER, Date.now())).toBeNull();
    } finally {
      (global as any).fetch = orig;
    }
  });
  test('non-200: null', async () => {
    const orig = global.fetch;
    (global as any).fetch = async () => ({ ok: false, json: async () => ({}) });
    try {
      expect(await missedTransferLineFor('k', CALLER, Date.now())).toBeNull();
    } finally {
      (global as any).fetch = orig;
    }
  });
  test('passes the raw key and the Pacific day', async () => {
    const orig = global.fetch;
    let seen: any = null;
    (global as any).fetch = async (url: string, init: any) => {
      seen = { url, auth: init.headers.Authorization };
      return { ok: true, json: async () => ({ LogDetails: DAY }) };
    };
    try {
      const line = await missedTransferLineFor('k', CALLER, at('2026-12-01T19:49:30Z'));
      expect(line).toContain('11:43 AM');
      expect(seen.auth).toBe('k');
      expect(seen.url).toContain('startDate=2026-12-01&endDate=2026-12-02');
    } finally {
      (global as any).fetch = orig;
    }
  });
});
