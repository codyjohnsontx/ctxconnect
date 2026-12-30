# Vercel + Twilio Deployment

Use this guide when you want Twilio to hit a real deployed URL instead of a local tunnel.

## Recommended Shape

- Use one stable Vercel project domain for Twilio webhook testing.
- Prefer a fixed production domain or stable custom domain over a changing preview URL.
- Point Twilio at the exact deployed URL the app sees.

Preview URLs work technically, but every deploy can change the hostname. Because this app verifies Twilio signatures against the exact incoming URL, Twilio must be updated whenever the URL changes.

## Required Vercel Environment Variables

The variable list lives in the README's [Environment Contract](../README.md#environment-contract). Set every variable it lists in the Vercel project before deploying.

Vercel-specific notes:

- `NEXTAUTH_URL` and `NEXT_PUBLIC_APP_URL` must match the deployed hostname exactly. See `URL Values` below.
- `DATABASE_URL` and `DIRECT_URL` differ per Vercel environment. See `Neon Database Mapping` below.
- `CRON_SECRET` must be set for the scheduled routes in `vercel.json` to run. Without it they reject every request.

## URL Values

For a stable production deployment:

- `NEXTAUTH_URL=https://<your-stable-domain>`
- `NEXT_PUBLIC_APP_URL=https://<your-stable-domain>`

For a preview deployment:

- `NEXTAUTH_URL=https://<that-preview-domain>`
- `NEXT_PUBLIC_APP_URL=https://<that-preview-domain>`

These must match the real deployed hostname you use for Twilio callbacks.

## Neon Database Mapping

This repo expects:

- Local `DATABASE_URL` -> Neon non-production `dev`
- Preview `DATABASE_URL` -> Neon non-production `preview`
- Production `DATABASE_URL` -> Neon production

And similarly:

- Local `DIRECT_URL` -> Neon non-production `dev` direct URL
- Preview `DIRECT_URL` -> Neon non-production `preview` direct URL
- Production `DIRECT_URL` -> Neon production direct URL

## Deployment Order

### Preview

A preview build does not change the database. Until its migration is applied by hand, a preview of a pull request with a database change may not fully work.

Skipping the migration needs `Enable access to System Environment Variables` to be on in the Vercel project settings. Without it the build cannot tell that it is a preview, and it migrates. A preview build log that contains `Skipping prisma migrate deploy` confirms it is on.

1. Set preview envs in Vercel.
1. If the pull request adds a migration, or the preview database is new, check out the branch and set `DIRECT_URL` in your shell to the preview database. Check that it points there and nowhere else: when it is not set, the command falls back to your `.env` and to `DATABASE_URL`. All previews share this database. Then run:

```bash
pnpm prisma:migrate:deploy
```

1. Deploy or redeploy the Vercel project.
1. Open `/settings` on the preview URL and confirm database, auth, app URL, and Twilio all show healthy.

### Production

1. Set production envs in Vercel.
1. Run migrations against the production `DIRECT_URL`:

```bash
pnpm prisma:migrate:deploy
```

1. If the production database is brand new, run:

```bash
pnpm bootstrap:prod
```

1. Deploy or redeploy production.
1. Sign in with the bootstrap admin account and confirm `/settings` is healthy.

## Twilio Webhook Values

Point Twilio at the deployed app URL:

- Inbound webhook: `POST https://<your-stable-domain>/api/twilio/inbound`
- Delivery status callback: `POST https://<your-stable-domain>/api/twilio/status`

Set the inbound webhook to retry on server errors by adding `#rp=ct,5xx&rc=2` to the end of its URL: `https://<your-stable-domain>/api/twilio/inbound#rp=ct,5xx&rc=2`. By default Twilio retries once, and only when it cannot connect, so a customer's text that Attend answers with a `5xx` is not sent again. `rp` lists what is retried and `rc` is how many times, up to 5 ([Twilio's connection overrides](https://www.twilio.com/docs/usage/webhooks/webhooks-connection-overrides)). Twilio leaves the part after `#` out of the signature, and Attend stores a text delivered twice once.

If you are using a Twilio Messaging Service, configure those values on the Messaging Service used for outbound sends.

Each outbound text also names its own status callback, `<NEXT_PUBLIC_APP_URL>/api/twilio/status?messageId=<id>`, which Twilio uses instead of the Messaging Service's. That is how a text whose send answer was lost is still settled, so `NEXT_PUBLIC_APP_URL` must be the URL Twilio can reach: the signature covers the query string.

## Twilio Opt-Out Replies

Attend records STOP, START and HELP and never answers them. Twilio does, so its replies have to be set before Attend is used with customers. In the Twilio Console, open `Communications > Messaging > Services`, select the Messaging Service Attend sends from, and open its `Opt-out` tab:

1. Under `Standard Opt-Out Keywords`, edit the `Opt-Out` confirmation message so it names the dealership and its service phone. Check that `REVOKE` and `OPTOUT` are in its keywords.
1. Edit the `Help` message the same way.
1. Check that `YES` is in the `Opt-In` keywords.
1. Save each one, then select `Enable advanced opt-out`. Saved edits do nothing until it is on, and only Twilio support can turn it off again.

Without it, customers get Twilio's standard replies, which do not name the dealership, and nothing tells Attend that Twilio read a text as HELP. Steps and defaults: [Twilio's Advanced Opt-Out guide](https://www.twilio.com/docs/messaging/tutorials/advanced-opt-out). US toll-free numbers keep Twilio's own STOP reply, and there only START and UNSTOP resume texting.

## Validation Checklist

After deployment:

1. Open `/settings` and confirm:
   - `Twilio` is healthy
   - `Public app URL` is healthy
   - no unexpected auth or database failures appear
1. Send a real inbound SMS and confirm customer/conversation/message creation.
1. Send an outbound SMS from the app and confirm a `twilioSid` is stored.
1. Confirm Twilio requests the deployed `/api/twilio/status` URL.
1. Run the replay checks from [twilio-local-verification.md](./twilio-local-verification.md), but replace the tunnel URL with the Vercel deployment URL.

## Failure Cases To Watch

- `403` usually means the Twilio callback URL does not exactly match the deployed URL receiving the request, or the signature is otherwise invalid.
- `503` means `TWILIO_AUTH_TOKEN` is missing from the deployed environment.
- If outbound sends work but no status callbacks arrive, check `NEXT_PUBLIC_APP_URL` first - each send names its own callback from it - then the sender or Messaging Service callback configuration in Twilio.
- `A staff alert could not be saved.` in the function logs means the text itself is stored but the alert about it was not written. Twilio still gets `200`, so its own logs show nothing. The line carries the alert type, the conversation id and the database error code, never the customer's words.
- `A customer's text could not be stored.` in the function logs means the text is not in Attend. Twilio gets `500`, and sends the text again only if the inbound webhook is set to retry (see [Twilio Webhook Values](#twilio-webhook-values)). The line carries Twilio's message SID, which finds the text in Twilio's own logs, and the database error code, never the customer's words.
- `A carrier block Twilio reported could not be recorded.` in the function logs means Twilio reported error 21610 for the text whose message id the line carries, but the customer may still read `Texting allowed` until the next text to them is refused the same way.
