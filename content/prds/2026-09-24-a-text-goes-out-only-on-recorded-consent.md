# PRD: A Text Goes Out Only on Recorded Consent

## Status

Built - PRs 1 (the consent ledger), 2 (the single choke point), 3 (review
alerts and staff records), 4 (quiet hours) and 5 (audit surfaces, runbook and demo). PR 3 ships only after the Twilio console
steps of decision 8. The runbook's consent scenarios have not been run against a
real Twilio number yet; only the owner can run them.

## Date

2026-09-24

## Owner

Cody Johnson

## Summary

Attend sends texts to dealership customers. Until now the only thing standing
between an advisor and a customer's phone was a boolean that defaulted to
"consented" and said nothing about why. This replaces it with a record: every
grant and every revocation is an event with a date, a method and evidence, and a
text leaves only when that record, the clock and the customer's local time say
it may, decided by plain code with no model involved.

## Problem

A customer created by any path other than texting in (the DMS import is the
first integration named in `docs/demo-script.md`) would be textable at birth
with no evidence of consent. Nothing enforced quiet hours. The STOP word list
missed three of the seven words the FCC treats as a revocation per se (REVOKE,
OPT OUT, OPTOUT), and "Stop." with a full stop fell through. A single wrong
text is a TCPA exposure of $500 to $1,500 and a customer who stops trusting the
store's number.

## Target User

The service advisor, who presses Send and must be able to trust that anything
Attend lets her send is allowed. The dealership owner, who carries the legal
risk and needs a record that holds up in a dispute.

## Goal

The owner's rule, settled 2026-09-24:

> Consent is a hard rule, not a judgment call: no recorded consent, outside
> quiet hours, or after a STOP reply means the send is blocked by plain code
> with no model involved.

## Background

The full analysis, sources and the five-PR plan are in the consent plan report
(section 11 is the PR breakdown). The owner answered its twelve decisions one
at a time on 2026-09-25 and 2026-09-26; they are binding and recorded below.

### Owner decisions

- **1** Quiet hours: the federal window only, 8am to 9pm in the recipient's
  local time, no Sunday rule.
- **1b** Replies outside the window: a reply to a customer text received in the
  last 24 hours may go at any hour; only business-initiated texts are held to
  8am to 9pm.
- **2** Recipient's local time: `Customer.timeZone`, null meaning the
  dealership's zone, editable on the customer card.
- **3** Stop wording that is not an exact keyword: exact keywords revoke; a
  fixed phrase list raises a HIGH review alert and blocks the thread until a
  person records the answer; the alert escalates rather than fades.
- **4** An ordinary text after STOP: stays revoked. Only START, UNSTOP (and YES
  per 8) or a staff-recorded grant restores it.
- **5** Scope: one implicit scope, conversational and informational about the
  customer's own business. "Attend sends no marketing" is a non-goal below; a
  `PROMOTIONAL` scope is reserved for a future design with its own
  written-consent method.
- **6** Expiry for business-initiated texts: a business-initiated text needs a
  grant or an inbound customer text within the last 18 months (the federal
  established-business-relationship period). Replies to a recent customer text
  are unaffected.
- **7** Evidence retention: `ConsentEvent` is never deleted, customer deletion
  is restricted, and the phone is copied onto each event.
- **8** Twilio console: enable Advanced Opt-Out, customise STOP and HELP
  replies to name the dealership and its service phone, keep YES as an opt-in
  keyword but record it as a grant only from a revoked state. The owner does
  the console steps, walked through, before PR 3 ships.
- **9** Cached status: `Customer.smsConsent`, written in the event's
  transaction, with a database-backed test that the cache equals the ledger.
- **10** A blocked attempt is audited with reason, user, conversation, customer
  and the body's length, not the body; the draft survives in the composer.
- **11** Legal questions (whether a human-pressed send is an autodialer, Texas
  telephone-solicitation registration or exemption, whether Texas calling hours
  reach texts to mobiles) go to the dealership's lawyer before Attend is used
  with real customers. The window must stay a one-line setting.
- **12** Staff-recorded consent: `VERBAL_AT_COUNTER` and `WRITTEN_FORM` are
  allowed, with evidence and the recorder required.

Decisions 1 and 6 differ from the plan's recommendations.

