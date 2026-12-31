# Attend

An AI-powered shared inbox for dealership service teams.

A service advisor can be juggling 40 conversations at once: sales questions,
repair updates, parts arrivals, and customers who stopped responding days
ago. **Attend turns that noise into a prioritized workflow.**

An ambient AI layer summarizes conversations as they evolve, identifies the
next action, and ranks the inbox by what actually needs attention, not
simply by which message arrived last.

**Live:** <https://ctxconnect.vercel.app>. The `View demo` button on the login
page signs in as the demo service advisor in one click once the Cloudflare
Turnstile bot check passes; the button stays disabled until it does, and a line
under it says so if the check errors or stalls.

## What it includes

- Shared customer texting across the dealership
- AI-generated conversation summaries and next steps
- Prioritized inbox for service advisors
- Search over customer names, phone numbers in any format, and message text
- Follow-up tasks and team assignments
- Coverage, so an advisor who is away hands her open conversations to a colleague who reads them
- Built-in SMS compliance and opt-out handling

## Screenshots

Screens below show the local demo UI, signed in as the service advisor. The
login page starts light with a Light / Dark control at the top; once signed in
the choice lives on Settings under Appearance, remembered per browser.

| Login | Ranked inbox | Tasks |
| --- | --- | --- |
| ![Attend login screen, with the pitch beside a small inbox preview re-ranking itself](public/screenshots/login.png) | ![Attend inbox ranked by AI risk, with a conversation open and its AI ops brief](public/screenshots/inbox.png) | ![Attend follow-up task queue](public/screenshots/tasks.png) |

The customer card lists the consent history. This one is the seeded customer who
opted out, whose conversation is in the service advisor's queue:

| Consent history |
| --- |
| ![A customer card with its consent history: texting allowed when she texted first, opted out when she replied STOP, and a locked message box that says why](public/screenshots/consent-history.png) |

### Regenerating the screenshots

The images are not produced by a script, so a UI change leaves them quietly
stale. To recapture them the same way (the inbox, tasks and consent-history images
were last taken on 2026-12-26, `login.png` on 2026-12-21):

1. Point both `DATABASE_URL` and `DIRECT_URL` at an empty local Postgres, run
   `pnpm prisma:migrate:deploy` and `pnpm prisma:seed` with `SEED_AI_BRIEFS=false`.
   Migrations and the seed read `DIRECT_URL` first and fall back to `DATABASE_URL`
   (`prisma.config.ts`, `prisma/seed.ts`), and an unset variable is filled from
   `.env`, so leaving `DIRECT_URL` alone can migrate and seed some other database.
   The seed's written briefs are what the screens show; no `OPENAI_API_KEY` is
   needed for the content. Set the
   key to any placeholder value anyway, because the inbox checks only that one is
   present and otherwise leaves `Run pass` and `Generate new brief` off the screen.
2. Start `pnpm dev` with `DEMO_USER_EMAIL=service@ctxchat.local`, so `View demo`
   signs in as the seeded service advisor with sends simulated, and with
   `NEXTAUTH_URL` set to the URL that server is listening on (`http://localhost:3000`
   by default). Auth.js redirects there after sign-in, so a value left over from
   another port turns a successful `View demo` into an unreachable page.
3. In Chrome, emulate a 1440x900 viewport at a device scale factor of 2 (the PNGs
   are 2880x1800), and remove the `nextjs-portal` element before capturing so the
   dev-tools bubble stays out of the frame. On `/login`, select Light in the theme
   control at the top first: the theme is the browser's saved choice, not the
   emulated color scheme, so a browser that once chose Dark would capture every
   screen dark, and the choice carries through sign-in. Set
   `localStorage["attend-tour"] = "done"` too, or the first-visit tour sits over
   the queue. The login preview loops, so a capture of `/login` lands on whichever
   step it is on; wait for the one where Renee Whitlock's row has just reached the
   top, which is the picture above.
4. Capture `/login` signed out, then press `View demo` and capture
   `/inbox/<id>` for Renee Whitlock's conversation (the first row in the ranked
   queue) and `/tasks`.
