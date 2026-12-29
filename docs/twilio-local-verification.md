# Twilio Local Verification

Use this runbook to validate the hardened Twilio webhook behavior locally with a public tunnel, real Twilio traffic for the happy path, and signed replays for duplicate and failure-path checks.

## Prerequisites

- Local `.env` is configured and `pnpm prisma:generate` has already been run.
- `TWILIO_AUTH_TOKEN` is set locally.
- The Twilio sender is attached to the Messaging Service referenced by `TWILIO_MESSAGING_SERVICE_SID`.
- A public HTTPS tunnel is available for local port `3000`.
- You can sign in as `gm@ctxchat.local` with password `ctxdemo123`.

## Local Startup

1. Set `NEXTAUTH_URL` and `NEXT_PUBLIC_APP_URL` to the public tunnel URL.
2. Start the app with `pnpm dev`.
3. Open `/settings` through the public tunnel URL and confirm `Twilio` and `Public app URL` both show healthy.
4. Open Prisma Studio with `pnpm exec prisma studio` for row-level inspection.

## Twilio Console Wiring

In the Twilio Messaging Service used by local dev:

- Set the inbound webhook to `POST <public-url>/api/twilio/inbound`
- Set the delivery status callback to `POST <public-url>/api/twilio/status`

The webhook URL Twilio calls must match the exact public URL the app sees. If the protocol, host, or path differs, signature verification should fail.

## Replay Tool

Use the built-in replay tool to send Twilio-signed form posts:

```bash
pnpm twilio:replay --url <public-url>/api/twilio/inbound \
  --field MessageSid=SM123 \
  --field From=+15551234567 \
  --field Body=hello
```

The tool supports:

- `--signature valid` for a correctly signed request
- `--signature missing` for an unsigned request
- `--signature invalid` for a bad signature
- `--payload-file <path>` for replaying a saved flat JSON payload
- `--auth-token <value>` when the app under test is intentionally missing `TWILIO_AUTH_TOKEN` but the replay itself still needs to be signed

## Acceptance Scenarios

### 1. Real inbound happy path

Send a real SMS from a fresh mobile number to the Twilio sender.

Confirm:

- One new `Customer`
- One open `Conversation`
- One inbound `Message` with the inbound `MessageSid`
- One active unassigned notification visible in `/command-center`
- One `ConsentEvent` (`GRANTED`, `CUSTOMER_TEXTED_FIRST`) naming the inbound message
- `/customers` shows `Texting allowed`
- `/inbox/<conversationId>` shows the inbound message and `Texting allowed since ... - they texted first`

### 2. Duplicate inbound replay

Replay the same inbound payload with the same `MessageSid`:

```bash
pnpm twilio:replay --url <public-url>/api/twilio/inbound \
  --field MessageSid=<same-inbound-sid> \
  --field From=+15551234567 \
  --field Body="Original body"
```

Confirm HTTP `200` with the body `<Response></Response>`, and no additional `Customer`, `Conversation`, `Message`, `ConsentEvent`, or `Notification` rows. Any other body on a `200` would be texted to the customer.

### 3. STOP and START replay safety

Send a real `STOP` message, then a real `START` message from the same phone.

Confirm:

- `STOP` creates exactly one `ConsentEvent` (`REVOKED`, `KEYWORD_STOP`) and the customer reads `Opted out`
- `START` creates exactly one `ConsentEvent` (`GRANTED`, `KEYWORD_START`) and the customer reads `Texting allowed`
- An ordinary text between the two creates no `ConsentEvent` and the customer stays `Opted out`
- Replaying either signed payload with the same `MessageSid` returns `200` and creates nothing extra

### 3a. A possible stop request, and HELP

Replay a stop request in other words from a customer who may be texted:

```bash
pnpm twilio:replay --url <public-url>/api/twilio/inbound \
  --field MessageSid=SM_REVIEW \
  --field From=+15551234567 \
  --field Body="please stop texting me"
```

Confirm:

- The message is stored and no `ConsentEvent` is created
- One active `CONSENT_REVIEW` notification quotes the text, for the assignee, or for each manager when nobody active holds the thread
- The composer is blocked with `Possible stop request`, and stays blocked after an ordinary text from the same phone
- `Record opt-out` on the customer card creates one `ConsentEvent` (`REVOKED`, `STAFF_RECORDED_REQUEST`) naming the message, and the notification resolves

Then replay HELP as Twilio forwards it with Advanced Opt-Out on:

```bash
pnpm twilio:replay --url <public-url>/api/twilio/inbound \
  --field MessageSid=SM_HELP \
  --field From=+15551234567 \
  --field Body=HELP \
  --field OptOutType=HELP
```

Confirm the message is stored, and that no `ConsentEvent` and no outbound `Message` is created.

