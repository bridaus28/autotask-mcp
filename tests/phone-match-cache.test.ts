/**
 * Phone match cache (Fix C, 2026-12-09, Brian). The call-start lookup and each
 * contact lock on a call ran the same phone search. The answer depends only on
 * the number and Autotask data, so it is kept 5 minutes and dropped on any
 * contact or company write through this server.
 */
jest.mock('autotask-node', () => ({
  AutotaskClient: { create: jest.fn().mockRejectedValue(new Error('Mock: no live API in tests')) },
  ErrorLogger: class {},
}));

import { AutotaskService } from '../src/services/autotask.service';

const logger: any = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

function make() {
  const s = new AutotaskService({ autotask: {} } as any, logger);
  const counts = { contacts: 0, companies: 0 };
  let contacts: any[] = [{ id: 1, firstName: 'Kim', companyID: 594 }];
  (s as any).searchContacts = jest.fn(async () => { counts.contacts++; return contacts; });
  (s as any).searchCompanies = jest.fn(async () => { counts.companies++; return []; });
  return { s, counts, setContacts: (c: any[]) => { contacts = c; } };
}

afterEach(() => jest.useRealTimers());

test('second search for the same number is served from the cache', async () => {
  const { s, counts } = make();
  await s.searchContactsByPhone('+19095552000');
  const again = await s.searchContactsByPhone('+19095552000');
  expect(counts.contacts).toBe(1);
  expect(again[0].id).toBe(1);
});

test('formatting differences are the same number', async () => {
  const { s, counts } = make();
  await s.searchContactsByPhone('+19095552000');
  await s.searchContactsByPhone('(909) 555-2000');
  expect(counts.contacts).toBe(1);
});

test('different numbers do not share an answer', async () => {
  const { s, counts } = make();
  await s.searchContactsByPhone('+19095552000');
  await s.searchContactsByPhone('+19095553000');
  expect(counts.contacts).toBe(2);
});

test('contact and company searches are cached separately', async () => {
  const { s, counts } = make();
  await s.searchContactsByPhone('+19095552000');
  await s.searchCompaniesByPhone('+19095552000');
  expect(counts).toEqual({ contacts: 1, companies: 1 });
});

test('expires after 5 minutes', async () => {
  jest.useFakeTimers();
  const { s, counts } = make();
  await s.searchContactsByPhone('+19095552000');
  jest.advanceTimersByTime(5 * 60_000 + 1);
  await s.searchContactsByPhone('+19095552000');
  expect(counts.contacts).toBe(2);
});

test.each(['createContact', 'updateContact', 'createCompany', 'updateCompany'])(
  'a %s through this server drops the cache, even when the write fails',
  async (method) => {
    const { s, counts, setContacts } = make();
    await s.searchContactsByPhone('+19095552000');
    // The constructor wrapped the real method; replace what it calls by making the
    // client unavailable, so the write throws after the first clear.
    await expect((s as any)[method](1, {})).rejects.toBeDefined();
    setContacts([{ id: 2, firstName: 'New', companyID: 594 }]);
    const after = await s.searchContactsByPhone('+19095552000');
    expect(counts.contacts).toBe(2);
    expect(after[0].id).toBe(2);
  },
);

test('a search that overlaps a write is not kept', async () => {
  const { s, counts } = make();
  let release!: () => void;
  (s as any).searchContacts = jest.fn(async () => { counts.contacts++; await new Promise<void>(r => { release = r; }); return [{ id: 1 }]; });
  const pending = s.searchContactsByPhone('+19095552000');
  await Promise.resolve();
  s.clearPhoneMatches();
  release();
  await pending;
  (s as any).searchContacts = jest.fn(async () => { counts.contacts++; return [{ id: 3 }]; });
  const r = await s.searchContactsByPhone('+19095552000');
  expect(r[0].id).toBe(3);
});

test('callers get copies, so changing a result does not change the cache', async () => {
  const { s } = make();
  const a = await s.searchContactsByPhone('+19095552000');
  a[0].firstName = 'Changed';
  a.push({ id: 99 });
  const b = await s.searchContactsByPhone('+19095552000');
  expect(b).toHaveLength(1);
  expect(b[0].firstName).toBe('Kim');
});

test('an unusable number is never cached', async () => {
  const { s, counts } = make();
  await s.searchContactsByPhone('');
  await s.searchContactsByPhone('');
  expect(counts.contacts).toBe(2);
});

test('a failed search is not cached', async () => {
  const { s, counts } = make();
  (s as any).searchContacts = jest.fn(async () => { counts.contacts++; throw new Error('Autotask 500'); });
  await expect(s.searchContactsByPhone('+19095552000')).rejects.toThrow();
  (s as any).searchContacts = jest.fn(async () => { counts.contacts++; return [{ id: 1 }]; });
  await s.searchContactsByPhone('+19095552000');
  expect(counts.contacts).toBe(2);
});
