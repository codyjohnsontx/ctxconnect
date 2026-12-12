# PRD: A Faster AI Brief

## Status

Built

## Date

2026-12-11

## Summary

Generating an AI brief in the live demo took 8-10 seconds, with nothing on screen
until the whole brief arrived. The owner called that unacceptable and approved four
levers: think less, stream the brief into the panel, send a compact context, and cap
the output. This PRD covers those four, plus a measured test of TOON against JSON as
the input format, kept only if the numbers support it.

## Problem

A service advisor presses Generate brief between customers and waits 8-10 seconds
looking at a skeleton. That wait is long enough to read the thread herself, which
defeats the point of the brief. The 8-10 seconds is the owner's observation in the
live demo, not a measurement; the benchmark below measures it.

## Target User

The service advisor, generating or regenerating a brief from the thread panel.

## Goal

The first words of the brief are on screen quickly, and the whole brief lands sooner
than it did, without the brief getting worse.

## v1 Scope

- Thinking: ask a Gemini model for `low` reasoning effort, the least
  `gemini-3.8-flash` accepts (it refuses `minimal` and cannot turn thinking off).
  Non-Gemini models keep their default.
- Streaming: the provider streams the brief, the route streams it on to the panel,
  and the panel shows the summary, next action and suggested reply as they are
  written, then swaps in the saved brief with its buttons.
- Compact context: minified JSON with only what the brief reads - no conversation
  id, no empty fields, timestamps to the minute.
- Output cap: word budgets per field in the prompt, risk reasons down to three, and a
  2,048-token ceiling as a backstop, sent only with `low` thinking (a Gemini model);
  a brief cut off at an output limit is refused.
- A benchmark script (`pnpm brief:bench`) and a fixed set of 20 conversations, so
  before and after are measured on the same input, and the TOON vs JSON test with it.

## Non-Goals

- Changing the model or the provider.
- Saving a partial brief, or offering actions on one before it is finished.
- Streaming the ambient pass or the seed: they still call the same streamed function,
  but nobody is watching them.
- TOON in production before the numbers say so.
- Changing the reply's format: it stays JSON under the strict schema, which is what
  guarantees the brief's fields.

## Acceptance Criteria

- Given a thread, when she presses Generate brief, then the summary's first words
  appear while the rest is still being written, under a "Writing" marker.
- Given a streamed brief, when it finishes, then the saved brief replaces the draft
  with its buttons, without writing itself in a second time.
- Given a customer without SMS consent, when a brief streams, then no draft ever shows
  a suggested reply, and the next action is the non-SMS sentence.
- Given a provider failure after the stream began, when it fails, then the panel shows
  the same error it showed before, and nothing is saved.
- Given the benchmark run on the 20 conversations, then before and after time to first
  words and time to full brief are recorded in the repo with the raw samples.
  Partially met: 8 of 20 conversations, 7 of them measured before and after, with the
  rest in Risks / Open Questions.
- Given the TOON vs JSON run, then TOON ships only if it is faster or cheaper without
  changing the brief's decisions. Partially met: on 8 of 20 conversations it was
  neither, so it is not kept for now; the verdict is provisional until all 20 have run
  on the current prompt.

## Outcome (measured 2026-12-11)

On `gemini-3.6-flash`, over the 7 seeded conversations measured both ways, the median
time to first words fell from 5.5 s to 1.0 s and to the full brief from 5.5 s to 1.7 s.
On the 8 conversations run so far, TOON sent no fewer tokens than compact JSON, so it is
not kept for now; that verdict is provisional until all 20, the long threads among
them, have run on the current prompt, and production stays on JSON. The word budgets did not
shorten the briefs. These were measured on `gemini-3.6-flash`, which the demo
now runs; the plan was the demo's earlier `gemini-3.8-flash`, but 3.8 queued every
call for 43-75 s on the benchmark's key. The free tier's limit of 20 requests a day
stopped the run at 23 of 60 samples. Details:
[decision](../decisions/2026-12-11-a-brief-streams-and-thinks-less.md) and
[3.8 finding](../decisions/2026-12-11-gemini-3-8-flash-queued-on-the-free-tier.md).

## Risks / Open Questions

- 37 samples were never taken, including every long hand-written thread, where TOON's
  character saving is largest. The 23 that were predate the appointment-time rule, so
  the run is not resumed: all 20 conversations are rerun on the current prompt to a new
  file, resumed across days of free-tier quota (in the decision log's Follow-up), and
  the TOON verdict and the numbers are updated from that run alone.
- The old and new requests chose a different risk level on 2 of 7 conversations and a
  different escalation on 1. They differ in thinking, prompt, context, streaming and
  output ceiling at once, so no single change can be blamed. JSON and TOON, which differ
  only in the input's format, disagree about as often. Reading the side-by-side briefs
  is what settles whether that is worse.
- The new request's replies invented a day or time in 2 of 8 conversations, which the
  old request's never did. The prompt now forbids offering a day, time, slot, price or
  availability that no message or task states; the briefs measured here predate it.
  Rerun three times each on those two conversations with the rule in place, on
  `gemini-3.8-flash` because `gemini-3.6-flash`'s daily free-tier quota was spent, none
  of the six briefs named a day, time or slot that no message or task states (see the
  decision log). The rule has not yet been rechecked on `gemini-3.6-flash`, the demo's
  model.
- The compatibility endpoint does not report thinking tokens, so the 2,048-token
  ceiling's margin over `low` thinking is unmeasured; no measured brief was cut off by
  it.

## Feature Notes

The method and every number are in
[the decision log](../decisions/2026-12-11-a-brief-streams-and-thinks-less.md).
