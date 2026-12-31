# Decision: A Brief Streams, Thinks Less, and Reads a Smaller Context

## Date

2026-12-11

## Status

Accepted for the four speed levers. The TOON verdict is provisional: not kept, on 8 of
the 20 conversations (7 of them measured before and after), where it sent no fewer
tokens than compact JSON. The other 12, including every long thread, are still to be
measured, and the verdict waits for a full run of all 20 on the current prompt (see
Follow-up). Production stays on JSON while the verdict is provisional.

## Context

In the live demo, a brief took 8-10 seconds from pressing Generate brief to seeing
anything. That figure is the owner's own observation, not a measurement. The panel
showed a skeleton until the whole brief had come back, been checked and been saved.
The owner approved four levers and asked for every one to be measured: think less,
stream, send a smaller context, cap the output. They also asked for a test of TOON
against JSON as the input format. The reply stays JSON, because the strict schema is
what guarantees the brief's fields.

The demo ran `gemini-3.8-flash` when this work began and has since moved to
`gemini-3.6-flash` ([demo cap decision](./2026-12-11-demo-ai-capped-per-pacific-day.md)),
both reached through Gemini's OpenAI-compatible endpoint.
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

1. Turn thinking down to `low` for Gemini models. The other route, `extra_body.google.thinking_config`, sets the same thing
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
thinking and no more, so the ceiling is sent only where thinking is set `low`, which is
a Gemini model. Any other model keeps its own thinking default and gets no ceiling: a
reasoning model at its default can spend more than 2,048 tokens before it writes a
word. The demo's deployment was later made the exception: it sends the ceiling whichever
model is configured. Risk reasons go from six to three. The schema asks for three, and because Gemini
does not enforce `maxItems`, the parser keeps the first three of whatever arrives.

Streaming and strict JSON do combine on this provider, so neither gives way. What is
streamed is a draft: the panel shows it under a "Writing" marker with no buttons.
Only the finished brief is checked against the schema and saved, and the panel then
swaps it in. A draft goes through the same consent rule as the finished brief, so a
customer without SMS consent never sees a suggested reply, even for a moment.

