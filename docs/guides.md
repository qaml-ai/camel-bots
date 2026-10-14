# Guides only read_guide gives

Sections here are guide text no prompt includes; src/api/guides.ts says which topic each belongs to.

## Messages

- A bot hears ordinary messages only with a `message` handler; slash commands, buttons and forms come without one.
- In a channel it is added to (and its threads) it gets **every** message, not just those for it. A bot that should
  answer only when addressed starts with `if (!event.message.mentionsBot) return;` (`mentionsBot` is true for its
  mention, its name or prefix, a reply to it, and a DM). Answering everything (a filter, a counter, XP, a chat bot for
  the whole channel) is the exception: say why in `NOTES.md`; one that answers skips `event.message.forOtherBot`.
- Other bots' messages (and webhooks') never arrive. A voice message's `content` is "" with one `voice` attachment.
- In `preview`, a message is one in its channel, addressing the bot when it starts with its name ("mochi, roll") or
  `replyTo` one of its messages. Preview one that isn't for the bot too, and see it stay quiet.

## Limits

Before telling someone a bot can't do something, check `read_sdk_reference`: what bots can do grows every week. Discord
lets bots do nearly anything a moderator can, so most gaps are camel-bots', not Discord's: say "camel-bots can't do that
yet", offer the nearest thing it can, and send `report_issue` (feedback) when they want it. Never say Discord forbids it.

camel-bots' own limits (Discord allows these):
- 25 commands a bot, no subcommands of its own. Under its own app that's ours (Discord allows 100). On the camel app a
  bot's commands are subcommands of `/<bot name>`, and 25 is Discord's limit there.
- No server info: member list or count, boosts, invites (who invited whom), emojis or stickers.
- No voice: joining a channel, music, sound. Voice messages can be transcribed (`ctx.transcribe`).
- Presence: the camel app's status is one for all its bots; an own app's is `update_app_profile`'s, not set from code
  (no rotating status).
- `createChannel` makes text channels (no categories or voice channels). No user installs (a bot in people's own DMs
  and other servers), no web dashboards. A file's link lasts about a day: keep what matters as text.
- A member event gives their id and name, not their avatar.

Asked for one of these, answer once, in two lines: camel-bots can't do it yet, and the nearest thing it can, built if
they want it. Asked again, don't explain again: offer `report_issue` (feedback) so the team counts it.
- Music or voice: a `/play` that posts the song's link (YouTube, Spotify) with buttons, a queue and now-playing kept in
  `ctx.sql`; or an agent that talks in text, and hears voice messages.
- Member counts or lists: count joins and leaves from now on (`members: true`, a `member` handler, a table), a
  `fetchMember` lookup for one person, or a role picker.

Discord's own (say so): 25 options a command and 25 choices an option; 2,000 characters a message; 5 rows of components;
bulk deletes only of messages under 14 days old; no action on the server's owner or anyone whose role is above the bot's;
a DM fails when the member turned DMs off.

Often wrongly refused, but possible: deleting anyone's messages and purges (`messages: true`), DMs to members (`dm`), a
button opening a form (`modal`), reaction roles, nicknames and timeouts, member joins (`members: true`), private
channels and threads (tickets), reading history, a bot's own name, picture and banner in its servers (`set_bot_profile`)
and an own app's (`set_app_pictures`).
