# Bans

The camelBots team can ban an account or a bot. Only the team can: through the ops CLI (`scripts/ops.ts`, the operator
API) or the ops MCP's `ban` tool. The code is src/app/bans.ts; the columns and the `bans` table are
migrations/202611171744_bans.sql.

We added bans on 2026-11-17, after Discord quarantined the shared app because one person's bot sent DM invite spam and
kicked members.

## A bot ban

What it does:

- Pauses the bot (`app_bots.paused`) and sets `app_bots.banned_at`. Everything that skips a paused bot skips it:
  events, schedules, voice, feeds, webhooks, DMs and agents.
- Turns its public link off and blocks it.
- Takes it out of every server it is in, voice calls too. Its commands leave the shared app's servers.
- Refuses whatever would turn it back on: resuming it, releasing, publishing, rolling back, sharing it, its editor
  links, its public link, adding it to servers and moving it to another Discord app. Its previews (test channels,
  camel-builder's tries) refuse too, and it can't be deleted, so the team keeps its code and data. Its owner sees
  "Banned by the camelBots team."

What it doesn't do:

- It deletes nothing: the bot, its code, versions and data stay.
- It doesn't stop an event already running: that one finishes (2 minutes at most).
- Under its own Discord app, the app stays in its servers with its commands (they answer nothing while it is paused).
  If the app joins a new server, it is bound there, still paused.
- It doesn't touch its owner's account. Ban the account for that.

## An account ban

What it does:

- Sets `users.banned_at`. In the same transaction it deletes the account's sessions and its MCP grants (ChatGPT and
  other clients; their tokens go with them), and revokes the editor invite links it made that weren't used.
- Stops its camel-builder turn, if one is running.
- Bans every bot it owns and every bot it transferred away in the past 30 days. The receiving account keeps its access to camelBots. Only the transferred bot is banned. The history records these bots under `detail.transferred`.
- Takes it off other people's shared bots as an editor.
- Stops its earned credits (`rewards_blocked_at`), ends its creator membership and turns off its referral code.
- It can't sign in with Discord, build with camel-builder (web, DMs, MCP) or make an account again (by DM or
  `/camel create`). It sees "This account can't use camelBots."

What it doesn't do:

- Paid credits are not touched: nothing is removed or refunded.
- It deletes nothing: the account and its data stay.

A Discord id with no account yet can be banned too. The `bans` table records it, and the account is never made.

## Commands

The ops CLI (writes: run them only on an operator's own words):

```sh
scripts/ops.ts ban bot <id|name> [reason...]
scripts/ops.ts ban user <id> [reason...]
scripts/ops.ts unban bot <id|name> [reason...]
scripts/ops.ts unban user <id> [reason...]
scripts/ops.ts bans [--limit 50]          # what is banned now, and the latest bans and unbans
```

A bot is named by its id or name. An account is named by its Discord id, taken as it is (so one with no account yet
can be banned), or by another account id or a name; a name several bots or people share is refused with their ids.
`--json` prints the API's answer. The routes are `POST /ops/ban` and `POST /ops/unban` with
`{"kind": "user" | "bot", "id": "…", "reason": "…"}` (reason optional), and `GET /ops/bans?limit=50`. The `bans` table
records them as `by: operator`, `via: ops-api`.

The ops MCP's `ban` tool:

```json
{ "target": "user" | "bot", "id": "<id or name>", "action": "ban" | "unban", "reason": "<why: required>" }
```

Only the three operators can call it, as with `reward_code_new` (team membership plus the code-write allowlist). Use it
only on an operator's explicit request. Each call is audited before it acts: an `ops_ban` row in `ops_events` with who
(the signed-in operator), the target, the action and the reason; the outcome (`ok` or `failed`) is added to the same
row. The `bans` table records `by`: the operator's Discord id, `via: ops-mcp`.

## What a ban answers

A bot ban says whether it was banned already, its public link (`off`, `failed`, or `skipped` where public links are
off), the servers it left, and its problems. An account ban says whether it exists and was banned already, how many
sessions and MCP grants were removed, each bot banned (with the same), the bots it was removed from as an editor,
its creator membership (`removed`, `none` or `failed`), and its problems. The CLI prints these in words.

## Retrying a ban whose later steps failed

The ban itself commits first: `banned_at`, the pause, sessions and grants. The steps after it (stopping camel-builder,
the public link, leaving each server, editor places, the creator membership) can each fail on their own. The ban
still holds. Each failure is in `problems` (step, target, error) and in the `bans` row's `detail`.

Banning again retries them: run the same command. It redoes every step after the ban, adds no row to the history and
keeps the first reason.

## Unbanning

Unbanning clears `banned_at`. The history stays in `bans`, every ban and unban, for good.

- A bot stays paused, out of its servers and with its public link off and blocked. Its owner resumes it and adds it
  to servers again. `scripts/ops.ts public unblock <bot>` lifts the link's block.
- An account can sign in and build again. Its sessions and MCP grants don't come back: it signs in and connects
  again.
- Unbanning the sender also lifts its account-linked bans on transferred bots when their current owner is in good standing. To lift one separately, use `scripts/ops.ts unban bot <id> [reason...]`. Unbanned bots stay paused. A bot banned on its own stays banned until it is
  unbanned itself.
- Its referral code and earned credits come back on only when the ban turned them off. If they were off before the
  ban, they stay off.
- Its creator membership and editor places don't come back.

## Where bans show

- `scripts/ops.ts bans`: banned accounts (with Discord ids that have no account yet), banned bots, and the latest bans
  and unbans.
- `scripts/ops.ts users` marks a banned account; `scripts/ops.ts bot <bot>` shows when it was banned and why.
- The ops MCP's `users` and `bots` tools: `banned_at`.
- A bot's changes (`scripts/ops.ts changes <bot>`, the `bot_changes` tool): `banned` and `unbanned`.
