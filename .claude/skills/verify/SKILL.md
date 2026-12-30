---
name: verify
description: How to run and drive Attend locally to verify changes end-to-end (dev server, auth flows via curl, DB checks via tsx).
---

# Verifying Attend changes

## Build / launch

- `npm run dev` (port 3000). Next 16 refuses a second dev server for the same dir — if one is already running, reuse it (it hot-reloads code AND `.env` changes) or kill it first.
- Gotcha: a long-running dev server keeps a **stale Prisma client** in its module graph after `prisma generate` / new migrations — Prisma validation errors like "Unknown argument `<compoundUnique>`" mean restart the dev server, not a code bug.
- A `.next` directory left from a dev server run under another path (a reused worktree) makes Turbopack resolve from the wrong root: `Can't resolve 'tailwindcss'` in the parent directory and `Cannot find module 'next-auth'` on `/api/auth/*`, so sign-in silently does nothing. Stop the server, `rm -rf .next`, start again.
- `npm run build` fails locally at `prisma generate` (`ERR_REQUIRE_ESM` in `@prisma/dev` on Node 20) — pre-existing; run `npx --no-install next build` directly to validate the app build against the existing generated client in `src/generated/`.
- `next build` needs `DATABASE_URL` **in the environment** — it does not load `.env` for the Prisma-client module eval during page-data collection, so a clean build errors with "DATABASE_URL is required to create the Prisma client" on every Prisma-importing route (`/login`, etc.). `next build` only needs `DATABASE_URL` (that's all `src/lib/prisma.ts` reads). Export it first: `export $(grep -E '^DATABASE_URL=' .env | sed 's/\"//g')` then `npx --no-install next build`. (On Vercel it's a real build env var, so CI/prod builds fine.)
- `npm run prisma:seed` reseeds demo data (destructive-recreate of seeded conversations; user IDs stable). With `OPENAI_API_KEY` set it also regenerates every seeded AI brief through the real model, so the seed costs money: `SEED_AI_BRIEFS=false` skips that step (see the README's seed section).

## Local database

`.env` is gitignored, so a fresh worktree inherits whatever URL the last session wrote - usually a dead `prisma dev` port. Check it before blaming the app.

- **Do not point `DATABASE_URL` at a `prisma dev` server.** Any page that issues concurrent queries (`getInboxData` runs a `Promise.all`) intermittently dies with `DriverAdapterError: bind message supplies N parameters, but prepared statement "" requires M`, where N and M vary per request. That is Postgres wire-protocol desync through the `prisma dev` proxy, not a code bug - `/inbox` may survive while `/inbox/[conversationId]` 500s every time. Use a plain Postgres instead: create a database on a real server, point `DATABASE_URL` and `DIRECT_URL` at it with no extra query params, `prisma migrate deploy`, then seed.
- Extra libpq-style params in the URL (`connection_limit`, `pool_timeout`, …) make the desync above much more frequent. Keep the URL bare.
- **`NEXTAUTH_URL` is inherited the same way**, so a fresh worktree can start out pointing at whichever port another lane ran on. Sign-in and sign-out then look broken while they are not: the POST succeeds and sets the cookie, and it is the post-auth redirect that lands on an unreachable host, leaving the browser on `chrome-error://chromewebdata/`. Check it matches the port the dev server is actually on before blaming the auth code.

## Driving the send path

`DEMO_USER_EMAIL` is often set to `service@ctxchat.local` locally - the primary-user account. `isDemo` is stamped into the JWT at sign-in from that variable, so the service advisor is demo-capped and `POST /api/messages/send` answers with a simulated `demoReply` (200, nothing saved, nothing texted) before it reaches any send logic. To exercise sending, repoint `DEMO_USER_EMAIL` at something else, then **sign out and back in** (editing `.env` alone does not restamp an existing token).

Twilio is normally unconfigured locally, so a send is persisted and then marked `FAILED` with a 503 rather than reaching a carrier. That is the cheapest way to produce a failed-delivery state to look at. Only a customer whose `smsConsent` is `GRANTED`, with no unanswered possible stop request, gets that far: anyone else is refused with 403 (`reason` `NO_CONSENT`, `REVOKED` or `CONSENT_REVIEW`) and an `sms.send.blocked` `AuditLog` row but no `Message`, and so is a store-initiated text whose grant and the customer's last text are both over 18 months old (`LAPSED`, see `src/lib/send-gate.ts`), and one outside 8am to 9pm on the customer's clock (`QUIET_HOURS`, with `opensAt`): an evening run needs a thread whose customer texted within the last 24 hours, or a zone on the customer card where it is daytime. So pick a thread other than the seeded opted-out customer (Lena Ortiz).

"View demo" signs in as whichever account `DEMO_USER_EMAIL` names, and that account has to exist in the database you are pointed at: if it does not, the button bounces back to `/login?reason=inactive` with no server-side error. Restart the dev server with `DEMO_USER_EMAIL=service@ctxchat.local` to get a passwordless login as the service advisor against seeded data.

The consent history and the blocked-texts count: Lena Ortiz's seeded thread is `SERVICE` and held by the service advisor, so `View demo` and `service@ctxchat.local` both open it, with `Consent history` on her card and the locked message box. Settings shows `Blocked texts` to managers and admins only, and it counts sends the gate refused after Send was pressed, not boxes that were already locked: as a signed-in account that is not the demo one, `fetch("/api/messages/send", ...)` from the page's console to Lena's conversation writes a `REVOKED` row. A reseed leaves a customer's consent history alone, dates included, but deletes the texts it quotes, so the events stay and the quoted words go. Seed an empty database when the card has to show her words or seed data only.

To see a send whose Twilio answer was lost (`deliveryUnknown`, row left `SENDING`, the next press refused `SEND_UNCONFIRMED`), start the dev server with fake `TWILIO_ACCOUNT_SID`/`TWILIO_AUTH_TOKEN`/`TWILIO_PHONE_NUMBER` and `HTTP_PROXY` at a local listener that answers the CONNECT with `HTTP/1.1 200 Connection established` and then closes: the SDK reads that as a dropped TLS connection. A listener that closes without answering the CONNECT hangs the SDK forever instead - its 30s timeout does not apply behind `HTTP_PROXY`. With fake credentials the reconciler's list call fails too, so the thread stays held; settle it by hand with a signed replay to `/api/twilio/status?messageId=<row id>` (`scripts/twilio-replay.ts`, same `TWILIO_AUTH_TOKEN`).

An inbound text from a number nobody has met is filed under `GENERAL` and unassigned, so a service advisor gets a 404 opening it until it is handed to her department (`conversation.department`). To sign the replay locally, start the dev server with any `TWILIO_AUTH_TOKEN` and pass the same value to `scripts/twilio-replay.ts` (`--url http://localhost:<port>/api/twilio/inbound --field From=+1... --field To=+1... --field Body=...`).

## Driving auth flows without a browser

Cookie-jar curl against NextAuth v4 endpoints:

```bash
CSRF=$(curl -s -c jar.txt localhost:3000/api/auth/csrf | python3 -c "import sys,json;print(json.load(sys.stdin)['csrfToken'])")
# password login: provider id "credentials" with email/password fields
# demo login: provider id "demo" with turnstileToken field (empty OK only in local dev when
# TURNSTILE_SECRET_KEY is unset — production fails closed without a valid token)
curl -s -b jar.txt -c jar.txt -X POST localhost:3000/api/auth/callback/<provider> \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode "csrfToken=$CSRF" --data-urlencode "json=true" [fields...]
curl -s -b jar.txt localhost:3000/api/auth/session   # inspect user/role/isDemo
```

Seeded logins: admin/gm/sales/service/parts `@ctxchat.local`, password `ctxdemo123` unless `SEED_PASSWORD` was set at seed time.

## DB assertions

`npx --no-install tsx <script>.ts` from the repo root (inline `tsx -e` chokes on `$disconnect` escaping — write a temp file). Construct the client like `prisma/seed.ts`: `new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DIRECT_URL ?? process.env.DATABASE_URL }) })` after `import "dotenv/config"`.

## Flows worth driving

- `chrome-devtools-axi` before 0.1.38 (this machine runs 0.1.35) does write a screenshot taken while `emulate` is in effect - viewport or colour scheme alike - but reports `BROWSER_ERROR` with no saved path, so check the output file before concluding the capture failed; 0.1.38 fixed the report and returns the path. Without emulation, `resize 1440 900` gives the desktop look, and the theme flips by hand with `eval`: set `localStorage.ctx-theme`, toggle the `dark` class on `<html>`, and dispatch a `ctx-theme-change` event on `window`, which is what the theme toggle listens for - without it the Light / Dark control keeps showing the theme it mounted with as the pressed one. The system colour scheme no longer picks the theme (`src/lib/theme.ts`), so emulating a dark scheme leaves the app light. A 390px layout check without emulation is a same-origin `<iframe>` of the route injected into any page on the dev server with `eval` - the session cookie flows and the window stays above Chrome's 500px floor - but that is DPR 1 and no touch; the README screenshots and anything that needs real device emulation go through puppeteer-core, which the `chrome-devtools-axi` npx cache already holds.
- Phone layout: emulate a device, do not narrow a desktop window. A narrow window is still a desktop - no touch, DPR 1 - so it hides the very defects you are looking for, and Chrome clamps its own window at ~500px, so resizing cannot reach a 390px phone at all. Drive Chrome over CDP/puppeteer instead: `page.setViewport({ width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true })` plus a mobile user agent.
- A browser in another timezone: `page.emulateTimezone("America/Chicago")` on the same CDP/puppeteer page, which moves the browser without touching your machine's clock. That plus a `TZ=UTC` dev server is the only way to see a due-date defect locally - and it is worth reading the board as well as the write, because the day a follow-up is *counted* on and the time it is *printed* at are separate questions with separate answers (`src/lib/dealership-day.ts`, `LocalTimestamp`).
- Login page render: `curl -s localhost:3000/login` — grep for what should(n't) be there.
- README screenshots: the recipe is in the README's `Regenerating the screenshots` section. A UI change to the inbox, thread, or tasks screens leaves them stale until somebody runs it.
- Demo guardrails: SMS send → 200 with a simulated `demoReply` as demo; Nina Caldwell's thread is unbriefed until this sign-in asks for its brief (`src/lib/demo-visit.ts`), so sign out and press View demo again to see it fresh; AI brief → live once, 429 past `DEMO_AI_HOURLY_LIMIT` (set it to 1 in `.env` for cheap cap tests), and 429 with `reason: "demo_daily_cap"` once `DEMO_AI_DAILY_CALL_LIMIT` calls are filed for the Pacific day. That ledger is `AuditLog` rows with `action = 'demo.ai.call'` and counts every call while `DEMO_USER_EMAIL` is set, so repeated local runs can spend it; delete today's rows or raise the limit rather than mistaking the refusal for a bug. Ask for the 429 on a **different** stale or unbriefed thread: asking again for the thread just briefed returns its stored brief (200, `notice: "Brief is up to date."`) before the quota is checked, so it never reaches the cap. Not Nina Caldwell's either: while her brief is held back for this sign-in, a spent cap answers 200 with her saved brief and a `notice` saying so, never 429. A brief that is written live answers 200 as `application/x-ndjson`: a `{"draft":…}` line as each field is written, then one `{"insight":…}` line, or `{"error":…,"status":…}` for a failure the 200 could no longer carry (`BriefStreamEvent` in `src/lib/ai/brief-draft.ts`). As demo, a provider failure on a thread with a saved brief ends in that brief instead, `{"insight":…,"notice":…}`. No key is needed to drive the brief path: point `OPENAI_BASE_URL` at a local server that answers `POST /chat/completions` as a `text/event-stream` of `chat.completion.chunk` deltas whose contents join into the brief's JSON (the request always sets `stream: true`; `tests/ops-brief-provider.test.ts` has a working one, and `tests/brief-tool-loop.test.ts` one that also asks for tools; what each request looked up is its `AiBriefTrace` row), and set `OPENAI_API_KEY` to any placeholder. A real key in `.env` is overridden by the one in the environment the dev server starts with.
- Reseed: `curl localhost:3000/api/demo/reseed -H "Authorization: Bearer $CRON_SECRET"` — 401 without/incorrect header, 200 + pristine data with it.
- Ambient AI pass: `curl localhost:3000/api/ai/sweep -H "Authorization: Bearer $CRON_SECRET"` - same auth contract as reseed. Each brief is one to three paid calls, or exactly one while `DEMO_USER_EMAIL` is set.
  - A second immediate run briefs 0 only when the first run both succeeded and covered every eligible conversation. That is the staleness rule working; it is not what a second run always returns.
  - A provider failure persists no insight, so that conversation stays stale and is retried by the next run. Expect `failed > 0` on the first run to reappear as `eligible > 0` on the second.
  - If eligibility exceeded `AI_PASS_MAX_BRIEFS`, the first run reports `deferred > 0` and the second run briefs that remainder rather than returning 0.
- Follow-up due dates: a timezone bug here is invisible while the dev server stands in the same zone as the browser, which is the default locally and never true on Vercel. Restart the dev server under `TZ=UTC` with the browser left in another zone (`America/Chicago`) and create or reschedule a follow-up: a 16:45 pick has to store `21:45Z`, and a 00:30 pick has to stay on the day she picked. Both writers refuse a bare local string outright, so a regression shows up as the action erroring rather than as a wrong hour - see `src/lib/follow-ups.ts`. The picker's *default* is the other half: emulate a timezone far enough east that her evening is the server's next day (`Pacific/Auckland`) and check the create form still offers her own working hours.