5. For `consent-history.png`, stay in `View demo`: Lena Ortiz's conversation is
   in the service advisor's queue. Open her conversation, scroll
   the right-hand panel until `Customer` is at its top, and capture. Take it from
   a freshly seeded database: a reseed leaves a customer's consent history alone,
   so its dates stay those of the first seed and one changed by hand stays
   changed, but it deletes the texts the history quotes, so her words are gone
   from the card.

Keep the filenames, so the links above keep working.

## Stack

- `Next.js` App Router
- `TypeScript`
- `Tailwind CSS`
- `Motion` for the queue re-ranking, the brief writing itself in, and the rest of the product's motion, all of it off under the system's reduced-motion setting
- `Prisma 7`
- `Neon Postgres`
- `Auth.js` credentials login
- `Twilio` SMS/MMS route structure
- Any OpenAI-compatible chat completions provider for the AI ops briefs (OpenAI by default, Google Gemini for the demo)
- `node:test` (run through `tsx`) for the test suite
- `Vercel` for local/preview/production deployment targets

Route-by-route auth and API contracts are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Tests

```bash
pnpm prisma:generate
pnpm test
```

`pnpm test` runs the `tests/*.test.ts` files with Node's built-in test runner.
The Prisma client has to be generated first, because the tests import it; no
database is needed. Suites that need a real Postgres read `TEST_DATABASE_URL` and
skip when it is unset.

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs on every pull
request and every push to `main`, and runs the suite twice:

- the `verify` job runs lint, typecheck and the tests with no database, so the
  Postgres suites skip;
- the `build` job runs `pnpm build` (including `prisma migrate deploy`) against a
  fresh Postgres container, then runs the whole suite again against that
  migrated database with `TEST_DATABASE_URL` set.

## Environment Contract

`DATABASE_URL` is always the Neon pooled runtime URL used by the app at runtime.

`DIRECT_URL` is always the Neon direct connection used by Prisma CLI commands and one-time admin scripts.

Required app env:

- `DATABASE_URL`
- `NEXTAUTH_SECRET`
- `NEXTAUTH_URL`
- `NEXT_PUBLIC_APP_URL`

Required CLI/bootstrap env:

- `DIRECT_URL`
- `BOOTSTRAP_ADMIN_NAME`
- `BOOTSTRAP_ADMIN_EMAIL`
- `BOOTSTRAP_ADMIN_PASSWORD`

Twilio env:

- `TWILIO_ACCOUNT_SID`
- `TWILIO_AUTH_TOKEN`
- `TWILIO_PHONE_NUMBER` or `TWILIO_MESSAGING_SERVICE_SID`

AI env:

- `OPENAI_API_KEY` is the provider's key, whichever provider `OPENAI_BASE_URL` names
- `OPENAI_BASE_URL` points the brief at any provider that speaks OpenAI's chat completions format, defaults to OpenAI itself when unset or blank. The demo runs on Google Gemini's free tier: `https://generativelanguage.googleapis.com/v1beta/openai/` with an AI Studio key as `OPENAI_API_KEY`
- `OPENAI_MODEL` defaults to `gpt-4.1-mini` when unset; set it to the provider's model id, such as `gemini-3.6-flash`, the demo's model, for Gemini
- `AI_PASS_MAX_BRIEFS` caps how many conversations one ambient pass will brief, defaults to `12`
- `SEED_AI_BRIEFS` set to `false` to stop the seed regenerating its briefs through the real model. The demo deployment runs with it `false`, so the reseed spends none of the daily `DEMO_AI_DAILY_CALL_LIMIT`

Dealership env:

- `DEALERSHIP_TIME_ZONE` is the IANA zone the dealership's day runs on, defaults to `America/Chicago` when unset or blank. It decides which follow-ups count as due today, which raise a `FOLLOW_UP_DUE` alert, and which messages fall in Command Center's "Messages today" count and 14-day response-time window. It is also the clock quiet hours are read on for a customer whose card names no time zone of their own - the server's own clock is UTC on Vercel and is never the right answer. A value that is set but is not an IANA zone is a typo rather than a choice, so it throws at module load and fails `next build` instead of silently counting the day in the wrong zone. See `src/lib/dealership-day.ts`

