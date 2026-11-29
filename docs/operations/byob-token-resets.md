# Bring-your-own apps' token resets (2026-10-09/10)

For operators. Several people's own Discord apps had their bot tokens reset by Discord minutes after they connected
them, and their bots went `needs_token`. This records what we checked, what we ruled out, what shipped, and what is
still open. Written 2026-10-10 from the code at a63f3bb, CloudWatch (`/ecs/camel-bots`) and read-only Postgres reads.

## What happened

| App | Created on Discord | Connected to camel | Reset (close codes) |
|---|---|---|---|
| Spin (1558342476270538905) | 10-10 04:56:38 | 04:57:41, 1 identify | 05:04:50: 4003 on a live session, then 4004 |
| UMSR (1558407786805858377) | 10-10 09:16:10 | 09:17:25, 1 identify | 09:26:27: 4003, then 4004 |
| Glitchdark (1557899907493535784), token generation 2 | 10-08 23:38 | about 10-10 01:35 | 01:43:59: 4004 (generation 3, at 03:04, was most likely reset by its owner) |
| UniverseBot (1534944336482144527) | 08-06 | 10-09 20:40 | 4004 at 21:28:56, on the reconnect after a deploy, so any time after 20:40 |

The apps that stayed ready: LCK BOT (connected 10-09 22:06, flags 0), Goober_Bot (connected 10-10 00:46, flags
565248) and Enterprise Support.

A 4003 on a session that is READY and heartbeating means Discord invalidated the session. The 4004 that follows means
the token no longer works. Discord resets a token when it finds it posted publicly (a public GitHub repo, which
token-scanner bots feed from Discord messages, a paste site), when it identifies 1000 times in a day, or when someone
clicks Reset Token in the Developer Portal.

## Ruled out

- **Our identifies.** Each token generation identified once, from one node, before its reset. After this work, Discord's
  own count (`app_gateway_sessions`) showed the healthy apps with 990-997 of 1000 left for the day.
- **Our code leaking the token.** It is sealed in the vault (KMS) and only goes to Discord's REST API and gateway. It is
  never logged, never in an error, and never given to camelRun, the model, bot code or snapshots.
- **A token pasted into a DM with camel.** None of the four owners has any builder DM turns. Spin, UMSR and UniverseBot
  were connected through the create flow or the app's settings, not the builder's token card. Glitchdark's one token
  request is its replace at 03:04:41.
- **Connecting right after creation, or the intents asked for.** LCK BOT and Goober_Bot were also new apps connected
  within minutes of being created, from the same landing page (an `idea_link` from `discord-page` 2-3 minutes before
  each app was created). Goober_Bot has the same flags as UniverseBot (565248). Neither predicts a reset.

## Not confirmed

The cause. Two possibilities remain:

1. The person pasted the token somewhere public, or into the web builder chat (before f61d483 that went to the model and
   its history). The web chat is not a Discord message, so Discord wouldn't find it there unless it leaked onward.
2. The person reset the token themselves in the portal, or Discord reset it for reasons it doesn't publish.

Counting token-shaped messages in the owners' camelRun histories (counts and times only) would settle the first. That
reads user content, so it waits on Miguel's decision. The proposed read-only script `q2.js` was written for the
retired ECS Exec path and kept outside the repo in the scratchpad for this investigation. It reported only counts,
roles and times. Use [Worker observability](observability.md) for current gateway diagnostics.
Asking the owners whether Discord sent them a "token found" system message
would also settle it; nobody has contacted them.

## What shipped

f61d483 and a63f3bb, on main and deployed:

- A message holding a bot token is refused before it reaches camel-builder: in the web chat (400 `token_in_message`),
  in Discord DMs (the reply says to reset the token and delete the message) and in the ChatGPT app's tools. Detection
  (`containsToken`, src/discord/apps.ts) requires the token's first part to decode to a Discord id, so JWTs and ids pass.
- `report_issue` replaces tokens with `[token removed]` in its summary, details and attached tool errors before they are
  stored.
- An app's About me or custom status, or a bot's description, holding a token is refused (they are public on Discord).
- App gateways have an identify budget: 50 per app per day per node (a connection that keeps failing goes offline for
  the rest of the day), and none while Discord says fewer than 100 are left. `app_gateway_sessions` and
  `app_gateway_identifying` log Discord's count at each connect.
- `needs_token` now explains the likely reasons and what to do, and camel-builder's prompt says to never ask for a
  token or client secret in the chat (always the card), to warn at once when one is pasted, and to explain
  `needs_token` before sending the card. tests/builder.test.ts checks that guidance is there.

## If it happens again

```sh
aws logs filter-log-events --region us-west-2 --log-group-name /ecs/camel-bots \
  --filter-pattern '?"app_gateway_sessions" ?"app_gateway_identifying" ?"app_gateway_closed" ?"app_gateway_fatal" ?"app_needs_token" ?"builder_token_refused"' \
  --start-time $(( ($(date +%s) - 86400) * 1000 )) --query 'events[].message' --output text
```

A `remaining` falling fast in `app_gateway_sessions`, or `app_gateway_identify_budget`, points at us. A 4003 on a quiet,
READY session with one identify points at the token being reset outside camel. `builder_token_refused` shows someone
pasted a token into a chat or DM (the owner and where: `web` or `discord`; never the token).
