# PRD: A Faster AI Brief

## Status

In Progress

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
  `OPENAI_REASONING_EFFORT` overrides it; non-Gemini models keep their default.
- Streaming: the provider streams the brief, the route streams it on to the panel,
  and the panel shows the summary, next action and suggested reply as they are
  written, then swaps in the saved brief with its buttons.
- Compact context: minified JSON with only what the brief reads - no conversation
  id, no empty fields, timestamps to the minute.
- Output cap: word budgets per field in the prompt, risk reasons down to three, and a
  2,048-token ceiling as a backstop; a brief cut off by the ceiling is refused.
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
- Given the TOON vs JSON run, then TOON ships only if it is faster or cheaper without
  changing the brief's decisions.

## Risks / Open Questions

- Live numbers wait on a Gemini key; the code is verified against a stand-in provider.
- `low` thinking could make the brief worse. The benchmark compares the decisions the
  brief makes (risk, department, escalation, reply, follow-up) before and after.
- Gemini counts thinking against the output ceiling, so a ceiling set too low would
  cut briefs off. The benchmark records thinking tokens to check the 2,048 margin.

## Feature Notes

The method and every number are in
[the decision log](../decisions/2026-12-11-a-brief-streams-and-thinks-less.md).
