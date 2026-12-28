# PRD: Alerts Leave With the Account

## Status

Built

## Date

2026-12-28

## Summary

When a staff account is switched off, its alerts that still need somebody move to
the managers and the rest are closed.

## Problem

An advisor leaves and her account is switched off. The alert saying a customer
is waiting on her stays addressed to her, where nobody signs in to see it.

## Target User

The manager who picks up after somebody leaves, and through them the customer who
was mid-conversation.

## Goal

No open alert is addressed to an account nobody can sign in to.

## v1 Scope

- Deactivate moves open work to the active managers and closes what only informed
  that person, in one transaction.
- Alerts raised later about threads and follow-ups the account still holds go to
  the managers.
- A Deactivate that cannot be saved changes nothing and says so on the row it was
  pressed on.
- Alerts already left on inactive accounts are cleared by the next Command Center
  load.

## Non-Goals

- Moving the conversations or follow-ups. Coverage does that for conversations,
  and somebody chooses who gets them.
- Bringing moved alerts back when the account is switched on again.
- A count of moved alerts on Settings. The sentence there is about conversations
  nobody is reading, and a second number would blur it. The audit log holds it.

## Acceptance Criteria

- Given an advisor with a waiting customer, when an admin deactivates her, then
  each manager has that alert once, as old and as urgent as it was, and she has
  none.
- Given a manager who already has the same alert, when it would move to them, then
  they still have one.
- Given an alert that only told her a thread was hers, when she is deactivated,
  then it is closed and goes to nobody.
- Given a customer's text, a stop request, an assignment, a coverage change or
  the scheduled check at the same moment, when both finish, then no open alert is
  on the inactive account and none is lost.
- Given the alerts cannot be moved, when Deactivate is pressed, then the account
  is still active, its alerts have not moved, and the admin reads that.
- Given no active manager, when an admin deactivates somebody, then the admin has
  the alerts.

## Risks / Open Questions

- For the owner: is the admin who pressed Deactivate the right person to receive
  the alerts when there is no active manager?
- Success signal: no open alert addressed to an inactive account. No live usage
  metrics yet.

## Feature Notes

Decision: [Alerts Leave With the Account](../decisions/2026-12-28-alerts-leave-with-the-account.md).
