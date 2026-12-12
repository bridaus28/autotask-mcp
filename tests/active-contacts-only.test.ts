jest.mock('autotask-node', () => ({ AutotaskClient: { create: jest.fn() } }));

import { AutotaskService } from '../src/services/autotask.service';

// Ivy never sees or uses an inactive contact (2026-12-11, Brian). On 12-11 a
// phone tiebreak picked an inactive duplicate and the ticket create was refused.
describe('inactive contacts are invisible', () => {
  function makeService(record: any = null) {
    const client = {
      contacts: {
        list: jest.fn().mockResolvedValue({ data: [] }),
        get: jest.fn().mockResolvedValue({ data: record }),
      },
    };
    const svc = Object.create(AutotaskService.prototype) as any;
    svc.logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    svc.ensureClient = jest.fn().mockResolvedValue(client);
    return { svc, client };
  }
  const activeFilter = (client: any) =>
    client.contacts.list.mock.calls[0][0].filter.filter((f: any) => f.field === 'isActive');

  test('a company pool search asks for active contacts only', async () => {
    const { svc, client } = makeService();
    await svc.searchContacts({ companyID: 5000, pageSize: 200 });
    expect(activeFilter(client)).toEqual([{ op: 'eq', field: 'isActive', value: 1 }]);
  });

  test('passing isActive 0 still returns active contacts only', async () => {
    const { svc, client } = makeService();
    await svc.searchContacts({ searchTerm: 'Hilton', isActive: 0 });
    expect(activeFilter(client)).toEqual([{ op: 'eq', field: 'isActive', value: 1 }]);
  });

  test('a search with no other filter is still limited to active', async () => {
    const { svc, client } = makeService();
    await svc.searchContacts({});
    expect(activeFilter(client)).toEqual([{ op: 'eq', field: 'isActive', value: 1 }]);
  });

  test('an inactive contact fetched by id reads as not found', async () => {
    for (const v of [0, false, '0']) {
      const { svc } = makeService({ id: 1, firstName: 'Ana', isActive: v });
      expect(await svc.getContact(1)).toBeNull();
    }
  });

  test('an active contact fetched by id is returned', async () => {
    for (const v of [1, true]) {
      const { svc } = makeService({ id: 2, firstName: 'Ana', isActive: v });
      expect((await svc.getContact(2))?.id).toBe(2);
    }
  });
});
