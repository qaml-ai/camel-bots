# Templates: where the work stands

Paused on 2026-10-29 for the usage limit, and resumed at 23:23 UTC by a fresh lead session. Nothing is pushed. `docs/templates/work/` holds what's needed to resume:
- the four briefs (builder, code critic, spec critic, researcher);
- the agent log;
- the platform asks;
- the critics' repro tests.

Remove `docs/templates/work/` and this file before the PR.

## How to resume efficiently (decided 2026-10-29)
The first day used about 600-800k tokens per builder and 250-450k per critic, with 12 agents at once, and the lead's
own conversation grew very long. Run it lean, without lowering the bar.

- **A fresh lead session.** It reads this file and `work/findings.md`, and nothing else unless needed. It never pastes
  finding lists into messages: it points agents at their section of `work/findings.md` and asks for reports under 300
  words.
- **At most 4 agents at once.**
- **Models.**
  - Opus: first-round critics (finding bugs takes depth), the final ship review of each module, and the PR's code
    review.
  - Sonnet: fix rounds from a findings list, size passes, spec and seams edits, merges and integration, and round-2
    checks that verify each fix against the repro tests and re-read only the changed code. Pass `model: "sonnet"` to
    the Agent tool.
  - If a Sonnet check finds something new in safety-critical code (crisis handling, permissions), an Opus critic looks
    again.
- **Order, by reach:**
  1. moderation (352 bots include it) and tickets (338): finish their loops to "ship";
  2. the AI character (215; crisis safety);
  3. welcome (233), games (221) and the help desk (174);
  4. cheap wins: giveaways and voice, which only need their round-2 check.

  Everything else stays parked on its branch.
- **Ship in steps.** PR 1 is core, the platform changes, builder tooling and the templates that have passed. Later PRs
  add the rest. Each is pushed once, after local tests.
- **Fixers commit after each fixed item,** so a stop loses little. Critics write at most one scratch test per blocker.
- **Agents that write get `isolation: "worktree"`.** A hook stops the lead's session writing into other worktrees,
  so a fixer gets a new worktree and starts with `git reset --hard worktree-agent-<old id>`. The module's branch id
  then changes to the new one, and the table below says which is current. Critics only read, so they need no worktree.

## How it works
1. Each template has a spec in `docs/templates/<id>.md`. `seams.md` says how modules meet, and `decisions.md` holds the
   founder's 16 decisions.
2. A builder writes the module on its own branch, from `work/implementer-brief.md`.
3. A fresh critic reviews it from `work/impl-critic-brief.md`. The critic writes repro tests in `work/critic/<id>/` and
   lists blockers, should-fixes and nice-to-haves.
4. The same builder fixes everything, with a test for each.
5. A new critic checks again. The loop stops at 3 rounds, or once a critic says "ship".
6. The builder's branch is merged into `claude/discord-bot-templates-14bf59`. Then one PR, a code review, and one push.

Every worktree is `.claude/worktrees/agent-<id>/`, on branch `worktree-agent-<id>`. Unfinished work was saved there
as a commit starting "WIP (<module>)", which may not build.

## The templates branch (`claude/discord-bot-templates-14bf59`)
- **Done here:**
  - core v2, flat command names for one-template bots, `core.command`, `core.has`;
  - compose for every newer platform part: role pings, Twitch, webhooks, feeds, ER:LC, presence, recording;
  - core counts a run's platform calls (1,000 at most): alarm runs start no timer, job or sweep step past 600, a failed
    timer's retry can't throw, and modules get `core.callsLeft()` (dfa9cdfb). Core bundles to 100.6 KB of its 100 KB
    budget's 102,400 B;
  - `isBusy` and `classifyRefusal` exported, `isBusy` knows the AI service's 429 (81f27b27), and a post over an event's
    200 Discord actions, 32 files or 48 MiB is busy, not a refusal (9a556248, d5d6192f);
  - Discord's DM-opening limit (40003) is busy (5d0fa205);
  - a fast `formatNumber`;
  - the harness's `webhook`, `twitch`, `feed` and `erlc` events.
