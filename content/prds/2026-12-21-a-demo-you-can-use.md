# PRD: A Demo You Can Use

## Status

Built

## Date

2026-12-21

## Summary

Three changes the owner asked for on 2026-12-11 after walking the live demo as a
visitor: a button that puts the suggested reply in the message box, a demo message box
that works, and a second conversation the visitor can have briefed in front of them.

## Problem

The demo showed the product but could not be used. The suggested reply had to be copied
and pasted, the message box was locked, and every conversation arrived already briefed,
so a visitor never saw a brief being made.

## Target User

A visitor to the public demo, sitting where the service advisor sits. The advisor
benefits from `Use reply` too: it is there for real accounts.

## Goal

A visitor can go from the brief to a sent reply without leaving the thread, and can
watch the AI write a brief.

## v1 Scope

1. **Use reply.** A button beside `Copy reply`, which stays. It puts the suggested reply
   in the message box, moves focus there with the cursor at the end, and tells a screen
   reader. Words already in the box are kept and the reply goes under them; pressing
   again adds nothing. It is off when the customer cannot be texted.
2. **A simulated send in the demo.** The message box is open. Send shows the reply in the
   thread, marked "Demo, not texted".
3. **An unbriefed second conversation.** Nina Caldwell's thread is second and has no brief
   until this visitor presses `Generate brief`, whoever was there before. The press is a
   real model call inside the existing caps. Once a cap is spent, the saved brief shows
   with a line saying so. Until the press, the Command Center leaves her brief out and
   `Run pass` leaves her thread alone.

## Non-Goals

- Any change to how a real account sends, or to the consent gate.
- Any change to the demo's hourly or daily caps.
- Saving a visitor's simulated replies, or showing them in the queue row's preview.
- A per-visitor copy of the demo's data. Notes, follow-ups, and Accept or Dismiss are
  still shared between visitors, as before.

## Acceptance Criteria

- Given a suggested reply, when `Use reply` is pressed, then the reply is in the message
  box, focus is there, and the insertion is announced.
- Given text already in the box, when `Use reply` is pressed, then that text is still
  there, above the reply.
- Given the demo account, when a reply is sent, then it shows as "Demo, not texted", no
  Twilio client is made, and no message is saved.
- Given a real account, when a reply is sent, then it takes the same path as before.
- Given two visitors, when the first sends replies and has the second conversation
  briefed, then the second visitor sees neither.
- Given a visitor who has not pressed `Generate brief` there, when they open the Command
  Center or press `Run pass`, then that conversation's brief is still not shown.
- Given a simulated reply, when a note is saved after it, then the note shows below it.
- Given a spent hourly or daily cap, when `Generate brief` is pressed on that
  conversation, then the saved brief shows and no model call is made.

## Risks / Open Questions

- Each visitor's first `Generate brief` on that conversation spends a call, even when an
  earlier visitor already had it briefed. Pressing again while that brief is current
  answers "Brief is up to date." and spends nothing, because the calls are capped and
  shared. Visitors past the caps (5 an hour and 20 a day by default) see the saved brief
  rather than one being written.
- The first saved brief of the day is the seed's, written before the last note on the
  thread, so it is marked as an earlier brief. It suggests a reply, so `Use reply` works
  there too.
- Known limit: each visitor who has one written saves another brief, and the Command Center lists high-risk
  briefs rather than conversations, so a visitor who has asked can see that customer there
  more than once.
- Simulated replies last as long as the browser tab.

## Feature Notes

Visitors share one account and one database, so the per-visitor parts live in the
visitor's browser: a cookie for whether they have asked for the brief, and tab storage
for their replies, both tied to the sign-in. That needed no new table. `Use reply` is
counted with copies, as `AI_REPLY_COPIED`, because both mean the advisor took the
suggestion. No usage metrics yet. Metric to track after launch: how many demo visits
press `Generate brief` on the second conversation.

Screenshots, taken as a demo visitor against a local database and a stand-in model, are
in [`content/feature-assets/demo-you-can-use/`](../feature-assets/demo-you-can-use/).