## v1 Scope

Five PRs, in order:

1. **The consent ledger** (built). `ConsentEvent`, its enums, the cached status
   on `Customer`, the backfill, `src/lib/consent.ts`, the widened keyword rule,
   the seed, and every badge reading one description.
2. **The single choke point** (built). One pure gate in front of the only Twilio send
   call, a permit type only the gate can make, no Message row on a refusal, an
   `AuditLog` row instead, `Message.consentEventId`, Twilio 21610 recorded as a
   revocation, and the 18-month rule for business-initiated texts (decision 6).
3. **Keywords, review alerts and staff-recorded events** (built). The review alert for
   stop requests in other words, HELP stored with no reply, and the profile
   card actions to record a stop request, a verbal or written consent, or a
   correction.
4. **Quiet hours** (built). 8am to 9pm in the customer's zone (decision 1), with the
   24-hour reply exemption (decision 1b), and `Customer.timeZone` on the card.
5. **Audit surfaces, runbook and demo** (built). Consent history on the card, a
   blocked-texts count in Settings, runbook scenarios and a demo step.

## Non-Goals

- **Attend sends no marketing.** Every text Attend can send is conversational
  or informational about the customer's own business with the store.
- Scheduling or queueing a blocked text to go later. A refusal says when the
  window opens; the draft stays in the composer.
- Voice and email consent. The ledger has a `channel` column so they cannot
  borrow SMS consent later, and only `SMS` exists.
- Reading Twilio's block list. Twilio offers no API for it; Attend's record is
  the truth and Twilio's list is the backstop.

## User Flow

1. A customer texts the store. Attend records that they texted first, with the
   text as evidence, and the advisor can answer.
2. The customer texts STOP (or OPT OUT, REVOKE, "Stop."). Attend records the
   revocation with the text. Attend sends nothing back; Twilio's own reply is
   the one confirmation allowed. The composer is blocked and says START from
   their phone resumes texting.
3. The customer texts START. Texting is allowed again, since that moment.
4. A customer imported with no text and no recorded consent reads "No consent
   on record" everywhere and cannot be texted until a record exists.
5. A customer texts "please stop texting me". Their consent does not change, but
   every text to them is blocked and an alert goes to whoever holds the thread.
   The composer says "Possible stop request" and leads to the customer card,
   where a person reads the text and presses "Record opt-out" or "Not a stop
   request".
6. A customer agrees to texts in person, signs a form, or asks by phone not to be
   texted. The advisor records it on the customer card with what was said, and
   reads what the record will do before saving it.
7. An advisor starts a text at 10pm. Attend refuses it and says when texting opens,
   on their clock and on the customer's. They can go on writing: the draft is kept, Send
   is held until texting opens, and nothing sends it for them.
8. Anyone who can open one of a customer's conversations reads the consent
   history on the customer card: every event, oldest first, with how it
   happened, the evidence and who recorded it.
9. A manager or admin opens Settings and reads how many texts Attend refused in
   the last 7 days, by reason.

## Requirements

- No customer is consented by default.
- The ledger is append-only; a correction is a new event.
- Every surface that shows consent reads one description from
  `src/lib/consent.ts`.
- Nothing about consent depends on a model's output.

## User Stories

- As a service advisor, I want the composer to refuse a text the store has no
  right to send, so that I never have to remember who opted out.
- As a service advisor, I want to see since when and why a customer may be
  texted, so that I can answer a customer who asks why they are hearing from us.
- As the owner, I want every grant and revocation recorded with its evidence,
  so that a dispute can be answered from the record.

## Acceptance Criteria

PR 1:

- Given the seeded database, when the migration runs, then every seeded
  customer who texted in is `GRANTED` with `smsConsentEventId` naming an event
  whose `messageId` is their first inbound message, Lena Ortiz is `REVOKED`
  naming the STOP message, and no seeded customer is `NONE`.
- Given a customer row inserted with no event, then its status is `NONE`, the
  customers page shows "No consent on record" in red, and a send returns 403
  with `NO_CONSENT`.
- Given `tests/consent.test.ts`, then the derivation is pinned: empty is NONE;
  latest `occurredAt` wins over `createdAt`; STOP then START is GRANTED; every
  `ConsentMethod` is classified as GRANTED-only, REVOKED-only or either, and
  the migration's CHECK constraints agree.