- **Platform changes:**
  - a bot's script may be 1 MB, with founder approval;
  - an edit ignores `ephemeral`;
  - main is merged in, with ER:LC, feeds, scheduled events, games status, Roblox, Twitch and secrets.
- **Size rule:**
  - every module's own code has a 135 KB ceiling, measured with every core helper kept;
  - moderation's is 210 KB and roblox's 160 KB;
  - trivia gets 90 KB of bank data on top;
  - the tier (90/60/45 KB) is the target critics use;
  - the commonest all-in-one must leave 64 KB of the 1 MB.
- **Merged modules:** leveling (built and reference), moderation + logs, tickets, welcome, games (trivia, counting,
  dice), the character, the help desk, giveaways and voice (passed their ship reviews), plus announce, events and core's `when.ts` (merged before their critic fixes).

## Before PR 1 is pushed (2026-10-30 05:50 UTC)
- The PR code review's fixes are in (ade5015b): leveling, announce and events carry `"offered": false`, so the builder
  never sees them; a failed write stops cleanly; a bundle over 1 MB is refused before any write; off mode keeps a
  moderation pointer. Its nice-to-haves N1, N4, N6-N9 are left (in `work/findings.md`).
- These notes leave the branch in the next commit. They stay at the local tag `templates-work-notes-2026-10-30`:
  `git show templates-work-notes-2026-10-30:docs/templates/STATUS.md`. Later PRs (leveling, announce, events, economy,
  roblox, applications, verification, streams, wave 2) resume from there.
- Left before the push: CI's full suite (the devbox needs its host key accepted by a person), the founder's sign-off,
  one push.

## Modules

**2026-10-30 04:40 UTC:** every module in the founder's order is merged, and all 47 templates test files pass on the
templates branch (794 tests). `main` is merged (bc49a15b); `npm run typecheck` is clean (99b160f9: the root tsconfig
sees the bot SDK, and the templates tests are typed); the voice-bots guide fits its cap. Next: the full suite on the
devbox (blocked: "Host key verification failed" for camel-devbox; a person accepts the key), a code-review agent, the
founder's sign-off, one push.


| Module | Branch id | Size | Tests | Where it stands | Next step |
|---|---|---|---|---|---|
| moderation + logs | a4c9bade3a9446dca (was a4ba5b4583cd5eb8c, adb149df2276f4729, ae7ddddc2d917711d) | 213,905 B of 215,040; logs 15.2 KB | 33 + 33 + 19 + 16, logs 11 | **Shipped: merged** (f0708f74), tests pass on the templates branch. Rules import cut; punycode not decoded | In PR 1 |
| tickets | aad723ea6db141858 (was a41abe570d3d44585, a1d7a78dba5f34cc3, a3fb922212ee316df) | 132.0 KB | 18 + 20 + 23 + 10 | **Shipped: merged** (efaecb90), tests pass on the templates branch. N2 left: a busy retry asks the AI for the summary again | In PR 1 |
| character | ab4c8e20719f9ec04 (was aa832c317a0217d4c and four before) | 104 KB | 19 + 23 + 26 + 14 + 32 + 38 | **Shipped: merged** (925f6ce9, `crisis_owed` in the create 4a4c9879); tests pass on the templates branch | In PR 1 |
| helpdesk | a00ad22cfc5024721 (was a51976daf5299a899 and two before) | 137.1 KB | 21 + 44 + 28 + 14 + 3 | **Shipped: merged** (1b683ded, throttle follow-up b18d8360); tests pass on the templates branch. Threads and the owner DM wait on platform asks 28 | In PR 1 |
| announce + events (+ when.ts) | a3709b6ff416f4eae | 83 + 54 KB | 41 | Critic r1: 3 blockers. **Fix r1 partly done (WIP)**: when.ts phrases done | Finish fix r1, merge again, critic r2 |
| giveaways | a0786a4499c3d9ad9 (was a30df6377e926a470, ab24e5b74d4c8e0df, a2c125bb371661b22) | ~77 KB | 23 + 13 + 16 | **Shipped: merged** (adc305c9). A draw stops at 100 picks a run (about 415 calls) and goes on in a timer | In PR 1 |
| voice | a66861cd8cc9bce58 (was a22e29546e19740a4, a9fec3989ae1c0976) | 73.7 KB | 22 + 22 + 20 | **Shipped: merged** (1eec4c37); tests pass on the templates branch. Unaddressed speech unchecked (founder question) | In PR 1 |
| games (trivia, counting, dice) | af4c59f613c60052f (was a04c72e7464297089) | trivia 129.3 KB + 84.7 KB bank, counting 23.1, dice 8.8 | 92 in 11 files | **Shipped: merged** (7a60362a). A typo in a word under 9 letters is an added, dropped or swapped letter; games.md matches | In PR 1 |
| economy | aa2d01b5aa009c387 | 103 KB | 20 | Built | Critic r1 |
| welcome | a6cf23a8814ffa2f3 (was af2c10de4455741f8, a76e09a9d16b4d312) | 109 KB | 18 + 34 + 13 | **Shipped: merged** (a576be8d); tests pass on the templates branch. Spec matches the code | In PR 1 |
| roblox | aecaf3db39d30d6cc | 135 KB | 11 | Built (in-game events cut). Critic r1 was stopped | Critic r1 |
| applications | a70ece05eaed9dc95 | 145 KB | 43 | Built, but over the 135 KB ceiling. Size pass **not started** | Cut the spec's list to about 125 KB, ROLE_PINGS off, then critic r1 |
| verification | aff6caac73cfbb016 | ? | ? | **First build in progress (WIP)**. Roblox moved to the roblox module | Finish the build |
| streams | ac07f7457daef669e | ? | ? | **First build in progress (WIP)** (fd9a3054 + WIP) | Finish the build |
| store, collecting, rp-community | none | | | Not started (wave 2). Specs are ready; rp-community's erlc is on `ctx.roblox.erlc` | Merge tickets, economy and applications into the templates branch first |

