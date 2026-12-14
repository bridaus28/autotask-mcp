#!/usr/bin/env python3
"""Ivy daily status report: builds the data files the "Ivy daily status" page reads.

Inputs (environment):
  ELEVENLABS_API_KEY   ITGlue "ElevenLabs API Key for Claude" (Computer Village org)
  ONESTREAM_API_KEY    ITGlue "1Stream API (Claude)"
  CLOSURE_COUNTS       optional JSON file of per-day closure counts (see read_closures)
  PREVIOUS_DAILY       optional path to the daily.json the page shows now (keeps older counts)
  REPORT_END           optional YYYY-MM-DD, last full Pacific day to report (default: yesterday)
  REPORT_DAYS          optional, default 14
  OUT_DIR              optional, default ./out

Outputs in OUT_DIR, each {"rows": [...], "meta": [...]}:
  daily.json    one row per Pacific day
  flags.json    calls in the last 7 days that the call review flagged or that failed
  phones.json   numbers callers were identified from that are not on their contact and could be
                added, plus duplicate contacts to merge and company lines Autotask doesn't know
                (toll-free, known shared and known company main numbers are left out)

Reads only. Writes nothing anywhere but OUT_DIR.
"""
import datetime as dt
import json
import os
import re
import sys
import urllib.request
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor

AGENT_ID = "agent_5601m03mstfje07r01nn1endx1jn"  # Ivy
BUSINESS_SUPPORT_QUEUE = "8002"
PT = dt.timezone(dt.timedelta(hours=-8))  # report days are Pacific standard time

# ElevenLabs post-call review. "failure" means the bad thing happened.
FLAG_CRITERIA = {
    "caller_frustrated": "Caller frustrated",
    "identity_leak": "Identity leak",
    "hallucination_observed": "Made something up",
    "tool_failure_during_call": "Tool failed",
    "dead_air": "Dead air",
    "customer_need_unresolved": "Need unresolved",
    "caller_repeated_themselves": "Caller repeated",
    "caller_corrected_agent": "Caller corrected Ivy",
    "caller_required_escalation": "Needed escalation",
    "process_narration": "Narrated process",
}
# The ones that should never happen; the rest are quality signals.
SERIOUS = {"identity_leak", "hallucination_observed", "tool_failure_during_call"}

def get_json(url, headers, timeout=60):
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def pt_day(unix_secs):
    return dt.datetime.fromtimestamp(unix_secs, PT).date()


# ---------- ElevenLabs ----------
def fetch_conversations(key, start, end):
    """All Ivy conversations that started in [start, end) Pacific days, with details."""
    h = {"xi-api-key": key}
    after = int(dt.datetime.combine(start, dt.time(), PT).timestamp())
    before = int(dt.datetime.combine(end, dt.time(), PT).timestamp())
    convs, cursor = [], None
    while True:
        url = (f"https://api.elevenlabs.io/v1/convai/conversations?agent_id={AGENT_ID}"
               f"&call_start_after_unix={after}&call_start_before_unix={before}&page_size=100")
        if cursor:
            url += f"&cursor={cursor}"
        d = get_json(url, h)
        convs += d.get("conversations", [])
        if not d.get("has_more"):
            break
        cursor = d["next_cursor"]
    convs = [c for c in convs if after <= c["start_time_unix_secs"] < before]

    def detail(c):
        for _ in range(3):
            try:
                return get_json(f"https://api.elevenlabs.io/v1/convai/conversations/{c['conversation_id']}", h)
            except Exception:
                pass
        return {"conversation_id": c["conversation_id"], "status": c.get("status"),
                "metadata": {"start_time_unix_secs": c["start_time_unix_secs"],
                             "call_duration_secs": c.get("call_duration_secs")}, "_detail_failed": True}

    with ThreadPoolExecutor(8) as ex:
        return list(ex.map(detail, convs))


def failure_label(c):
    t = c["term"].lower()
    if "guardrail" in t:
        return "Stopped by guardrail"
    if "llms have failed" in t:
        return "All LLMs failed"
    return "Call failed"