HELP does not lift the opt-out recorded above. Send a real `START` from that phone and confirm the customer reads `Texting allowed` before continuing, or step 7 cannot send to them.

### 4. Signed but unusable inbound payload

Replay a signed inbound request with a fresh `MessageSid` but missing `Body`:

```bash
pnpm twilio:replay --url <public-url>/api/twilio/inbound \
  --field MessageSid=SM_MISSING_BODY \
  --field From=+15551234567
```

Repeat with missing `From`.

Confirm HTTP `200` and no new rows.

### 5. Unauthenticated inbound

Send unsigned and bad-signature versions of the same request:

```bash
pnpm twilio:replay --url <public-url>/api/twilio/inbound \
  --field MessageSid=SM_BAD_SIG \
  --field From=+15551234567 \
  --field Body=test \
  --signature missing
```

```bash
pnpm twilio:replay --url <public-url>/api/twilio/inbound \
  --field MessageSid=SM_BAD_SIG \
  --field From=+15551234567 \
  --field Body=test \
  --signature invalid
```

Confirm HTTP `403` and no data changes.

### 6. Missing auth token

Temporarily remove `TWILIO_AUTH_TOKEN` from the local app process, restart `pnpm dev`, and replay a previously valid request:

```bash
pnpm twilio:replay --url <public-url>/api/twilio/inbound \
  --field MessageSid=SM503TEST \
  --field From=+15551234567 \
  --field Body=test \
  --auth-token <real-twilio-auth-token>
```

Confirm HTTP `503` and no writes. Restore `TWILIO_AUTH_TOKEN` before continuing.

### 7. Live outbound status callback

From the app UI, send an outbound SMS to the same customer.

Confirm:

- The outbound `Message` row receives a `twilioSid`
- Twilio requests `/api/twilio/status`
- The row updates to the mapped delivery state

If no live callback arrives, inspect Twilio request logs before continuing. Do not use replay tests to hide missing sender configuration.

### 8. Duplicate status replay

Replay the most recent live status payload against the same outbound `twilioSid` and confirm HTTP `200` with no duplicate notifications or state churn.

### 9. Failed then delivered status transition

Replay a failed status:

```bash
pnpm twilio:replay --url <public-url>/api/twilio/status \
  --field MessageSid=<real-outbound-sid> \
  --field MessageStatus=failed \
  --field ErrorMessage="Carrier rejected"
```

Confirm:

- The message becomes `FAILED`
- Exactly one active `MESSAGE_FAILED` notification appears in `/command-center`
- `/settings` shows the latest delivery issue

Replay the same failed payload and confirm no duplicate notification.

Then replay a delivered status:

```bash
pnpm twilio:replay --url <public-url>/api/twilio/status \
  --field MessageSid=<real-outbound-sid> \
  --field MessageStatus=delivered
```

Confirm the message becomes `DELIVERED` and the active `MESSAGE_FAILED` notification resolves exactly once.

### 9a. A carrier block reported in the callback (error 21610)

Send one more text from the app, then replay a failed status for it that carries the error code:

```bash
pnpm twilio:replay --url <public-url>/api/twilio/status \
  --field MessageSid=<newest-outbound-sid> \
  --field MessageStatus=failed \
  --field ErrorCode=21610
```

Confirm:

- The message becomes `FAILED` and managers get one `MESSAGE_FAILED` notification
- One `ConsentEvent` (`REVOKED`, `PROVIDER_BLOCK`) with `providerRef` `21610`, dated when that text was written
- The customer reads `Opted out` and the composer is blocked

Replay it again and confirm there is still one event. Then text `START` from that phone, replay it once more, and confirm the customer still reads `Texting allowed`.

### 10. Unknown outbound SID

Replay a signed status callback with a fake `MessageSid`:

```bash
pnpm twilio:replay --url <public-url>/api/twilio/status \
  --field MessageSid=SM_UNKNOWN \
  --field MessageStatus=delivered
```

Confirm HTTP `200` with no data changes.

### 11. Unauthenticated and missing-auth-token status checks

Repeat the `403` and `503` checks against `/api/twilio/status` and confirm no `Message` or `Notification` changes.

## Consent Scenarios

Scenarios 12 to 19 check what Attend does with opt-out words, a text after a STOP, a carrier block, a possible stop request and quiet hours, on a real Twilio number.

