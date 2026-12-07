# Camel's app rules

Bots on Camel's app (camelBot, `discord_bots.app is null`) all act as one Discord app. When one of them spams, Discord
flags camelBot, and that stops things for everyone. So bots on Camel's app get hard limits on what got us flagged: DMs
and kicks. A bot on its owner's own app gets none of these rules; its standing with Discord is its own.

## Why

On 2026-11-17 Discord's anti-spam system quarantined camelBot (error 20026, then 340002 on DM sends). One bot on Camel's
app ("kickoff") DMed a server invite link to 295 members of a 520-member server, each DM followed 1.6 seconds later by
a kick of that person, about 16 every 10 minutes from 02:13 to 05:33 UTC. DMs had no hourly or daily cap and weren't
counted by the [moderation breaker](moderation-breaker.md), and the kicks stayed just under the breaker. While camelBot
was quarantined, no new person could authorize it (web sign-up went to zero), it couldn't join servers, and it couldn't
DM anyone. Afterwards camelBot kept making 100–700 refused DM sends an hour, mostly camel-builder retrying each one
20–30 times.

## The rules

All numbers are `CAMEL_APP_RULES` in [src/shared/camel-app-rules.ts](../../src/shared/camel-app-rules.ts), which
[src/discord/camel-app-rules.ts](../../src/discord/camel-app-rules.ts) enforces. On the create flow’s app step, the
**Safety limits** box calls out welcome DMs, who the bot can DM and the hourly kick or ban limit. **See every
difference** opens with setup and safety, including the per-bot and per-owner DM counts, the invite rule and the
daily kick or ban limit. Switch app summarizes the two bullets in a quiet note under Camel’s app.

| What | Rule on Camel's app |
|---|---|
| Who a bot can start a DM with | Its owner; the server owner (at most once per 10 minutes, as before); someone who used this bot in the last 7 days: a command, a button, menu or form, a DM to the bot, an @mention of it, a reply to its message, or a reaction on its message. Not a message that only starts with the bot's name or prefix. A member who just joined hasn't used it, so welcome DMs are refused. |
| How many DMs | 20 an hour and 100 a day per bot, and 40 an hour and 200 a day for one person's bots together. DMs to the owner and DMs answering the person's own action in that event (an ephemeral reply sent as a DM, a Chat in DMs click) don't count. |
| Invite links | Only in DMs to the bot's owner. The check covers text, embeds and components, including edits and replies. It recognizes Discord invite URLs, dsc.gg, discord.me, discord.io, invite.gg and disboard.org/server/join/ links. An AI agent's streamed answer in a DM (src/app/stream.ts) goes out a piece at a time, so instead of being refused, each link in it becomes "(invite link removed)" and the rest is sent. |
| Kicks and bans | 10 an hour and 30 a day per bot, together, in all its servers (public-link servers too). The owner's raised safety limits don't raise this. |
| All of Camel's app | 200 counted DMs an hour from all its bots together. Past it, those DMs are refused for every bot until the hour's count drops, and the team gets an alert. |
| Replies in a DM the person opened | Outside the DM count limits. The invite rule still applies. |

Not limited on Camel's app: messages in channels, roles, timeouts, channel changes, pings beyond what was already
capped. None of them were part of the incident, and role bots legitimately do over 1,000 role changes an hour.

A refused send tells the bot to move to its own app. A best-effort ephemeral reply sent as a DM logs a warning and returns
a null message id on a rule refusal. Each handler records its first hit of each rule. It calls `limitHit` with
`camel_app_dm_not_used`, `camel_app_dm_count`, `camel_app_dm_invite`, `camel_app_kick_ban` or `camel_app_dm_ceiling`,
and writes to `camel_rule_hits`, so camel-builder's next turn tells the owner (appNews, once a day per bot and
rule) and offers the move.

"Used the bot" is kept in `bot_choosers` (bot, person, last time), written when the event is dispatched, deleted after
30 days and with the bot. It was seeded at deploy from the last 7 days of `bot_events`, which samples successful
events. The seed excludes guild messages because older rows also counted name and prefix matches. For the first week,
some people need to use the bot again before it can DM them. When a reaction names a different author from the app,
including a persona webhook, it routes by channel and does not count as a choice.

## What 30 days of data said (2026-10-18 to 2026-11-17)

- Bots on Camel's app sent 8,260 DMs to 2,497 people from 250 bots. 70% went to people who had used the bot, and 22% to
  the owner. Of the DMs to people who hadn't used the bot, most came from four bots broadcasting to a whole role or
  server (kickoff, rdf, support, bot--pph), then welcome DMs.
- About 85 of the 223 bots that DM would have had some DMs refused by the 7-day rule, 19 of them 10 or more. About 5 bots
  would have hit the kick and ban cap (kickoff at 96 an hour; the next highest 22).
- Own-app bots legitimately go higher (a 304-member ban list in 4 hours, anti-raid bans), which is why own apps keep
  only the general limits.

## When Discord refuses an app's DMs

Discord codes 20026 and 40004 pause the app's DMs immediately on a refused DM open, send or edit. Code 340002 ends
delivery to that person. It pauses the app only when Discord refuses DMs to 3 different people on that app within
15 minutes, counted since the last resume. On 2026-12-07 at 19:48:40 UTC, a single 340002 on camel-builder's greeting
after `/camel create` paused all of camelBot's DMs. DM volume was normal, Discord had given no 20026, and the same person
had received camel-builder's Terms card 8 seconds earlier. During the November quarantine, 20026 came first.
`/camel create` tells someone whose DM failed (other than closed DMs) to sign in on the website instead.

Camel's app stays paused until an operator resumes it. The node immediately emails `OPS_ALERT_TO` (default
support@camelai.com) with the refusal, the sender and the previous hour's recorded sends.
The watcher keeps a critical `app_dms_stopped` finding. Before running its checks,
it retries a failed email or one left in progress for five minutes. A lost acknowledgment can mean a second email.
An own app's Discord stop ends after one hour. An operator can make it indefinite with a manual pause.
The alert lists the ten busiest bots from confirmed DM actions and the recorded Camel sends. Some notices keep only
attempts, so the alert omits the combined total. Bot counts use the bots on Camel's app when the alert is prepared.

Run `scripts/ops.ts dms` to see active stops. Check Discord's emails and Developer Portal, then investigate the bots
in the alert. Use `scripts/ops.ts dms resume camel [note...]` when you know why it happened. To pause by hand, use
`scripts/ops.ts dms pause camel <reason...>`. For an own app, use its id. The ops connector has `dms`, `dm_resume`
and `dm_pause`. Both writes record who acted. Repeating a pause keeps its original reason and sends no new alert.

The change takes effect on the operator’s node immediately. Other nodes refresh their cache within 10 seconds. Bot DMs, DM replies, streams and notices fail before calling Discord. A one-shot
notice spends its attempt. camel-builder skips incoming DMs during the pause and spends no AI. Held messages follow
the usual sweep. Server activity continues. Codes 50007, 50278 and 340002 end only that person's delivery.
Never send camelBot's messages through another app while it is paused.

## Changing the rules

Change the numbers in `CAMEL_APP_RULES` (the messages and the create flow's words are built from them) and this page together, and say why in the
PR. A rule loosened for Camel's app is a risk to everyone's sign-in: prefer pointing the bot to its own app.
