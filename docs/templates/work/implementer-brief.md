# Shared brief for template implementers

You build one camelBots template module (or a few small ones) to its spec. Many templates are being built side by
side; each implementer works in its own git worktree.

## Context
camelBots (bots.camelai.com): people describe a Discord bot to camel-builder (an AI agent), which writes it on our
platform. Templates are tested modules (`templates/lib/<id>/`) that compose with a shared core. camel-builder copies
them into a bot and personalises them, and most new bots will start from one.

The founder's bar:
- **the best possible version of that kind of bot**, better than what most people could build;
- excellently engineered, higher quality than normal code;
- still easy for camel-builder (DeepSeek V4.1 Flash) to read and change.

A critic will review your module after you, more than once, and you'll fix what it finds.

## First: your worktree
You're in your own git worktree, which was cut from main. Do this before anything else:

1. `git reset --hard claude/discord-bot-templates-14bf59`. Your branch has no work yet; this is the templates branch,
   with core v2, the specs and the catalog.
2. Then pick one:
   - Install: `npm ci --ignore-scripts && npm run build:native`.
   - Or share the installed tree, which is lighter:
     - `ln -s /Users/illiana/Projects/camel-discord-bots/.claude/worktrees/discord-bot-templates-14bf59/node_modules node_modules`
     - `cp -R /Users/illiana/Projects/camel-discord-bots/.claude/worktrees/discord-bot-templates-14bf59/native/sqlite-guard/build native/sqlite-guard/`

   If tests can't find a dependency, run the install instead.

## Read
- Your spec in `docs/templates/` in full. Its `## Review` section explains the critic's changes, and the spec as it
  stands is what you build.
- `docs/templates/seams.md`: the one source of truth for bus events, registry APIs, command names, catalog ids and
  order, agents, shared settings, default permissions and who owns what. Follow it exactly.
