# Decision: The brief looks up what it needs, and the server decides what it may see

## Date

2026-12-25

## Status

Accepted

## Context

A brief was one model call over a context the server had gathered up front. It could not
see the customer's vehicles or the dealership's approved wording, and sending all of that
every time would make every brief slower.

## Options Considered

1. Add everything to the one request.
2. Give the model tools that take ids, and check each id against the staff member.
3. Give the model tools that take no arguments; the server fixes the staff member and the
   conversation, and picks the rows.

## Decision

Option 3, in a loop of at most three model calls inside the thirty seconds one brief
already had.

- Every tool call checks again that the staff member is active and may open the
  conversation, by the rule the inbox reads.
- No tool reads the customer's other conversations. A saved brief is read by everyone who
  can open its thread, now or after a hand-off, and they may not be able to open the others.
- The first turn carries how many follow-ups are open, overdue, and high or urgent priority,
  so those still count as a risk when the model does not look them up.
- Any refused, unknown or failed tool ends in no brief, the same as a provider failure.
- A reply template with a blank in it is not offered. In a brief's reply the message box
  holds Send only on a missing customer or dealership name, so any other blank could be
  texted.
- The trace stores how many rows each tool returned, and each row's id with the short facts
  that can change later: a follow-up's status, priority and due time, a vehicle's mileage
  and relationship, and when each row was last updated. Text is left out on purpose:
  titles, names, notes, messages and template wording stay in their own tables only.
- A refused call that aimed at another conversation is the one worth reading, so the trace
  describes up to five of the arguments it sent. A value is stored only when the whole of
  it is shaped like one of Attend's record ids; anything else is reduced to its type. A
  name is stored only when it is `conversationId` or `customerId` (or the same in snake
  case); any other becomes `(other)`. A tool the model made up is stored as
  `(unknown tool)`. The model may have copied a customer's words into any of these.
- On the demo, the scheduled sweep writes each brief in one call with no tools.

## Reasoning

With no arguments there is nothing for a customer's text to talk the model into sending.
A refusal that ends the brief is easier to trust than one the model can work around.

## Tradeoffs

- A brief that looks something up takes two or three calls, so it is slower and costs more.
  On the demo the sweep spends at most one of the 20 daily calls for each seeded thread
  without a written brief. Visitors' briefs take one to three calls each from the rest.
- The trace does not show text as it was at the time. A row's updated time shows that it
  has changed since, not what it said before.
- A brief does not know what the customer said in another conversation.
- The demo sweep's briefs do not use vehicles or approved wording.

## Feature Notes

What the model may read is decided by the same rule as what the advisor may open. No live
usage or latency figures yet; compare time to a finished brief before and after.
