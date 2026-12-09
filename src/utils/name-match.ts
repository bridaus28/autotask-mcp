/**
 * Spoken-name matching for the contact lock step (Phase A, 2026-06-11).
 * Same tiered approach proven on the tech roster since 7cd6222:
 * exact first, then bounded edit-distance, unique-best or no verdict.
 * Pure functions: offline-benchable, no I/O.
 */

export interface PoolContact {
  id: number;
  firstName?: string | null;
  lastName?: string | null;
  /**
   * Nickname / goes-by. CV convention 2026-07-29: stored in Autotask's
   * middleInitial, which is unused here and is string(50) despite its name.
   * Matched as an alternative FIRST name, never as a surname.
   *
   * Why this field is needed at all: nicknames are not spelling variants and
   * edit distance cannot reach them -- alex->alejandro is 6 edits against a
   * threshold of 1, sandy->cassandra is 5 against 2. Two duplicate contacts
   * were created this way (Sandy/Unknown at Cal Blend Soils 2026-06-30,
   * Alex Menz at Covina Arthritis 2026-07-29). No threshold tuning fixes it;
   * the record has to carry the name the caller actually uses.
   */
  middleInitial?: string | null;
  companyID?: number | null;
  primaryContact?: boolean | null;
}

export type MatchVerdict =
  | { status: 'locked'; contact: PoolContact; match: 'exact' | 'fuzzy' }
  // sole/soleBasis (S5, 2026-08-15): when exactly one candidate exists, carry it
  // and how it matched so the CALLER of this function can decide whether policy
  // allows locking it (phone-verified company). Never serialized to the agent.
  // members (2026-10-06): the contacts the spoken name matched, when there are
  // two or more, so the caller of this function can break the tie by phone.
  // Never serialized to the agent.
  | { status: 'candidates'; count: number; sole?: PoolContact; soleBasis?: 'exact_first' | 'spelling_variant' | 'fuzzy'; members?: PoolContact[] }
  | { status: 'new_contact' };