- `templates/README.md` (the module author's checklist) and `templates/lib/core/README.md` (the core v2 API).
- `templates/lib/core/events.ts` (typed events and APIs) and `templates/lib/leveling/` (the reference module: match its
  quality and style).
- `tests/template-harness.ts` and `tests/templates-core.test.ts` (how to test).
- `src/runtime/bot-sdk.d.ts` in full, plus `docs/bot-authoring.md` and `docs/guides.md`.
- The prototype in `templates/lib/<id>/`, if there is one. Keep what is good and rebuild the rest to the spec.
- `docs/templates/decisions.md`: the founder's 16 decisions. Where a spec still says "pending the founder", this file
  settles it.

## The platform moved on since the specs were written
The specs were written before main gained the following. Each is in `src/runtime/bot-sdk.d.ts` now:
- **Role pings.** Manifest `mentionRoles: true` pings the roles a message mentions, but only roles the server lets
  anyone mention, unless `mentionEveryone` is on too. `mentionEveryone: true` pings @everyone, 3 a channel an hour.
  Keep the spec's opt-in ping lists. Where the spec's section 9 lists "ping @Role" as a likely request, add an optional
  "Ping a role" setting:
  - off until a role is picked;
  - when the role isn't mentionable, the settings page says so in plain words.
- **Server reads.** `ctx.discord.listChannels`, `memberPermissions`, and roles that say their permissions.
- **Voice.** `moveMember` moves or disconnects someone in voice. The bot can say words, speak up, play audio and
  record (voice spec).
- **Presence.** `presence: true` gives presence reads and events, on own apps only.
- **Other.** `leaveServer`; `event.user.serverTag`; readable embeds on received messages; forum posts made by
  createThread; bigger fetched files and `ctx.files`.
- **Secrets.** `ctx.secrets` holds per-bot API keys. The owner adds them on the bot's page, and only `ctx.fetch` sends
  them.
- **Roblox and Twitch.** `ctx.roblox` and `ctx.twitch` exist, but Roblox and stream alerts get their own templates
  later. Don't build them into yours.
- **Command groups.** Two groups may each have a command of the same name, and that includes commands with forms.
- **Newer still (merged 2026-10-29):**
  - `ctx.feeds`: shared RSS/Atom/YouTube feed watching, 20 a bot, with a `feed` event;
  - native Discord scheduled events (`createScheduledEvent`…, `scheduledEvents: true`);
  - pins, server emojis and stickers;
  - `ctx.games.status` (Minecraft, Bedrock, Source, FiveM servers);
  - `ctx.roblox.erlc` (ER:LC reads, `erlcCommands` opt-in, `erlc` log events);
  - inbound webhooks (`webhook` handler).
- **Compose and the harness.** Core's compose keeps every manifest flag above and routes `twitch`, `presence`,
  `recording` and `webhook` events (webhooks named `<id>` or `<id>-…`). The harness has `rig.webhook()` and
  `rig.twitch()`.
- **Budgets** (seams.md, harness `BUNDLE_BUDGET.module(id)`):
  - tier 1 90 KB, tier 2 60 KB, tier 3 45 KB; core 96 KB;
  - build every must-have;
  - if you're over your tier, cut your spec's section 14 "later" items in order, only as far as needed.
- **Production.** A feature merged to main is switched on in production. That includes Twitch, Roblox's sign-in and
  ER:LC's feed.

Where your spec works around a gap that is now closed:
- If the real API is a small change, use it.
- If not, keep the spec's way.

Either way, say which you chose in your report.

## What you may change
- **Freely:** your module folder(s) `templates/lib/<id>/`, your catalog file(s) `templates/catalog/<id>.json`, and
  your test file(s) `tests/templates-<id>*.test.ts`.
- **`templates/lib/core/events.ts`:** only your module's own lines, if seams.md is missing something you need. Say so
  in your report.
- **`tests/template-harness.ts`:** prefer local helpers in your own test file. If the shared harness really needs
  more, add new exported functions only at the end of the file, under a comment with your module's id, and never
  change existing ones. These files are merged together later.
- **Nothing else.** That means no core, no `src/` and no other module. If core lacks something, work around it inside
  your module, and report exactly what core should add and why.

## Engineering bar
- **Every v1 must-have in the spec, built.** The spec's acceptance scenarios become tests: all of them, or say which
  you couldn't and why.
- **Exact copy.** Every message, panel, button and form uses the spec's exact words. Copy you write yourself is plain
  language: a non-developer's words, separate sentences rather than colon joins.
- **Founder decisions as one-line constants** in your module's `config.ts`, with the recommended default. The lead's
  brief lists them. A later flip is one line.
- **Easy to change.** The ten likeliest personalisations (the spec's section 9) each have one obvious place to change.
  The module's `README.md` says "to change X, edit Y". camel-builder reads it before changing the module.
- **It checks clean.** Every catalog entry that includes your module checks with zero problems and zero warnings
  (`checkBot` in the harness: the real bundle, typecheck and draft-lint).
- **It stays within its limits:**
  - its bundled size budget (seams.md: tier 1 90 KB, tier 2 60 KB, tier 3 45 KB);
  - command limits (25 top-level, 25 per group, 8,000 characters across the whole bot);
  - typecheck time.

  Report all three numbers.
- **Correct under the platform's rules.**
  - Each event runs alone and one at a time per bot.
  - A handler gets 2 s of CPU and 30 s in all.
  - A run makes at most 1,000 platform calls (every `ctx.sql`, `ctx.kv` and `ctx.discord` call). A loop over many rows
    or members stops early, saves where it got to, and goes on in a timer.
  - Discord actions aren't rolled back, so write first, then act.
  - Timers can run twice, so make handlers safe to run again.
  - Rate caps go through `core.queue`.
  - A caught Discord or camel error that `isBusy(error)` says is "slow down" or briefly out: stop and retry later
    (a timer or the queue). Never treat it as "no", "unchecked" or "allowed".
  - Posts go through `core.post`.
  - Staff-only buttons use `core.isStaff`.
  - Data is keyed by guild, and Discord ids are text.
- **A cheap message path.** Count the queries per message event, and report them.
- **Simple code.** Clear names, short functions, plain comments where intent isn't obvious, and no cleverness that
  costs typecheck time.

## Testing
- **Setup:**
  - Node 22: `/opt/homebrew/opt/node@22/bin/node`.
  - `TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55439/postgres` (NOT 55432).
  - `AGENT_V8_EXEC=/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/flaky-dm-preview-tests/sandbox/v8-exec/target/release/v8-exec`.
- **Running:** one file at a time:
  `node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/<file>.test.ts`.
- **Load:** the founder runs an iOS Simulator on this Mac, and about a dozen implementers are working at once.
  - Run only your own test files, never the full suite, and never in a loop.
  - Check `uptime` before a run. If the 1-minute load is above 24, do something else (write code or docs) and try again
    later.
- **Typecheck:** use `checkBot` on your assembled bot rather than `npx tsc -p templates`, which sees other modules'
  half-built code in other worktrees only after the merge.

## Commits
Commit locally on your branch in coherent steps. Messages are plain and short, and end with a blank line and
`Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push and never open a PR.

## Report (under 600 words)
1. Your branch name and commits.
2. What's built against the spec's v1, and anything missing and why.
3. Tests, with pass counts.
4. Sizes: bundled KB against your budget, command characters, typecheck time, and queries per message.
5. What core or the platform should add.
6. Anything in the spec you think is wrong after building it.
