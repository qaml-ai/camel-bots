# Welcome

Each new member gets a welcome card in the welcome channel (their picture, the server's message, the channels to start
in, the member count), the roles given on joining, and a DM when that is on (below). A goodbye can say when someone
leaves. Staff post role pickers with `/… welcome role-panel`, where members give themselves roles.

## Without Discord's members intent

Joins and leaves come only with Discord's Server Members intent (`members: true` in the manifest). The shared camel app
has it only while Discord allows; a bot on its own app switches it on in the Developer Portal (Bot > Server Members
Intent). Without it, no join or leave arrives: **no welcome cards, roles on joining, DMs or goodbyes**. Role pickers
and `welcome test` work without it.

## How it works

- **A join**: apps get nothing. Roles first (they may open the channels the card points to), then the card, then the
  DM (with `WELCOME_DM` on). Roles and DMs go now, or into the queue when others wait there (many joined at once) or
  Discord says slow down: 25 roles and 8 DMs a minute. A join costs one `getServer` call (the server's name and member
  count).
- **The card**: `{user}` mentions them (and pings them), `{name}` is their name, `{server}` the server's, `{count}` its
  member count (Discord's estimate). With no welcome channel set, it goes to the server's system channel.
- **Role pickers**: each of `ROLE_PANELS` in `config.ts`, its roles by name: the server's role of that name, or one the
  bot makes (made roles sit below the bot's, so it can give them). A button adds or takes its role; a select sets
  them to what was chosen; "single" pickers keep one at a time. Each click answers privately. When Discord refuses
  (the bot's role below the role, or no Manage Roles), the member is told why and it shows in /settings.
- **A leave**: with Goodbye messages on, a line in the welcome channel.

## Commands (group `welcome`)

- `test` (Manage Server, private): the welcome card as a new member would get it, and where it would go.
- `role-panel [panel]` (Manage Roles, private): post a role picker in this channel (the first one by default).

## Settings (/settings)

Welcome channel (empty: the system channel), welcome message, channels to point to, roles given on joining, goodbye
messages (off) and their message; with `WELCOME_DM` on, welcome DM (off) and its message.

## Where to change what

- The words (card heading, message, footer, DM, goodbye): `config.ts`. A server's own message: /settings.
- Role pickers (titles, roles, emoji, colors, one or many, buttons or a select): `ROLE_PANELS` in `config.ts`.
  Never change the `id` of a picker in use.
- The card's and pickers' look: `views.ts`. What a join does (order, roles, DM): `join.ts`. What a picker click
  does, and refusals said: `roles.ts`.
- Defaults and new settings: `settings.ts`. Commands: `COMMANDS` in `index.ts`.
- **A welcome DM** is off in code, so servers aren't asked for Manage Messages (DMs need `messages: true`). To turn it
  on: `WELCOME_DM = true` in `config.ts` (the manifest then has `messages: true`, and /settings shows Welcome DM and
  its message), plus the Welcome DM setting on in each server: its `default: true` in `settings.ts` to DM in every
  server unless its staff turn it off.
- Table (`store.ts`, `MIGRATIONS`): `welcome_panels` (guild_id, message_id, channel, picker id, one or many, role ids).

The bot needs Manage Roles, and its role above every role it gives: refusals show on the Welcome page of /settings
("auto-roles", "role-picker"), with posts that fail ("welcome", "goodbye").