TOON stays in the benchmark (`scripts/brief-bench/toon.ts`, a small encoder written
by hand rather than a new dependency) until the rest of the live run settles whether it
is worth having. Until then production sends JSON.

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
  ```` ```toon ````.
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
# A new file, never a committed one: without --resume, run overwrites --out.
OUT=content/feature-assets/brief-latency/results-$(date +%F)-gemini-3.6-flash.json
OPENAI_API_KEY=... OPENAI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/ \
  OPENAI_MODEL=gemini-3.6-flash pnpm brief:bench run --variants baseline,json,toon --out "$OUT"
pnpm brief:bench report --in "$OUT"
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
prompt's word budgets and rules make its system message 423 characters longer than
the baseline's on every request. That puts the whole request at 10.1% below
baseline for `json` and 20.0% for `toon`.
These are characters, not tokens; the live run reports the provider's token counts.

### Latency, tokens and quality, live (2026-12-11, 23:48-23:51 UTC)

Measured on `gemini-3.6-flash`. The run was planned on `gemini-3.8-flash`, the demo's
model at the time, but on this key 3.8 queued every call for 43-75 seconds before its
first token, whatever the request was, so a run on it would have measured that queue
rather than the levers (see
[the finding](./2026-12-11-gemini-3-8-flash-queued-on-the-free-tier.md)). The demo has
since moved to 3.6 ([demo cap decision](./2026-12-11-demo-ai-capped-per-pacific-day.md)),
so these are the demo's model's numbers. On 3.6 the new request asks for `low`
thinking, the same as it does on 3.8.

The free tier allows 20 requests per day per project per model
(`GenerateRequestsPerDayPerProjectPerModel-FreeTier = 20`). The run stopped at that
limit after 23 of its 60 calls: all three arms on the first 7 conversations, plus
`json` and `toon` on the 8th, all from the demo seed. The 7 longer hand-written threads,
and 5 seeded ones, are still to run. Raw samples, one per call:
[`results-2026-12-11-gemini-3.6-flash.json`](../feature-assets/brief-latency/results-2026-12-11-gemini-3.6-flash.json).
Summary as the script printed it:
[`.summary.md`](../feature-assets/brief-latency/results-2026-12-11-gemini-3.6-flash.summary.md).
Every brief side by side:
[`.briefs.md`](../feature-assets/brief-latency/results-2026-12-11-gemini-3.6-flash.briefs.md).

| Arm | OK | First words p50 / p90 | Full brief p50 / p90 | Input tokens (mean) | Output tokens (mean) | Brief words (mean) |
|---|---|---|---|---|---|---|
| baseline | 7/7 | 5,505 / 8,923 ms | 5,505 / 8,923 ms | 561 | 177 | 66 |
| json | 8/8 | 1,041 / 1,416 ms | 1,782 / 2,443 ms | 439 | 211 | 72 |
| toon | 8/8 | 1,087 / 1,562 ms | 1,896 / 2,727 ms | 444 | 216 | 70 |

Per conversation:

| Conversation | Before: full brief | After, JSON: first words / full | After, TOON: first words / full | Input tokens before / JSON / TOON |
|---|---|---|---|---|
| seed-ro-48219-service-update | 8.8 s | 1.3 s / 2.6 s | 1.1 s / 2.5 s | 793 / 580 / 566 |
| seed-accessory-availability | 9.0 s | 1.1 s / 1.7 s | 1.1 s / 1.8 s | 594 / 448 / 448 |
| seed-test-ride-request | 5.5 s | 1.0 s / 1.8 s | 1.1 s / 1.9 s | 431 / 352 / 369 |
| seed-financing-question | 5.4 s | 0.8 s / 1.6 s | 0.8 s / 1.5 s | 599 / 454 / 452 |
| seed-trade-in-follow-up | 4.9 s | 0.9 s / 1.7 s | 0.9 s / 1.6 s | 439 / 360 / 377 |
| seed-first-service-scheduling | 4.2 s | 0.7 s / 1.4 s | 0.8 s / 1.5 s | 442 / 363 / 379 |
| seed-ro-48244-repeat-repair | 5.8 s | 1.4 s / 2.2 s | 1.2 s / 2.1 s | 627 / 480 / 482 |
| seed-ro-48261-intermittent-stall | not run | 1.5 s / 2.4 s | 2.4 s / 3.2 s | - / 477 / 477 |

What the numbers say:

- **Before and after.** Over the 7 conversations measured in both arms, the median
  conversation reached its first words 5.7 times sooner and its full brief 3.0 times
  sooner. The first words now arrive in about a second, where the panel used to show
  nothing for 4 to 9 seconds.
- **Where the time went.** Input tokens fell 23% (3,925 to 3,037 over the 7), but the
  answer was not shorter: 203 output tokens against 177, 69 words against 66. The word
  budgets did not shorten briefs that were already within them. The `json` arm changes
  thinking, context size, prompt, streaming and the output ceiling together, so these
  numbers measure their combined effect, not any one lever's share. Streaming is what
  moves the first words. Lower thinking is the likeliest reason the full brief is
  faster, since the answer did not get shorter, but no arm isolates it and the
  compatibility endpoint does not report thinking tokens: that part is inferred, not
  measured.
- **TOON, provisional.** On the 8 conversations, TOON sent 3,550 input tokens against JSON's 3,514,
  and was slower at the median on both clocks. Its 7-18% character saving on these
  short threads did not survive tokenisation: TOON quotes every timestamp because it
  contains a colon, and most message bodies because they contain a comma. Whether its
  larger saving on long threads (24% of characters on the hand-written set) turns into
  tokens is the open part, in Follow-up. Until all 20 conversations have run on the
  current prompt, TOON is not kept on partial evidence, and the verdict can still change.
- **Quality.** The before and after briefs agree on department, whether to offer a
  reply, and whether to offer a follow-up in 7 of 7 pairs. They agree on risk level in
  5 of 7 and on escalation in 6 of 7. JSON and TOON agree on risk level in 6 of 8 and
  escalation in 7 of 8: two requests that differ only in the input's format disagree
  about as often as before and after do. For the customer without SMS consent, the model left the reply
  out on its own in all 3 arms, before the app's guard. Read the briefs side by side
  before calling any of the risk-level differences better or worse; the counts say only
  that the two request variants differ, not which change caused it.
- **Invented times, a regression.** Two of the 8 `json` replies promise something no
  message or task holds: Kelsey is offered "Tuesday or Wednesday morning" for a first
  service, and Ruben is told the cold-start test is "tomorrow morning". The `toon` reply
  to Kelsey invents "Tuesday at 10:00 AM or Thursday at 2:00 PM". None of the 7
  `baseline` replies does this; the baseline asked Kelsey which days suit her. The
  prompt already forbade invented facts and promised actions. After this run it gained
  an explicit rule against offering a day, time, slot, price or availability that no
  message or task states, so the briefs recorded here predate that rule. A reply is a
  suggestion the advisor approves before anything is sent, and free text cannot be
  checked for this by code, so the prompt rule is the enforcement.

### The prompt rule, rechecked (2026-12-12, 01:18-01:23 UTC)

The two conversations whose replies invented a time were run again with the rule in
place: the `json` request, three times each, on `gemini-3.8-flash`, because 3.6's daily
quota was spent. The demo now runs 3.6, so the rule has not yet been rechecked on the
demo's model. Raw samples:
`prompt-rule-check-2026-12-12-gemini-3.8-flash-run1.json` to `-run3.json` in
[`content/feature-assets/brief-latency/`](../feature-assets/brief-latency/).

| Conversation | Before the rule (3.6, `json`) | After the rule (3.8, `json`, 3 runs) |
|---|---|---|
| seed-first-service-scheduling | offers "Tuesday or Wednesday morning" | 3 of 3 ask Kelsey which days or times suit her |
| seed-ro-48261-intermittent-stall | promises the test "tomorrow morning" | 3 of 3 say a longer test is needed, with no day |

None of the six briefs names a day, time or slot that no message or task states; the
Ruben briefs repeat the customer's own Saturday. Six runs on two
conversations show the rule working where it failed, not that it always holds; the
follow-up run covers the rest of the set. These calls also queued for 26 to 41 seconds
before their first words, which is the 3.8 queueing recorded in
[its own finding](./2026-12-11-gemini-3-8-flash-queued-on-the-free-tier.md), not
the request.

### Follow-up

The 23 samples above predate the appointment-time rule, so they cannot be finished in
the same file: the rest would be measured on a different prompt and the report would
present both as one request. The results file records a hash of every request the
benchmark sends (each arm's prompt, schema, thinking, ceiling and serialised context,
over all 20 conversations) as `requestHash`, and `--resume` refuses a file whose hash
differs or is missing, as the 2026-12-11 file's is. That file stays as it is, marked
provisional.

The full run starts again: `baseline`, `json` and `toon` on all 20 conversations, 60
samples, on the current prompt and to a new file. It stops at the first 429 and keeps
what it has, and `--resume` on the same file finishes it over three days of free-tier
quota (it resets at about 08:00 UTC). The file is named for the run's first day; the
command below assumes it starts on 2026-12-12:

```bash
OPENAI_API_KEY=... OPENAI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/ \
  OPENAI_MODEL=gemini-3.6-flash pnpm brief:bench run --variants baseline,json,toon --resume \
  --out content/feature-assets/brief-latency/results-2026-12-12-gemini-3.6-flash.json