Demo and cron env:

- `DEMO_USER_EMAIL` names the demo account, see `Demo Mode`
- `DEMO_AI_HOURLY_LIMIT` caps how many new briefs the demo account can generate per rolling hour, defaults to `5`. A brief is counted when it starts, and one that fails is given back. Briefs already written are stored and shown without counting against it. An explicit `0` is honoured and turns live demo AI off; blank, unset, or unparseable falls back to the default rather than to zero. It replaced `DEMO_AI_DAILY_LIMIT`, which is no longer read
- `DEMO_AI_DAILY_CALL_LIMIT` caps how many model calls the demo's deployment makes in one day, defaults to `20`, the daily request quota of Gemini 3.6 Flash's free tier for one Google project. The day is a calendar day in Pacific time, ending at midnight `America/Los_Angeles`, because that is when Google resets the quota; a rolling 24 hours would keep refusing briefs for hours after the provider had handed the quota back. It counts every call the deployment makes while `DEMO_USER_EMAIL` is set: the demo account's `Generate new brief` and `Run pass`, the scheduled sweep, and the reseed's regeneration of its briefs, each counted and filed in the audit log in one step before it is made, so a call that fails still counts and a call past the limit is not made. The demo deployment runs with `SEED_AI_BRIEFS=false`, so the nightly reseed keeps its written briefs, and spends none of the allowance; the scheduled sweep half an hour later writes each brief in one call, so it spends at most one call for each seeded thread without a written brief and visitors get the rest. A visitor's brief, from `Generate new brief` or `Run pass`, is one to three calls (see [How a brief is written](#how-a-brief-is-written)) and each is counted; with one call left a brief is written in that one. While `DEMO_USER_EMAIL` is set a failed or timed-out request is never retried, so one counted call is one request to the provider. Other signed-in accounts are neither counted nor capped. Once it is spent the demo keeps showing the briefs already written and says plainly that new ones resume after midnight Pacific. Same parsing as the hourly limit. A new name rather than the retired `DEMO_AI_DAILY_LIMIT`, which counted only a visitor's successful briefs over a rolling 24 hours: a value left behind for that one in a deployment would otherwise silently become this cap
- `CRON_SECRET` authorizes the scheduled `GET /api/demo/reseed` and `GET /api/ai/sweep` routes
- `SEED_PASSWORD` is required before demo data can be seeded in production
- `NEXT_PUBLIC_TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` gate the `View demo` button; without the secret, verification is skipped outside production and refused in production

## Local Setup

1. Copy `.env.example` to `.env`.
2. Point `DATABASE_URL` at the Neon non-production `dev` branch pooled URL.
3. Point `DIRECT_URL` at the matching Neon non-production `dev` branch direct URL.
4. Generate the Prisma client:

```bash
pnpm prisma:generate
```

1. Apply local development migrations:

```bash
pnpm prisma:migrate
```

1. Seed local demo data:

```bash
pnpm prisma:seed
```

1. Start the app:

```bash
pnpm dev
```

## Seeded Local Logins

`prisma/seed.ts` is for local development only. All seeded users use password `ctxdemo123`.

- `admin@ctxchat.local`
- `gm@ctxchat.local`
- `sales@ctxchat.local`
- `service@ctxchat.local`
- `parts@ctxchat.local`

Those addresses keep the `ctxchat.local` domain on purpose. They are login
identifiers, not the product name: they exist as rows in every already-seeded
database and one of them is the value of the deployed `DEMO_USER_EMAIL`, so
renaming them is a data migration rather than part of the rename to Attend. See
[content/decisions/2026-08-03-product-renamed-to-attend.md](content/decisions/2026-08-03-product-renamed-to-attend.md).

The local seed creates a ready-to-explore demo state with staff users, demo customers, conversations, tasks, notifications, tags, templates, AI Ops Brief insights, and product analytics events. Do not use it for production initialization.

The seed uses fictional customer data. It always writes pre-written fallback
briefs for the main demo conversations so the app is never empty and never depends on a
provider being up.

