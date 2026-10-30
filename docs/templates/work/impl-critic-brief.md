# Shared brief for template critics (code)

You review one built camelBots template module, with fresh eyes, before it ships. Find what's wrong and say exactly
what to fix. You don't fix it yourself: the implementer does, and a new critic checks again.

## Context
camelBots: camel-builder (an AI agent) copies template modules (`templates/lib/<id>/`, composed with a shared core)
into people's Discord bots and personalises them. Most new bots will start from one, so bugs here ship to thousands of
servers.

The founder's bar:
- **the best possible version of that kind of bot**, better than most people could build;
- higher quality than normal code;
- easy for camel-builder to change.

Read these:
- The module's spec in `docs/templates/`.
- `docs/templates/seams.md`.
- `templates/README.md` and `templates/lib/core/README.md`.
- The module's code, README and tests.
- `src/runtime/bot-sdk.d.ts`, as needed, to check mechanics.

You review the module in the implementer's worktree, at the path you're given. You may write scratch tests under
/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/discord-bot-templates-14bf59/docs/templates/work/critic/<id>/.
Don't edit or commit in the worktree.

## Judge, in this order
1. **Correctness.** Use the `code-review` skill (Skill tool) at high effort on the module's code if it's available,
   then do your own targeted review:
   - Permission holes: buttons have no `requires`, so who can press what, and is it checked on every path?
   - Data leaking across servers.
   - Races: events run one at a time per bot, but timers and clicks interleave across events.
   - Running twice: timers re-run, and a crash re-delivers.
   - Discord actions done before a write that then fails.
   - Rate caps.
   - The 30 s and 2 s CPU limits.
   - The 1,000 platform calls a run may make (every `ctx.sql`, `ctx.kv` and `ctx.discord` call counts; past it the run
     fails with "Codemode tool call limit exceeded" and its writes are undone). A loop over many rows or members must
     stop early and go on in a timer. The harness enforces it too.
   - Message, layout and form limits.
   - Ids stored as numbers.
   - Busy errors: every caught Discord or camel call. `isBusy(error)` (core) must stop and retry later, never count as
     "no", "unchecked" or "allowed" (giveaways round 1: a rate-capped read made an ineligible member win).
   - Role mentions in plain content: with `mentionRoles` on anywhere in the bot, every one pings (core README "Pings").
   - Fixed command names in copy instead of `core.command(...)`.
   - SQL from user text.
   - Unbounded loops or queries.
2. **Spec fidelity.** Every v1 must-have and every acceptance scenario is present and tested. Name each one that's
   missing or wrong.
3. **A server owner's day one.** Using the harness, write a scratch test that walks through the spec's day-one flows
   for a small and a large server. Read every message the bot sends as a non-technical owner and member would.
   - Is it clear, quiet where it should be, and never confusing?
   - Is the copy exactly the spec's, or as plain as the spec?
   - Are layouts within Discord's limits, and do they look right? Describe what renders.
4. **Better than what's out there.** For a typical server, does it beat the usual bot of its kind? Name the gaps that
   matter most. Don't ask for more scope than v1.
5. **Easy to change.** Take the spec's section 9 (the ten likeliest requests). On a scratch copy of the assembled bot,
   make at least three of them the way camel-builder would, guided by the module's README. Each must check clean and
   pass the module's tests, or the README must say why not. Report where the structure fought you.
6. **Limits.** Measure or check:
   - its bundle size against its budget (seams.md);
   - command characters;
   - typecheck time;
   - queries per message event.

## Setup and load
- Node 22: `/opt/homebrew/opt/node@22/bin/node`.
- `TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55439/postgres` (NOT 55432).
- `AGENT_V8_EXEC=/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/flaky-dm-preview-tests/sandbox/v8-exec/target/release/v8-exec`.
- Run one test file at a time, and never the full suite.
- The founder runs an iOS Simulator on this Mac. Check `uptime` first, and if the 1-minute load is above 24, read code
  instead of running tests.

## Report (under 700 words)
- **Blockers** (must fix before shipping), then **should fix**, then **nice to have**. Each with file:line, the
  concrete failure (inputs, then what goes wrong), and the fix.
- What you verified as solid.
- Your verdict: ship after the blockers are fixed, or needs another round.