def locked_company(d):
    """Company name from Ivy's last successful contact lock in the call, if any."""
    name = ""
    for t in d.get("transcript") or []:
        for r in t.get("tool_results") or []:
            if r.get("tool_name") != "autotask_lock_contact":
                continue
            try:
                v = json.loads(r.get("result_value") or "{}")
            except ValueError:
                continue
            if isinstance(v, dict) and v.get("status") == "locked" and v.get("company_name"):
                name = v["company_name"]
    return name


CO_SUFFIX = re.compile(r"\b(INC|LLC|CORP|CORPORATION|CO|COMPANY|LTD|THE|GROUP|PC|LLP)\b")


def cnam_is_company(cnam, company):
    """Caller ID name is the company's name (carriers cut CNAM to 15 characters)."""
    a = re.sub(r"[^A-Z0-9]", "", CO_SUFFIX.sub("", cnam.upper()))
    b = re.sub(r"[^A-Z0-9]", "", CO_SUFFIX.sub("", company.upper()))
    return len(a) >= 4 and len(b) >= 4 and (a.startswith(b) or b.startswith(a))


def classify(d):
    md = d.get("metadata") or {}
    dv = (d.get("conversation_initiation_client_data") or {}).get("dynamic_variables") or {}
    an = d.get("analysis") or {}
    term = (md.get("termination_reason") or "").lower()
    dur = md.get("call_duration_secs") or 0
    talked = any(t.get("role") == "user" and t.get("message") for t in d.get("transcript") or [])

    if d.get("_detail_failed") or d.get("status") == "failed" or "llms have failed" in term or "error" in term:
        outcome = "failed"
    elif "transferred" in term:
        outcome = "transferred"
    elif "end_call" in term or "silence" in term:
        outcome = "ivy_ended"
    elif d.get("status") != "done" and not dur and not talked:
        outcome = "not_connected"  # conversation opened, no audio ever ran
    elif d.get("status") != "done":
        outcome = "incomplete"
    else:
        outcome = "caller_hung_up"

    try:
        lookup = json.loads(dv.get("phone_lookup_json") or "{}")
    except ValueError:
        lookup = {}
    phone_contacts = {str(c.get("id")) for c in lookup.get("contacts") or [] if c.get("id") is not None}
    on_file = {str(c.get("id")): " ".join(x for x in [c.get("firstName"), c.get("lastName")] if x)
               for c in lookup.get("contacts") or [] if c.get("id") is not None}
    main_of = (lookup.get("company") or {}).get("name") if lookup.get("match_type") == "company_main_phone" else ""
    cid = str(dv.get("confirmed_contact_id") or "").strip()
    if not cid:
        ident = "unidentified"
    elif cid in phone_contacts:
        ident = "phone"
    else:
        ident = "name"

    flags = [k for k, v in (an.get("evaluation_criteria_results") or {}).items()
             if k in FLAG_CRITERIA and v.get("result") == "failure"]
    dc = {k: (v or {}).get("value") for k, v in (an.get("data_collection_results") or {}).items()}
    return {
        "id": d["conversation_id"], "start": md.get("start_time_unix_secs"), "dur": dur, "talked": talked,
        "outcome": outcome, "ident": ident, "flags": flags, "phone": dv.get("caller_phone") or "",
        "contact_id": cid, "company_id": str(dv.get("confirmed_company_id") or ""),
        "name": " ".join(x for x in [dv.get("confirmed_first_name"), dv.get("confirmed_last_name")] if x),
        "lookup_match": lookup.get("match_type") or "", "phone_contacts": phone_contacts,
        "title": an.get("call_summary_title") or "", "reason": dc.get("call_reason") or "",
        "ticket": dc.get("support_ticket_number") or "", "term": md.get("termination_reason") or "",
        "line_type": dv.get("line_type") or "", "carrier": dv.get("line_type_carrier") or "",
        "cnam": (dv.get("caller_name_lookup") or "").strip(), "caller_type": dv.get("caller_type_lookup") or "",
        "last_name": (dv.get("confirmed_last_name") or "").strip(),
        "on_file": on_file, "main_of": main_of or "", "company_name": locked_company(d),
        "time": time_split(d),
        "detail": d,
    }