**None of them has been run against a real Twilio number yet.** Each one says so under its heading. Only the account owner can run them: they need a real mobile phone, the Twilio console and real texts. The automated suites cover the same rules with Twilio stood in for (`tests/consent-review.test.ts`, `tests/send-gate.test.ts`), which says what Attend does and nothing about what Twilio does. When you run a scenario, fill in its row of the table under [Results](#results). Write down only what you saw.

### Before you start

In the Twilio console, on the Messaging Service the local app sends from:

1. Set the inbound webhook and the delivery status callback as in [Twilio Console Wiring](#twilio-console-wiring).
1. Open the `Opt-out` tab and do the steps under `Twilio Opt-Out Replies` in [vercel-twilio-deploy.md](./vercel-twilio-deploy.md): the opt-out and help messages name the dealership, `REVOKE` and `OPTOUT` are opt-out keywords, `YES` is an opt-in keyword, and `Enable advanced opt-out` is on. Twilio sends the `OptOutType` field only while it is on.

Then:

1. Sign in as `gm@ctxchat.local`, so every thread and Settings are in reach.
1. Text the Twilio number from the phone you will use, once, so the customer exists and reads `Texting allowed`. Give them a name on the customer card and move the conversation to a department if you want an advisor to see it.
1. Keep Prisma Studio open on `ConsentEvent`, `Message` and `AuditLog`.

Where to read what Twilio sent: the `OptOutType` field is in the form body of the `POST /api/twilio/inbound` request, which your tunnel's request inspector shows. When the text wrote a consent event, the same value is in `ConsentEvent.providerRef`; if Twilio sent no `OptOutType`, that column holds the message SID instead.

Where to read what Attend did: the customer card's `Consent history` lists every `ConsentEvent`, oldest first. `/settings` shows `Blocked texts`, the refused sends of the last 7 days by reason.

### 12. OPT OUT, as two words

Real Twilio number: not yet run.

From the phone, text `OPT OUT`.

Expect in Attend:

- The text is stored, and one `ConsentEvent` (`REVOKED`, `KEYWORD_STOP`) names it
- The thread header and `/customers` read `Opted out`; the card reads `Opted out since ... - they replied STOP`
- `Consent history` ends with `Opted out`, `They replied STOP` and the text in quotes
- The message box is locked and says `They replied STOP on ...`
- No outbound `Message` is created: Attend sends no confirmation

Observe and record: whether Twilio sent its opt-out reply to the phone for the two-word form, and the `OptOutType` it sent.

Afterwards text `START` and confirm one `ConsentEvent` (`GRANTED`, `KEYWORD_START`) and `Texting allowed`.

### 13. "stop please"

Real Twilio number: not yet run.

From the phone, text `stop please`.

Expect in Attend:

- The text is stored and no `ConsentEvent` is created: the customer still reads as before in `Consent history`
- The header badge reads `Possible stop request`
- One active `CONSENT_REVIEW` notification quotes the text
- The message box is blocked with `Possible stop request` and an `Answer it` link to the customer card

Observe and record: whether Twilio sent anything to the phone, and the `OptOutType` it sent, if any.

Leave the question open for scenario 17.

### 14. HELP

Real Twilio number: not yet run.

From the phone, text `HELP`.

Expect in Attend:

- The text is stored
- No `ConsentEvent` and no outbound `Message` is created: Attend does not answer it
- `Consent history` is unchanged

Observe and record: the help message the phone received, whether it names the dealership, and the `OptOutType` Twilio sent.

### 15. A send after STOP

Real Twilio number: not yet run.

1. Answer or clear any open possible stop request first, so the customer reads `Texting allowed`.
1. Open the customer's thread in a browser tab and leave it open.
1. From the phone, text `STOP`. Do not reload the tab.
1. In the tab, type a message and press Send.

Expect:

- The send is refused and the tab says `They replied STOP. A START from their phone resumes texting; until then, call or email.`
- No outbound `Message` row is created
- One `AuditLog` row with action `sms.send.blocked`, whose `metadata` has `reason: "REVOKED"` and a `bodyLength`, and no message text
- `/settings` counts it under `Blocked texts` as `The customer had opted out`
- Twilio's message log shows no outbound message to the phone, and the phone receives nothing from Attend
- After a reload the message box is locked

Afterwards text `START`.

### 16. The carrier holds a STOP that Attend never saw (error 21610)

Real Twilio number: not yet run.

Twilio keeps its own block list. This makes it disagree with Attend, which is what happens if a STOP ever fails to reach the webhook.

1. Confirm the customer reads `Texting allowed`.
1. Stop the public tunnel, so Twilio cannot reach the webhook.
1. From the phone, text `STOP`. Twilio records the opt-out and its webhook request fails.
1. Wait two minutes, so Twilio's webhook retries are over, then start the tunnel again. If its URL changed, update the two webhook URLs in the console.
1. Confirm Attend still reads `Texting allowed` and has no `KEYWORD_STOP` event for that text. If it has one, a retry got through: text `START` and do the steps again with a longer wait.
1. Send them a text from Attend. If the last text of theirs that reached Attend is more than 24 hours old, do it between 8am and 9pm on their clock, or quiet hours refuses it first.

Expect:

- The send is refused and Attend says `Their carrier record shows a STOP. A START from their phone resumes texting; until then, call or email.`
- No outbound `Message` row is left on the thread
- One `ConsentEvent` (`REVOKED`, `PROVIDER_BLOCK`) with `providerRef` `21610`
- One `AuditLog` row with action `sms.send.blocked`, `reason: "REVOKED"` and `carrierBlock: true`
- The card reads `Opted out since ... - their carrier holds a STOP`, and `Consent history` ends with that line
- `/settings` counts it as `The carrier held a STOP that Attend had not recorded`
- A second send is refused before it reaches Twilio: no new request in Twilio's message log

Observe and record: the error code and message Twilio returned.

Afterwards text `START` from the phone and confirm `Texting allowed` in Attend, then send one text and confirm it is delivered.

### 17. A possible stop request, answered "Record opt-out"

Real Twilio number: not yet run.

With the question from scenario 13 open (or text `please stop texting me` again), open the customer card and press `Record opt-out`.

Expect:

- One `ConsentEvent` (`REVOKED`, `STAFF_RECORDED_REQUEST`) that names the text and whose evidence begins `They texted:`
- `Consent history` ends with `Opted out`, `They asked staff to stop texting`, the words, and `Recorded by` your name with the time
- The `CONSENT_REVIEW` notification resolves
- The message box is locked as for any opt-out, and Twilio's message log shows no outbound message since the customer's text

Afterwards text `START`.

### 18. A possible stop request, answered "Not a stop request"

Real Twilio number: not yet run.

From the phone, text `can I stop texting and call you instead`. On the customer card, press `Not a stop request`.

Expect:

- No `ConsentEvent` is created, and `Consent history` is unchanged: this answer is kept in the audit log, not on the card. The one exception is a customer with nothing on their consent record, whose text this was: the answer then records it as them texting first, and that event is listed
- One `AuditLog` row with action `consent.review.not_a_stop`, whose `entityId` is the text's id and whose user is you
- The `CONSENT_REVIEW` notification resolves and the header badge returns to `Texting allowed`
- The message box opens, and a reply sent now is delivered to the phone
- A second text in other words, such as `take me off your list`, asks again: the first answer covers the first text only

Afterwards press `Not a stop request` for that second text too, and confirm the customer reads `Texting allowed`. An open question blocks every send until somebody answers it, so scenario 19 would be refused for that and not for the hour.

### 19. Quiet hours

Real Twilio number: not yet run.

The store may start a text only from 8am to 9pm on the customer's clock. Any text within 24 hours of the customer's last text on the thread goes at any hour, however many the store has already sent.

So run this one at least a day after the phone last texted the store: until then nothing on that thread is held to the hours.

1. Start when it is between 8am and 9pm in the time zone on the customer card, or in the store's if none is chosen. Outside those hours Send is already off in both tabs, and the second one cannot be used below.
1. Open the customer's thread in two browser tabs, and confirm that neither shows a notice about texting hours.
1. In the first tab, press `Edit details` on the customer card and choose a time zone where it is now before 8am or after 9pm. Save.

Expect in the first tab:

- The message box still takes a draft, and Send is off
- The notice under it reads `It is outside texting hours for this customer`, gives the time texting opens on your clock and on theirs, and says the draft is kept

Then, in the second tab, which still shows Send, do not reload. Type a message and press Send.

Expect:

- The send is refused with `It is outside texting hours for this customer`
- No outbound `Message` row is created, and what you typed is still in the box
- One `AuditLog` row with action `sms.send.blocked` and `reason: "QUIET_HOURS"`
- `/settings` counts it as `Outside texting hours for the customer`
- Twilio's message log shows no outbound message

Then, without changing the time zone, text the store from the phone, reload a tab and send two texts from Attend.

Expect both to be sent and delivered: each is within 24 hours of the customer's last text.

Afterwards set the time zone back to `Same as the store`.

### Results

Nothing below has been observed yet. Fill in a row when you run its scenario against a real Twilio number, and leave it empty until then.

| Scenario | Date run | Run by | `OptOutType` Twilio sent | What the phone received from Twilio | Attend did what is listed |
| --- | --- | --- | --- | --- | --- |
| 3. STOP |  |  |  |  |  |
| 3. START |  |  |  |  |  |
| 12. OPT OUT |  |  |  |  |  |
| 13. "stop please" |  |  |  |  |  |
| 14. HELP |  |  |  |  |  |
| 15. A send after STOP |  |  |  |  |  |
| 16. Carrier block 21610 |  |  |  |  |  |
| 17. Answered "Record opt-out" |  |  |  |  |  |
| 18. Answered "Not a stop request" |  |  |  |  |  |
| 19. Quiet hours |  |  |  |  |  |
