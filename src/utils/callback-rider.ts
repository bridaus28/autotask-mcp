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
// Signal: an Ivy closure note ("Ivy Call Closure Update", written by
// /call-closure) on one of this contact's own open tickets in the last 30
// minutes. Durable in Autotask, so restarts lose nothing. Per contact, never
// per company (the company-level trigger was rejected 2026-11-24).
//
// Fail-soft: any error, a slow lookup, or more than one ticket in the window
// returns null and the lock is exactly what it was before.

export const CALLBACK_WINDOW_MINUTES = 30;
export const CLOSURE_NOTE_TITLE = 'Ivy Call Closure Update';

export interface RecentCallback {
  ticketId: number;
  ticketNumber: string;
  minutesAgo: number;
}

export interface CallbackDeps {
  searchTickets(opts: Record<string, unknown>): Promise<any[]>;
  searchTicketNotes(ticketId: number): Promise<any[]>;
}

/** This contact's open ticket that an Ivy call closed onto in the window, or null. */
export async function findRecentCallback(
  deps: CallbackDeps,
  contactId: number | null | undefined,
  nowMs: number = Date.now(),
): Promise<RecentCallback | null> {
  const id = Number(contactId);
  if (!Number.isFinite(id) || id <= 0) return null;
  const sinceMs = nowMs - CALLBACK_WINDOW_MINUTES * 60_000;

  const tickets = await deps.searchTickets({
    contactID: id,
    lastActivityAfter: new Date(sinceMs).toISOString(),
    excludeClosed: true,
    pageSize: 10,
  });
  const own = (tickets || []).filter(t => Number(t?.contactID) === id && Number(t?.id) > 0);
  if (own.length === 0) return null;

  const hits: RecentCallback[] = [];
  for (const t of own.slice(0, 5)) {
    const notes = await deps.searchTicketNotes(Number(t.id));
    let latest = 0;
    for (const n of notes || []) {
      if (n?.title !== CLOSURE_NOTE_TITLE) continue;
      const at = Date.parse(n?.createDateTime ?? '');
      if (Number.isFinite(at) && at >= sinceMs && at <= nowMs && at > latest) latest = at;
    }
    if (latest) {
      hits.push({
        ticketId: Number(t.id),
        ticketNumber: String(t.ticketNumber ?? ''),
        minutesAgo: Math.max(1, Math.round((nowMs - latest) / 60_000)),
      });
    }
  }
  // Two different tickets in half an hour: guessing is worse than asking.
  return hits.length === 1 && hits[0].ticketNumber ? hits[0] : null;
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

/** Lookup bounded by a timeout so a slow Autotask never delays the lock. */
export async function callbackRiderFor(
  deps: CallbackDeps,
  contactId: number | null | undefined,
  timeoutMs = 1500,
  nowMs: number = Date.now(),
): Promise<string | null> {
  try {
    const hit = await Promise.race([
      findRecentCallback(deps, contactId, nowMs),
      new Promise<null>(resolve => {
        const t = setTimeout(() => resolve(null), timeoutMs);
        (t as any).unref?.();
      }),
    ]);
    return hit ? callbackRider(hit) : null;
  } catch {
    return null;
  }
}