## Rules every module now follows
These are in the briefs.
- `mentionRoles` sits behind a `ROLE_PINGS` constant, default false. It pings every module's role mentions bot-wide, so
  a role is mentioned only where a ping is meant: name it in words, or put it in an embed.
- Copy names commands with `"/" + core.command(name)`.
- A caught Discord error that `isBusy` flags is retried, never treated as "no" or "unchecked".
- No prototype-compatibility migrations. The prototypes never reached main.

## At integration
- Done (merged 2026-10-29): seams.md's rows for logs and the merged modules, LOCKDOWN out of every doc, and the
  "Voice bots" lines in docs/guides.md. Left: moderation.md §5.9 and its api line still call the server log moderation's.
- Merge the `events.ts` lines from roblox and applications when they ship (moderation's and welcome's are in).
- Later: one shared crisis-word list, not a copy in the character, voice and maybe the help desk. Core has about
  1.7 KB of its budget left, so it needs a bigger core budget or a small shared module.
- Not passed, but on the templates branch: leveling (never reviewed), announce and events (round-1 blockers open). PR 1
  keeps them out of the catalog unless they pass first.
- Builder eval tasks for every template, then one eval session (and stop it after).
- `main` merged 2026-10-30 (bc49a15b); merge it again only if it moves before the push.
- One PR, a code-review agent, one push. Then the founder merges, which deploys.

## Open for the founder
- **Two proposed sessions, as cards:**
  - "Give ctx.decide its own daily allowance" (decision 14, not built). The character's crisis check fails without it.
  - "Bot agents: cap context and pass who asked".
- **Voice and crisis words:** voice checks crisis words only in speech addressed to it. Should it also check what
  people say to each other in a call, and post the helpline in the call's text chat (at most once an hour a person)?
  The lead left it off: it listens in on more, and gamers joke.
- **Platform asks:** `work/platform-asks.md`. Persona role pings, per-message ping control, and a bot's command prefix
  come first.
- **Legal (decision 13):** counsel on companion-chatbot laws.

The production data the research used (1,721 bots with owners' text) stayed in the session's scratchpad. It is not
copied here.
