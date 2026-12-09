/**
 * Locks from a company answer, and the caller's name. 2026-12-09 (Brian).
 *
 * A phone on file at several accounts is placed by the company the caller
 * names. That picks the account, not the person: on 11-17 the company matched
 * one contact and the caller was another. And with no name heard, the locked
 * verdict said "Greet them by first name", against the prompt's rule that a
 * name enters the call only from the caller; Ivy asked for it on 16 of 19.
 *
 * Names below are placeholders.
 */
jest.mock('autotask-node', () => ({ AutotaskClient: { create: jest.fn().mockRejectedValue(new Error('no live API')) } }));
import {
  lockedGreeting, spokenNameFitsContact,
  LOCKED_ASK_NAME_GUIDANCE, LOCKED_GREET_GUIDANCE, LOCKED_SKIP_GUIDANCE,
  PoolContact,
} from '../src/utils/name-match';

const contact = (firstName: string, lastName: string, middleInitial: string | null = null) =>
  ({ id: 1, firstName, lastName, middleInitial, companyID: 398 } as unknown as PoolContact);

describe('lockedGreeting', () => {
  test('no name heard: ask for it, never greet with the one on file', () => {
    expect(lockedGreeting(null, 'Clara')).toBe(LOCKED_ASK_NAME_GUIDANCE);
    expect(lockedGreeting('', 'Clara')).toBe(LOCKED_ASK_NAME_GUIDANCE);
    expect(lockedGreeting('   ', 'Clara')).toBe(LOCKED_ASK_NAME_GUIDANCE);
  });
  test('the ask-name line names no one and points a different name back at the server', () => {
    expect(LOCKED_ASK_NAME_GUIDANCE).toContain('use no name on file');
    expect(LOCKED_ASK_NAME_GUIDANCE).toContain('call again with that name and this company_id');
    expect(LOCKED_ASK_NAME_GUIDANCE).not.toMatch(/Greet them/);
  });
  test('name heard: unchanged rules', () => {
    expect(lockedGreeting('Clara', 'Clara')).toBe(LOCKED_SKIP_GUIDANCE);
    expect(lockedGreeting('Kim', 'Kimberly')).toBe(LOCKED_GREET_GUIDANCE);
  });
});

describe('spokenNameFitsContact', () => {
  const clara = contact('Clara', 'Diaz');
  test('same person, full name or first name only', () => {
    expect(spokenNameFitsContact(clara, 'Clara', 'Diaz')).toBe(true);
    expect(spokenNameFitsContact(clara, 'Clara', '')).toBe(true);
  });
  test('a colleague on the same line does not fit', () => {
    expect(spokenNameFitsContact(clara, 'Debbie', 'Contreras')).toBe(false);
    expect(spokenNameFitsContact(clara, 'Debbie', '')).toBe(false);
  });
  test('goes-by name (middleInitial) fits', () => {
    expect(spokenNameFitsContact(contact('Cassandra', 'Lee', 'Sandy'), 'Sandy', 'Lee')).toBe(true);
  });
  test('no contact: does not fit', () => {
    expect(spokenNameFitsContact(null, 'Clara', 'Diaz')).toBe(false);
  });
});

import { HOUSEHOLD_SETTLED_GUIDANCE, COMPANY_SETTLED_GUIDANCE } from '../src/mcp/server';
describe('name does not fit the matched contact', () => {
  test('household answer: the account name is never offered back', () => {
    expect(HOUSEHOLD_SETTLED_GUIDANCE).toContain('Do not say the account name or any name on file');
    expect(HOUSEHOLD_SETTLED_GUIDANCE).not.toMatch(/say the company back/);
  });
  test('business answer: existing company-settled guidance, which reuses the name already given', () => {
    expect(COMPANY_SETTLED_GUIDANCE).toContain('use that name now');
  });
});
