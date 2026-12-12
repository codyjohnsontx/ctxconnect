# Decision: gemini-3.8-flash Queued on the Free Tier, So the Benchmark Ran on 3.6

## Date

2026-12-11

## Status

Accepted for the benchmark. The demo's own model is not changed here; that choice goes
to the owner.

## Context

The brief latency benchmark
([decision](./2026-12-11-a-brief-streams-and-thinks-less.md)) was planned on
`gemini-3.8-flash`, the model the demo is configured with. The key used was a separate
free-tier key in its own project, not the demo's. On that key, every 3.8 call waited
tens of seconds before its first token, including a one-word answer to a six-token
prompt. That wait is in the provider, not in our request:

| Call (UTC, 2026-12-11) | Model | Endpoint | Request | First token | Total |
|---|---|---|---|---|---|
| Models list | - | OpenAI-compatible | no generation | 0.15 s (connect 0.02 s) | 0.15 s |
| Bench `baseline`, seed-ro-48219 | gemini-3.8-flash | OpenAI-compatible, not streamed | brief, 793 in / 264 out | 57.9 s | 57.9 s |
| Bench `json`, seed-ro-48219 | gemini-3.8-flash | OpenAI-compatible, streamed, `low` | brief, 580 in / 263 out | 106.3 s * | 108.4 s |
| Bench `toon`, seed-ro-48219 | gemini-3.8-flash | OpenAI-compatible, streamed, `low` | brief, 566 in / 243 out | 55.1 s | 56.6 s |
| Tiny, no retries | gemini-3.8-flash | OpenAI-compatible, streamed, `low` | "Reply with the word ok.", 7 in / 1 out | 43.2 s | 43.2 s |
| Tiny | gemini-3.8-flash | native `generateContent`, `thinkingLevel: low` | same, 6 in / 1 out | 74.8 s | 74.8 s |
| Tiny | gemini-3.6-flash | native `generateContent`, `thinkingLevel: low` | same | 1.25 s | 1.25 s |

\* The SDK was still retrying on its own then. The likeliest reading is a first attempt
cut off at the script's 60-second timeout, then a retry. The script no longer retries.

Six more 3.8 calls on 2026-12-12 between 01:18 and 01:23 UTC (the prompt-rule recheck
in the [brief decision](./2026-12-11-a-brief-streams-and-thinks-less.md)) waited 25.9
to 40.9 seconds for their first words, with the full brief 1.0 to 2.1 seconds after
that. The queue was still there under two hours later; the generation itself was quick.

Every response that reported a tier said `standard`. The three bench calls are kept as
[raw samples](../feature-assets/brief-latency/probes-2026-12-11-gemini-3.8-flash-bench.json).

## Options Considered

1. Run the 60-call benchmark on 3.8 anyway.
2. Wait for 3.8's queue to clear and run it then.
3. Run it on `gemini-3.6-flash`, which answered the same prompt in 1.25 seconds, and
   record 3.8's queueing as a finding of its own.

## Decision

Option 3. On 3.8 the queue would have swamped every lever: a one-word answer took
longer than the slowest brief the old request wrote on 3.6. Option 2 had no end date.

## Reasoning

The benchmark measures what the code controls: thinking, streaming, context size and
output length. A provider queue of 40 to 75 seconds is not one of those, and it varied
by 30 seconds between the same one-word prompt on its two endpoints, which no
20-sample comparison could see through.

## Tradeoffs

- The latency numbers belong to 3.6, not to the model the demo runs. 3.6 accepts the
  same `low` thinking level the new request sends to 3.8, so the levers are the same
  levers. Their absolute times on 3.8 are not measured.
- Whether 3.8 queues like this on the demo's own key, at other times of day, or on a
  paid tier was not tested. The owner saw 8-10 seconds in the live demo, much less than
  this, so the queue may belong to this key, this hour, or both.
- Moving the demo to 3.6 would buy back the queue, if the demo sees it too. That is a
  product and cost choice for the owner, and nothing here makes it.

## Feature Notes

A speed project can be swamped by a wait it does not control. Probing with a trivial
prompt before benchmarking separated the provider's queue from the request in four
calls, and kept a 60-call run from measuring the wrong thing.