- Given `tests/consent-keywords.test.ts`, then "STOP", "stop", " Stop. ", "OPT
  OUT", "optout", "REVOKE" revoke; "unstop" and "start" grant; "stop please" is
  a review phrase, not a revocation; "yesterday" is nothing.
- Given the database-backed `tests/consent-cache.test.ts`, then for every
  customer the cached status equals `consentState` over their events.
- Given `docs/twilio-local-verification.md` scenario 3 replayed, then STOP and
  START each write exactly one `ConsentEvent` and a replay writes nothing.

PR 3:

- Given a customer with consent texts a possible stop request, then no consent
  event is written, the next text to them on any thread is refused with 403
  `CONSENT_REVIEW`, and a HIGH alert quoting the text goes to the thread's
  assignee, or to the managers when nobody holds it.
- Given an open possible stop request, when the customer texts something
  ordinary, or staff read, answer, reassign or close the thread, then the block
  and the alert stay. An exact STOP or START, or a staff record made since,
  settles both.
- Given "Record opt-out", then a `REVOKED / STAFF_RECORDED_REQUEST` event names
  the text as its evidence. Given "Not a stop request", then an `AuditLog` row
  says who answered. If the customer has no consent event and no other open
  possible stop request, that text is also recorded as texting first
  (`GRANTED / CUSTOMER_TEXTED_FIRST`, dated when they sent it), and the card says
  so before the press. Otherwise no event is written.
- Given the alert cannot be saved, then the text is stored, the block holds, the
  log names an error code and not the customer's words, and the next Command
  Center load raises the alert.
- Given a staff record with an empty evidence box, then the form says so and
  nothing is saved.
- Given a consent recorded with a date before the customer's STOP, then they stay
  opted out.
- Given HELP arrives, then it is stored, no event is written and Attend sends
  nothing.

PR 4:

- Given a text the store starts, then on a Tuesday it is refused at 07:59, goes at
  08:00 and at 20:59, and is refused at 21:00 with the opening at 08:00 on
  Wednesday. Sunday is the same as any other day.
- Given 2026-03-08 and 2026-11-01, when the clocks change, then the customer's wall
  clock decides, not the UTC offset.
- Given a customer whose card says Mountain, at 08:30 Central, then a text to them is
  refused and one to a Central customer goes.
- Given a text the store starts at 22:00, then the answer is 403 `QUIET_HOURS` with
  the opening time, no message is saved, and the composer says when texting opens on
  the advisor's clock and on the customer's.
- Given quiet hours, then the message box still takes a draft and only Send is held.
  Given a STOP, no consent or an open possible stop request, then the box stays locked.
- Given a thread open when texting opens, then Send becomes usable and the draft is
  still there. The server decides again when it is pressed. Given the server still
  answers with quiet hours, or cannot be reached, then the page asks again.
- Given the demo account outside the hours, then its composer holds Send the same way.
- Given a customer text from the last 24 hours, then any text on that thread goes at
  any hour, also when the store has already replied: the customer texts at 21:30, the
  store replies at 21:31, and a second text at 21:32 goes. A text more than 24 hours
  after the customer's newest one is held to the window.
- Given a STOP or an open possible stop request at 22:00, then that is the reason
  shown, not quiet hours.
- Given a time zone Attend does not know, then the customer card refuses to save it.

PR 5:

- Given Lena Ortiz's card in the seeded data, then `Consent history` shows
  "Texting allowed", "they texted first" and "Opted out", "they replied STOP",
  each with its date, and the message box says why it will not send. Her own
  words show under each event only on a freshly seeded database (see Risks).
- Given any customer, then the history lists every event of the ledger, oldest
  first, ends on the event the badge rests on, and says each one in the badge's
  words (`tests/consent-history.test.ts`).
- Given a staff-recorded event, then its line names who recorded it and when,
  beside when the customer acted.
- Given an event recorded from a text on a conversation the reader cannot open,
  then the event is listed and its words are not sent to her browser.
- Given a long history, about 12 events on a 360 pixel wide screen, then every
  event is on the card with nothing to press, nothing cut off and no sideways
  scroll.
