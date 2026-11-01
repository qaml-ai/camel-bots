# Base templates: handover

Written 2026-11-01 by Claude, the session that led this work with the founder, for the co-founder taking it over. "I" means that session. Main was at `5ab556f4` when this was written.

## In one minute

- **Goal:** ready-made code for the most popular kinds of Discord bot, so builds are cheaper and better than what people get from scratch.
- **Live now:** 14 modules on a shared core. camel-builder copies them into a bot and offers them in every builder chat. As of 2026-11-01, 72 of 2,284 live bots use them, all built in the two days since #570.
- **Not finished:** five modules are parked on branches, three were never started. All of it is paused for you.
- **Updates to existing bots:** on-request updates are live. Automatic updates are built but off, and nothing should turn them on until you've settled the architecture.
- **Challenge first:** copying code into each bot (decision 3 below). Most of the current pain comes from it, and it was never explicitly decided by the founder. With only 72 bots holding copies, changing it is about as cheap now as it will ever be.
- **Safe to reuse in any design:** the platform changes, specs, product decisions, review findings and eval tasks.
- **Least worth keeping if you redesign:** the parked code.

## Who decided what

Each decision below says who made it, so you know what's safe to challenge:

- **Founder:** the founder's own words or call. Talk to them before reversing it.
- **Approved:** I proposed it and the founder agreed.
- **Claude:** my call, with no recorded sign-off. Change it freely.

I checked these against the session transcripts, which stay on the founder's Mac. Where a reason wasn't recorded, I say so.

## Why it's built this way

### 1. Templates at all, and for which kinds of bot

- **Founder:** templates should solve "70%-99%" of the typical work, and be "higher quality code than normal as most bots will start from a template".
- **Evidence:** I ranked 1,721 published bots by feature. About 90% of the bots that do something fit a common kind.
- **Claude:** the list itself. I left out music and social feeds because the platform lacked the features then, and fun/images and server setup because they're built but rarely used by anyone but the owner. Both may be worth a fresh look.
- **Approved:** Roblox and stream alerts were added once the platform supported them.

### 2. Modules that combine, not one template per bot kind

- **Founder:** asked whether templates could be modular, for example base, then moderation, then voice.
- **Evidence:** 39% of those common bots combine several features. That's the strongest argument for this, and it should hold in any redesign.
- **Result:** every bot gets `lib/core/`, plus `lib/<module>/` per feature, joined by `compose([...])` in a short `bot.ts`.

### 3. Code is copied into each bot, with no shared live library

- **Claude:** the founder asked how templates should work and asked for proof before building. After the eval they said to go ahead, but I found no statement from them on this point.
- **Why:** the builder can change the code freely, and a template fix never changes a live bot without anyone asking. I rejected a library because builder edits would fight it, and every library change would put every published bot at risk.
- **Cost:** fixes don't reach bots already built, which is why decision 8 exists. Every bot also carries core (77 KB bundled), and safety code is copied around.

### 4. A `use_template` tool, with the catalog in its description

- **Founder:** asked that the builder cope even in very long chats, and asked for a test before anything was built.
- **Claude:** the design. The builder's always-loaded prompt was at its size limit, and a tool description stays in context however long the chat gets.
- **Evidence (eval, 2026-10-28):** 26 of 27 tasks passed with templates, 12 of 27 without. A community bot came out about 4.5 times cheaper and faster, and the from-scratch version had real bugs, such as not deleting scam links. Precise small specs were built from scratch in both variants, so the builder doesn't always reach for templates.

### 5. Specs first, then build, then critics

- **Founder:** asked for a research agent per template, then builders, then critic loops, so templates are "truly better than what most people could have built on their own". The more popular the kind, the more thorough. Their moderation example set the bar: a customizable rules list, a chosen action per rule, and using camelRun's cheap classifiers.
- **Claude:** the 14-section spec format, the depth tiers and the limit of three critic rounds.
- **Result:** critics found real blockers in every module. If you keep one thing from this process, keep them.

