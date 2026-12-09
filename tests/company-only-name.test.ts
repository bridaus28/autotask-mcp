/**
 * A company answer that settles the account (company_only) now also matches
 * the caller's own name in the same /contact-lock request, using the same
 * ladder as the company_id path (#16). 2026-12-09, from Brian's test call
 * conv_5801m9egvh0hexrtshdj2ra6046e: the name was passed with the company,
 * the company settled seven contacts on the phone, and Ivy had to call a
 * second time with company_id to lock the person.
 *
 * What must not change: a person is chosen only from the name the caller
 * gave. No name, or a name that fits nobody or several people, still falls
 * through to COMPANY_SETTLED_GUIDANCE. Names below are invented.
 */
jest.mock('autotask-node', () => ({
  AutotaskClient: { create: jest.fn().mockRejectedValue(new Error('Mock: no live API in tests')) }
}));

import { matchSpokenName, soleCandidateLock } from '../src/utils/name-match';

const c = (id: number, firstName: string, lastName: string) =>
  ({ id, firstName, lastName, companyID: 5000, isActive: 1, primaryContact: id === 1 }) as any;

const POOL = [
  c(1, 'Ana', 'Quill'),
  c(2, 'Rafe', 'Monday'),
  c(3, 'Jo', 'Pell'),
  c(4, 'Theo', 'Barr'),
  c(5, 'Theo', 'Bart'),
];

const lockOf = (first: string, last: string) => {
  const v = matchSpokenName(POOL, first, last);
  if (v.status === 'locked') return v.contact;
  return soleCandidateLock(v);
};

describe('company settled, name given in the same request', () => {
  test('an STT variant of the surname locks the right person', () => {
    expect(lockOf('Ana', 'QUIL')?.id).toBe(1);
  });
  test('an exact full name locks', () => {
    expect(lockOf('Rafe', 'Monday')?.id).toBe(2);
  });
  test('a near-identical pair is told apart by the surname given', () => {
    expect(lockOf('Theo', 'Barr')?.id).toBe(4);
    expect(lockOf('Theo', 'Bart')?.id).toBe(5);
  });
  test('a shared first name alone does not pick a person', () => {
    expect(lockOf('Theo', '')).toBeNull();
  });
  test('a name that fits nobody does not pick a person', () => {
    expect(lockOf('Gideon', 'Strand')).toBeNull();
  });
  test('the primary contact is never the fallback', () => {
    for (const [f, l] of [['Gideon', 'Strand'], ['Theo', ''], ['', '']])
      expect(lockOf(f, l)?.id).not.toBe(1);
  });
});
