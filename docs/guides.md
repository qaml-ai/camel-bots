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
