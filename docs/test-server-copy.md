# Test channels that copy a real server

**Status: being built (2026-11-03).** The founder's call, after their own welcome bot's role button sent members to a
#roles channel their server doesn't have, about "topic" roles it doesn't have either.

## Why

A bot made for one server carries a list of what it expects that server to have: a #roles channel, a Members role,
roles it can give. Today that list hides in the bot's code, and nothing checks it. camel-builder never sees the
person's server, so it guesses one. The test channel then tries the bot in a made-up server (#try, #general, Lounge and
Games; Moderator and Member; Alex and Sam), so a bot written for a made-up server passes its tests.

Three quarters of published bots are in exactly one server (1,884 of 2,514, 2026-11-02); 2% are in six or more.

## What changes

1. **The test channel copies one of the person's servers**: its real channels, roles, server details and the bot's
   own role, read through the bot's app. People stay pretend (the person, Alex and Sam), messages are never read, and
   everything the bot does is still recorded, never sent. The test channel itself (#try) and the voice channels Lounge
   and Games stay as pretend channels added to the copy.
2. **camel-builder sees the copy** (`testServer` in `open_bot` and `create_bot`, and `read_test_server`), so it writes
   code and words for the channels and roles that are really there.
3. **camel-builder asks "Which server is this bot for?" only when it can't tell** (`pick_test_server`), as a card with
   the person's servers as buttons, Another server, and Lots of servers.
4. **The person can pick the copied server** in the test channel's ⋯ menu, including adding camelBot to one first, or
   go back to the made-up server.

## Which server a test channel copies

`ServerCopies.source(owner, bot)` (src/app/server-copy.ts), in order:

1. **The person picked one** (`preview_copies` row with a guild): that server, while the bot's app is in it. Once the
   app is gone, the made-up server, with a problem saying so.
2. **The person picked the made-up server** (a row with no guild): the made-up server.
3. **Worked out** (no row): the server the bot is in, when it's in exactly one. A bot in none: the one server the
   person's other bots on the same app are in, when there's exactly one. Otherwise the made-up server.

A bot on its own Discord app is copied through that app, and only from servers that app is in. A bot on the shared app
is copied through camelBot.

Picking another server (or the made-up one) drops what earlier tests made of the old one (`PreviewServer.drop` for the
current generation: roles, channels and given roles the bot made in tests). Its test database stays.

## The copy

`ServerCopy`: the server as live `getServer` gives it, its channels as live `listChannels` gives them (only those the
app can view), its roles as live `listRoles`, the app's highest role as live `botRole`, and the person's own roles
there. Read with the same REST calls and mappers the live host uses (src/discord/host.ts), so a preview sees exactly
what the live bot would. Each copy is read fresh, kept 30 seconds per app and server on a node, never stored. A read
that fails (Discord down, the app removed) fails open: the run uses the made-up server and its logs say why.

## The preview, with a copy

- **Events** come from the copied server (`event.guild` is its id); the person types in #try as before.
- **Channels**: `listChannels` and `getChannel` give the real channels, plus #try, Lounge, Games and those the bot made
  in tests. #general of the made-up server is left out.
- **Roles**: `listRoles`, `getRole` and `botRole` give the real ones, plus roles made in tests. `addRole` and
  `removeRole` refuse a role at or above the bot's own role, a managed role and @everyone, with the live host's words
  (the hierarchy refusal in src/discord/host.ts). That is where real role pickers break.
- **People**: the person has their real roles (and what tests gave or took); Alex and Sam have @everyone's real
  permissions and the roles tests gave them.
- **The server**: `getServer` gives its real name, icon, counts and system channel, so a welcome card goes to the
  real welcome channel (recorded, with the usual warning when the live bot isn't added there).
- **Command options** (`previewPick`) resolve names and ids of the copy's channels and roles.
- **Mentions** of copied channels and roles show as pills with their names in the test channel.
- **A new warning**: a message whose text says `#name` as plain text gets a warning in the run's logs. When the copy
  has no such channel: "Says #roles, but Cozy Corner has no #roles channel." When it has one: "Says #welcome as plain
  text: write <#id> so it links." Code spans and URLs don't count. Only with a copy.

Without a copy, everything is as before.

## camel-builder

- `open_bot` and `create_bot` return `testServer`: `{ copies: name, guild, chosen }`, or `{ madeUp: true }` with a
  `problem` when a copy failed.
- `read_test_server(bot)`: the copy's channels by category (id, name, type, private, whether the bot is added there),
  its roles highest first (id, name, mentionable, managed, `canGive`: below the bot's role and not managed or
  @everyone), the bot's role and the person's roles. Capped at 200 channels and 200 roles, with how many more.
- `pick_test_server(bot)`: the card. Up to three servers from `ServerCopies.known` as buttons, then Another server
  (opens the test channel's picker on the web: `/?copyServer=<bot id>`) and Lots of servers. Returns the copy picked,
  `{ audience: "many" }`, or `{ done: false }`.
- When to use them is said where camel-builder reads it, not in its instructions (full at 18,000 characters):
  `testServer.next` in `open_bot` (copied: say once which, and name channels and roles only from `read_test_server`;
  made-up and not picked: `pick_test_server` for a one-server bot) and the tools' descriptions.

Card words:

> **Which server is this bot for?**
> Your test channel will copy its channels and roles, so you can try the bot the way your members will see it.
> [Cozy Corner] [Another server] [Lots of servers]

## The web

- `GET /api/bots/{id}/preview/server`: `{ copying, problem?, madeUpChosen, choices }`. `copying` is
  `{ guild, name, iconUrl, chosen }` or null. `choices` are the servers the person manages (from their sign-in), each
  `{ guild, name, iconUrl, ready, addUrl? }`: `ready` when the bot's app is there, else `addUrl`, Discord's screen
  to add the bot's app there (the shared app's base permissions; no channel, no bot).
- `PUT /api/bots/{id}/preview/server` `{ guild: string | null }`: picks one, or the made-up server (null). 403
  `not_a_manager` for a server they don't manage; 409 `not_added` (with `addUrl`) when the app isn't there yet.
- The test channel's ⋯ menu gets the server first; the picker is a dialog. `/?copyServer=<bot id>` opens the chat on
  that bot's test channel with the dialog open.

Words:

- ⋯ menu: "Copying Cozy Corner", or "Copy your server" while on the made-up one.
- Dialog: **Which server should this test channel copy?** "It copies the server's channels and roles, so you can try
  {bot} the way your members will see it. Nothing goes to Discord." Each server: icon and name; the copied one
  "Copying"; one without camelBot: **Add camelBot** (own app: Add {app}) and "camelBot stays quiet there until you
  publish a bot." Last: **A made-up server**, "Alex, Sam, #general and two roles." Foot: "It copies channel and role
  names. Never members or messages."
- The lock's tooltip: "Only you see this. Its channels and roles come from Cozy Corner. Nothing goes to Discord."
- The channel's welcome gets "Its channels and roles come from Cozy Corner." (no possessive, so it translates cleanly)
- A copy that failed: "Couldn't copy Cozy Corner just now, so this test used the made-up server.", or "camelBot isn't
  in Cozy Corner anymore, so this test used the made-up server." (the API's `tried` names the server and app).
- Every word is in the app's seven languages (docs/localization.md).

After Add camelBot, Discord's screen opens in a new tab; the dialog checks again when the page gets focus back.

## Not in this version

- Voice tests stay in the pretend Lounge and Games.
- Channel permission overwrites for Alex and Sam (they get @everyone's server-wide permissions).
- Bots that point at "the role-picking channel" instead of a name (settings each server fills in), the "does this fit
  my server" check before publishing, and watching for deleted channels after launch.
