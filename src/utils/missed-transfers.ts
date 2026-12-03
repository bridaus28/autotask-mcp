// ─── Unanswered earlier transfers in the closure report (2026-12-03, Brian) ──
//
// T20261201.0041: the caller's 11:43 and 11:50 transfers to Business Support
// each rang 4 minutes with no answer; the closure notes said only "Transferred
// To: Business Support". Replay of 11-03..12-03: 27 of 49 same-matter
// call-backs followed an unanswered transfer. Brian chose to tell staff, not
// the caller (a tech may already have called back; Ivy can't know).
//
// The closure report now lists this caller number's unanswered queue entries
// earlier the same Pacific day, from 1Stream GetCallLogs. Staff-only (closure
// notes are publish 2). Read-only. No key, a slow 1Stream, or any error: no
// line, and the report is exactly what it was before.
//
// 1Stream notes: HourNumber/MinuteNumber are Pacific; the /Date() offsets in
// ActualStartTime are wrong, so they are not used. Status is 'answered' or
// 'unanswered'. A call's row appears when the call ends, so the current call
// is never in the list.

const BASE = 'https://portal.1stream.com/api/ClientAccess.svc/GetCallLogs';
const TZ = 'America/Los_Angeles';

export interface CallLogRow {
  Inbound?: string;
  OriginatedBy?: string;
  QueueName?: string;
  Status?: string;
  QueueWaitSeconds?: number;
  HourNumber?: number;
  MinuteNumber?: number;
}

export function e164(phone: string | null | undefined): string {
  const d = String(phone ?? '').replace(/\D/g, '');
  return d.length >= 10 ? `+1${d.slice(-10)}` : '';
}

/** Pacific calendar date (YYYY-MM-DD) and minute of day for a timestamp. */
export function pacific(ms: number): { date: string; minute: number } {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute) };
}

function clock(minuteOfDay: number): string {
  const h = Math.floor(minuteOfDay / 60), m = minuteOfDay % 60;
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

/** One closure line, or null when there is nothing to say. */
export function missedTransferLine(rows: CallLogRow[], callerPhone: string, callStartMs: number): string | null {
  const caller = e164(callerPhone);
  if (!caller) return null;
  const startMinute = pacific(callStartMs).minute;
  const missed = (rows || [])
    .filter(r => r.Inbound === 'True' && r.Status === 'unanswered' && String(r.QueueName ?? '').trim())
    .filter(r => e164(r.OriginatedBy) === caller)
    .map(r => ({ minute: Number(r.HourNumber) * 60 + Number(r.MinuteNumber), wait: Number(r.QueueWaitSeconds) || 0 }))
    .filter(r => Number.isFinite(r.minute) && r.minute < startMinute)
    .sort((a, b) => a.minute - b.minute)
    .slice(-3);
  if (missed.length === 0) return null;
  const parts = missed.map(m => m.wait >= 60 ? `${clock(m.minute)} (rang ${Math.round(m.wait / 60)} min)` : clock(m.minute));
  return `Earlier transfer${missed.length > 1 ? 's' : ''} today not answered: ${parts.join(', ')}.`;
}

/** Today's (Pacific) call log, or [] on any failure. */
export async function fetchCallLogsForDay(apiKey: string, callStartMs: number, timeoutMs = 3000): Promise<CallLogRow[]> {
  if (!apiKey) return [];
  const day = pacific(callStartMs).date;
  const next = new Date(Date.parse(`${day}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const url = `${BASE}?pageNumber=1&pageSize=500&startDate=${day}&endDate=${next}`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { Authorization: apiKey }, signal: ctl.signal });
    if (!res.ok) return [];
    const body: any = await res.json();
    return Array.isArray(body?.LogDetails) ? body.LogDetails : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function missedTransferLineFor(apiKey: string, callerPhone: string, callStartMs: number): Promise<string | null> {
  try {
    if (!apiKey || !e164(callerPhone)) return null;
    return missedTransferLine(await fetchCallLogsForDay(apiKey, callStartMs), callerPhone, callStartMs);
  } catch {
    return null;
  }
}