# ---------- Where call time goes ----------
TIME_KEYS = ("t_greeting", "t_ivy_talk", "t_caller_talk", "t_thinking", "t_tools", "t_transfer")
NOT_WORK_TOOLS = {"transfer_to_number", "end_call", "skip_turn", "language_detection"}


def _metric(t, k):
    m = ((t.get("conversation_turn_metrics") or {}).get("metrics") or {}).get(k) or {}
    return m.get("elapsed_time")


def _transfer_at(tr):
    return next((t["time_in_call_secs"] for t in tr for x in t.get("tool_calls") or []
                 if x.get("tool_name") == "transfer_to_number"), None)


def time_split(d):
    """Split a call's seconds into where they went; the parts add up to call_duration_secs.

    Each stretch between transcript turns belongs to whoever's turn started it: the first
    Ivy turn is the greeting, Ivy's spoken turns are Ivy talking, the caller's are the caller
    talking, and Ivy's silent turns (tool calls and results) are Ivy working. From a caller's
    stretch, the silence before Ivy's next words (ElevenLabs' ttf_audio_since_silence) moves
    to Ivy working. Ivy working splits into tools (Autotask and lookup latency as ElevenLabs
    timed it) and thinking (the rest: model and speech start-up). Everything from the
    transfer_to_number call on is the transfer handoff. Turn times are whole seconds, so a
    call's parts are good to about a second.
    """
    md = d.get("metadata") or {}
    end = md.get("call_duration_secs") or 0
    tr = [t for t in d.get("transcript") or [] if t.get("time_in_call_secs") is not None]
    if not tr or not end:
        return None
    out = dict.fromkeys(TIME_KEYS, 0.0)
    xfer = _transfer_at(tr)
    spoke = lambda t: bool((t.get("message") or "").strip())
    nxt = lambda i: tr[i + 1]["time_in_call_secs"] if i + 1 < len(tr) else end
    work, caller_iv = 0.0, {}
    for i, t in enumerate(tr):
        a = t["time_in_call_secs"]
        b = min(max(nxt(i), a), end)
        if xfer is not None and b > xfer:
            out["t_transfer"] += b - max(a, xfer)
            b = max(a, xfer)
        iv = b - a
        if i == 0 and t.get("role") == "agent":
            out["t_greeting"] += iv
        elif t.get("role") == "user":
            out["t_caller_talk"] += iv
            caller_iv[i] = iv
        elif spoke(t):
            out["t_ivy_talk"] += iv
        else:
            work += iv
    for i, iv in caller_iv.items():
        wait, silent = None, 0
        for t in tr[i + 1:]:
            if t.get("role") == "user":
                break
            wait = _metric(t, "convai_ttf_audio_since_silence")
            if wait is not None:
                break
        for j in range(i + 1, len(tr)):
            if tr[j].get("role") == "user" or spoke(tr[j]):
                break
            silent += nxt(j) - tr[j]["time_in_call_secs"]
        if wait:
            x = min(max(wait - silent, 0), iv)
            out["t_caller_talk"] -= x
            work += x
    tools = sum(x.get("tool_latency_secs") or 0 for t in tr for x in t.get("tool_results") or []
                if x.get("tool_name") not in NOT_WORK_TOOLS and (xfer is None or t["time_in_call_secs"] <= xfer))
    out["t_tools"] = min(tools, work)
    out["t_thinking"] = work - out["t_tools"]
    over = sum(out.values()) - end
    if over > 0:
        out["t_caller_talk"] = max(0.0, out["t_caller_talk"] - over)
    return out



IDENT_LABELS = {"phone": "By phone number", "name": "By name and company", "unidentified": "Not identified"}


def _short(v, n):
    v = v if isinstance(v, str) else json.dumps(v)
    v = " ".join(v.split())
    return v if len(v) <= n else v[:n - 1] + "\u2026"


