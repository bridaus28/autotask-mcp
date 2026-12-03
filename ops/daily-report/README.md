# Ivy daily status report

Builds the data files for the "Ivy daily status" dashboard
(https://claude.ai/artifact/KAmP5aK23RdSKdBaFZMJnv). A scheduled Claude task runs it each morning.

This branch is never deployed: Railway builds `main` only.

- `ivy_daily_report.py` reads ElevenLabs (Ivy calls) and 1Stream (queues), plus per-day call-closure
  counts taken from the AT-MCP Railway logs, and writes `daily.json`, `flags.json`, `phones.json`.
  It reads only. Keys come from ITGlue at runtime.
- `page.html` is a copy of the dashboard page, for reference. The live page is in the artifact.
