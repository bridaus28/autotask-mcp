jest.mock('autotask-node', () => ({ AutotaskClient: { create: jest.fn() } }));
import { resolveTicketQuery } from '../src/services/autotask.service';

// Ticket search window (2026-12-08, Brian): 30-day default, 90 days at most.
describe('resolveTicketQuery window', () => {
  const NOW = new Date('2026-12-08T18:00:00Z').getTime();
  const daysAgo = (d: number) => new Date(NOW - d * 86400000).toISOString();
  beforeEach(() => jest.useFakeTimers().setSystemTime(NOW));
  afterEach(() => jest.useRealTimers());

  it('defaults to the last 30 days for a contact or company search', () => {
    expect(resolveTicketQuery({ contactID: 1 } as any).lastActivityAfter).toBe(daysAgo(30));
    expect(resolveTicketQuery({ companyId: 1 } as any).lastActivityAfter).toBe(daysAgo(30));
  });

  it('raises a date older than 90 days to 90 days', () => {
    const r = resolveTicketQuery({ companyId: 328, lastActivityAfter: '2026-09-01' } as any);
    expect(r.lastActivityAfter).toBe(daysAgo(90));
    const c = resolveTicketQuery({ companyId: 873, createdAfter: '2026-01-01T00:00:00Z' } as any);
    expect(c.createdAfter).toBe(daysAgo(90));
  });

  it('keeps a date inside 90 days as given', () => {
    expect(resolveTicketQuery({ contactID: 1, lastActivityAfter: '2026-11-01' } as any).lastActivityAfter).toBe('2026-11-01');
  });

  it('leaves ticket-number searches unbounded so an old ticket is still found by number', () => {
    const r = resolveTicketQuery({ searchTerm: 'T20260514.0051', companyId: 1, lastActivityAfter: '2026-01-01' } as any);
    expect(r.lastActivityAfter).toBe('2026-01-01');
  });

  it('fetches a full page when a window applies (results are sorted after fetching)', () => {
    expect(resolveTicketQuery({ contactID: 1 } as any).pageSize).toBe(500);
  });
});