```

It makes no retries of its own: a retry the SDK made silently inside one smoke-test call
is what turned that call into 106 seconds. Once the 60 samples are in, the report is
run on that file alone, and the TOON verdict above, the numbers, the PRD and its index
are updated to match it.

## Reasoning

Thinking comes before the first character of the answer, so it is pure wait on both
clocks: first words and full brief. Streaming changes what the advisor waits for,
from the last word to the first. The summary is the schema's first field, so the
first words are the summary. A smaller context and a shorter answer cut time at the
two ends of the call. Each lever is small and needs no new dependency or service.

## Tradeoffs

- `low` thinking may make some briefs worse. The quality comparison exists to catch
  that; raising it again is a code change.
- A streamed draft is unchecked text on screen for a few seconds. It cannot be acted
  on, and it goes through the consent rule, but a brief the schema later refuses will
  have been visible as a draft before the error replaces it.
- Shorter briefs say less. The word budgets were chosen to fit the panel the advisor
  reads, not measured against her yet.
- The route now answers 200 before it knows whether the brief will succeed. A
  failure arrives in the stream with the status it used to be answered with, and the
  panel reads it from there.

## Feature Notes

The panel used to show nothing for 4 to 9 seconds. Measured on `gemini-3.6-flash`,
the demo's model, over 7 seeded conversations, it now shows the
summary's first words in about a second (median 1.0 s, 1.4 s at worst) and the whole
brief at a median of 1.7 seconds (2.6 s at worst). Streaming moved the first clock.
Thinking less is the likely lever behind the second, inferred rather than counted,
because the endpoint does not report thinking tokens. Two of the
ideas lost on the evidence. The word budgets did not shorten briefs that were already
short. TOON sent no fewer tokens than compact JSON on the 8 threads measured so far,
despite a 14% character saving on them (20% across all 20); that verdict is provisional
until all 20, the long ones among them, have run on the current prompt. Production
stays on JSON.
