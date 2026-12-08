// ─── Call-back rider on a successful lock (2026-12-03, Brian) ────────────────
//
// T20261201.0041 (Office & Ergonomic Solutions): the caller rang at 11:43,
// 11:49 and 12:02, each time asking for tech support. On the second and third
// calls Ivy locked her, then asked what the issue was again, though it was
// already on the ticket from minutes earlier. Replay of 11-03..12-03: 49
// same-matter call-backs within 30 minutes, Ivy re-asked the issue on 26.
//
// The re-ask follows the binding rule (prompt WHAT, 2026-11-02): a call joins
// open work only when the caller describes that ticket's issue. That rule
// stays. This adds one fact at lock time: this contact's last Ivy call, minutes
// ago, is on ticket X. With it, "tech support" or "same thing" binds without a
// second description, and anything different is still new work.
//
// Signal: an Ivy closure note ("Ivy Call Closure Update") written in the last
// 30 minutes on one of this contact's own open tickets. Read from Autotask
// inside each lock request; nothing is kept between calls (Brian, 2026-12-07:
// each call stays independent).
//
// Speed (v2, 2026-12-07): v1 ran a Tickets query (~1.0 s) after the contact was
// known, adding ~0.4 s to the median lock. Now the lookup starts when the lock
// request arrives, in parallel with contact matching: recent closure notes
// across the tenant (a handful at most), then one query for their tickets
// (12-08: a GET per ticket in parallel drew 429s from Autotask).
// By the time a contact locks it is usually done; the lock waits at most 1.0 s
// more. Filtering to the locked contact happens on that result, so another
// caller's ticket is never in the answer. v1 also read only a ticket's first 25
// notes, oldest first; the note query is now filtered by title and time.
//
// Per contact, never per company (the company-level trigger was rejected
// 2026-11-24). Fail-soft: any error or timeout returns null and the lock is
// exactly what it was before.

export const CALLBACK_WINDOW_MINUTES = 30;
export const CLOSURE_NOTE_TITLE = 'Ivy Call Closure Update';
const WINDOW_MS = CALLBACK_WINDOW_MINUTES * 60_000;
const CLOSED_STATUSES = new Set([5, 20]); // Complete, RMM Complete (CLOSED_TICKET_STATUSES)
const MAX_TICKETS = 5;

export interface RecentCallback {
  ticketId: number;
  ticketNumber: string;
  minutesAgo: number;
}

export interface RecentClosure {
  ticketId: number;
  ticketNumber: string;
  contactID: number;
  open: boolean;
  at: number;
}

export interface CallbackDeps {
  /** Ticket notes with this title created at or after sinceIso, any ticket. */
  recentNotes(title: string, sinceIso: string): Promise<any[]>;
  /** One query for all ids (a GET per id tripped Autotask's 429 limit, 12-08). */
  ticketsByIds(ticketIds: number[]): Promise<any[]>;
}

/**
 * Started when a lock request arrives, before the contact is known. Returns
 * every ticket an Ivy call closed onto in the window, newest closure per
 * ticket, with the ticket's contact and open state. [] on any failure.
 */
export async function prefetchRecentClosures(deps: CallbackDeps, nowMs: number = Date.now()): Promise<RecentClosure[]> {
  try {
    const sinceMs = nowMs - WINDOW_MS;
    const notes = await deps.recentNotes(CLOSURE_NOTE_TITLE, new Date(sinceMs).toISOString());
    const latest = new Map<number, number>();
    for (const n of notes || []) {
      const id = Number(n?.ticketID ?? n?.ticketId);
      const at = Date.parse(n?.createDateTime ?? '');
      if (!(id > 0) || !Number.isFinite(at) || at < sinceMs || at > nowMs || n?.title !== CLOSURE_NOTE_TITLE) continue;
      if (at > (latest.get(id) ?? 0)) latest.set(id, at);
    }
    const ids = [...latest.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_TICKETS);
    if (ids.length === 0) return [];
    const byId = new Map<number, any>();
    for (const t of (await deps.ticketsByIds(ids.map(([id]) => id))) || []) byId.set(Number(t?.id), t);
    const out: RecentClosure[] = [];
    ids.forEach(([id, at]) => {
      const t = byId.get(id);
      if (!t || !t.ticketNumber) return;
      out.push({
        ticketId: id,
        ticketNumber: String(t.ticketNumber),
        contactID: Number(t.contactID),
        open: !CLOSED_STATUSES.has(Number(t.status)),
        at,
      });
    });
    return out;
  } catch {
    return [];
  }
}

/** This contact's one open ticket from the prefetch, or null. Two tickets: null. */
export function pickCallback(closures: RecentClosure[], contactId: number | null | undefined, nowMs: number = Date.now()): RecentCallback | null {
  const id = Number(contactId);
  if (!(id > 0)) return null;
  const mine = (closures || []).filter(c => c.contactID === id && c.open && nowMs - c.at <= WINDOW_MS && c.at <= nowMs);
  if (mine.length !== 1) return null;
  const c = mine[0];
  return { ticketId: c.ticketId, ticketNumber: c.ticketNumber, minutesAgo: Math.max(1, Math.round((nowMs - c.at) / 60_000)) };
}

/** One instruction appended to the lock guidance. The ticket topic is never in it. */
export function callbackRider(hit: RecentCallback): string {
  const ago = hit.minutesAgo === 1 ? '1 minute' : `${hit.minutesAgo} minutes`;
  return `They called about ${ago} ago, and that call is on their ticket ${hit.ticketNumber} (id ${hit.ticketId}). ` +
    `When they say what they need in any words, or that it is the same thing, that is their reason: do not ask them to describe the issue again. ` +
    `When they only ask for a person, ask only whether this is about their earlier call; a yes is their reason. ` +
    `Add a short note to that ticket with anything new they said, then route as usual. ` +
    `Something different is new work. Do not say the ticket's topic.`;
}

/** Waits for this request's prefetch at most timeoutMs more. */
export async function callbackRiderFor(
  prefetch: Promise<RecentClosure[]> | null | undefined,
  contactId: number | null | undefined,
  timeoutMs = 1000,
  nowMs?: number,
): Promise<string | null> {
  if (!prefetch) return null;
  try {
    const closures = await Promise.race([
      prefetch,
      new Promise<RecentClosure[]>(resolve => {
        const t = setTimeout(() => resolve([]), timeoutMs);
        (t as any).unref?.();
      }),
    ]);
    const hit = pickCallback(closures, contactId, nowMs ?? Date.now());
    return hit ? callbackRider(hit) : null;
  } catch {
    return null;
  }
}
