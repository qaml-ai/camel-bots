# Moderation

Staff commands (warn, timeout, kick, ban, purge…), warnings that add up to a timeout, kick or ban, a mod log, and
automod on every message: cheap checks in code first, then one AI check.

## How it works

- **Warnings add up** (`strikes.ts`). Each warning, a moderator's or automod's, is kept. A member's active warnings
  (newer than "Warnings last", 30 days by default) climb a ladder, and the highest step reached is taken: by default
  3 → a 1-hour timeout, 5 → a kick (ban: off). Each warning past a step takes it again.
- **Automod** (`automod.ts`) checks each person's message, in this order, and the first rule that catches it decides:
  1. cheap checks in code (`rules.ts`): scam links, invites to other servers, links (off by default), blocked words,
     mass mentions, all caps;
  2. repeats: the same text from the same member 3 times in a row within 30 s (one query);
  3. the AI check (`ai.ts`): one `ctx.decide` call asks all of `AI_RULES` (toxic, spam or scam, sexual, harassing)
     of messages of 8 characters or more. Surer than "AI: act at" (0.9): acted on as the AI check setting says;
     between "AI: log at" (0.6) and that: logged and kept; below: nothing.
- Each rule's setting says what it does: Off, Only log it, Delete it, or Delete it and warn them. A deleted message
  returns `STOP`, so later modules (leveling) don't count it.
- Automod lets be the server's owner, staff (/settings, General), trusted roles, bots, and the channels it skips. It
  checks who someone is only once a rule caught them (a Discord call), so a clean message costs one query here (the
  repeats row) and, with the AI check on, one decide. Moderation reads messages addressed to other camel bots too, on
  purpose: it is a filter.
- **The AI check judges one message per event**, and a bot handles its events one at a time across all its servers:
  at about 0.3 s a decide, that caps a busy bot near 3 messages a second. `judge(ctx, texts)` in `ai.ts` already takes
  a list and returns a verdict for each, so moving the check to batches (`{ items }` takes 100 at once) or out of the
  message event changes that one place. The AI check spends the bot's AI budget (a fraction of a cent a message): when
  it runs out, the check is skipped (logged) and the cheap checks go on.
- **The mod log** (`log.ts`): every command and automod catch, with who, by whom, why, where, and the message's text
  cut to 500 characters, as an embed (its mentions don't ping). Through `core.post`: a channel the bot can't post in
  shows in /settings and never stops moderation.
- **Members are told by DM** ("Tell members by DM", on): warnings, timeouts, kicks and bans with the reason. Before a
  kick or ban (once out they share no server with the bot), after a timeout.

## Commands (group `mod`, all private)

Each needs the member's Discord permission for it (`requires`): Discord hides it from the rest.

- `warn member reason`, `warnings member`, `unwarn member [number]` (no number: all of theirs): Timeout Members.
- `timeout member duration [reason]` (10m, 2h, 1d, 28d at most; 0 lifts it): Timeout Members.
- `kick member [reason]`: Kick Members. `ban member [reason] [days]` (deletes their messages of the last 0-7 days),
  `unban member [reason]`: Ban Members.
- `purge count [member]`: Manage Messages. The newest `count` of the last 100 messages in the channel (a member's
  only, given one); bots' messages and those over 14 days old (Discord's bulk delete rule) are left.

A moderator can't act on themselves or the server's owner, and only on members whose highest role is below their own
(the owner may act on anyone). Discord's refusals (the bot's role below the member's, a missing permission, not banned)
are said in the reply in plain words.

## Settings (/settings)

Mod log channel, Tell members by DM; Warnings last (0s: forever), Timeout at warnings (3), Timeout length (1h), Kick at
warnings (5), Ban at warnings (0: never); Trusted roles, Channels automod skips; for each rule its action: Scam links,
Invites, Links (with Allowed sites), Blocked words (with This server's blocked words), Mass mentions (Mentions
allowed: 5), All caps (Caps at: 70%), Repeated messages (Repeats caught at: 3, Repeat window: 30s), AI check (AI: act
at 0.9, AI: log at 0.6). The Moderation page also shows the ladder.

## Where to change what

- Defaults, labels and new settings: `settings.ts`. Word lists, scam patterns, the AI's questions, what members are
  told and the reasons automod gives: `config.ts`.
- **Block more words** ("also delete messages saying darn or heck"): add them to `BLOCKED_WORDS` in `config.ts` (every
  server), or to the default of `blockedWords` in `settings.ts` (`default: "darn, heck"`, which each server can change
  in /settings). Leetspeak, stretched letters and a plural "s" are caught already (`wordPattern` in `rules.ts`).
- **The ladder** ("timeout after 3 warnings", "ban at 7"): the defaults of `timeoutAt`, `timeoutFor`, `kickAt` and
  `banAt` in `settings.ts`. A step of another kind (a second, longer timeout at 4): add it in `ladder()` in
  `strikes.ts`. How long warnings count: `warnExpiry`.
- **What a rule does** ("just delete invites, no warning"; "turn on links"): that rule's default in `settings.ts`
  (`off`, `log`, `delete` or `strike`). Its limits are the settings below it.
- A new cheap rule: a function in `rules.ts` (text in, what it found or null out), a line in `cheapCheck` in
  `automod.ts`, a choice setting in `settings.ts` and its reason in `RULE_REASONS` (`config.ts`).
- The AI's rules: `AI_RULES` in `config.ts` (remove one to stop checking it; add a `noul` or `score` question and its
  reason in `RULE_REASONS`). Its thresholds: `aiActAt` and `aiLogAt`; short messages skipped: `AI_MIN_LENGTH`.
- Scam links: `BRANDS`, `BAIT_WORDS` and `SCAM_PHRASES` in `config.ts`.
- What members are told by DM: `MESSAGES` in `config.ts`. Command replies: `commands.ts`. The mod log's look: `log.ts`.
- Who may act on whom: core's `core.mayActOn` (lib/core/people.ts). Who automod lets be: `letBe` in `automod.ts`.
- Commands: `COMMANDS` in `index.ts`; what they do: `commands.ts`.
- Tables (`store.ts`, `MIGRATIONS`): `moderation_warnings` (guild_id, id: the warning's number in its server, user_id,
  moderator_id: "" for automod, reason, rule: the automod rule or "", at) and `moderation_recent` (guild_id, user_id,
  text_key, count, first_at: the repeats rule's one row per member). Add a column with a new migration at the end.

## Not in it yet

- **Anti-raid** (a lockdown when many join at once): a `member` handler in `index.ts` (it needs `members: true` in the
  manifest, which camel's shared app has only while Discord allows), counting joins per server in a table of its own
  and, past a setting's rate, locking channels (`ctx.discord.lockChannel`, `manageChannels: true`) or timing out the
  newcomers through `core.queue` (lane `moderation`), with a timer (`core.timers`) to lift it.

The bot needs Manage Messages (to delete), Timeout Members, Kick Members and Ban Members, and its role above the
members it acts on. A delete Discord refuses shows on the Moderation page of /settings ("automod-delete").
