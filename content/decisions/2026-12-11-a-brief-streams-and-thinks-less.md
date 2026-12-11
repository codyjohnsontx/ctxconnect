# Decision: A Brief Streams, Thinks Less, and Reads a Smaller Context

## Date

2026-12-11

## Status

Accepted for the four speed levers. TOON is Proposed: production stays on JSON until
the live run below says otherwise.

## Context

In the live demo, a brief took 8-10 seconds from pressing Generate brief to seeing
anything. That figure is the owner's own observation, not a measurement. The panel
showed a skeleton until the whole brief had come back, been checked and been saved.
The owner approved four levers and asked for every one to be measured: think less,
stream, send a smaller context, cap the output. They also asked for a test of TOON
against JSON as the input format. The reply stays JSON, because the strict schema is
what guarantees the brief's fields.

The model is `gemini-3.8-flash`, reached through Gemini's OpenAI-compatible endpoint.
Three facts from Gemini's docs shaped the choices (checked 2026-12-11):

- `gemini-3.8-flash` thinks at `medium` by default and accepts `low`, `medium` and
  `high`. It refuses `minimal`, and thinking cannot be turned off on Gemini 3 or 4
  models. Over the OpenAI endpoint, `reasoning_effort` sets the level.
- Structured output can be streamed: the chunks are partial JSON that add up to the
  whole object.
- The output token limit counts thinking tokens as well as the answer, and a brief
  that hits it comes back cut short. Gemini also ignores `maxLength` on strings, so a
  schema cannot keep a field short.

## Options Considered

1. Turn thinking down to `low` for Gemini models, with `OPENAI_REASONING_EFFORT` as an
   override. The other route, `extra_body.google.thinking_config`, sets the same thing
   but only Gemini understands it.
2. Stream the brief: the provider streams it, the route passes it on as NDJSON (one
   JSON event per line), and the panel shows the fields as they arrive. Not streaming
   and simply getting faster was the alternative. It was rejected because the first
   words could still only appear once the last word had been written.
3. Send less: minified JSON instead of two-space indentation, and drop what the brief
   never reads (the conversation id, empty fields, seconds and milliseconds).
4. Cap the output with word budgets per field in the prompt. A low token limit as the
   main cap was rejected, because it cuts a brief off rather than shortening it.
5. TOON for the input, tested against compact JSON on the same 20 conversations.

## Decision

Levers 1 to 4 ship together. Lever 4's token ceiling is 2,048, kept only as a
backstop, and a brief that stops at it is refused (`finish_reason: "length"`). The
schema's longest legal brief is about a thousand tokens, which leaves room for `low`
thinking. Risk reasons go from six to three.

Streaming and strict JSON do combine on this provider, so neither gives way. What is
streamed is a draft: the panel shows it under a "Writing" marker with no buttons.
Only the finished brief is checked against the schema and saved, and the panel then
swaps it in. A draft goes through the same consent rule as the finished brief, so a
customer without SMS consent never sees a suggested reply, even for a moment.

TOON stays in the benchmark (`scripts/brief-bench/toon.ts`, a small encoder written
by hand rather than a new dependency) until the live run shows it is worth having.

## Method

- **Conversations.** A fixed set of 20, in
  [`content/feature-assets/brief-latency/conversations.json`](../feature-assets/brief-latency/conversations.json),
  so every arm reads the same input. 13 are the demo seed's conversations, exported
  through the same loader and mapping a brief uses (`briefInputFrom`), with ids
  replaced. 7 are written by hand and longer (5 to 20 messages): a parts delay with an
  overdue promise, a trade-in negotiation, a recall for a customer with no SMS
  consent, two failed deliveries, an angry backorder, a closed thread, and a 20-message
  repeat warranty repair. The seed's threads are 1 to 5 messages, shorter than a busy
  real thread, and TOON's tables only pay off on longer message lists. Every request
  is made as of the fixture's capture time, so "how long ago" reads the same in every
  run.
