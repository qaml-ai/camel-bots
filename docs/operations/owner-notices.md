# Owner notices: telling owners their bot went offline

For operators. Code: src/ops/owner-notices.ts. Tables: migrations/036_owner_notices.sql.

Discord resets an own app's bot token when it finds it posted somewhere it scans, or when someone clicks Reset Token
(docs/operations/byob-token-resets.md). The bot then stops, and until now its owner only found out on the site. Owner
notices tell them.

## What happens

Every 2 minutes, on whichever node holds the `ops:owner-notices` lease:

1. Every own app that runs a bot and is down is an **incident** (`app_incidents`, one open per app): `needs_token` (its
   token stopped working), `disabled`, or its gateway `offline` or `reconnecting`. A later reason replaces an earlier one
   (the gateway's 4004 first, then `needs_token`).
2. Once an incident has lasted **10 minutes**, its owner is told, once per channel:
   - **A DM from the shared camel app.** Discord allows it only when they share a server with camel, or added camel to
     their apps. A refusal (50007 "Cannot send messages to this user", 50278 "... due to having no mutual guilds", 10013
     unknown user) is recorded as `unreachable` with Discord's code in `detail`, and not tried again: not for this
     incident, and not for another of theirs for 24 hours (recorded as `unreachable`, "not tried: ...").
   - **An email** (SES, from camel-bots@mail.camelai.com), when Discord gave us a verified address at sign-in. Sign-in asks
     for the `email` scope from 2026-10-10; people who signed in before have none until they sign in again.
   - **In the web app.** Home (the camel-builder chat) shows a banner with each of their bots that is down, the cause and
     the one-step fix (`GET /api/me/problems`, from `app_incidents`; only their own apps). Showing one is recorded as
     channel `app`, result `sent`. It can't be dismissed while down; once it clears it says "back online" (for a day)
     and can be dismissed (`POST /api/me/problems/:id/dismiss`, recorded as `app`, kind `recovered`).
3. When the app is ready and connected again with the same bot, each channel that was told hears it's back, once. An
   incident closed another way (the app removed, its bot moved) closes quietly.

## Owners not reached

Most own apps' owners share no server with camel and haven't added it to their apps, so Discord refuses the DM (50278),
and people who signed in before 2026-10-10 have no email. An open incident is **unreached** when every channel there is
settled and none went through: the DM refused (or failed three times) and no email (or the email failed too). It stays
unreached until they open the site and the banner shows it. `scripts/ops.ts notices` shows each app's `reach` (`told`,
`skipped`, `waiting`, `unreached`) and how many owners aren't reached; the `/ops` dashboard's health has "Owners not
reached" (the `health` tool's `owners_unreached`), and the daily digest a line for it.

Every attempt is a row in `owner_notices` (user, app, incident, kind, channel, result, detail, at): `sent`,
`unreachable`, `failed` (tried again next round, three times at most) or `skipped` (opted out, or told about this app's
going offline in the last 6 hours). A row that isn't `failed` settles that channel for that incident. Channel `app` rows
are the web app's (above).

Owners turn the notices off in the account menu (click the avatar: "Tell me when a bot goes offline"; `PATCH /api/me`
`notifyOffline`). The message says so.

The message links to the app's Bot page in the developer portal (to reset the token) and to the bot's page here with
the token card open (`/bots/<bot>?fix=token`). camel-builder's `list_apps` gives the same link (`tokenPage`).

## Sending is off by default

`OWNER_NOTICES (on unless set to off)` turns sending on. Without it, incidents are still kept, and nothing is sent or recorded in
`owner_notices`. To see who would be told now, and what:

```sh
scripts/ops.ts notices          # or --json
```

It lists each own app down now: owner, bot, app, why, since when, whether it's due, and per channel what would happen
(for a DM, whether camel can likely DM them: they have DMed camel, or they're in one of camel's servers, asked of
Discord server by server; for an email, the address masked). Then the text of each kind of message. It sends nothing and
writes nothing.

To turn sending on, add `OWNER_NOTICES = "send"` to `app_env` in prod.tfvars and apply (Miguel), or set it on the task
definition. Turning it on tells everyone whose app is down and due at that moment.

## If someone asks why they got one

`select * from owner_notices where user_id = '<id>' order by at` shows every attempt; `app_incidents` shows the
incident it was for.