const norm = (s: unknown): string =>
  String(s ?? '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();

const tokens = (s: unknown): string[] => norm(s).split(' ').filter(Boolean);

export function editDistance(a: string, b: string): number {
  const dp: number[][] = Array.from({ length: a.length + 1 }, (_, r) => {
    const row = new Array(b.length + 1).fill(0); row[0] = r; return row;
  });
  for (let c = 1; c <= b.length; c++) dp[0][c] = c;
  for (let r = 1; r <= a.length; r++)
    for (let c = 1; c <= b.length; c++)
      dp[r][c] = Math.min(dp[r - 1][c] + 1, dp[r][c - 1] + 1, dp[r - 1][c - 1] + (a[r - 1] === b[c - 1] ? 0 : 1));
  return dp[a.length][b.length];
}

const threshold = (s: string): number => (s.length <= 4 ? 1 : 2);

/**
 * Spelling-variant key (2026-11-02). Two first names with the same key are the
 * same spoken name written two ways: STT writes what it hears, the record holds
 * what the person spells. Sherry/Sherie, Catherine/Katherine, Terry/Teri,
 * Manny/Manii. conv_6801m66x and conv_9201m66r (2026-10-30): a phone-verified
 * caller said "Sherry" four times against a record "Sherie" and never locked.
 *
 * Deliberately NOT soundex or edit distance: Tanya and Tony are both T500 and
 * two edits apart, and Tanya -> Tony Whetstone (2026-06-15) is the wrong-contact
 * lock this file exists to prevent. These rules only fold spellings of one
 * sound, so a different vowel or an extra syllable stays a different name.
 */
export function spellingKey(s: unknown): string {
  return norm(s).replace(/ /g, '')
    .replace(/ph/g, 'f')
    .replace(/c(?=[aou])/g, 'k')
    .replace(/(.)\1+/g, '$1')
    .replace(/(ie|ey|ee|y|i)$/, 'i');
}

const firstNameTokens = (c: PoolContact): string[] => [...tokens(c.firstName), ...tokens(c.middleInitial)];

/** True when the spoken first name is a spelling of one of the contact's first or goes-by names. */
export function isSpellingVariant(spoken: unknown, c: PoolContact): boolean {
  const k = spellingKey(spoken);
  return k.length > 0 && firstNameTokens(c).some(t => spellingKey(t) === k);
}

/** Distance from one spoken name to the nearest token of a record field set. */
function nameDistance(spoken: string, recordTokens: string[]): number {
  if (recordTokens.length === 0) return Infinity;
  return Math.min(...recordTokens.map(t => editDistance(spoken, t)));
}

/**
 * Match a spoken first/last name against a pool of contacts.
 * Every provided name must land within its edit threshold on some token of
 * the candidate's name fields. Unique best total distance wins; exact-on-all
 * is reported as exact. Ties or nothing in range -> no individual verdict.
 */
export function matchSpokenName(
  pool: PoolContact[],
  spokenFirst?: string | null,
  spokenLast?: string | null
): MatchVerdict {
  const first = norm(spokenFirst);
  const last = norm(spokenLast);
  if (!first && !last) return pool.length ? { status: 'candidates', count: pool.length } : { status: 'new_contact' };

  const score = (spoken: string, c: PoolContact, fields: 'last' | 'all') => {
    const lastToks = tokens(c.lastName);
    // The nickname joins the first-name tokens, not the surname tokens: a
    // goes-by name is an alternative to the given name. Keeping it out of
    // lastToks matters because the last name is the primary key -- a nickname
    // must never be able to satisfy a surname match.
    const allToks = [...tokens(c.firstName), ...tokens(c.middleInitial), ...lastToks];
    return nameDistance(spoken, fields === 'last' ? (lastToks.length ? lastToks : allToks) : allToks);
  };

  // Last name is the primary key: STT and records disagree on first names
  // constantly (Nimfa/Nympha, nicknames), so a failed first name never
  // vetoes a solid last-name match. It only discriminates between several.
  if (last) {
    const lastMatches = pool
      .map(c => ({ c, d: score(last, c, 'last') }))
      .filter(x => x.d <= threshold(last))
      .sort((a, b) => a.d - b.d);
    if (lastMatches.length === 0) {
      // A surname that matches nothing is evidence that this channel failed, not
      // evidence the person is new. It fails two ways and both used to assert
      // new_contact on one bad token while the first name was never consulted:
      //
      //   mangled by STT   "Tom Daus" heard as "Tom Dev" -- 3 edits on a 3-char
      //                    token, unrecoverable by threshold.
      //                    (conv_5801kymnf5rsemprgwbn43vxpacp, 2026-07-28: a
      //                    contact on file since March told he was not listed.)
      //   not a surname    "Kristin at CalBlind Soils" -- the model puts the
      //                    company phrase in the surname slot. 10 of 385 lock
      //                    calls to 2026-07-31 do this; 4 returned new_contact.
      //                    (conv_...2mw8x1qb0sp9, 2026-07-31: duplicated Kristen
      //                    Dabela as "Kristin Dabela" at Cal Blend Soils.)
      //
      // Both are the same fact -- this token is not usable -- so drop it and reuse
      // the first-name-only path below rather than keeping a second, weaker copy
      // of that logic here. No parsing of company phrases is needed: a phrase that
      // is not a surname simply matches no surname, which lands right here.
      if (!first) return { status: 'new_contact' };
      const viaFirst = matchSpokenName(pool, first, null);
      // Never lock, even on a unique exact first name. The caller DID give a
      // surname and it did not match, which is equally consistent with someone
      // genuinely new who shares a first name with a contact on file. 'candidates'
      // makes her confirm ("I have a Tom on file -- is your last name Daus?");
      // 'locked' would make her assert. Precedent for not locking on a first name
      // against contrary evidence: Tanya -> Tony Whetstone, 2026-06-15.
      // Surname missed but a unique EXACT first name exists. Do not lock here
      // (the surname contradicts), but expose the sole candidate so the server
      // can lock it under S5 at a phone-verified company: "Martha Garcia" whose
      // surname token the file cannot match is the one Martha on file, and the
      // wrong answer there is the wrong colleague at the right company, not a
      // stranger. Fuzzy first names stay unliftable (Tanya -> Tony, 2026-06-15).
      if (viaFirst.status === 'locked') {
        return { status: 'candidates', count: 1, sole: viaFirst.contact, soleBasis: 'exact_first' };
      }
      return viaFirst;
    }
    const best = lastMatches.filter(x => x.d === lastMatches[0].d);
    if (best.length === 1) {
      const c = best[0].c;
      const exact = best[0].d === 0 && (!first || score(first, c, 'all') === 0);
      return { status: 'locked', contact: c, match: exact ? 'exact' : 'fuzzy' };
    }
    if (first) {
      const byFirst = best
        .map(x => ({ ...x, fd: score(first, x.c, 'all') }))
        .filter(x => x.fd <= threshold(first))
        .sort((a, b) => a.fd - b.fd);
      const bestFirst = byFirst.filter(x => x.fd === (byFirst[0]?.fd ?? Infinity));
      if (bestFirst.length === 1) {
        const x = bestFirst[0];
        return { status: 'locked', contact: x.c, match: x.d === 0 && x.fd === 0 ? 'exact' : 'fuzzy' };
      }
    }
    return { status: 'candidates', count: best.length, members: best.map(x => x.c) };
  }

  // First-name-only: a first name alone is too weak to fuzzy-lock. Short
  // names collide (Tanya/Tony, Jon/Jan) and there is no last name to anchor,
  // so a fuzzy match here would write confirmed_* against the wrong contact
  // (Tanya->Tony Whetstone, 2026-06-15). Lock only on a unique EXACT first
  // name; an in-threshold fuzzy match returns candidates so the agent gathers
  // a last name before committing identity.
  const firstMatches = pool
    .map(c => ({ c, d: score(first, c, 'all') }))
    .filter(x => x.d <= threshold(first))
    .sort((a, b) => a.d - b.d);
  const exact = firstMatches.filter(x => x.d === 0);
  if (exact.length === 0) {
    // A spelling of the same spoken name (Sherry for Sherie) is not a fuzzy
    // guess. Scanned over the whole pool: Cathie/Kathy is 3 edits yet one sound.
    // Exactly one such contact is reported as liftable; S5 decides.
    const variants = pool.filter(c => isSpellingVariant(first, c));
    if (variants.length === 1) {
      return { status: 'candidates', count: 1, sole: variants[0], soleBasis: 'spelling_variant' };
    }
  }
  if (firstMatches.length === 0) return { status: 'new_contact' };
  if (exact.length === 1) {
    return { status: 'locked', contact: exact[0].c, match: 'exact' };
  }
  if (exact.length === 0 && firstMatches.length === 1) {
    // A single in-threshold FUZZY first name. Tagged so no caller of this
    // function can ever lock it: short first names collide (Tanya -> Tony).
    return { status: 'candidates', count: 1, sole: firstMatches[0].c, soleBasis: 'fuzzy' };
  }
  const tied = exact.length > 1 ? exact : firstMatches;
  return { status: 'candidates', count: tied.length, members: tied.map(x => x.c) };
}

/**
 * True when the pool plainly holds the SAME person at more than one account:
 * first name and surname each within the usual threshold, different companyID.
 *
 * This is the 2026-07-28 finding stated precisely rather than as a blanket ban.
 * Gabe Nakash at 4728 and 761, Carol McAloney at 437/1322/6225 -- and the
 * spelling-variant flavour, Kristine Desbines (3895) and Kristine DesBiens
 * (5961), where an exact match on one spelling scores zero and the other does
 * not, so the name would silently pick which of her accounts the call lands on.
 *
 * A name cannot choose between someone and themselves. Only the company answer
 * can, so a lock over a pool like this is refused and the question falls
 * through. A name that is unique across the accounts is untouched.
 */
export function sameSoulAcrossAccounts(pool: PoolContact[], contact: PoolContact): boolean {
  const f = norm(contact.firstName), l = norm(contact.lastName);
  if (!f && !l) return false;
  return (pool || []).some(o => {
    if (o.id === contact.id) return false;
    if (o.companyID == null || contact.companyID == null) return false;
    if (o.companyID === contact.companyID) return false;
    const of = norm(o.firstName), ol = norm(o.lastName);
    const firstClose = !f || !of ? false : editDistance(f, of) <= threshold(f);
    const lastClose  = !l || !ol ? !l && !ol : editDistance(l, ol) <= threshold(l);
    return firstClose && lastClose;
  });
}

// ─── Placeholder-name detection (moved from mcp/server.ts 2026-08-15 so the ───
// ─── create-side guards can share it without an import cycle) ────────────────
// The model fills a parameter it thinks it needs rather than asking. The server
// cannot see the transcript, so it cannot tell in general whether a name was
// really spoken -- but a canonical placeholder is never a caller.
//
// DELIBERATELY NOT A LIST OF REAL NAMES. "Bruce Rideout" is a real customer and
// is not here; blocking it would refuse the actual person. Only names that no
// caller gives, and only as a complete first+last pair for the Smith/Doe forms,
// because Smith on its own is one of the commonest surnames we hold.
export const NON_NAME_TOKENS = new Set<string>([
  'unknown', 'unkown', 'none', 'null', 'na', 'n/a', 'test', 'testing',
  'caller', 'customer', 'client', 'user', 'anonymous', 'guest', 'someone',
  'firstname', 'lastname', 'first', 'last', 'sir', 'madam', 'nobody',
  // Request words (2026-10-22): a caller saying "Help" or "Operator" is asking
  // for something, not giving a name. conv_7801m5jc (10-22) locked on "Help".
  'help', 'operator', 'person', 'representative', 'rep', 'agent', 'human',
  'manager', 'support', 'billing', 'sales', 'receptionist', 'hello', 'hi',
]);

export const PLACEHOLDER_PAIRS = new Set<string>([
  'john smith', 'jane smith', 'john doe', 'jane doe', 'joe bloggs',
  'john q public', 'mary major', 'richard roe',
]);

/** True when the "spoken" name is a placeholder rather than something a caller said. */
export function isPlaceholderSpokenName(first?: string | null, last?: string | null): boolean {
  const f = String(first ?? '').toLowerCase().replace(/[^a-z ]+/g, '').trim();
  const l = String(last ?? '').toLowerCase().replace(/[^a-z ]+/g, '').trim();
  if (f && NON_NAME_TOKENS.has(f)) return true;
  if (l && NON_NAME_TOKENS.has(l)) return true;
  const pair = `${f} ${l}`.trim();
  return pair.length > 0 && PLACEHOLDER_PAIRS.has(pair);
}

// ─── Company-name-as-surname detection (S2, 2026-08-15) ─────────────────────
// "Alma South Hills Escrow" came one parameter from becoming a contact on
// 2026-08-10: the caller's company went into lastName and only the phone gate
// stopped the write. A surname is refused when it matches the target company's
// name, or when it ends in a corporate designator no person's surname carries.
//
// Kept deliberately narrow: "De La Cruz" and other real multi-word surnames
// must pass. Token containment fires only when EVERY surname token appears in
// the company name (>=2 tokens), which a coincidental shared surname cannot do.
const CORPORATE_DESIGNATORS = new Set<string>([
  'inc', 'incorporated', 'llc', 'llp', 'corp', 'corporation', 'ltd', 'company', 'co',
]);

export function isCompanyNameAsSurname(lastName?: string | null, companyName?: string | null): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const l = norm(String(lastName ?? ''));
  if (!l) return false;
  const lTokens = l.split(' ');
  if (CORPORATE_DESIGNATORS.has(lTokens[lTokens.length - 1])) return true;
  const c = norm(String(companyName ?? ''));
  if (!c) return false;
  if (l === c) return true;
  if (lTokens.length >= 2) {
    const cTokens = new Set(c.split(' '));
    if (lTokens.every(t => cTokens.has(t))) return true;
  }
  return false;
}