### 6. Size limits

- **Claude:** a 135 KB ceiling per module (moderation 210, roblox 160) and a 102 KB budget for core. First builds ran far over (moderation 216 KB against a 60 KB target), and builders kept stopping to ask about size.
- **Founder:** raised the script limit to 1 MB, because the all-in-one bot needs about 720 KB.
- **Cost:** ongoing. See "Where this design hurts".

### 7. Shipping in steps, hiding what hadn't passed review

- **Approved:** ship in steps. `"offered": false` kept modules out of the builder until they passed.
- **Worth knowing:** I proposed turning templates on for the team's accounts first. That got no answer, and #570 went live for every builder chat.

### 8. How fixes reach bots already built

- **Approved:** I laid out three options: a notice only (most owners would ignore it), update on request, or automatic. I recommended this mix, and the founder said "Yes, build it": safety, crisis and permission fixes go automatic on untouched files, the owner is told afterwards and can undo. Other fixes are on request. Features stay opt-in.
- **Claude:** off by default until someone reads a dry run. Never touching an owner's unpublished draft.
- **Claude:** a bot's files all move together. The reason wasn't recorded. Mine was that modules depend on core, and mixed versions were never tested. This choice caused the open problem below.

### 9. Platform changes first, in camelBots

- **Founder:** camelBots stays a thin wrapper on camelRun, and generic features go in camelRun.
- **Approved:** the founder asked for a ranked list and for the high-priority ones to be built. My ranking put crisis handling and wrong command names on top.
- **Finding:** a code check showed camelRun already accepts what these requests need, so they're all camelBots changes. The only camelRun issue filed is [qaml-ai/run#537](https://github.com/qaml-ai/run/issues/537).

### 10. Crisis handling

- **Founder:** `ctx.decide` gets its own allowance (decision 14 in `decisions.md`), now $0.25 a day per bot.
- **Claude:** a word list as well as the AI check, because the check fails when the AI budget is gone, and a crisis message must still get an answer.
- **Claude:** voice checks only speech addressed to it, because anything more means listening in on more of the call, and gamers joke a lot. Still open below.

### Product decisions

[decisions.md](decisions.md) holds 16 founder decisions, all approved 2026-10-29. Examples: delete at once for protecting minors, no real-money gambling bots, franchise names only on request. They're about what bots do, not how the code is arranged, so they stand in any redesign.

## If you re-architect

**Reusable in any design:**

