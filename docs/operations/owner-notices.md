# Owner notices: telling owners their bot went offline

For operators. Code: src/ops/owner-notices.ts. Tables: migrations/036_owner_notices.sql.

Discord resets an own app's bot token when it finds it posted somewhere it scans, or when someone clicks Reset Token
(docs/operations/byob-token-resets.md). The bot then stops, and until now its owner only found out on the site. Owner
notices tell them.

## What happens

Every 2 minutes, on whichever node holds the `ops:owner-notices` lease:

1. Every own app that runs a bot and is down is an **incident** (`app_incidents`, one open per app): `needs_token` (its
   token stopped working), `disabled`, or its gateway `offline` or `reconnecting`. A later reason replaces an earlier one
   (the gateway's 4004 first, then `needs_token`). An app `deleted` on Discord is not down: its owner deleted it, and
   its bot's page says to remove it; an incident opened while its token was refused closes quietly.
2. Once an incident has lasted **10 minutes**, its owner is told, once per channel:
   - **A DM from the shared camel app.** Discord allows it only when they share a server with camel, or added camel to
     their apps. A 50007 ("Cannot send messages to this user") is recorded as `unreachable` and not tried again.
   - **An email** (SES, from `camel bots <camel-bots@mail.camelai.com>`), to their effective address: one they added
     and confirmed, else the verified address Discord gave us at sign-in. Sign-in asks for the `email` scope from 2026-10-10; people who signed in before have none until they sign
     in again. It has the DM's text, and HTML in the users' email look (src/api/user-email.ts; `scripts/email-preview.ts`
     renders each one).
3. When the app is ready and connected again with the same bot, each channel that was told hears it's back, once. An
   incident closed another way (the app removed, its bot moved) closes quietly.

Every attempt is a row in `owner_notices` (user, app, incident, kind, channel, result, detail, at): `sent`,
`unreachable`, `failed` (tried again next round, three times at most) or `skipped` (opted out, or told about this app's
going offline in the last 6 hours). A row that isn't `failed` settles that channel for that incident.

Owners turn the notices off in the account menu (click the avatar: "Tell me when a bot goes offline"; `PATCH /api/me`
`notifyOffline`). The message says so.

The message links to the app's Bot page in the developer portal (to reset the token) and to the bot's page here with
the token card open (`/bots/<bot>?fix=token`). camel-builder's `list_apps` gives the same link (`tokenPage`).

## A bot stopped by the moderation breaker

The same round tells the owner of a bot whose moderation breaker tripped (docs/operations/moderation-breaker.md): one
DM and one email per trip, one try each, with what tripped it and until when. `moderation_breakers.notified_at` and
`notice` record it ("dm: sent; email: sent"). Owners who turned the notices off aren't told.

## Sending is on by default

Notices are sent unless `OWNER_NOTICES=off` (src/app/main.ts). Off, incidents are still kept, and nothing is sent or
recorded in `owner_notices`. Either way, to see who would be told now, and what:

```sh
scripts/ops.ts notices          # or --json
```

It lists each own app down now: owner, bot, app, why, since when, whether it's due, and per channel what would happen
(for a DM, whether camel can likely DM them: they have DMed camel, or they're in one of camel's servers, asked of
Discord server by server; for an email, the address masked). Then the text of each kind of message. It sends nothing and
writes nothing.

To turn sending off: a PR adding `OWNER_NOTICES = "off"` to `app_env`'s default in infra/terraform/variables.tf
(not prod.tfvars: a map there replaces the whole default), then `infra/apply.sh` and a roll
([README.md](README.md#changing-production-settings-infraapplysh)). Turning it back on tells everyone whose app is
down and due at that moment. (`scripts/ops.ts notices` still prints "OWNER_NOTICES is not \"send\"" when off: its
wording predates the default.)

## If someone asks why they got one

`select * from owner_notices where user_id = '<id>' order by at` shows every attempt; `app_incidents` shows the
incident it was for.