// ─── B12: organization-shaped surnames at LOCK time (2026-08-16) ─────────────
// Corpus analysis (STT_NAME_ANALYSIS, 2,525 calls): ~15 identity failures began
// with the caller's COMPANY landing in spoken_last -- "Elsa Big Bear Municipal
// Water District", "Jessica BB Tax and Accounting", "Taylor SFG Management".
// The matcher then compared an organization name against surnames and failed.
// S2 blocks this shape at create time; this catches it where it starts, so the
// first name alone can still lock (S5) and the caller never notices.
//
// Kept deliberately narrow, same doctrine as isCompanyNameAsSurname: real
// compound surnames must pass. "De La Cruz" (3 tokens), "Parrilla Marquez",
// "De Sigio III" all pass. Fires on: a corporate designator anywhere, 4+
// tokens, or a token that is essentially never a surname (management,
// accounting, municipal...). Single-token surnames never fire except pure
// designators, so Church, Wells, and Marine the person stay reachable.
const ORG_ONLY_TOKENS = new Set<string>([
  'and', 'management', 'accounting', 'consulting', 'solutions', 'associates',
  'enterprises', 'industries', 'municipal', 'district', 'escrow', 'insurance',
  'realty', 'properties', 'staffing', 'logistics', 'systems', 'technologies',
  'services', 'group',
]);