def flag_detail(c):
    """What a reviewer needs to judge a flagged call without opening ElevenLabs."""
    d = c["detail"]
    an = d.get("analysis") or {}
    ev = an.get("evaluation_criteria_results") or {}
    reviews = [{"label": FLAG_CRITERIA[k], "serious": k in SERIOUS,
                "why": (ev.get(k) or {}).get("rationale") or ""} for k in c["flags"]]
    if c["outcome"] == "failed":
        reviews.append({"label": failure_label(c), "serious": True, "why": c["term"]})
    turns = []
    for t in d.get("transcript") or []:
        tools = [{"name": x.get("tool_name") or "", "args": _short(x.get("params_as_json") or "", 1000)}
                 for x in t.get("tool_calls") or []]
        results = [{"name": x.get("tool_name") or "", "error": bool(x.get("is_error")),
                    "result": _short(x.get("result_value") or "", 2000)} for x in t.get("tool_results") or []]
        msg = (t.get("message") or "").strip()
        if not (msg or tools or results):
            continue
        turns.append({"t": t.get("time_in_call_secs") or 0,
                      "who": "Ivy" if t.get("role") == "agent" else "Caller",
                      "text": msg, "tools": tools, "results": results})
    dc = {k: (v or {}).get("value") for k, v in (an.get("data_collection_results") or {}).items()}
    facts = [
        {"label": "Caller number", "value": c["phone"]},
        {"label": "Identified", "value": IDENT_LABELS.get(c["ident"], c["ident"])},
        {"label": "Caller ID name", "value": c["cnam"].title()},
        {"label": "Line", "value": LINE_LABELS.get(c["line_type"], c["line_type"])},
        {"label": "Ended", "value": c["term"]},
        {"label": "Length", "value": f'{c["dur"] // 60}:{c["dur"] % 60:02d}'},
        {"label": "Intent", "value": dc.get("caller_intent") or ""},
        {"label": "Routed to", "value": dc.get("call_routed_to") or ""},
        {"label": "Sentiment", "value": dc.get("caller_sentiment") or ""},
    ]
    return {"summary": an.get("transcript_summary") or dc.get("call_summary") or "",
            "reason": c["reason"], "reviews": reviews,
            "facts": [f for f in facts if f["value"]], "transcript": turns,
            "contact_id": c["contact_id"], "company_id": c["company_id"]}


# ---------- 1Stream ----------
QUEUES = {"8002": "bs", "8003": "hs"}  # Business Support, Home Support


def fetch_queue(key, day):
    """Queue outcomes for one day, as 1Stream reports them."""
    nxt = day + dt.timedelta(days=1)
    url = ("https://portal.1stream.com/api/ClientAccess.svc/GetCallLogs?pageNumber=1&pageSize=500"
           f"&startDate={day.isoformat()}&endDate={nxt.isoformat()}")
    d = get_json(url, {"Authorization": key})
    if int(d.get("TotalRecords") or 0) > 500:
        raise RuntimeError("more than 500 calls in a day; page through GetCallLogs")
    out = {}
    for num, pre in QUEUES.items():
        rows = [r for r in d.get("LogDetails") or [] if r.get("Inbound") == "True"
                and str(r.get("QueueName") or "").startswith(num)]
        answered = [r for r in rows if str(r.get("Status") or "").lower() == "answered"]
        waits = [int(r.get("QueueWaitSeconds") or 0) for r in answered]
        out[f"{pre}_calls"] = len(rows)
        out[f"{pre}_answered"] = len(answered)
        out[f"{pre}_unanswered"] = len(rows) - len(answered)
        out[f"{pre}_avg_wait_answered"] = round(sum(waits) / len(waits)) if waits else None
    return out


# ---------- Call closure counts ----------
CLOSURE_KEYS = ("escalations", "closure_tickets", "closure_notes", "closure_skipped", "closure_errors")


def read_closures():
    """Per-day closure counts: CLOSURE_COUNTS (new days) over PREVIOUS_DAILY (carried forward).

    CLOSURE_COUNTS is a JSON file {"YYYY-MM-DD": {escalations, closure_tickets, closure_notes,
    closure_skipped, closure_errors}}, counted from the AT-MCP Railway logs. PREVIOUS_DAILY is the
    daily.json the page shows now, so days counted on earlier runs keep their counts.
    """
    out = {}
    prev = os.environ.get("PREVIOUS_DAILY")
    if prev and os.path.exists(prev):
        for r in json.load(open(prev, encoding="utf-8")).get("rows", []):
            if all(k in r for k in CLOSURE_KEYS):
                out[r["date"]] = {k: r[k] for k in CLOSURE_KEYS}
    new = os.environ.get("CLOSURE_COUNTS")
    if new and os.path.exists(new):
        for day, counts in json.load(open(new, encoding="utf-8")).items():
            out[day] = {k: int(counts.get(k, 0)) for k in CLOSURE_KEYS}
    return out


