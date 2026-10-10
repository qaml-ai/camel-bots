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
     their apps. A 50007 ("Cannot send messages to this user") is recorded as `unreachable` and not tried again.
   - **An email** (SES, from camel-bots@mail.camelai.com), when we have their address and they haven't unsubscribed
     ([People's emails](#peoples-emails) below). It ends with a link that unsubscribes them from all camel bots email,
     also sent as `List-Unsubscribe` for mail clients' one-click button.
3. When the app is ready and connected again with the same bot, each channel that was told hears it's back, once. An
   incident closed another way (the app removed, its bot moved) closes quietly.

Every attempt is a row in `owner_notices` (user, app, incident, kind, channel, result, detail, at): `sent`,
`unreachable`, `failed` (tried again next round, three times at most) or `skipped` (opted out, unsubscribed from email,
or told about this app's going offline in the last 6 hours). A row that isn't `failed` settles that channel for that incident.

Owners turn the notices off in the account menu (click the avatar: "Tell me when a bot goes offline"; `PATCH /api/me`
`notifyOffline`). The message says so.

The message links to the app's Bot page in the developer portal (to reset the token) and to the bot's page here with
the token card open (`/bots/<bot>?fix=token`). camel-builder's `list_apps` gives the same link (`tokenPage`).

## People's emails

src/api/user-email.ts; migrations/041_user_email.sql. Owner notices and the team's replies (`scripts/ops.ts reply
--email`) use it.

- **From Discord.** Sign-in asks for the `email` scope (from 2026-10-10) and keeps the address when Discord says it is
  verified (`email_source` `discord`). A sign-in that gives none keeps the one there.
- **Asking people who have none.** `GET /api/me` says what to ask (`emailPrompt`): `discord` when they last signed in
  before camel asked for the scope (`email_checked_at` is null), else `link`. The web shows a small card at the bottom
  right (not while making a bot): "Get notified when your bot needs attention: confirm your email" signs in with Discord
  again and comes back to the same page; "add your email" opens the email dialog. Closing it is for good
  (`emailPromptDismissed`).
- **Typed and confirmed by a link.** The account menu's **Email** dialog takes an address (`POST /api/me/email`, 5 an
  hour) and emails it a link (`/email/verify?t=…`, a day, once). Opening it makes that address theirs (`email_source`
  `link`), which Discord's never replaces. Only the token's SHA-256 is stored.
- **Unsubscribing.** Every email to a person ends with `/email/unsubscribe?u=<user>&t=<HMAC>` (signed with a key derived
  from SESSION_SECRET). GET asks, so a mail scanner opening it changes nothing; POST (the button, or a mail client's
  one-click) sets `email_off_at`. The dialog's "Email me about my bots" switch turns it back on, as does confirming a new
  address.
- **Never in logs.** Logs and the operator API name the user, never the address: `scripts/ops.ts notices` and `reply
  --email` show it masked (`a**@example.com`), and a mail error's text has addresses replaced with `[email]`.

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