export function isOrgShapedSurname(lastName?: string | null, companyName?: string | null): boolean {
  if (isCompanyNameAsSurname(lastName, companyName)) return true;
  const norm = String(lastName ?? '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!norm) return false;
  const tokens = norm.split(' ');
  if (tokens.length >= 4) return true;
  if (tokens.length >= 2 && tokens.some(t => ORG_ONLY_TOKENS.has(t))) return true;
  return false;
}

export const ORG_SURNAME_GUIDANCE =
  'The last name received is shaped like an organization name rather than a ' +
  'family name, so the match ran on the first name alone. Keep the ' +
  'organization as company context if useful, ask for the caller\'s own last ' +
  'name, then lock again with it.';

// ─── S5: sole-candidate lock at a verified company (2026-08-15) ──────────────
// Policy, not matching: the matcher reports; this decides. At a company the
// PHONE already vouched for (prelock, phone-resolved, or caller-confirmed
// search result), exactly one candidate whose FIRST name matched exactly IS
// the caller -- the wrong answer picks the wrong colleague at the right
// company, never a stranger. Measured 2026-08-11..14: the four worst identity
// calls (165s avg, 3 never locked, incl. both Covina Valley calls) were all
// candidates count:1 at a verified company.
//
// Deliberately NOT lifted: fuzzy first names (Tanya -> Tony wrote a ticket to
// the wrong man, 2026-06-15) and multi-candidate ties. A caller who gave no
// surname can still reach this via the matcher's locked path for unique exact
// first names -- that is the matcher's call, not this one.
export function soleCandidateLock(verdict: MatchVerdict): PoolContact | null {
  if (verdict.status !== 'candidates') return null;
  if (verdict.count !== 1 || !verdict.sole) return null;
  return verdict.soleBasis === 'exact_first' || verdict.soleBasis === 'spelling_variant' ? verdict.sole : null;
}

// ─── S4: a retry that cannot change the answer is not asked for (2026-08-15) ─
// The candidates guidance used to instruct "ask the caller to confirm or spell
// their name, then lock again" -- but byte-identical input is deterministic.
// Five byte-identical multi-sends in two days (conv_8101 x3, conv_6501/8301/
// 1201 x2) prove the loop cannot converge; the Covina caller burned 175s and
// 247s in it and said "I wanna strangle this lady." A repeated identical
// attempt gets a decision, not another ask.
export const REPEAT_CANDIDATES_GUIDANCE =
  'This result is settled for the details given. Move forward with what the ' +
  'caller needs — answer, transfer, or take a message — and handle records per ' +
  'UNVERIFIED INTAKE.';

export const REPEAT_NEW_CONTACT_GUIDANCE =
  'This result is settled. Offer Identity Capture per the SOP now, or move ' +
  'forward with what the caller needs and let the closure record who called.';

/** Tracks identical lock attempts inside a short window (one conversation). */
export class RepeatedLockAttempts {
  private seen = new Map<string, number>();
  constructor(private ttlMs = 600_000, private maxEntries = 1000) {}
  private ts = new Map<string, number>();

  static key(callerPhone: string, companyId: unknown, first: string, last: string): string {
    const n = (x: unknown) => String(x ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
    return [n(callerPhone), n(companyId), n(first), n(last)].join('|');
  }

  /** Returns how many times this exact attempt has been seen before (0 = first). */
  countAndRecord(key: string): number {
    const now = Date.now();
    const last = this.ts.get(key) ?? 0;
    if (now - last > this.ttlMs) this.seen.delete(key);
    if (this.seen.size >= this.maxEntries && !this.seen.has(key)) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) { this.seen.delete(oldest); this.ts.delete(oldest); }
    }
    const prior = this.seen.get(key) ?? 0;
    this.seen.set(key, prior + 1);
    this.ts.set(key, now);
    return prior;
  }
}

