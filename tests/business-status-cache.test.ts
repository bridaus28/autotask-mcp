jest.mock('autotask-node', () => ({ AutotaskClient: { create: jest.fn() } }));

import { AutotaskService } from '../src/services/autotask.service';

// Business-hours cache (2026-12-08): Autotask reads are reused for 10 minutes;
// the open/closed decision is still made from the clock on every call.
describe('getBusinessStatus cache', () => {
  const loc = {
    isDefault: true,
    holidaySetID: 7,
    noHoursOnHolidays: true,
    ...Object.fromEntries(['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
      .flatMap((d) => [[`${d}BusinessHoursStartTime`, '2000-01-01T08:00:00.000Z'], [`${d}BusinessHoursEndTime`, '2000-01-01T17:00:00.000Z']])),
  };

  function makeService() {
    const client = {
      internalLocationWithBusinessHours: { list: jest.fn().mockResolvedValue({ data: [loc] }) },
      holidays: { list: jest.fn().mockResolvedValue({ data: [] }) },
    };
    const svc = Object.create(AutotaskService.prototype) as any;
    svc.bizLocCache = null;
    svc.bizHolidayCache = null;
    svc.ensureClient = jest.fn().mockResolvedValue(client);
    svc.computeNextOpenText = jest.fn().mockResolvedValue('tomorrow at 8 AM Pacific');
    return { svc, client };
  }

  afterEach(() => jest.useRealTimers());

  it('reads Autotask once for repeated calls within 10 minutes', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-08T18:00:00Z')); // Tue 10:00 PT
    const { svc, client } = makeService();
    const a = await svc.getBusinessStatus();
    const b = await svc.getBusinessStatus();
    expect(a.business_status).toBe('open');
    expect(b.business_status).toBe('open');
    expect(client.internalLocationWithBusinessHours.list).toHaveBeenCalledTimes(1);
    expect(client.holidays.list).toHaveBeenCalledTimes(1);
  });

  it('still decides open or closed from the clock while cached', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-09T00:58:00Z')); // Tue 16:58 PT
    const { svc, client } = makeService();
    expect((await svc.getBusinessStatus()).business_status).toBe('open');
    jest.setSystemTime(new Date('2026-12-09T01:01:00Z')); // Tue 17:01 PT, 3 min later
    expect((await svc.getBusinessStatus()).business_status).toBe('closed_after_hours');
    expect(client.internalLocationWithBusinessHours.list).toHaveBeenCalledTimes(1);
  });

  it('re-reads after 10 minutes and on a new day', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-08T18:00:00Z'));
    const { svc, client } = makeService();
    await svc.getBusinessStatus();
    jest.setSystemTime(new Date('2026-12-08T18:11:00Z'));
    await svc.getBusinessStatus();
    expect(client.internalLocationWithBusinessHours.list).toHaveBeenCalledTimes(2);
    jest.setSystemTime(new Date('2026-12-09T17:00:00Z')); // next day 09:00 PT
    await svc.getBusinessStatus();
    expect(client.holidays.list).toHaveBeenCalledTimes(3);
  });
});
