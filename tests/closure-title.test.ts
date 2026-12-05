import { buildClosureTitle, cutAtWord, TITLE_MAX } from '../src/utils/closure-title';

describe('closure title (CVIT title standard 2026-12-05)', () => {
  it('three parts when the system is specific and not already named', () => {
    expect(buildClosureTitle({ subject: 'Janet Jacob', action: 'Invoice will not print', system: 'QuickBooks' }))
      .toBe('Janet Jacob - Invoice will not print - QuickBooks');
  });

  it('drops the system when the action already names it', () => {
    expect(buildClosureTitle({ subject: 'Janet Jacob', action: 'Outlook not opening', system: 'Outlook' }))
      .toBe('Janet Jacob - Outlook not opening');
  });

  it('two parts when no system was extracted; no General IT Support placeholder', () => {
    expect(buildClosureTitle({ subject: 'Amy Dong', action: 'Callback request, no issue given', system: '' }))
      .toBe('Amy Dong - Callback request, no issue given');
    expect(buildClosureTitle({ subject: 'Amy Dong', action: 'Callback request, no issue given' }))
      .not.toContain('General IT Support');
  });

  it('falls back to the call reason cut to 40 at a word boundary', () => {
    const t = buildClosureTitle({
      subject: 'Chris Ames',
      callReason: 'Computer will not connect to the network after the power outage this morning',
    });
    expect(t).toBe('Chris Ames - Computer will not connect to the network');
  });

  it('says no issue given when there is neither action nor reason', () => {
    expect(buildClosureTitle({ subject: '[Unverified] +19099928054' }))
      .toBe('[Unverified] +19099928054 - No issue given');
  });

  it('keeps the [Unverified] prefix and CNAM name for unidentified callers', () => {
    expect(buildClosureTitle({
      subject: '[Unverified] YOLANDA CAMPOS +19099928054',
      action: 'Hang-up, no issue given',
    })).toBe('[Unverified] YOLANDA CAMPOS +19099928054 - Hang-up, no issue given');
  });

  it('verification code titles keep the code and the sending service', () => {
    expect(buildClosureTitle({
      subject: '[Unverified] Apple, Inc. +18662753866',
      action: 'Verification code 538303',
      system: 'Apple Account',
    })).toBe('[Unverified] Apple, Inc. +18662753866 - Verification code 538303 - Apple Account');
  });

  it('never exceeds 80 characters and never ends on a separator', () => {
    const t = buildClosureTitle({
      subject: '[Unverified] SOME VERY LONG CALLER ID NAME +18005551234',
      action: 'Shared mailbox permissions missing for new hire',
      system: 'Microsoft 365',
    });
    expect(t.length).toBeLessThanOrEqual(TITLE_MAX);
    expect(t).not.toMatch(/[\s,.;:!?-]$/);
  });

  it('cutAtWord leaves short text alone and hard-cuts a single long word', () => {
    expect(cutAtWord('short', 10)).toBe('short');
    expect(cutAtWord('a'.repeat(50), 40)).toHaveLength(40);
  });
});