// ─── Distance-to-pool as computable confidence (2026-08-15, Brian) ───────────
// ElevenLabs exposes no STT confidence, and re-saying a name mostly reproduces
// the same transcription (five byte-identical lock attempts across two Covina
// calls). What we CAN measure is whether the spoken name sits just outside
// match range of someone on file -- the "Tom Daus heard as Tom Dev" class --
// versus nowhere near anyone, the genuinely-new-caller class. The first earns
// a spelling request (an independent channel); the second earns no re-ask at
// all.
export function nearestSurnameDistance(pool: PoolContact[], spokenLast?: string | null): number {
  const l = String(spokenLast ?? '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  if (!l || pool.length === 0) return Infinity;
  let best = Infinity;
  for (const c of pool) {
    const toks = String(c.lastName ?? '').toLowerCase().replace(/[^a-z]+/g, ' ').split(' ').filter(Boolean);
    for (const t of toks) best = Math.min(best, editDistance(l, t));
  }
  return best;
}

/** True when the spoken surname is a whisker outside match range of someone on file. */
export function isNearMissSurname(pool: PoolContact[], spokenLast?: string | null): boolean {
  const l = String(spokenLast ?? '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  if (!l) return false;
  const d = nearestSurnameDistance(pool, l);
  const t = threshold(l);
  return d > t && d <= t + 2;
}

// ─── Tech-name guard: the caller gave OUR OWN tech's name to the lock ────────
// (2026-08-17.) Measured cost: Kim Braun (OES) asked "Can I speak to Jason
// Miller?" on 2026-08-03 14:27 and the lock received {"spoken_first":"Jason",
// "spoken_last":"Miller"} -- the person she wanted to REACH, not the person
// speaking. 68 seconds and a spelling detour later she repeated the request
// verbatim. Same defect class as conv_1701 (08-12), where the caller said
// "Mark Salipour" meaning the target and was then addressed as Mark.
//
// The lock is for the person SPEAKING. When the submitted name is one of our
// own phone-routable techs, the overwhelmingly likely reading is "that is who
// they want", so the guard redirects instead of matching. Exact-normalized
// match on BOTH names, nothing fuzzy: firing this on a mishearing would block
// a real caller, and a full first+last collision with the roster by accident
// is rare enough to handle via the pool-vouch exemption in the handler (a
// genuine customer named Jason Miller exists at the caller's company -> the
// guard stands down, same shape as the placeholder guard's exemption).
export interface RosterTech {
  firstName?: string | null;
  lastName?: string | null;
  officeExtension?: string | null;
}

export function spokenNameMatchesTech(
  spokenFirst: string | null | undefined,
  spokenLast: string | null | undefined,
  roster: RosterTech[],
): RosterTech | null {
  const f = norm(spokenFirst);
  const l = norm(spokenLast);
  // Both names required: a bare "Jason" is an ordinary caller first name and
  // the lock legitimately accepts it (a third of real locks are first-name
  // only, and S5 depends on them). The misattribution signature -- every
  // observed instance, 08-03 and conv_1701 -- is a FULL name arriving as the
  // caller's identity. First-name-only tech requests were observed routing
  // correctly to lookup_tech_status four times (05-28, 06-05, 08-17 x2).
  if (!f || !l) return null;
  // Bounded fuzzy on BOTH names, same thresholds lookup_tech_status uses
  // (STT produced "Reina" for "Reyna" there; exact-only would miss "Millar"
  // for "Miller" here). Joint requirement keeps accidental hits rare, and
  // the handler's repeat stand-down breaks any false-positive loop: a caller
  // who repeats the same name is claiming it as their own.
  for (const t of roster) {
    if (!t) continue;
    const tf = norm(t.firstName);
    const tl = norm(t.lastName);
    if (!tf || !tl) continue;
    if (editDistance(f, tf) <= threshold(tf) && editDistance(l, tl) <= threshold(tl)) return t;
  }
  return null;
}

// Affirmative-only by CVIT best practice: says what to do, not what to avoid.
// No rationale clauses adjacent to quoted lines: Brian's 2026-08-20 test call
// had her speak "so I can note who is calling" aloud -- she narrates whatever
// sits next to the words she is given to say.
export const TECH_NAME_GUIDANCE =
  'That is a member of our team, so treat this as the person the caller wants ' +
  'to reach. Keep helping with exactly that: check availability with the ' +
  'tech-status tool and arrange the transfer or a message. Ask: "And may I ' +
  'have your name?" Then lock again with the caller\'s own name. If they ' +
  'answer with this same name, it is their own \u2014 the next lock will ' +
  'accept it.';

// ─── Who-is-who completion (2026-08-18, Brian) ───────────────────────────────
// The rule the whole system now follows: a name never becomes a fact -- never
// filed, never spoken -- until it has been checked against both lists (our
// ~10-tech roster, and the contacts at the caller's account). Language picks
// which check runs first; it never finalizes. A wrong guess costs one
// clarifying question, not a wrong name in Autotask or said aloud.

/**
 * Lone FIRST name that uniquely matches a tech's first name. Exact-normalized
 * only, and only meaningful when the lock has ALREADY failed to find the
 * caller (no_record / new_contact): an unknown caller whose single offered
 * word is one of our techs' first names is far more likely asking FOR them
 * ("Calling for Brian", 2026-08-18 09:50 -- caller lost after being filed as
 * a Brian we did not have). Never consulted when a lock succeeds, so
 * first-name locks (a third of all locks, S5) are untouched by construction.
 */
export function loneFirstTechMatch(
  spokenFirst: string | null | undefined,
  spokenLast: string | null | undefined,
  roster: RosterTech[],
): RosterTech | null {
  const f = norm(spokenFirst);
  const l = norm(spokenLast);
  if (!f || l) return null;                      // lone first names only
  const hits = roster.filter(t => norm(t?.firstName) === f);
  return hits.length === 1 ? hits[0] : null;      // unique, or stay silent
}

export function targetOrSelfGuidance(first: string): string {
  const n = String(first || 'that person').trim();
  return `No record was found for the caller, and "${n}" is also the first name of a member ` +
    `of our team. Ask: "Just to be sure — are you trying to reach ${n}, or is ${n} your ` +
    `name?" To reach ${n}, use the tech-status tool. If it is the caller's own name, ask for ` +
    `their last name and call this tool again with it.`;
}

export function bothListsGuidance(fullName: string): string {
  const n = String(fullName || 'that name').trim();
  return `"${n}" is both a member of our team and a contact at this account. Ask: "Is that ` +
    `your name, or the person you're trying to reach?" If it is the caller's own name, call ` +
    `this tool again with the same name and it will be accepted. To reach our ${n}, use the ` +
    `tech-status tool.`;
}

/**
 * The home-or-business seam, business side. "Home"-shaped answers already
 * resolve (matchSpokenCompany's residential regex). A "business"-shaped
 * answer is an ANSWER to the binary, not a company name -- matching it
 * against company names returned company_no_match on 2/2 organic attempts
 * (2026-08-17 08:49, 13:39). Whole-answer match only, so real company names
 * containing these words ("Innovative Display Works") are unaffected.
 */
const BUSINESS_LITERAL = new Set([
  'business', 'a business', 'my business', 'the business', 'its a business', 'it is a business',
  'for business', 'business account', 'work', 'for work', 'my work', 'office', 'the office',
  'my office', 'company', 'a company', 'my company', 'the company', 'yes business',
]);
export function isBusinessLiteralAnswer(s: string | null | undefined): boolean {
  const n = String(s ?? '').toLowerCase().replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();
  return BUSINESS_LITERAL.has(n);
}

export const BUSINESS_LITERAL_GUIDANCE =
  'Good — it is a business. Ask: "What is the company name?" and call this tool again ' +
  'passing the answer verbatim as spoken_company.';

// Renamed and reworded 2026-08-30 (Brian). This string used to restate the
// home-or-business binary word for word, which the Twilio caller_context also
// carries -- two copies of one sentence in two codebases, which is how the
// 2026-08-18 C1 conflict happened.
//
// The binary belongs to the FIRST ask, where the webhook can see whether the
// accounts split home from business (measured 3 May - 30 Aug: 117 of 185 do,
// 64 are two businesses, 4 two personal). This guidance only ever speaks on a
// RE-ask, after the first question has already been put and failed. At that
// point asking which company is always valid, so it no longer needs to know
// the binary exists. One layer owns the binary; this one gets shorter.
export const AMBIGUOUS_COMPANY_GUIDANCE =
  'This phone is on file at more than one account, so no spoken name can resolve it. Ask ' +
  'exactly: "Which company is this call about?" and pass the answer verbatim as ' +
  'spoken_company; a caller whose account is personal will say so, and that resolves too. ' +
  'Two attempts maximum, then help the caller anyway and record the call as UNVERIFIED ' +
  'INTAKE on companyID 0.';

/** Exact-normalized full-name equality with a roster tech. The both-lists
 * question is only asked when the names genuinely collide to a human ear:
 * replay of 515 real lock calls (2026-08-18) found "Aaron Mills" -- a real
 * customer, exact contact lock -- inside fuzzy range of Jason Miller. Fuzzy
 * resemblance + an exact contact lock means the contact wins silently. */
export function spokenEqualsTech(
  spokenFirst: string | null | undefined,
  spokenLast: string | null | undefined,
  tech: RosterTech | null | undefined,
): boolean {
  if (!tech) return false;
  const f = norm(spokenFirst), l = norm(spokenLast);
  return Boolean(f && l && f === norm(tech.firstName) && l === norm(tech.lastName));
}

// ─── First-name near-miss (2026-08-20, Brian's live test call) ───────────────
// "err... Tom" arrived from STT as the single token "Kirtom" -- three edits
// from Tom, at an account with a handful of contacts including a Tom. The
// distance-aware design (2026-08-15) only ever contemplated surnames, and its
// guidance was defined but never wired. This is the lone-first twin: outside
// match range (would have locked otherwise) but within threshold+2 of a first
// name or goes-by on file, so spelling is the one channel that adds signal.
export function nearestFirstNameDistance(pool: PoolContact[], spokenFirst?: string | null): number {
  const f = String(spokenFirst ?? '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  if (!f || pool.length === 0) return Infinity;
  let best = Infinity;
  for (const c of pool) {
    for (const field of [c.firstName, c.middleInitial]) {
      const toks = String(field ?? '').toLowerCase().replace(/[^a-z]+/g, ' ').split(' ').filter(Boolean);
      for (const t of toks) best = Math.min(best, editDistance(f, t));
    }
  }
  return best;
}

/** True when a lone spoken first name is a whisker outside match range of a first name on file. */
export function isNearMissFirstName(pool: PoolContact[], spokenFirst?: string | null): boolean {
  const f = String(spokenFirst ?? '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  if (!f) return false;
  const d = nearestFirstNameDistance(pool, f);
  const t = threshold(f);
  return d > t && d <= t + 2;
}

// ─── Namesake rider (2026-08-21, Brian's "Brian, please" call) ───────────────
// A lone first name that LOCKS a contact and is also a unique tech first name
// stays locked -- the customer list decides, as always. But the roster gets to
// annotate: 51 companies have a Brian, 120 a David, and "get me David" from
// one of them files the caller as their own colleague with no signal anything
// went sideways. The rider is the receptionist's mental note: filed as the
// visitor, ready to pivot if the next sentence says they MEANT our David.
// No extra question is ever asked; a correct lock costs nothing.
export function techNamesakeRider(techFirst: string): string {
  const n = String(techFirst || 'them').trim();
  return `Note: ${n} is also the first name of a member of our team. If the caller was ` +
    `asking to reach our ${n} rather than giving their own name, use the tech-status ` +
    `tool for that, and lock again when the actual caller gives their name.`;
}

// ─── Greeting decision at LOCK time (2026-08-30) ─────────────────────────────
// The locked verdict shipped without a guidance field while every other verdict
// had one. With nothing telling her how to speak a successful lock, the agent
// read the field name back to the caller: "I have you locked in", 31 times in
// one week's 913 agent turns, plus "in our system" 21 and "pulled up" 16.
//
// Filling that gap needs one decision: is the name news to the caller? Across
// all 81 locked verdicts on the current agent, 80% were the agent repeating a
// name the caller had given one second earlier. The remaining 20% split into
// the record differing from what she heard (12%) and no name spoken at all
// (7%) -- both worth saying, the first as confirmation and the second as the
// caller's chance to correct a phone-only match.
//
// The comparison must be PHONETIC. Edit distance is wrong in both directions
// here: Sarah/Sara is one edit and inaudible, while Eanya/Tanya is also one
// edit and plainly a different name to the ear. Soundex separates every case
// observed in the corpus.
const SOUNDEX_CODES: Record<string, string> = {
  b: '1', f: '1', p: '1', v: '1',
  c: '2', g: '2', j: '2', k: '2', q: '2', s: '2', x: '2', z: '2',
  d: '3', t: '3',
  l: '4',
  m: '5', n: '5',
  r: '6',
};

// A successful lock used to carry no guidance at all, so the agent invented her
// own line and what she invented was the field name: "I have you locked in."
// These two say what to do instead. Which one ships is decided by nameIsNews,
// server-side; the agent is never asked to judge whether her own greeting is
// worth saying.
export const LOCKED_SKIP_GUIDANCE =
  'Go straight to what they called about.';
export const LOCKED_GREET_GUIDANCE =
  'Greet them by first name, then go to what they called about.';
// Locked from the company alone (2026-12-09, Brian): the caller has not said a
// name, so the greet line above contradicted the prompt (a name enters the call
// only from the caller). Ivy asked anyway on 16 of 19 such locks; on 11-17 the
// name she got was not the contact the company matched.
export const LOCKED_ASK_NAME_GUIDANCE =
  'They have not said their name. Ask who you are speaking with, and use no name on file. ' +
  "If the name they give is not this contact's, call again with that name and this company_id.";

/** The locked verdict's opening line. No name heard: ask for it, never greet with one on file. */
export function lockedGreeting(spokenFirst?: string | null, speakName?: string | null): string {
  if (!String(spokenFirst ?? '').trim()) return LOCKED_ASK_NAME_GUIDANCE;
  return nameIsNews(spokenFirst, speakName) ? LOCKED_GREET_GUIDANCE : LOCKED_SKIP_GUIDANCE;
}

/** Does the name the caller gave fit this one contact? Same matcher as the pool lock. */
export function spokenNameFitsContact(contact: PoolContact | null | undefined, spokenFirst?: string | null, spokenLast?: string | null): boolean {
  if (!contact) return false;
  return matchSpokenName([contact], spokenFirst, spokenLast).status === 'locked';
}

/** Standard four-character Soundex. Empty string for input with no letters. */
export function soundex(value?: string | null): string {
  const s = String(value ?? '').toLowerCase().replace(/[^a-z]/g, '');
  if (!s) return '';
  let out = s[0].toUpperCase();
  let previous = SOUNDEX_CODES[s[0]] ?? '';
  for (const ch of s.slice(1)) {
    const code = SOUNDEX_CODES[ch] ?? '';
    if (code && code !== previous) out += code;
    // h and w are transparent: they do not reset the previous code, so
    // "Ashcraft" keeps a single 2. Vowels do reset it.
    if (ch !== 'h' && ch !== 'w') previous = code;
    if (out.length === 4) break;
  }
  return (out + '000').slice(0, 4);
}

/**
 * Would greeting the caller by name tell them something they do not already
 * know? True when no name was spoken (the phone or the account resolved them,
 * so the name is news and their cue to correct it), or when the name the agent
 * is about to SAY sounds different from the one she heard.
 *
 * Only the first name is compared, because the first name is all she says.
 */
export function nameIsNews(spokenFirst?: string | null, speakName?: string | null): boolean {
  const heard = String(spokenFirst ?? '').trim();
  if (!heard) return true;
  const saying = String(speakName ?? '').trim();
  if (!saying) return false;
  return soundex(saying) !== soundex(heard);
}

// ─── Ticket-number searches require the whole number (2026-08-31) ────────────
// autotask_search_tickets does beginsWith on ticketNumber with no company
// filter, so a date prefix returned every ticket created that day across the
// tenant, customer names in the titles, to any caller. On 2026-08-31 13:09 a
// caller who was never identified said "Ticket T20260831." and got 25 rows;
// 20 seconds later a note meant for his own ticket also landed on the first row
// of that list, another customer's. Enumeration was never the intent -- the
// prefix exists so a caller with a partial number can find their ticket -- but
// nothing enforced the difference.
//
// Normalising rather than merely validating, because the corpus shows the
// caller's own punctuation does not survive speech: "T202606090005" appeared
// twice, a complete number with the "point" dropped by STT. Those two searches
// return nothing today, since beginsWith against a stored "T20260609.0005"
// cannot match. So this fixes a silent miss as well as closing the hole.
const TICKET_NUMBER = /^t?(\d{8})\D?(\d{4})$/i;

/**
 * Canonical "T########.####" for a spoken ticket number, or null when what was
 * given is not a whole one. Punctuation and spacing are ignored; the digits
 * decide.
 */
export function normalizeTicketNumber(spoken?: string | null): string | null {
  const raw = String(spoken ?? '').trim();
  if (!raw) return null;
  const m = TICKET_NUMBER.exec(raw.replace(/[\s–—]/g, ''));
  return m ? `T${m[1]}.${m[2]}` : null;
}

export const PARTIAL_TICKET_GUIDANCE =
  'A ticket lookup needs the whole number, both the date part and the four ' +
  'digits after it. Ask the caller for the rest of it, then call again. ' +
  'Nothing was looked up, so there is nothing to tell them yet.';

// ─── A contact_id lock must agree with the name the caller gave (2026-09-30) ──
//
// conv_4001m3dcbaede4rvxjnnybgfq2p9 (09-25): a caller who had said "Rebecca",
// unknown phone, unknown company, was locked by contact_id as a different
// person at a different company and then read that company's open ticket.
// The id path did no corroboration at all: any valid id became a lock. The
// cheapest check that would have refused it is the one the greeting already
// uses -- does the record's first name sound like the one she heard? Phone is
// deliberately not part of this: Autotask phone data is uneven, and the name
// is enough to separate Rebecca from Billy.

export const ID_LOCK_NAME_REQUIRED_GUIDANCE =
  'Pass spoken_first with contact_id: the first name the caller gave this call.';
export const ID_LOCK_NAME_MISMATCH_GUIDANCE =
  'That record is not the caller. Continue the identity flow with the name the caller gave.';

/**
 * True when the spoken first name sounds like the record's first name or
 * goes-by name. An empty spoken name is answered with a request for it (see
 * ID_LOCK_NAME_REQUIRED_GUIDANCE), not a match.
 */
export function idLockNameAgrees(spokenFirst?: string | null, recordFirst?: string | null, recordGoesBy?: string | null): boolean {
  const heard = soundex(spokenFirst);
  if (!heard) return false;
  return heard === soundex(recordFirst) || (Boolean(recordGoesBy) && heard === soundex(recordGoesBy));
}

// ─── Phone tiebreak (2026-10-06) ────────────────────────────────────────────
//
// Two or more contacts at a company match the spoken name. If exactly one of
// them carries the phone the call is coming from, that is the caller. The
// phone only chooses among people the caller's own name already matched; it
// never adds anyone. Twilio's caller ID is the trusted side; Autotask phone
// fields are messy, so they are reduced to digits and compared on the last
// ten. "Unknown", blanks and short values never match. A phone shared by two
// candidates (an office line) breaks nothing and the ask goes on as before.
// conv_y5n26kr7 (10-02): two Sara Coumans records at one company, six lock
// calls, a spelling, and both records' email domains read aloud.

export function phoneKey(value?: string | null): string {
  const d = String(value ?? '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : '';
}

export function phoneTiebreak(verdict: MatchVerdict, callerPhone?: string | null): PoolContact | null {
  if (verdict.status !== 'candidates' || !verdict.members || verdict.members.length < 2) return null;
  const caller = phoneKey(callerPhone);
  if (!caller) return null;
  const hits = verdict.members.filter((c: any) =>
    [c.phone, c.mobilePhone, c.alternatePhone].some(p => phoneKey(p) === caller));
  return hits.length === 1 ? hits[0] : null;
}