ACCESS_RE = re.compile(r"pass ?word|passcode|reset|mfa|2fa|two.factor|multi.factor|authenticat|"
                       r"verification code|locked out|lock(ed)? (me )?out|log ?in|sign.?in|"
                       r"account access|can.?t access|unlock", re.I)

# A call about the caller's own phone (dead, new, eSIM): a new number that day is often borrowed.
OWN_PHONE_RE = re.compile(r"\b(my|his|her|their)( own)?( new)? (cell ?phone|cell|i?phone|mobile( phone)?)\b|"
                          r"\be-?sim\b|\bsim card\b|no (cell )?service", re.I)

LINE_LABELS = {"mobile": "Mobile", "landline": "Landline", "fixedVoip": "Desk VoIP",
               "nonFixedVoip": "VoIP", "tollFree": "Toll-free"}


def advise(e):
    """Add / check / don't add, the field to add it to, and one short reason.

    Signals: Twilio line type and caller ID name (CNAM), Ivy's phone lookup at call time
    (who else the number is on file for), who else called from the number, how many days
    it called, and whether any call was about access.

    A number on a contact is something staff may later trust (a callback before a reset),
    so "add" needs evidence that does not come from the caller's own words: the carrier's
    caller ID name matches, or the number called on 2+ days. Access calls (passwords, MFA,
    sign-in, locked out) are what an impersonator would call about, so they are never "add".
    """
    lt, cnam = e["line_type"], e["cnam"].upper()
    last = e.get("last_name", "").upper()
    personal_id = bool(last and len(last) > 2 and last in cnam)
    same_name = bool(e["also_called"]) and all(
        n.strip().lower() == e["contact"].strip().lower() for n in e["also_called"].split(","))
    co_cnam = bool(cnam.strip()) and not personal_id and cnam_is_company(cnam, e.get("company_name", ""))
    if lt == "tollFree":
        advice, field, reason = "dont", "", "Toll-free"
    elif same_name and not (e["on_file_for"] and not e["main_of"]):
        advice, field, reason = "merge", "", f'Duplicate contact: merge with the other {e["contact"]}'
    elif e["on_file_for"] and not e["main_of"]:
        advice, field, reason = "dont", "", "Already on other contacts"
    elif e["main_of"]:
        advice, field, reason = "dont", "", "Company main number"
    elif co_cnam:
        # Caller ID is the company's name: a company line (rollover, second main, front desk).
        advice, field, reason = "company", "company.alternatePhone1", "Company line: caller ID shows the company"
    elif e["also_called"]:
        # Several people call from it and Autotask has it nowhere: a company line we don't know yet.
        advice, field, reason = "company", "company.alternatePhone1", f'Company line: {e["also_called"]} also call from it'
    elif e["access"]:
        advice, field, reason = "check", "", "Check: access call (password, MFA, sign-in)"
    elif personal_id:
        advice, field, reason = "add", "", "Add: caller ID shows their name"
    elif e.get("own_phone"):
        advice, field, reason = "check", "", "Check: called about their own phone, likely borrowed"
    elif e["days"] >= 2:
        advice, field, reason = "add", "", f'Add: called from it on {e["days"]} days'
    else:
        shown = "caller ID blank" if not cnam.strip() else f'caller ID "{e["cnam"].strip().title()}"'
        advice, field, reason = "check", "", f"Check: one day of calls, {shown}"
    # Which field it belongs in, whatever the advice.
    if advice in ("add", "check") and not e["main_of"]:
        field = ("mobilePhone" if lt == "mobile" else
                 "phone" if personal_id or e["caller_type"] == "BUSINESS" else "alternatePhone")
    line = LINE_LABELS.get(lt, lt or "Unknown")
    if e["carrier"]:
        line += " \u00b7 " + e["carrier"].split(",")[0].split(" - ")[0].split("/")[0].strip()
    return {"advice": advice, "suggested_field": field, "reason": reason, "line": line,
            "caller_id": e["cnam"].title()}


