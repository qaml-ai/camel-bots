# The Last Light

A channel's crew restores a lighthouse through three short astronomy, optics and energy puzzles. Choose the tide or stars; each path gets its own ending. Progress and credited sparks live in native Worker SQLite and survive invocations, restarts and source releases.

Mention `@bot quest` (or the actual connected bot) to start/rejoin. Choose buttons when enabled, or use `@bot stars`, `@bot tide`, `@bot 1`, `@bot 2`, `@bot 3`, and `@bot hint`. The quest and hint slash-command manifest is included; registration still requires the platform's authorized installation. Shared identities use an alias command root; BYOB uses owned top-level commands.

Enable only Buttons for a connected guild binding. Buttons belong to their original user and expire after 15 minutes; every participant should invoke quest for their own choices. Actual button replies are private, so invoke quest in the channel to share updated progress. Unmentioned messages, joins, DMs and reactions are ignored. No privileged events are needed.

The synchronous `handle(event,storage)` supports v1 mention rehearsals and v2 messages/commands/buttons. No imports, external dependencies, network, secrets or async code. Additive migration version 1 must stay immutable. State is separate per guild/channel inside the platform's tenant namespace. Up to three credited crew members, 64 replay receipts per channel. Stage-tagged choices prevent old cards from solving a new chapter. Platform receipts additionally fence duplicate live effects. V1 participants use display-name fixture identity; v2 credits use trusted authorId. V1 receipts replay within the last 64 events; old evicted IDs may be processed again but cannot re-award a past stage.

Reset only through the platform's confirmed test-data reset or this example's standalone rehearsal reset. There is no live reset command. Reset does not undo a release or live database. This starter neither activates a bot nor registers anything by itself.