- Given Settings opened by a manager or an admin, then `Blocked texts` shows
  how many sends were refused in the last 7 days, by reason, or "No texts were
  blocked in the last 7 days." Other roles do not see it.
- Given `docs/twilio-local-verification.md`, then scenarios 12 to 19 cover OPT
  OUT, "stop please", HELP, a send after STOP, the carrier block 21610, a
  possible stop request answered both ways, and quiet hours, each marked as not
  yet run against a real Twilio number.
- **Not met yet:** the scenarios run once against a real Twilio number, with
  the `OptOutType` values Twilio sent written into the runbook's results table.
  That needs the owner's phone and the Twilio console, so the table is empty.

PR 2 carries the acceptance checks in the plan's section 11, amended by
owner decisions 1, 1b and 6 above.

## Edge Cases

- A customer's first-ever text is STOP: recorded as a revocation only, never as
  texting first.
- YES from a customer who has not opted out is an ordinary "yes", not a
  consent event.
- An ordinary text after STOP restores nothing (decision 4).
- A possible stop request in other words ("stop texting me") writes no event in
  the ledger when it arrives, and does not count as texting first. It blocks
  until somebody answers it (PR 3). Once a person has decided it was ordinary
  ("Can I stop by Saturday? Text me"), it does count as texting first when the
  customer has no consent event.
- A possible stop request landing while an advisor presses Send: both take the
  customer's lock, so the text is either sent before the request was stored or
  refused after it.
- A consent being saved while a STOP lands: the record is refused, because the
  customer's record is no longer the one the advisor read.
- A staff-recorded event dated before a later STOP does not outrank the STOP:
  the ledger orders by when the customer acted.
- A STOP and a START landing together are recorded one after the other; the
  cache is recomputed under a lock on the customer row.
- An ordinary text racing a STOP from the same customer: the webhook takes the
  customer's lock before it writes anything, reads the consent status under it,
  and dates the text from the database clock under it, so whichever text takes
  the lock first is both classified first and sorted first. The customer ends
  opted out in every interleaving (decision 4).
- Two legacy texts in the same millisecond: the backfill orders them by when
  the old webhook recorded the opt-in or opt-out each one caused; if those
  records tie too, by the customer's final legacy flags, so the keyword
  matching where they ended up comes last; then by id. Never by a random
  event id.

- A thread left open overnight asks the server again a few seconds after texting
  opens, and every half minute while it is still refused, so the composer does not go
  on refusing.
- A browser that does not know the customer's zone prints the opening time on the
  advisor's clock alone.
- A thread left open past 9pm still shows an open composer; the send is refused and
  the draft stays.
- "Not a stop request" is not in the consent history (PR 5): the answer is an
  audit row and no event of the ledger. Where it also records the text as the
  customer texting first, that event is listed. "Record opt-out" is an event and
  is listed.
- An event whose text was since deleted keeps its line in the history, with no
  words under it.
- A refused send is counted when Send is pressed and the gate says no. A message
  box that was already locked when the thread opened refuses nothing, so it adds
  nothing to the count in Settings.

## Data Requirements

- `ConsentEvent`: customer, phone copied at write time, channel, kind, method,
  the evidencing message, the recorder, evidence text, when the customer acted,
  when the row was written, provider reference.
- `Customer.smsConsent` and `Customer.smsConsentEventId`, replacing
  `smsOptedIn`, `smsOptedOut`, `optedInAt`, `optedOutAt`. `OptInEvent` is
  dropped once backfilled.
- `Customer.timeZone` (PR 4): nullable, an IANA zone; null means the dealership's.
- Before the migration runs against production, the owner runs the read-only
  count in the plan's section 4.6 and puts the numbers in the PR.
- PR 5 adds no column and no migration. The history reads `ConsentEvent`; the
  count reads the `AuditLog` rows with action `sms.send.blocked`, which hold a
  reason and the body's length and never the body.

## Analytics / Success Metrics

No real usage metrics yet. Signals to track after launch: blocked sends by
reason (on Settings since PR 5, for the last 7 days), customers at `NONE` after
the DMS import, and review alerts older than one business day.

## Risks

- Existing behaviour tightens: a customer with no inbound text and no event
  becomes unsendable, and a customer who once texted "REVOKE", "OPT OUT" or
  "Stop." is now opted out. The pre-migration count shows the first set.