When `OPENAI_API_KEY` is set, the seed then regenerates those same briefs through
the real inference path, so a viewer sees genuine model output rather than
pre-written text. A conversation whose call fails keeps its written fallback, which is
why the demo cannot break on a provider outage. Each regenerated brief is a paid
call; set `SEED_AI_BRIEFS=false` to skip that step and keep the written text.

One exception, stated because it is a real one: a short list of fields that
[docs/demo-script.md](docs/demo-script.md) quotes word for word, or presses a
button on, is held across regeneration, so a reseed cannot leave the script
describing a screen that says something else. Those specific values are written rather than inferred even when a
key is present. They are listed in `demoScriptPinnedFields` in `src/lib/demo-seed.ts`
and cover two conversations; every other field on every brief is model output.

## The Ambient AI Pass

The AI ops brief does not wait to be asked. A background pass briefs every
conversation that needs one, so the inbox is ranked before an advisor opens it.

A conversation is eligible when it is not closed, a customer has sent at least one
message in it, and no brief exists that is newer than its last activity. That last
clause is what keeps the pass affordable: an unchanged thread is never re-briefed, so
re-running the pass costs nothing until something actually happens.

Entry points:

- `GET /api/ai/sweep`, authorized with `CRON_SECRET`. Scheduled daily in
  `vercel.json`, after the demo reseed. It skips the one thread the seed
  deliberately leaves stale, matched on the seeded customer in
  `src/lib/demo-fixtures.ts`, so the reseed's curated state lasts the whole day
  instead of until the sweep runs. `Run pass` still briefs it for staff; a demo
  visitor's leaves it alone until they have asked for its brief themselves.
- `Run pass` in the inbox header, which runs the same pass scoped to the
  conversations the signed-in user can see, and reports what it did.

Each brief is one to three model calls, paid unless the provider's free tier covers
them. On the demo's deployment the scheduled sweep makes exactly one for each brief.
`AI_PASS_MAX_BRIEFS` bounds a single run, and the shared demo account is additionally
bounded by three new briefs a visit, `DEMO_AI_HOURLY_LIMIT` and `DEMO_AI_DAILY_CALL_LIMIT`.

`Run pass` is a Server Action, so it runs inside the serverless invocation that
rendered the page it was clicked on, and its time budget has to cover the same
sequential model calls the cron route makes. `AI_PASS_MAX_BRIEFS` alone does not fit
inside that budget: twelve briefs against a thirty second limit on each is 360
seconds against a 300 second invocation, so a degraded provider used to have the
invocation killed mid-pass and the briefs already written reported as nothing having
happened. Every loop that calls the model one conversation at a time therefore asks
`startBriefBudget` in `src/lib/ai/ops-brief.ts` before each brief and reports what it
managed once the answer is no. The clock starts where the invocation starts and is
passed down, so whatever ran before the first brief draws down the same budget.
There are two loops: the ambient pass, behind `/api/ai/sweep`, `/inbox` and
`/inbox/[conversationId]`, which counts the rest as left for the next pass; and the
seed's regeneration of its own written briefs, behind `/api/demo/reseed`, where the
destructive recreate spends the budget first and the rest stay on their pre-written
fallback. `pnpm prisma:seed` passes no budget and regenerates all of them,
because a terminal has no invocation to fit inside. The deadline is derived from the
invocation budget and the limit on one brief rather than typed, so raising
`AI_PASS_MAX_BRIEFS` or adding seeded conversations cannot reopen the overrun.

Still hand-maintained: `INVOCATION_BUDGET_MS` in that file has to match `maxDuration`
in those four routes.

How the demo's limits are counted: a model call is counted and filed in one short database
transaction before it is made, and so is a brief against its hour and its visit
(`src/lib/ai/demo-cap.ts`). Requests that arrive together take turns at that step, so the
limits hold however many there are, and `Run pass` asks before each brief rather than once.
No transaction is open while the model writes. A brief that fails after a model call gives
its place in the hour back and still counts for the visit. When the day's last call goes to
another request part way through a brief, that brief is not saved and the visitor gets the
saved one.

