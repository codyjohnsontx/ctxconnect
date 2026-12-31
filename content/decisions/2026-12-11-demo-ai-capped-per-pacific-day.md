# Decision: Demo AI Is Capped Per Pacific Day

## Date

2026-12-11

## Status

Accepted

## Context

The live demo's model moved to `gemini-3.6-flash`. Its free tier allows 20 calls a day
per Google project, and Google resets that quota at midnight Pacific. The demo allowed
up to 5 new briefs an hour (`DEMO_AI_HOURLY_LIMIT`), so on a busy day the provider
would start refusing briefs and keep refusing them until the reset. As a stopgap the
live deployment set `DEMO_AI_HOURLY_LIMIT` to 1. The owner's call: "Switch, and lower
the cap to 20 a day".

The [2026-12-10 quieter demo PRD](../prds/2026-12-10-a-quieter-demo-with-live-ai.md)
and the [2026-07-10 demo guardrails decision](./2026-07-10-demo-mode-guardrails.md)
describe the caps as they stood when written and are left as they are.

## Options Considered

1. Keep the hourly cap only, at the stopgap value of 1, and accept that a busy day can
   still run past the provider's quota.
2. Add a daily cap counted over a rolling 24 hours.
3. Add a daily cap counted over the calendar day in `America/Los_Angeles`, the day
   Google counts.

## Decision

Option 3. `DEMO_AI_DAILY_CALL_LIMIT`, default 20, caps how many model calls the demo's
deployment makes in one Pacific day. It sits alongside the hourly cap rather than
replacing it. Along with it:

- It counts calls, not briefs: every call the deployment makes while `DEMO_USER_EMAIL`
  is set, from `Generate new brief`, `Run pass`, the scheduled sweep and the reseed.
  Each is counted and filed in the audit log in one step before it is made, so a call
  that fails still counts and a call past the limit is not made.
- The demo deployment runs with `SEED_AI_BRIEFS=false`, so the nightly reseed keeps
  its written briefs and spends none of the allowance (owner: "Keep the written
  briefs").
- While the cap applies, a failed request is never retried by the provider client, so one
  counted call is one request. A brief was one call when this was written; it can now take
  [up to three](./2026-12-25-the-brief-looks-up-what-it-needs.md), each counted.
- Once the allowance is spent, the demo says so plainly in an info-styled message and
  keeps showing the briefs already written. The message for a visit that has had its three
  new briefs, a limit added later, is styled the same way; the hourly-cap message keeps its
  existing styling.

The README's `DEMO_AI_DAILY_CALL_LIMIT` entry is the reference for how it behaves.

## Reasoning

- The cap has to match what the provider counts, or it does not stop the refusals it
  exists to prevent. The provider counts requests, including failed ones, per calendar
  day in Pacific time.
- A rolling 24 hours would still be refusing visitors for hours after Google had handed
  the quota back.
- Counting the reseed and the sweep is necessary because they spend the same Google
  project's quota. Turning the reseed's regeneration off leaves that quota for
  visitors instead of for replacing briefs that already have written fallbacks.
- Retries would let one brief spend up to three calls while the ledger recorded one.

## Tradeoffs

- No retries on the demo: a slow or flaky provider response fails the brief rather than
  being tried again.
- With the reseed not regenerating, seeded threads keep their written briefs until the
  sweep or a visitor briefs them.
- Requests that arrive together take turns at the counting step, a short wait before
  each call. In exchange the daily and hourly caps are exact.
- A visitor on a busy day may find new briefs paused until midnight Pacific.

## Feature Notes

A provider's pricing tier became a product constraint. Rather than keep a stopgap that
only lowered the hourly rate, the cap was rebuilt to count the same thing, over the
same day, as the provider does, and the demo says plainly when it has run out instead
of showing an error. No usage metrics yet. Metric to track after launch: how often the
daily cap is reached, and at what time of day.