- **Platform changes in [#583](https://github.com/qaml-ai/camel-bots/pull/583) and [#576](https://github.com/qaml-ai/camel-bots/pull/576).** Command prefix, day-versus-turn limits, per-message role pings, the bot's role, owner DMs, event permissions.
- **Specs.** [docs/templates/](.) has what each bot does and why: exact wording, edge cases, costs and acceptance scenarios. `seams.md` is the exception, since it describes how today's modules connect.
- **Review findings and repro tests.** [work/findings.md](work/findings.md) is 1,100 lines of what actually breaks: raids, busy retries, the 1,000-call limit.
- **Eval tasks.** `scripts/builder-eval-tasks.ts` and [builder-eval.md](../operations/builder-eval.md) test behavior from the outside, so they can judge a new design against the old one.

**Tied to today's design, so expect to replace:** `compose`, core's bus, `src/templates/assemble.ts` and `draft.ts`, the update path, the size budgets, and the parked module code.

**Still applies whatever you do:**

- **Bots already built keep their copies.** A new design needs an answer for those 72 bots and any built before it lands. `bot_template_files` records each bot's version and file hashes, and `templates/released.json` has every released file's hash, so old bots can be recognized.
- **Hard limits:**
  - 1 MB per script
  - 1,000 platform calls per run
  - 200 Discord actions per event
  - 8,000 command characters
  - 18,000 characters in the builder prompt, which is nearly full
  - typecheck at 15 s and 384 MB
  - camelRun's limit of about 50 decisions a second

**Where this design hurts (my opinion):**

1. **Fixes get stuck.** Files move together and any normal fix holds the bot, so safety fixes rarely go out alone. Versions 2, 4 and 5 are safety and 6 to 10 are normal. Version 7 contains a help desk crisis fix, but it's marked normal because it shipped mixed with other changes.
2. **Safety code is the wrong thing to copy.** Crisis words sit in three modules, and permission checks are copied into every bot. The `/settings` bug is a useful example: copied code couldn't tell who was an admin, and the real fix was the platform adding permissions to events (#576).
3. **Size is a constant fight.** Core and moderation had about 140 and 120 bytes left at #583, so a small fix can mean cutting something else.
4. **It's never been proven live.** No template has run on real Discord or a real voice call under test. "Passed" means tests, reviews and evals with Discord faked. The best evidence is the 2026-10-30 eval on the production model: 75 of 75 checks across 13 tasks. I don't know how the 72 live bots are doing.

**An idea worth testing, not tested yet:** keep what owners customize as copied code, and move safety and plumbing into the platform, or into a versioned library each bot pins. The objection in decision 3 still applies to anything live, so it needs an answer for owners' edits.

**What I'd do before redesigning:** measure whether template bots do better than other bots: how often they're used by people other than the owner, how often they break, and how often owners ask for changes. Two days of data is thin, so give it a little time if you can. Move soon if you're sure, though, because every new bot adds to what a redesign has to carry.

## Open decisions

These are yours now, unless the founder says otherwise.

1. **How automatic updates treat normal fixes.** A redesign may replace this question.
   - Option A, my pick: a safety fix moves an untouched bot to the newest version, as long as nothing changes commands, permissions or data. Some non-safety changes then reach live bots automatically, which goes beyond what the founder approved. Version 7 would become safety.
   - Option B: store each release's files and move bots only as far as the newest version with no normal fix before it. Bots stop at the first normal fix, so later safety fixes don't reach them.
   - Dry run on 2026-11-01, with automatic off in production: of the 72 template bots, 55 are current, 7 are held by a normal fix, and 10 have owner edits in the way. Turning it on today would update 0 bots and send 5 notices.
   - Those bots keep their older code unless the owner asks, so the stakes are small for now.
   - To rerun: `scripts/ops.ts template-updates`. It writes nothing and took a few minutes. To turn automatic on: `TEMPLATE_AUTO_UPDATES=on` through `app_env` and `infra/apply.sh`. See [template-updates.md](../operations/template-updates.md).
2. **Companion-chatbot law (decision 13). This one is live.** The founder decided to ask counsel about California's SB 243 before a companion template is pushed. The character template has been offered since #570, and I have no record of counsel's answer. Check with the founder. The open points are in `docs/templates/ai-character.md`, line 1061.
3. **Voice and crisis words.** Should voice also check what people say to each other in a call and post the helpline in text chat, at most hourly per person? It's off today.

## What's left

All paused. Settle the architecture first, because items 3 to 5 depend on it.

1. **Measure and test live:** see above. Eval tasks for leveling, announce and events exist, but I found no record of a live run.
2. **Lost retries (requests 22, 23):** core's queue jobs and the `settingsChanged` hook lose work when busy. Small, and only useful if core stays.
3. **Platform requests:** the status of all 28 is below.
4. **Parked modules:** see the table in the next section.
5. **Never started:** store, collecting, rp-community. Specs are ready.
6. **Smaller items:** one shared crisis word list; `moderation.md` section 5.9 still calls the server log moderation's; code-review nice-to-haves N1, N4, N6-N9 in `findings.md`; known update-path limits in `template-updates.md`.

Related but separate: floods on large servers. [#552](https://github.com/qaml-ai/camel-bots/pull/552) didn't stop them (7,653 dropped events on two bots in two days). The next step was reading the log line from [#574](https://github.com/qaml-ai/camel-bots/pull/574).

| Platform requests | Which ([list](work/platform-asks.md), [code check](work/platform-asks-check.md)) |
|---|---|
| Done | 1, 2, 3, 4, 9, 11, 14, 15, 16, 20, 21, 28 |
| Not started, medium | 5, 6, 12, 17, 26, 27 |
| Not started, tied to parked modules | 7, 8 (roblox), 10, 13 (streams) |
| Core and test helpers | 22, 23 next; 18, 19, 24, 25 when a second module needs them |

## Where everything is

**This branch, `templates-parked/notes`:** current main plus this document and the working notes, which were never on main:

- `STATUS.md`: how the build loop ran. Its table is older than this document.
- `work/findings.md` and `work/critic/`: findings and repro tests.
- `work/*-brief.md`: the builder, critic and research briefs.
- `work/template-fix-delivery-proposal.md`: the options behind decision 8.
- `work/throughput-for-templates.md`: what the throughput work means for modules.

**Parked modules:** each branch is unmerged and last touched 2026-10-29, before core v3 and #583, so expect work to bring them up to date.

| Module | Branch | State |
|---|---|---|
| economy | [`templates-parked/economy`](https://github.com/qaml-ai/camel-bots/tree/templates-parked/economy) | 103 KB, built, not reviewed |
| roblox | [`templates-parked/roblox`](https://github.com/qaml-ai/camel-bots/tree/templates-parked/roblox) | 135 KB, built, review stopped partway |
| applications | [`templates-parked/applications`](https://github.com/qaml-ai/camel-bots/tree/templates-parked/applications) | 145 KB, over the ceiling; trim to about 125 KB, then review |
| verification | [`templates-parked/verification`](https://github.com/qaml-ai/camel-bots/tree/templates-parked/verification) | Work in progress, may not build |
| streams | [`templates-parked/streams`](https://github.com/qaml-ai/camel-bots/tree/templates-parked/streams) | Work in progress, may not build |

These branches run no CI or deploy unless someone opens a PR from them.

**On main:**

- `templates/README.md`: how modules work and how to add one
- `templates/lib/`, `templates/catalog/`: modules and catalog
- `templates/changelog.json`, `templates/released.json`: fixes and hashes
- `src/templates/`: copying and updates
- `docs/operations/template-updates.md`: operating the update path
- `tests/template-harness.ts`: the test harness

**What shipped:**
[#570](https://github.com/qaml-ai/camel-bots/pull/570) foundation and first templates,
[#572](https://github.com/qaml-ai/camel-bots/pull/572) Sprite pool,
[#573](https://github.com/qaml-ai/camel-bots/pull/573) eval for every template,
[#574](https://github.com/qaml-ai/camel-bots/pull/574) backlog logging,
[#575](https://github.com/qaml-ai/camel-bots/pull/575) and [#576](https://github.com/qaml-ai/camel-bots/pull/576) `/settings` permissions,
[#579](https://github.com/qaml-ai/camel-bots/pull/579) version records and changelog,
[#581](https://github.com/qaml-ai/camel-bots/pull/581) update path,
[#582](https://github.com/qaml-ai/camel-bots/pull/582) leveling, announce and events,
[#583](https://github.com/qaml-ai/camel-bots/pull/583) top platform requests.

## Working on this

- **Changing a template file** needs a changelog entry and `npm run templates:released -- --current`, or `tests/templates-released.test.ts` fails. Mark `safety` only for crisis, safety and permission fixes.
- **Cost of the process:** a builder took 600-800k tokens and 50-100 minutes, a critic 250-450k and 18-27 minutes. Twelve at once used up the founder's limit in a day, so run about four to six, and finish critic loops before starting new builds.
- **What kept quality while saving usage:** strong models for first critic rounds and final reviews, smaller ones for fix rounds. Codex CLI wrote most of the later code, under review. Agents should report briefly and point to files.
- **Full-suite runs under load** often show failures that pass alone. Rerun those files alone before believing them.