Known limit: the staleness check runs in application code, so picking candidates means
loading every non-closed conversation that has an inbound message and filtering them
in memory. That candidate scan is unbounded, and it runs on every pass. It is fine at
dealership volume and would need bounding if conversation volume grew materially.

Without `OPENAI_API_KEY` the pass writes nothing and no brief is ever fabricated. The
inbox keeps showing the briefs already written and says nothing about the missing key:
`Run pass` and `Generate new brief` are simply not offered.

### How a brief is written

`generateAiOpsBrief` in `src/lib/ai/ops-brief.ts` runs a loop. The model starts with
the conversation and its customer, and may ask for more before it writes:

- `get_follow_ups`: the follow-ups on this conversation
- `get_customer_vehicles`: the customer's vehicles, with mileage and how each relates to them
- `get_reply_templates`: approved wording for the department, already filled in; a
  template with a detail Attend does not know is left out

The loop is bounded by `MAX_BRIEF_TURNS` (three model calls, the last with its tools
switched off), `MAX_BRIEF_TOOL_CALLS` (six) and `AI_BRIEF_TIMEOUT_MS` (thirty seconds
for the whole brief, tools included). An unknown tool, an argument, a refused or failed
tool, a model that keeps asking and the deadline all end the way any failed brief does:
nothing is saved and the panel says so.

The model only names a tool. `src/lib/ai/brief-tools.ts` checks on every call that the
staff member is active and may open the conversation, by the same rule as the inbox, and
picks the rows. No tool reads the customer's other conversations: a brief is read by
everyone who can open its thread, and they may not be able to open the others. The first
turn counts the follow-ups that are open, overdue, and high or urgent priority, so those
still count as a risk when the model does not look them up.

Every brief asked for with a key configured leaves one `AiBriefTrace` row, failed ones
included: the number of model turns, and each tool
call in order with its arguments, its outcome, how many rows it returned and which. A
valid call has no arguments. For a refused one, up to five are described: a value is kept
only when the whole of it is shaped like one of Attend's record ids, and is otherwise
reduced to its type; a name is kept only when it is `conversationId` or `customerId` (or
the same in snake case), and is otherwise `(other)`. An unknown tool is stored as
`(unknown tool)`. Beside
each row's id are the short facts that can change later: a follow-up's status, priority and
due time, a vehicle's mileage and relationship, and when each row was last updated.
Titles, names and template wording are left out on purpose. There is no screen for it;
read it with SQL:

```sql
SELECT "createdAt", turns, error, jsonb_pretty("toolCalls")
FROM "AiBriefTrace" WHERE "conversationId" = '<id>' ORDER BY "createdAt" DESC;
```

The table comes from `prisma/migrations/20261225090000_ai_brief_tool_trace`. Until it is
applied briefs are written as usual and each logs that its trace could not be saved.

The seed's regeneration of its own briefs, `pnpm brief:bench` and the scheduled sweep on
the demo's deployment send everything in one request, with no tools. The first two leave
no trace row.

## Demo Mode

`DEMO_USER_EMAIL` names the account the login page's `View demo` button signs into.
It is `service@ctxchat.local` (Alyssa Torres, service advisor) because the service
advisor is the product's primary user - the demo has to land inside her work, not on
a manager's dashboard. The demo session lands on `/inbox`.

Leaving `DEMO_USER_EMAIL` unset hides the button and disables the demo provider.

The demo account sees one quiet strip at the top of every screen, `Demo dealership.
Texts are not sent.`, and nothing else announcing the demo. The strip is only the
notice: `POST /api/messages/send` answers the demo account with a simulated reply before
it reaches any send logic, whatever the screen says. The reply shows in the thread
marked `Demo, not texted`; it is never texted and never saved. It lives in the visitor's
own browser tab, under that sign-in (`src/lib/demo-replies.ts`), because every visitor
shares the one account and the one database.

The second conversation in the demo's queue, Nina Caldwell's, reaches each visitor
without a brief, so they can press `Generate brief` and watch one being written. Her
saved brief stays in the database and is only held back from the inbox and the Command
Center, until a cookie says this visit has asked for it (`src/lib/demo-visit.ts`). Each
visitor's first press asks the real model, inside the demo's caps; once a cap is spent
they get the saved brief instead, with a line saying so. Until they press it, `Run pass`
leaves her thread out, so the button is still theirs to press.