- Deploy skew: the old columns are dropped, so code still running from the
  previous deploy fails on customer reads until the new build takes over.
- A review alert nobody acts on (PR 3) is a violation at ten business days; the
  alert ranks URGENT after a day and nothing but an answer withdraws it. It
  climbs when somebody opens the Command Center, which is where the sweep runs.
- Texts already stored when PR 3 ships are read by the same rule, so a customer
  whose old text reads as a possible stop request is blocked, and alerted about,
  until somebody answers it.
- Merged before the console steps of decision 8, customers get Twilio's
  standard replies, which do not name the dealership, while Attend stays silent;
  and if YES is not an opt-in keyword there, a YES after a STOP shows texting
  allowed in Attend while Twilio refuses the text.
- Known limit (PR 5): a demo reseed, which the demo deployment runs nightly,
  leaves a seeded customer's consent history alone but deletes the texts its
  events quote. After the first one the events are listed without the
  customer's words, and their dates stay those of the first seed while the
  thread's texts carry newer ones. Presenting the words needs a freshly seeded
  database.
- Clock and zone bugs are invisible locally (PR 4), so every test names its instant and
  its zone, and the suite is run on machines set to UTC and to Pacific time.

## Open Questions

- The three legal questions in decision 11, for counsel.
- Reassigned numbers: decision 6's 18-month rule limits exposure but does not
  detect a number that changed hands.

- Who may record consent. Built as whoever may edit the customer's details, the
  smallest rule the app already had. Limiting a grant over an opt-out to managers
  is one check in `recordCustomerConsent`.
- How long a possible stop request waits before its alert ranks URGENT. Built as
  24 hours by the clock (`REVIEW_ESCALATES_AFTER_MS`), not business hours.


- Whether the demo should show a blocked customer in the advisor's own lane.
  Answered 2026-12-26: yes. Lena Ortiz's seeded conversation was a general
  enquiry held by the manager, so `View demo` could not open it and the demo
  step signed in as the general manager. Her thread is now a Service one held
  by the service advisor, `View demo` opens it, and the queue the script
  describes has seven rows where it had six.
- Whether a "Not a stop request" answer belongs on the customer card. Left off:
  it is an audit row, not a consent event, and listing it means reading a second
  source into the history.
- Whether Settings should also count a message box that was locked before
  anyone pressed Send. Built as refused sends only, which is what the audit log
  holds.

## Tickets

The five PRs in v1 Scope, each with the acceptance checks above or in the
plan's section 11.

## Implementation Notes

PR 1:

- `src/lib/consent.ts` is database-free: `consentState`, `describeConsent`,
  `cachedConsentState`, `consentBlockMessage`, `classifyConsentReply`,
  `inboundConsentEffect`, and `consentMethodRules`, a `Record` over the method
  enum so a new method does not compile unclassified.
- `src/lib/consent-ledger.ts` `recordConsentEvent` is the only writer of an
  event and of the cache. It locks the customer row, inserts, and rewrites the
  cache from `consentState` over the whole ledger in the same transaction.
- The migration carries two CHECK constraints Prisma cannot express: the
  pairing of method to kind, and the recorder and evidence every staff-recorded
  method needs. The recorder's foreign key is `RESTRICT`, not `SET NULL`,
  because nulling it would break that check. A trigger refuses any update or
  delete of an event, except the `SET NULL` that clears `messageId` when the
  evidencing text is deleted, and a statement trigger refuses `TRUNCATE`,
  including one cascading from `Customer`. Dropping the schema, which is what
  a migrate reset does, is unaffected.
- The backfill classifies every stored inbound text with the widened rule,
  restated as the SQL function `consent_classify_reply`, rather than copying
  `OptInEvent` rows, so each event names the text it rests on. As in the
  webhook, a possible stop request in other words is not texting first: the
  grant rests on the first text that is not one, and a customer who only ever
  sent one stays `NONE`. `OptInEvent` rows the texts do not reproduce (seeded
  rows, or a webhook row whose text is gone) are kept, saying where they came
  from. Backfilled ids are numbered in that order, so a tie at the same
  `occurredAt` resolves the same way every time.
