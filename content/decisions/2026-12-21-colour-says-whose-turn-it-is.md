# Decision: Colour Says Whose Turn It Is

## Date

2026-12-21

## Status

Accepted

## Context

The 2026-12-11 look pass
([PRD](../prds/2026-12-11-the-demo-looks-and-moves-like-a-product.md)) kept colour
scarce on purpose. A sent text was gray, so that colour in a thread only ever meant a
note or a failure. A row's rank was a coloured dot with a muted word, so a queue of
forty rows read as a column of dots. The AI's lines were the info blue.

Ten days later the owner said the product "looks plain or generic" and approved a
mockup for the inbox and the thread
([PRD](../prds/2026-12-21-the-inbox-reads-as-a-product.md)). The mockup spends colour
in three places the earlier pass had held back, and takes one thing off the row.

## Options Considered

1. Keep the 2026-12-11 colour rules and change only layout, spacing and shape.
2. Give sent texts, the rank and the AI's next step colour, and let the accent stand
   for Attend.
3. A new palette and type.

## Decision

Option 2, in four parts:

- **A sent text is the accent colour.** It sits on the right in Attend's teal with its
  own tokens (`--color-bubble-out`, `--color-text-on-bubble-out`). A note keeps the
  warning tint and gains a dashed edge. A text that did not arrive keeps the critical
  tint.
- **The rank's word takes the rank's colour**, and each row leads with its position in
  the queue in a chip of the same colour. The dot is gone from the row. An earlier
  brief's rank stays neutral, and so does an ordinary staff rank.
- **What the brief says to do is the accent, not the info blue.** The next-step block
  on a row, the brief card and the phone's strip all use it. Info blue goes back to
  meaning an open thread and the AI's Normal rank.
- **The phone number leaves the queue row and the thread header.** It is in the
  customer section of the panel, and search still finds a thread by number.

## Reasoning

- The owner picked "looks plain or generic" over density or hierarchy as the problem,
  and "evolve it" over a new direction. That rules out options 1 and 3.
- In a thread the question on every message is who said it. Side and colour answer
  that before a word is read. Gray on gray-white made the advisor's own texts the
  quietest thing in the thread.
- A note is still unmistakable: it is the only dashed thing and the only warm thing in
  a thread, and the composer turns the same colour while one is being written.
- One colour for "Attend is telling you what to do" is easier to learn than a blue
  line here and a teal button there.

## Tradeoffs

- Colour in a thread no longer means "look at this". A failed text is now told apart
  from a sent one by which colour it is, not by being the only coloured thing.
- A long queue is busier. Every row carries a coloured chip and most carry a tinted
  block.
- The number on the chip is the row's place in what is listed, so it changes under a
  filter or a search. It says "third in this list", not "third most urgent in the
  store".
- An advisor who dialled from the row now opens the thread, or searches, to see the
  number.

## Feature Notes

The earlier pass was right that scarce colour makes each use louder; this trades some
of that for a product that reads as its own at a glance, which is what the owner asked
for. No usage metrics yet. Signal to watch: whether advisors mistake a note for a sent
text, or miss an undelivered one, now that both sit beside coloured bubbles.
