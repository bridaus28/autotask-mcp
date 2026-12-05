// Closure ticket title, per the CVIT title standard (2026-12-05):
//   Subject - Problem or request - System
// The system is optional: it is left out when Ivy's post-call extraction gave
// none or when the problem part already names it. No "General IT Support"
// placeholder; it implied we knew the system when we did not. The title goes
// on every customer email and the first SMS, so it is capped at 80 characters.

export const TITLE_MAX = 80;
export const ACTION_FALLBACK_MAX = 40;
export const NO_ISSUE = 'No issue given';

/** Cut at the last word boundary at or before max; trailing separators dropped. */
export function cutAtWord(s: string, max: number): string {
  const text = s.replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  const window = text.slice(0, max + 1);
  const space = window.lastIndexOf(' ');
  const cut = space > max / 2 ? window.slice(0, space) : text.slice(0, max);
  return cut.replace(/[\s,.;:!?-]+$/, '');
}

export interface ClosureTitleParts {
  /** Who or what the ticket is about, including any [Unverified] prefix. */
  subject: string;
  /** ticket_action from data_collection. */
  action?: string | null;
  /** ticket_system from data_collection. */
  system?: string | null;
  /** call_reason, used only when action is empty. */
  callReason?: string | null;
}

export function buildClosureTitle(p: ClosureTitleParts): string {
  const action = String(p.action || '').trim()
    || cutAtWord(String(p.callReason || '').trim(), ACTION_FALLBACK_MAX)
    || NO_ISSUE;
  let system = String(p.system || '').trim();
  if (system && action.toLowerCase().includes(system.toLowerCase())) system = '';
  const parts = [p.subject.trim(), action, system].filter(Boolean);
  return cutAtWord(parts.join(' - '), TITLE_MAX);
}