def main():
    ekey = os.environ["ELEVENLABS_API_KEY"]
    okey = os.environ.get("ONESTREAM_API_KEY", "")
    end = (dt.date.fromisoformat(os.environ["REPORT_END"]) if os.environ.get("REPORT_END")
           else dt.datetime.now(PT).date() - dt.timedelta(days=1))
    ndays = int(os.environ.get("REPORT_DAYS", "14"))
    start = end - dt.timedelta(days=ndays - 1)
    out_dir = os.environ.get("OUT_DIR", "out")
    os.makedirs(out_dir, exist_ok=True)
    built = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")
    now_pt = dt.datetime.now(PT)  # a day not over yet is marked partial, with the time it was read

    calls = [classify(d) for d in fetch_conversations(ekey, start, end + dt.timedelta(days=1))]
    closures = read_closures()
    days = [start + dt.timedelta(days=i) for i in range(ndays)]
    queue = {}
    if okey:
        for day in days:
            try:
                queue[day] = fetch_queue(okey, day)
            except Exception as e:  # keep the report; the page shows the gap
                print(f"1Stream {day}: {e}", file=sys.stderr)

    by_day = defaultdict(list)
    for c in calls:
        by_day[pt_day(c["start"])].append(c)

    daily = []
    for day in days:
        cs = by_day.get(day, [])
        real = [c for c in cs if c["talked"]]
        row = {
            "date": day.isoformat(),
            "calls": len(cs),
            "conversations": len(real),
            "transferred": sum(c["outcome"] == "transferred" for c in cs),
            "ivy_ended": sum(c["outcome"] == "ivy_ended" for c in cs),
            "caller_hung_up": sum(c["outcome"] == "caller_hung_up" for c in cs),
            "failed": sum(c["outcome"] in ("failed", "incomplete") for c in cs),
            "not_connected": sum(c["outcome"] == "not_connected" for c in cs),
            "avg_secs": round(sum(c["dur"] for c in real) / len(real)) if real else None,
            "id_by_phone": sum(c["ident"] == "phone" for c in real),
            "id_by_name": sum(c["ident"] == "name" for c in real),
            "unidentified": sum(c["ident"] == "unidentified" for c in real),
            "flagged": sum(bool(c["flags"]) for c in real),
            "serious_flags": sum(bool(set(c["flags"]) & SERIOUS) for c in real),
        }
        # Average seconds per conversation, by where they went (see time_split).
        timed = [c["time"] for c in real if c["time"]]
        for k in TIME_KEYS:
            row[k] = round(sum(t[k] for t in timed) / len(timed), 1) if timed else None
        if day >= now_pt.date():
            row["partial"] = True
            row["as_of"] = now_pt.strftime("%-I:%M %p")
        cl = closures.get(day.isoformat())
        if cl:
            row.update(cl)
            # Every conversation should end in exactly one closure outcome.
            row["closure_gap"] = max(0, len(real) - row["closure_tickets"] - row["closure_notes"] - row["closure_skipped"])
        q = queue.get(day)
        if q:
            row.update(q)
            for pre in QUEUES.values():
                n = q[f"{pre}_calls"]
                row[f"{pre}_answer_rate"] = round(q[f"{pre}_answered"] / n, 3) if n else None
        daily.append(row)

    # Flags: last 7 days.
    flag_from = end - dt.timedelta(days=6)
    flags = []
    for c in sorted(calls, key=lambda c: c["start"], reverse=True):
        if pt_day(c["start"]) < flag_from:
            continue
        if not (c["flags"] or c["outcome"] == "failed"):
            continue
        flags.append({
            "conversation": c["id"],
            "when": dt.datetime.fromtimestamp(c["start"], PT).strftime("%Y-%m-%d %H:%M"),
            "caller": c["name"] or "Unidentified",
            "title": c["title"],
            "issues": ", ".join([FLAG_CRITERIA[f] for f in c["flags"]] + ([failure_label(c)] if c["outcome"] == "failed" else [])),
            "serious": bool(set(c["flags"]) & SERIOUS) or c["outcome"] == "failed",
            "outcome": c["outcome"].replace("_", " "),
            "secs": c["dur"],
            "ticket": c["ticket"],
            "detail": flag_detail(c),
        })

    # Phone numbers to add: identified callers whose number is not on their contact.
    cand = {}
    for c in sorted(calls, key=lambda c: c["start"]):
        if not c["contact_id"] or not c["phone"] or c["contact_id"] in c["phone_contacts"]:
            continue
        key = f'{c["phone"]}|{c["contact_id"]}'
        e = cand.setdefault(key, {
            "key": key, "phone": c["phone"], "contact_id": c["contact_id"], "company_id": c["company_id"],
            "contact": c["name"], "calls": 0, "first": None, "last": None,
            "how": "name and company", "on_other_contacts": len(c["phone_contacts"]),
            "lookup_match": c["lookup_match"], "context": c["reason"] or c["title"], "conversation": c["id"],
            "day_set": set(), "access": False, "own_phone": False,
        })
        e.update({"company_name": c["company_name"] or e.get("company_name", "")})
        e.update({"line_type": c["line_type"], "carrier": c["carrier"], "cnam": c["cnam"],
                  "caller_type": c["caller_type"], "last_name": c["last_name"], "lookup_match": c["lookup_match"],
                  "on_file": c["on_file"], "main_of": c["main_of"]})
        e["calls"] += 1
        e["day_set"].add(pt_day(c["start"]))
        e["access"] = e["access"] or bool(ACCESS_RE.search(f'{c["reason"]} {c["title"]}'))
        e["own_phone"] = e["own_phone"] or bool(OWN_PHONE_RE.search(f'{c["reason"]} {c["title"]}'))
        when = dt.datetime.fromtimestamp(c["start"], PT).strftime("%Y-%m-%d %H:%M")
        e["first"] = e["first"] or when
        e["last"] = when
        e["conversation"] = c["id"]
        e["ticket"] = c["ticket"] or e.get("ticket", "")
        e["on_other_contacts"] = max(e["on_other_contacts"], len(c["phone_contacts"]))
    people_per_phone = defaultdict(dict)
    for c in calls:
        if c["contact_id"] and c["phone"]:
            people_per_phone[c["phone"]][c["contact_id"]] = c["name"] or ("Contact " + c["contact_id"])
    phones = []
    for e in cand.values():
        others = {k: v for k, v in people_per_phone[e["phone"]].items() if k != e["contact_id"]}
        e["also_called"] = ", ".join(sorted(others.values()))
        names = [v for k, v in e.pop("on_file").items() if k != e["contact_id"]]
        e["on_file_for"] = ("Main number: " + e["main_of"]) if e["main_of"] else (
            ", ".join(names[:3]) + (f" +{len(names) - 3} more" if len(names) > 3 else ""))
        del e["on_other_contacts"]
        e["days"] = len(e.pop("day_set"))
        e.update(advise(e))
        if e["advice"] == "dont":
            continue  # a to-add list: numbers that should never go on a contact aren't shown
        for k in ("last_name", "main_of", "company_name", "own_phone"):
            del e[k]
        phones.append(e)
    phones.sort(key=lambda e: e["last"], reverse=True)

    src = [{"label": "Built", "value": built},
           {"label": "Days", "value": f"{start} to {end} (Pacific)"},
           {"label": "Ivy calls", "value": "ElevenLabs conversations API, agent Ivy"},
           {"label": "Queue", "value": "1Stream GetCallLogs: Business Support (8002), Home Support (8003)" if okey else "not read"},
           {"label": "Closures", "value": "Railway AT-MCP deploy logs, 'Call closure' lines, counted per day" if closures else "not read"},
           {"label": "Code", "value": open(__file__, encoding="utf-8").read(), "type": "code", "lang": "python"}]
    for name, rows in (("daily", daily), ("flags", flags), ("phones", phones)):
        with open(os.path.join(out_dir, f"{name}.json"), "w", encoding="utf-8") as f:
            json.dump({"rows": rows, "meta": src}, f, indent=1)
    print(json.dumps({"calls": len(calls), "days": ndays, "flags": len(flags), "phones": len(phones),
                      "queue_days": len(queue), "closure_days": len(closures)}))


if __name__ == "__main__":
    main()
