jest.mock('autotask-node', () => ({ AutotaskClient: { create: jest.fn() } }));
import { AutotaskService } from '../src/services/autotask.service';

// 2026-12-08: a failed bulk CompanyCategories load is not retried on every
// uncached id (each failed round cost ~3 s at call start).
describe('company category lookup after a failed bulk load', () => {
  it('tries the bulk load once, then goes straight to the per-id GET', async () => {
    const axios = {
      post: jest.fn().mockRejectedValue(new Error('403')),
      get: jest.fn().mockImplementation((url: string) =>
        url.startsWith('/CompanyCategories/query') ? Promise.reject(new Error('403'))
          : Promise.resolve({ data: { item: { id: Number(url.split('/').pop()), name: 'Managed', isActive: true } } })),
    };
    const svc = Object.create(AutotaskService.prototype) as any;
    svc.companyCategoryBulkFailed = false;
    svc.companyCategoryCache = null;
    svc.logger = { info: jest.fn(), warn: jest.fn(), debug: jest.fn() };
    svc.ensureClient = jest.fn().mockResolvedValue({ axios });

    await svc.warmCompanyCategories();
    const bulkCallsAfterWarm = axios.post.mock.calls.length;
    expect(svc.companyCategoryBulkFailed).toBe(true);

    expect((await svc.getCompanyCategory(41))?.name).toBe('Managed');
    expect((await svc.getCompanyCategory(42))?.name).toBe('Managed');
    expect(axios.post.mock.calls.length).toBe(bulkCallsAfterWarm);
    expect(axios.get).toHaveBeenCalledWith('/CompanyCategories/41');
  });
});
