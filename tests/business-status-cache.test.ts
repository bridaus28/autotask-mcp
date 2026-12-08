jest.mock('autotask-node', () => ({ AutotaskClient: { create: jest.fn() } }));

import { AutotaskService } from '../src/services/autotask.service';

// Business-hours daily snapshot (2026-12-08, Brian): loaded once a day in the
// background; calls read memory; open/closed still decided from the clock.
describe('getBusinessStatus daily snapshot', () => {
  const hours = Object.fromEntries(['monday', 'tuesday', 'wednesday', 'thursday', 'friday']
    .flatMap((d) => [[`${d}BusinessHoursStartTime`, '2000-01-01T08:00:00.000Z'], [`${d}BusinessHoursEndTime`, '2000-01-01T17:00:00.000Z']]));
  const loc = { isDefault: true, holidaySetID: 7, noHoursOnHolidays: true, ...hours };

  function makeService(holidays: any[] = []) {
    const client = {
      internalLocationWithBusinessHours: { list: jest.fn().mockResolvedValue({ data: [loc] }) },
      holidays: { list: jest.fn().mockResolvedValue({ data: holidays }) },
    };
    const svc = Object.create(AutotaskService.prototype) as any;
    svc.bizSnapshot = null; svc.bizLoading = null; svc.bizRefreshTimer = null;
    svc.logger = { info: jest.fn(), warn: jest.fn() };
    svc.ensureClient = jest.fn().mockResolvedValue(client);
    return { svc, client };
  }

  afterEach(() => jest.useRealTimers());

  it('reads Autotask once, then every call is served from memory all day', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-08T16:30:00Z')); // Tue 08:30 PT
    const { svc, client } = makeService();
    expect((await svc.getBusinessStatus()).business_status).toBe('open');
    jest.setSystemTime(new Date('2026-12-09T01:30:00Z')); // Tue 17:30 PT, 9 hours later
    expect((await svc.getBusinessStatus()).business_status).toBe('closed_after_hours');
    expect(client.internalLocationWithBusinessHours.list).toHaveBeenCalledTimes(1);
    expect(client.holidays.list).toHaveBeenCalledTimes(1);
  });

  it('flags a holiday from the snapshot and gives the next open day', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-25T18:00:00Z')); // Fri 10:00 PT
    const { svc } = makeService([{ holidayDate: '2026-12-25T00:00:00', holidayName: 'Christmas Day' }]);
    const r = await svc.getBusinessStatus();
    expect(r.business_status).toBe('closed_holiday');
    expect(r.holiday_name).toBe('Christmas Day');
    expect(r.next_open_text).toBe('Monday at 8 AM Pacific');
  });

  it('refreshes in the background after the date changes, without blocking a call', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-08T16:30:00Z'));
    const { svc, client } = makeService();
    svc.startBusinessHoursRefresh();
    await svc.bizLoading;
    expect(client.internalLocationWithBusinessHours.list).toHaveBeenCalledTimes(1);
    jest.setSystemTime(new Date('2026-12-09T08:05:00Z')); // Wed 00:05 PT
    jest.advanceTimersByTime(5 * 60 * 1000);
    await svc.bizLoading;
    expect(client.internalLocationWithBusinessHours.list).toHaveBeenCalledTimes(2);
    expect(svc.bizSnapshot.dateKey).toBe('2026-12-09');
    svc.stopBusinessHoursRefresh();
  });

  it('keeps the previous snapshot when a refresh fails', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-08T16:30:00Z'));
    const { svc, client } = makeService();
    await svc.getBusinessStatus();
    client.internalLocationWithBusinessHours.list.mockRejectedValueOnce(new Error('Autotask down'));
    jest.setSystemTime(new Date('2026-12-09T16:30:00Z'));
    svc.startBusinessHoursRefresh();
    await Promise.resolve(); await Promise.resolve();
    await new Promise((r) => jest.requireActual('timers').setImmediate(r));
    expect((await svc.getBusinessStatus()).business_status).toBe('open');
    expect(svc.logger.warn).toHaveBeenCalled();
    svc.stopBusinessHoursRefresh();
  });
});