- Every text is read in one canonical form, identical in the webhook and the
  backfill's SQL: Unicode NFKC, invisible format characters (zero-width
  spaces and joiners, soft hyphens, direction marks) removed, every line
  break (including U+0085 and U+2028) a line break and every other space a
  space, upper-cased, and every quote, bracket, asterisk, dash, punctuation
  mark or emoji a separator; an apostrophe belongs to a word only between two
  letters or digits. So “STOP”, ‹CANCEL›, 「QUIT」, *STOP*, "STOP…",
  "STOP 🛑" and "S\u200BTOP" revoke, and ‹START› grants. Where the rule has
  to guess, it guesses stop request.
- The review phrase list leaves out CANCEL, END and QUIT as words inside a
  longer text: they revoke as a whole message, but "cancel my appointment" and
  "end of the day" are a service inbox's ordinary business. STOP stays in it,
  except in the everyday phrasings "stop by", "stop in", "stop over", "won't
  stop", "wont stop" and "will not stop" ("can I stop by Saturday", "my
  brakes will not stop"). Such a phrase lets a text through only when nothing
  else in the whole message could be a stop request: no other review word or
  phrase, and no contact word anywhere (text, txt, message, msg, sms, call,
  contact, number and their forms), so "you won't stop. You texted me again."
  goes to review. Its words join only across spaces on one line, never
  punctuation or a line break ("Stop. In future call me"). "Stop at" is not
  on the list: "stop at once" and "stop at this point" are stop requests, so
  "can I stop at the shop at 3" goes to review.
- The seed writes events the way the real writers do: the webhook's rule over
  each seeded text, and a staff-recorded consent (one verbal, one written) for
  the two seeded customers who never texted in. That happens once per
  customer: a reseed leaves any customer who already has a consent history
  exactly as it stands, because replaying the recreated texts would append a
  "texted first" newer than a STOP recorded since.
- The send route refuses anything but `GRANTED` with 403 and a `reason` of
  `REVOKED` or `NO_CONSENT`. The 18-month rule (decision 6) is PR 2's: the
  ledger already exposes when a grant was made, and the inbound-text half of
  the rule reads messages, not the ledger.

PR 2:

- `src/lib/send-gate.ts` is database-free: `decideSend` reads the ledger's
  `consentState`, the clock, the recipient's zone, whether the text is a
  `REPLY` or `INITIATED` (`classifyOutbound`) and a contact-window policy, and
  returns a `SendPermit` or a refusal: `REVOKED`, `NO_CONSENT`, `LAPSED`
  (decision 6) or `QUIET_HOURS`. The permit's brand is a symbol the module
  never exports. `describeRefusal` is the composer's copy and replaces PR 1's
  `consentBlockMessage`.
- A text is a `REPLY` while the customer's newest text on the thread is no more than
  24 hours old, whether or not the store has already replied to it.
