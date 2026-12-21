# Decision: A Failed Demo Brief Shows the Saved One

## Date

2026-12-21

## Status

Accepted

## Context

On the live demo, `Generate brief` failed twice on 2026-12-21, 8 minutes apart, with "AI
provider failed to generate a brief." Both times the log said `model: 'gemini-3.6-flash',
error: '503 status code (no body)'`, which is Google's answer when a model is overloaded.
The key, the settings and the caps were fine. The demo makes one try
([demo cap decision](./2026-12-11-demo-ai-capped-per-pacific-day.md)), so one overloaded
answer showed the visitor a red error while a saved brief sat in the database.

The first plan was to ask a second free Gemini model straight away. Three were tested the
same day with the app's own request, on a separate free key:

| Model | Calls | Whole briefs | 503 | Other failures | Rules broken |
|---|---|---|---|---|---|
| `gemini-3.5-flash-lite` | 15 | 11 | 0 | 4 answers cut off, cause not recorded | Told Nina Caldwell "We tried calling"; nobody had |
| `gemini-helium` | 8 | 1 | 6 | one 429, which ended the run | None in its one brief |
| `gemini-3.1-flash-lite` | 15 | 8 | 5 | 2 with no answer in 30 seconds | Told Renee Whitlock "I have escalated this"; that task was still open |

Fourteen of the `gemini-3.5-flash-lite` calls ran on leftover test threads rather than the
seeded conversations, by mistake, so that row says little beyond Nina's thread.

## Options Considered

1. A second free Gemini model, asked when the first is overloaded.
2. Another provider as the backup.
3. A paid tier.
4. Show the visitor the thread's saved brief, and say so.

## Decision

Option 4. When a demo visitor asks for a brief and the provider fails, for any reason and
at any point in the answer, they get the thread's saved brief with the note "The AI could
not write a new brief just now, so this is the saved one." It uses the notice the spent
caps already use. A thread with no saved brief keeps the error, and so does every real
account. The failure is still logged, still recorded as `AI_INSIGHT_FAILED`, and still
counts against the daily allowance.

## Reasoning

- Two of the free models were overloaded within the same few minutes, so a second Gemini
  model may well be down when the first one is.
- None of the three was fit to rely on. Two put false claims in a customer's suggested
  reply, and the third barely answered.
- Another provider means a second key, a second set of limits and the same quality check
  again. A paid tier costs money for a demo meant to stay free. Neither was tested.
- The saved brief is already written, cannot be overloaded, and was already the answer
  when a cap is spent.

## Tradeoffs

- While Google is overloaded, a visitor still does not see a brief being written.
- Pressing again asks the model again, and spends another call, while the saved brief is
  older than the thread's newest message, as Nina Caldwell's is, or has been dismissed. A
  current brief nobody has dismissed is returned as up to date, as before. So during an
  outage, every press on a stale or dismissed brief uses up some of the daily allowance.
- The demo can look healthy while the provider is failing. The log and the
  `AI_INSIGHT_FAILED` events are where that shows.

## Feature Notes

Testing the first plan before shipping it is what ruled it out. The fix that shipped is
smaller, needs no new setting, and does not depend on the provider. No usage metrics yet.
Metric to track after launch: how many demo presses end in `AI_INSIGHT_FAILED` with reason
`provider_failure`.
