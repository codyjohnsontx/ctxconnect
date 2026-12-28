# Decision: Alerts Leave With the Account

## Date

2026-12-28

## Status

Accepted. One part is proposed and waiting for the owner: who receives the
alerts when the dealership has no active manager (see Decision, point 4).

## Context

Switching a staff account off ended its access and touched none of its alerts.
They stayed addressed to somebody who cannot sign in, open for good. New ones
kept arriving too: the inbound text, the follow-up sweep and the possible stop
request all address whoever holds the thread or follow-up, and none of them asked
whether that account was still active.

## Options Considered

1. **Close everything.** Simple, and loses a customer who is waiting.
2. **Move everything to the managers.** Loses nothing, and fills their rail with
   "Conversation assigned to you" written to somebody else.
3. **Move what still needs somebody, close what only informed.**

## Decision

Option 3, in the transaction that switches the account off.

1. Which alerts still need somebody is read from what already withdraws them:

   | Alert | Withdrawn by | On deactivation |
   | --- | --- | --- |
   | New customer message | opening the thread, or answering | moves |
   | Possible stop request | a person's answer | moves |
   | Follow-up due, follow-up overdue | finishing or moving the follow-up | moves |
   | Message failed | the text being delivered | moves |
   | Response time missed | attending to the customer | moves |
   | Unassigned conversation | the thread getting an owner | moves |
   | Conversation assigned, conversation reassigned | nothing but closing the thread | closes |

   Only the exceptions are listed in code (`informingNotificationTypes`), so an
   alert type added later moves until somebody decides otherwise.
2. Each manager gets one alert per fact and keeps their own copy where they have
   one. The moved alert keeps its wording, rank, department, due time and age.
   This holds on a thread already reassigned to a colleague too: the colleague
   keeps the thread, but gets no copy of the old alert unless they are a manager.
3. From then on, an account that is switched off holds a thread or follow-up in
   name only: whatever is raised about it goes to the managers.
4. **Proposed:** with no active manager, the admin who pressed Deactivate gets
   the alerts. This needs no rule of its own, because the routing to managers has
   always included admins and nobody can switch themselves off. The one hole was
   two admins switching each other off at the same moment; the second is now
   refused.

## Reasoning

The conversations and follow-ups themselves still stay where they are, as
[Deactivation Is Final and Visible](./2026-08-14-deactivation-is-final-and-visible.md)
left them: who takes over a book of customers is a choice, and Coverage is where
it is made. Who hears that a customer is waiting in the meantime is not.

A moved alert is a copy of the stored row and not a new alert, because the
customer has been waiting since they texted, not since somebody left.

## Tradeoffs

- Alert writes wait while an account is switched off, for the few milliseconds
  the move takes. That is what keeps a text landing at the same moment from
  leaving its alert behind, and what keeps the two from deadlocking.
- One deactivation never holds them long enough to give up. If it has not finished
  after about four seconds it is refused and changes nothing, because a customer's
  text and its alert come before an admin's convenience. An account with very many
  open alerts, or a slow database, can meet that limit.
- Switching the account back on does not bring moved alerts back. A follow-up it
  still holds and a possible stop request on its threads are raised for it again
  on the next Command Center load, by the rules that raise them for anybody.
- Accounts switched off before this are cleared by the first Command Center load,
  by the same rule, so no migration was needed.

## Feature Notes

The useful question was not where the alerts should go but which of them were
work. The app already knew: it is whatever something other than time withdraws.

Related: [PRD - Alerts Leave With the Account](../prds/2026-12-28-alerts-leave-with-the-account.md).
