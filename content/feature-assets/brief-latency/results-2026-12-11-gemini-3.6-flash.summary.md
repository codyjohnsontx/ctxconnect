Model: gemini-3.6-flash. Samples: 23.

| Variant | OK | First words p50 | First words p90 | Full brief p50 | Full brief p90 | Input tokens (mean) | Output tokens (mean) | Thinking tokens (mean) | Brief words (mean) |
|---|---|---|---|---|---|---|---|---|---|
| baseline | 7/7 | 5505 ms | 8923 ms | 5505 ms | 8923 ms | 561 | 177 | - | 66 |
| json | 8/8 | 1041 ms | 1416 ms | 1782 ms | 2443 ms | 439 | 211 | - | 72 |
| toon | 8/8 | 1087 ms | 1562 ms | 1896 ms | 2727 ms | 444 | 216 | - | 70 |

Agreement on the brief's decisions, same conversation:

| Arms | Pairs | Risk level | Department | Escalation | Reply offered | Follow-up offered |
|---|---|---|---|---|---|---|
| json vs toon | 8 | 6/8 | 8/8 | 7/8 | 8/8 | 8/8 |
| baseline vs json | 7 | 5/7 | 7/7 | 6/7 | 7/7 | 7/7 |

Model left the reply out on its own for a customer without consent: 3/3 (the app's guard removes it either way).
