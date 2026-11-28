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

Needs AWS credentials for 904534089871 and `CLOUDFLARE_API_TOKEN` (infra/terraform/README.md). Run from a main
checkout. Each step is safe alone ([manual-secrets.md](manual-secrets.md) has why).

1. **Register camel's Twitch application.** On https://dev.twitch.tv/console/apps (the account needs two-factor
   authentication on), Register Your Application: a name (camelBots; Twitch refuses names with "Twitch"), OAuth
   Redirect URL `https://bots.camelai.com/` (nothing redirects there: camel uses only client credentials),
   category Application Integration, client type Confidential. Then Manage: copy the Client ID, and New Secret for
   the client secret. Nothing else is registered there: the EventSub callback goes with each subscription.

2. **Create the three secrets.** `infra/apply.sh`. The plan must list exactly:

   ```text
   create  aws_secretsmanager_secret.optional["TWITCH_CLIENT_ID"]
   create  aws_secretsmanager_secret.optional["TWITCH_CLIENT_SECRET"]
   create  aws_secretsmanager_secret.optional["TWITCH_EVENTSUB_SECRET"]
   Plan: 3 to add, 0 to change, 0 to destroy.
   ```

3. **Set them.** Paste the two from step 1 (input hidden), and generate the signing secret:

   ```sh
   infra/secrets.sh set TWITCH_CLIENT_ID
   infra/secrets.sh set TWITCH_CLIENT_SECRET
   openssl rand -hex 32 | infra/secrets.sh set TWITCH_EVENTSUB_SECRET
   infra/secrets.sh status    # set for all three
   ```

4. **Wire them into the tasks.**

   ```sh
   ALLOW_DESTROY='aws_ecs_task_definition.app["nodes"] aws_ecs_task_definition.app["gateway"]' \
     infra/apply.sh inject_twitch=true
   ```

   The plan replaces the two task definitions and updates `aws_iam_role_policy.task_execution_secrets`, nothing
   else. It refuses while any of the three has no value.

5. **Roll the services** (the Deploy workflow by hand, or any merge to main). Then check: no `twitch_off` in the new
   tasks' logs; publish a test bot with `twitch: { channels: ["<a channel you can start>"] }`; within a minute
   `twitch_reconciled` and `twitch_subscription_verified` (Twitch reached the callback through Cloudflare); go live
   and see `twitch_notified` and the bot's alert.

Roll back: `ALLOW_DESTROY='…same…' infra/apply.sh inject_twitch=false`, then roll. Twitch keeps the subscriptions
(their posts get 404s until Twitch revokes them); turn it on again and the hourly audit adopts or replaces them.
Rotating the client secret: New Secret on the app's page, set it, roll (the old one stops at once). Rotate
`TWITCH_EVENTSUB_SECRET` only if it leaked: Twitch signs each subscription's messages with the secret it was made
with, so after setting a new one and rolling, every existing subscription's posts fail their signature (403) until
Twitch revokes it (`notification_failures_exceeded`, after its retries) and the next pass makes it again with the new
one. Alerts stop meanwhile.