- **Arms.** `baseline` is main's request at commit 1025446, rebuilt in the script:
  pretty-printed context with the conversation id, the old prompt, up to six risk
  reasons, default thinking, no ceiling, not streamed. `json` is the request this
  change ships. `toon` is the same request with the context in TOON, fenced as
  ```` ```toon ````. `json-default-thinking` (optional) separates the thinking lever from
  the others.
- **Timing.** Measured in the script, from just before the request to: the first
  streamed content (`firstTokenMs`), the moment `briefDraftFrom` (the panel's own
  parser) has the summary's first words (`firstWordsMs`), and the end of the stream
  (`totalMs`). For `baseline`, nothing reached the panel before the whole answer, so
  first words equal the total. The database write and the network hop to the browser
  are left out of every arm alike.
- **Order and pacing.** For each conversation the arms run one after another, and the
  order rotates from one conversation to the next, so no arm always goes first. Calls
  are spaced 6 seconds apart (`--gap-ms`) to stay inside the free tier's per-minute
  limit.
- **Tokens.** Input, output and thinking tokens as the provider reports them
  (`usage`, with `stream_options.include_usage` on streamed calls).
- **Quality.** For each pair of arms on the same conversation, the script counts how
  often they agree on the decisions the brief makes: risk level, department,
  escalation, whether to offer a reply, and whether to offer a follow-up. It also
  counts whether the model left the reply out on its own for customers without
  consent, before the app's guard, and how long each brief is in words. Every brief is
  written side by side to a `.briefs.md` file for a person to read. There is no model
  judge: that would add a second model's opinion and more paid calls.

To reproduce:

```bash
pnpm brief:bench sizes                      # offline, no key
OPENAI_API_KEY=... OPENAI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/ \
  OPENAI_MODEL=gemini-3.8-flash pnpm brief:bench run --variants baseline,json,toon
pnpm brief:bench report --in content/feature-assets/brief-latency/results-<date>.json
```

## Results

### Input size, measured offline (2026-12-11)

Characters of the conversation context each arm sends, summed over the 20
conversations. Raw rows:
[`input-sizes.json`](../feature-assets/brief-latency/input-sizes.json).

| Arm | Context characters | vs baseline | Median per conversation |
|---|---|---|---|
| baseline (pretty JSON) | 39,129 | - | 1,572 |
| json (compact) | 25,480 | -34.9% | 995 |
| toon | 20,391 | -47.9% (-20.0% vs json) | 811 |

TOON's saving over compact JSON ranges from 6.8% on a one-message thread to 28.2%
on the longest, and grows with the number of messages: 14.8% across the seed's 35
messages, 24.1% across the hand-written 68. Counting the whole request, the new
prompt's word budgets add about a thousand characters to the system message. That
puts the whole request at 15.3% below baseline for `json` and 25.2% for `toon`.
These are characters, not tokens; the live run reports the provider's token counts.

### Latency, tokens and quality, live

Pending. No Gemini key was available on 2026-12-11, so the live run (60 calls: 20
conversations, three arms) has not been made. The code path was checked end to end
against a local stand-in for the provider: the route streams 28 events for one brief,
the panel fills in field by field under "Writing" and then swaps in the saved brief,
an opted-out customer's drafts never carry a reply, and a provider failure after the
stream began shows the same error as before. The results go here, with the raw
samples beside the fixture, when the run is made.

## Reasoning

Thinking comes before the first character of the answer, so it is pure wait on both
clocks: first words and full brief. Streaming changes what the advisor waits for,
from the last word to the first. The summary is the schema's first field, so the
first words are the summary. A smaller context and a shorter answer cut time at the
two ends of the call. Each lever is small and needs no new dependency or service.

## Tradeoffs

- `low` thinking may make some briefs worse. The quality comparison exists to catch
  that, and `OPENAI_REASONING_EFFORT` can raise it without a deploy of code.
- A streamed draft is unchecked text on screen for a few seconds. It cannot be acted
  on, and it goes through the consent rule, but a brief the schema later refuses will
  have been visible as a draft before the error replaces it.
- Shorter briefs say less. The word budgets were chosen to fit the panel the advisor
  reads, not measured against her yet.
- The route now answers 200 before it knows whether the brief will succeed. A
  failure arrives in the stream with the status it used to be answered with, and the
  panel reads it from there.

## Feature Notes

Four levers, each measured on its own clock: thinking and context size move the time
to full brief, and streaming moves the time to first words. The TOON test is set up
so it can lose: it ships only if the provider's token counts and latency beat compact
JSON without changing the brief's decisions.