When the provider fails to write a brief for the demo account, any thread with a saved
brief shows that one, also with a line saying so. The failure is still logged, recorded
and counted. A thread with no saved brief shows the error, as every thread does for a
real account.

New AI briefs are capped by `DEMO_AI_HOURLY_LIMIT`, by `DEMO_AI_DAILY_CALL_LIMIT`, and at
three for each visit, which is one sign-in. `Generate new brief` and `Run pass` both count;
being shown a brief that is already written does not. A visitor who has had their three is
shown the saved brief with a line saying so.

The demo's briefs are about its sample conversations, and read only the text the seed wrote.
A visitor can add notes and follow-ups and edit a customer's name and notes, and sees them
like any other, but the brief does not read them and says so. The seed records which text is
its own (`src/lib/ai/demo-sample.ts`), so a demo deployed before that record existed writes
no new briefs until its next reseed, and says so. A conversation the seed did not write gets no new brief
on the demo. Other signed-in accounts are not affected by any of this.

Every model call made with `DEMO_USER_EMAIL` set carries an output limit
(`BRIEF_MAX_OUTPUT_TOKENS`), whichever model is configured.

Required on deploy: `.env.example` is a template, not configuration. An environment
deployed before this value changed keeps whatever `DEMO_USER_EMAIL` it was given,
which for earlier deploys is the manager account `gm@ctxchat.local`. Set
`DEMO_USER_EMAIL=service@ctxchat.local` in the deployed environment and redeploy, or
the demo still opens on a manager.

## Production Bootstrap

On a brand-new production database:

1. Set production `DATABASE_URL` to the Neon pooled production URL.
2. Set production `DIRECT_URL` to the Neon direct production URL.
3. Set `BOOTSTRAP_ADMIN_NAME`, `BOOTSTRAP_ADMIN_EMAIL`, and `BOOTSTRAP_ADMIN_PASSWORD`.
4. Run migrations:

```bash
pnpm prisma:migrate:deploy
```

1. Run the one-time bootstrap:

```bash
pnpm bootstrap:prod
```

`bootstrap:prod` creates only:

- the first `ADMIN` user
- default dealership settings
- required tags
- starter templates

It intentionally does not create demo customers, conversations, or tasks. It also refuses to run if users already exist.

## Vercel + Neon Deployment Model

Use one `Vercel` project for the full app and one `Next.js` codebase.

- Local envs point at the Neon non-production `dev` branch.
- Preview envs point at the shared Neon non-production `preview` branch.
- Production envs point at the dedicated Neon production database or branch.

Before validating a preview or production deploy, run Prisma migrations against that environment's `DIRECT_URL`.

Preview / production command:

```bash
pnpm prisma:migrate:deploy
```

Vercel deployment and Twilio webhook setup details live in [docs/vercel-twilio-deploy.md](docs/vercel-twilio-deploy.md).

## Twilio

Routes:

- `POST /api/messages/send`
- `POST /api/twilio/inbound`
- `POST /api/twilio/status`

Production SMS in the US requires approved A2P 10DLC registration before sending dealership traffic.

Webhook verification is strict in local, preview, and production:

- `POST /api/twilio/inbound` and `POST /api/twilio/status` only accept Twilio-signed `application/x-www-form-urlencoded` requests with a valid `X-Twilio-Signature`.
- Signature verification uses the existing `TWILIO_AUTH_TOKEN` and the exact incoming `request.url`. There is no separate signing URL env.
- If `TWILIO_AUTH_TOKEN` is missing, webhook routes return `503` and do not mutate app data.
- If the Twilio signature is missing or invalid, webhook routes return `403` and do not mutate app data.
- Signed but unusable payloads, including incomplete inbound messages or unknown outbound status SIDs, return `200` and do not mutate app data.
- Every `200` from `POST /api/twilio/inbound` is an empty TwiML document (`<Response></Response>` as `text/xml`), because Twilio [sends a plain-text answer to the customer as a text](https://www.twilio.com/docs/messaging/twiml).

Local and preview webhook setup:

- Use a real public tunnel or public callback URL. Twilio cannot sign requests against `localhost`.
- Point Twilio’s inbound and status callback URLs at that public URL.
- Ensure the URL seen by the app matches the signed request URL exactly, including protocol and host, or verification will fail.
- For manual replay testing, reuse the original signed payload and `MessageSid` to confirm duplicate inbound/status requests return `200` without creating duplicate rows or notifications.
- A step-by-step local validation runbook and replay utility live in [docs/twilio-local-verification.md](docs/twilio-local-verification.md). Use `pnpm twilio:replay` to send valid, missing-signature, or invalid-signature Twilio form posts at the public webhook URL.
- For deployed webhook testing on Vercel instead of a local tunnel, use [docs/vercel-twilio-deploy.md](docs/vercel-twilio-deploy.md).

## Operations Notes

- `/settings` opens for every role and holds Appearance (the Light / Dark choice, remembered per browser). The staff, dealership, integration and `Blocked texts` sections on it are for `ADMIN` and `MANAGER`, whose navigation carries the page; everyone else reaches it from the account block beside Coverage.
- `ADMIN` can create staff users, deactivate/reactivate them, reset passwords, and update dealership defaults.
- Deactivating records a cutoff on the account (`User.accessEndedAt`). Existing sign-in cookies are not destroyed - they stay in the browser and stop resolving, so every session minted at or before that moment is refused from its next request on, on every device. A session that carries no sign-in timestamp is refused too, whether or not its account has a cutoff, because it cannot show when it began - so the deploy that ships this signs everyone out once, on purpose. The cutoff is never cleared, so a reactivated staff member signs in again. A deactivated account's row on `/settings` shows when access ended and when the account was last granted a request; refused requests are not recorded.
- Deactivating also takes the account's open alerts off it, in the same transaction: the ones that still need somebody go to the active managers and admins, and the ones that only informed that person are closed. Reactivating does not bring them back. See [the decision](./content/decisions/2026-12-28-alerts-leave-with-the-account.md).
- Resetting a password stamps the same cutoff without deactivating the account, so every session that existed before the reset is refused on every device while the account stays usable - the person signs in once with the new password. Every reset of an active account moves the cutoff, including a repeat one. Resetting the password of an already-deactivated account writes the new hash but leaves the cutoff where deactivation put it, so the "Access ended" time on that row stays the moment access actually ended. An admin may reset their own password and is signed out by it; that request lands on the login page with a notice saying so, while their other devices, and everyone else, get the plain login page.
- Integration health on `/settings` reports database, auth, app URL, and Twilio readiness plus recent outbound delivery failures.
- `Blocked texts` on `/settings` counts the sends Attend refused in the last 7 days, by reason. It counts a refusal after Send is pressed, not a message box that was already locked, and keeps no message text.
- `/coverage` hands an advisor's open conversations to somebody who will read them. Every signed-in staff member reaches it and arranges their own coverage; a `MANAGER` also reads the floor, and an `ADMIN` arranges anyone's - the case where somebody has already gone and cannot act at all. The picker offers only active staff who are not away themselves, and only open conversations move; closed history stays attributed to whoever handled it. The customer is never told, and every move is written to the existing audit log.
- Coverage ends two ways. `I'm back` returns everything the cover never answered; anything the cover has replied to since the coverage began stays with the cover until it closes, because handing a live exchange back is a second change of voice for the customer. `Leave them with <cover>` is the admin's, for a trip that became a departure, as is a hand-off that is permanent from the start. Deactivation never arranges coverage by itself: a staff member's row on `/settings` names the open conversations still on the account, says nobody is reading them once it is switched off, and links to `/coverage`. The rules in full are in [content/prds/2026-09-07-somebody-is-reading-while-she-is-away.md](content/prds/2026-09-07-somebody-is-reading-while-she-is-away.md).

## Out Of Scope In This Slice

What this slice defers is listed in [ARCHITECTURE.md](ARCHITECTURE.md#deferred-work).