- Decision 6 is checked only for `INITIATED` texts: the grant or the
  customer's newest text on any thread must be within 18 calendar months
  (UTC, clamped to the month's end). A reply always rests on a text from the
  last day, so it cannot lapse.
- The gate takes the contact window as a policy, `CONTACT_WINDOW`, and a reply
  skips it (decision 1b). PR 4 below sets the hours and the recipient's zone.
- `src/lib/sms-send.ts` `sendCustomerText` locks the customer row, reads the
  ledger and the thread, and either writes the `Message` as `QUEUED` with
  `consentEventId` or writes `AuditLog` `sms.send.blocked` (reason, user,
  conversation, customer, body length) and returns 403. Twilio is called after
  that commit. Anything thrown inside the transaction is a 503 with nothing
  sent. On 21610 the queued row is deleted, a `REVOKED / PROVIDER_BLOCK` event
  dated by the database clock is written, the refusal is audited, and the
  advisor is told the carrier holds a STOP. If Twilio accepts the text but the
  write marking it sent fails, the advisor is told delivery is unknown
  (`DELIVERY_UNKNOWN`), not that nothing went; a durable send-attempt record
  that prevents a duplicate is a follow-up.
- The thread page runs the same reads as a dry run (`previewSendBlock`) and
  hands the composer `sendBlock`; the date in it is printed by
  `LocalTimestamp` in the browser. A read that throws shows sending as blocked
  (`UNREADABLE`) rather than taking the thread page down, never as allowed.
- `Message.consentEventId` is nullable: texts sent before PR 2 name no grant.

PR 3:

- The open question is never stored. `openStopReview` in `src/lib/consent.ts`
  derives it from the customer's texts, the ledger and the answers staff gave,
  and the send gate reads it under the customer's lock. So the block does not
  depend on the alert.
- What settles a text is `answersReview` on `consentMethodRules`, decided for
  every method. A customer texting first does not, and neither does a record of
  something that happened before the text.
- "Not a stop request" is an `AuditLog` row (`consent.review.not_a_stop`), not a
  `ConsentEvent`, because the answer is staff's act and not the customer's. The
  text is the customer's act, so when their ledger is empty and no other question
  is open, the same transaction records it as `CUSTOMER_TEXTED_FIRST` at the
  text's own time. A STOP since then outranks it.
- `syncConsentReviewAlert` in `src/lib/consent-review.ts` is the only thing that
  raises or withdraws the `CONSENT_REVIEW` alert. It runs after the text or the
  answer has committed, when the thread's holder, department or priority is
  changed by hand, and again for everyone on each Command Center load.
- `previewConsentRecord` in `src/lib/consent-record.ts` says what a record will
  do; the card shows it and the action decides again from it. A grant is refused
  if the record changed since she read it, and over an opt-out she has to tick a
  box. A stop request dated before the consent in force is refused, because it
  would stop nothing. A consent dated after a STOP but before a possible stop
  request they sent since lifts the STOP and leaves texts blocked on that
  request, and the card says so.
- `OptOutType` is kept as the event's `providerRef`. Attend's own keyword rule
  decides; the one thing Twilio's value adds is a STOP on a word Attend does not
  list. It never grants.
- The demo account cannot save a consent record: its visitors share one account
  and the ledger is never reset.

PR 4:

- `CONTACT_WINDOW` in `src/lib/send-gate.ts` is still the one line that sets the hours:
  `dailyWindow({ opensAtHour: 8, closesAtHour: 21 })`, from `src/lib/contact-window.ts`.
- The wall-clock helpers `dealership-day.ts` had moved to `src/lib/time-zones.ts`,
  because the customer's hours and the dealership's day read a clock the same way.
- The gate reads `Customer.timeZone` under the customer's lock, with the ledger. A
  reply never asks for the zone, so a zone nobody can read does not hold one.
- The opening time leaves the server as an instant and is printed in the browser on
  both clocks; the scan in `tests/dealership-day.test.ts` refuses it anywhere else.

PR 5:

- `src/lib/consent-history.ts` is database-free: `consentHistory` puts the
  ledger in `consentHistoryOrder`, the order `consentState` picks the newest by,
  and says each event through `describeConsentEvent`, which reads the same words
  as `describeConsent`. The card never reads the cached status for it.
- Evidence is a staff note or the customer's text. It is shown only to a reader
  who can open one of the customer's conversations, and a text on a thread she
  cannot open is withheld on the server. `getConsentHistory` in
  `src/lib/data.ts` logs the customer id and an error code, never the row.
- `summarizeBlockedSends` in `src/lib/send-gate.ts` counts by reason from the
  audit rows' `metadata`. A carrier refusal (21610) is recorded as `REVOKED`
  with `carrierBlock` and is counted on a line of its own, because it is the one
  refusal that says Attend's record and the carrier's had drifted.
- The window is the last 7 days by the clock, not 7 dealership days.

## Feature Notes

A compliance rule turned into product design: the owner's "hard rule, not a
judgement call" became a data model (an append-only ledger with evidence) and a
single pure function every surface reads, rather than a model or a checkbox.
The scope was cut into five reviewable PRs, and the twelve owner decisions were
taken one at a time, two of them against the recommendation. No live usage
metrics yet.

The last PR is the audit surface: the record a dispute would be answered from is
on the customer card in the words the badge uses, and the count of refused sends
is the first number the feature produces. It counts refusals, not customers
protected, and the real-number verification is written down as still owed
rather than assumed.

Captures, in `content/feature-assets/2026-12-26-consent-history/`: the seeded
opted-out customer's card on a phone, and the blocked-texts card in Settings on
a phone, counting sends refused on a local database. The README has the card at
desktop width (`public/screenshots/consent-history.png`).
