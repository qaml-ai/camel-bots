# Twitch for bots

For operators. Bots hear Twitch channels go live and offline (the manifest's `twitch`, `ctx.twitch.follow`) and read
channels, streams, clips and videos (`ctx.twitch`), all through one Twitch application of camel's
([src/app/twitch.ts](../../src/app/twitch.ts)). Owners never give Twitch keys.

## How it works

- **Who hears what**: `twitch_follows` (migrations/141), one row per bot and channel login: its released manifest's
  `twitch.channels` (replaced on each release) and those its code followed. A release whose manifest has no `twitch`
  drops the bot's rows; deleting a bot drops them too.
- **Subscriptions**: camel holds one EventSub webhook subscription per event type (`stream.online`,
  `stream.offline`) and channel, however many bots hear it (`twitch_subscriptions`). They need no broadcaster's
  authorization: an app access token (client credentials) makes them. One node at a time (`twitch_lease`, two
  minutes) reconciles every minute, and a second after a release or a follow: it looks new logins up (100 a call),
  makes what is wanted (200 a pass at most) and deletes what nobody hears. Each hour it reads Twitch's own list of
  subscriptions with camel's callback: failed ones, ones still waiting for Twitch's challenge after 10 minutes,
  duplicates and unwanted ones go; wanted ones the table lost are adopted. Another deploy's (another callback) are
  never touched.
- **The webhook**: Twitch posts to `https://bots.camelai.com/webhooks/twitch`, signed with `TWITCH_EVENTSUB_SECRET`
  (HMAC-SHA256 of the message id, its time and the body). A wrong signature is a 403; a message over 10 minutes old
  is ignored. A challenge is answered with its text. A notification is one inbox row (`twitch:<message id>`, so a
  retry runs nothing twice) of a `twitch` event for each released bot that hears the channel and event; a go-live
  waits up to 2 s for the channel's title and game. A revocation drops the subscription: `user_removed` (the
  channel is gone) waits for a lookup a day later, the rest are made again by the next pass.
- **Reads**: cached on each node (users 10 min, channel info 1 min, streams 30 s, clips and videos 5 min), and each
  bot makes at most 60 calls to Twitch a minute. Twitch gives the app 800 calls a minute across every node: below
  100 left, reads wait and the subscriptions and alerts keep the rest.
- **Limits**: 100 channels a bot (the manifest's and its code's), 300 across one owner's bots. Other people's
  servers and DMs share 50 per bot and 150 across the owner's bots. A release past the bot or owner limit is refused, saying why.
  Twitch caps the app's subscriptions without authorization at a total cost of 10,000 (one each).
  Past it a pass stops and logs `twitch_subscriptions_full`.
- **Off**: without the three settings a node logs `twitch_off`, `/webhooks/twitch` is a 404, ctx.twitch says Twitch
  isn't set up, a release whose manifest has `twitch` is refused, and camel-builder's prompt leaves its Twitch line
  out. A preview's `twitch` event (made up) works either way.

Logs: `twitch_reconciled`, `twitch_subscription_verified`, `twitch_notified` (bots, and whether the title came),
`twitch_subscription_revoked`, `twitch_webhook_refused`, `twitch_subscriptions_full`, `twitch_reconcile_failed`.

## Turning it on

Operators manage the three production bindings on `camel-bots-worker`. See [Worker secrets](manual-secrets.md).

1. **Register camel's Twitch application.** On https://dev.twitch.tv/console/apps (the account needs two-factor
   authentication on), Register Your Application: a name (camelBots; Twitch refuses names with "Twitch"), OAuth
   Redirect URL `https://bots.camelai.com/` (nothing redirects there: camel uses only client credentials),
   category Application Integration, client type Confidential. Then Manage: copy the Client ID, and New Secret for
   the client secret. Nothing else is registered there: the EventSub callback goes with each subscription.

2. **Set the Worker secrets.** Set `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET` from step 1. Generate a signing
   secret for `TWITCH_EVENTSUB_SECRET`. Publish the three bindings together.
3. **Check.** Publish a test bot with `twitch: { channels: ["<a channel you can start>"] }`. In Worker logs, check
   `twitch_reconciled` and `twitch_subscription_verified`. Go live and check for `twitch_notified` and the bot's alert.

To disable Twitch, remove its Worker bindings. Twitch keeps the subscriptions until it revokes them for failed
deliveries. When re-enabled, the hourly audit adopts or replaces them.

When you generate a new client secret on the Twitch app page, the old one stops working at once. Update the Worker
binding and verify the integration. Rotate `TWITCH_EVENTSUB_SECRET` only if it leaked. Existing subscriptions
keep signing with their original secret, so their posts fail signature checks (403) until
Twitch revokes it (`notification_failures_exceeded`, after its retries) and the next pass makes it again with the new
one. Alerts stop meanwhile.
