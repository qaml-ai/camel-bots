# Agents in flight (2026-10-29)
Templates branch tip when builders started: 481cc11d (merge of main 75b9613b + flat command names).

| Role | Template | Agent id |
|---|---|---|
| researcher | roblox (spec -> scratchpad/specs/roblox.md) | adcba076cf1cb3b58 |
| researcher | streams (spec -> scratchpad/specs/streams.md) | aea711c6c0218943f |
| builder | moderation | ae7ddddc2d917711d |
| builder | tickets | a3fb922212ee316df |
| builder | welcome | a76e09a9d16b4d312 |
| builder | games (trivia, counting, dice + combo) | a04c72e7464297089 |
| builder | economy | aa2d01b5aa009c387 |
| builder | helpdesk | a13ce09170ecfc61e |
| builder | character | aa745ef6f24026dc7 |
| builder | voice | a9fec3989ae1c0976 |
| builder | events (+ core when.ts) | a3709b6ff416f4eae |
| builder | giveaways (switch to core when.ts after merge) | a2c125bb371661b22 |

Waiting: applications (next free slot), verification (after roblox spec), store/collecting/rp-community (wave 2), leveling critic.
Critic loop per module: impl-critic-brief.md -> forward findings to the builder (SendMessage) -> fresh critic; max 3 rounds.
| spec critic | streams (docs/templates/streams.md, in the repo, uncommitted) | a863e29edff11540c |

Core fix af0ce75f (compose: new flags, twitch/presence/recording fan-out, webhooks by <id>-name) sent to all 10 builders to merge.
Founder questions pending from streams: (1) persona messages ping mentionable roles? (platform) (2) is Twitch on in production? Lead's calls: members' channels off; Kick/YT live later; TWITCH constant; WebSub GET = platform gap.
| spec critic | roblox (docs/templates/roblox.md, in the repo, uncommitted) | a063970b46680a45a |

main moved again: e5cf5469 ctx.roblox.erlc (reads, erlcCommands opt-in, erlc log events) + 3 small commits. Merge main into the templates branch before the roblox / verification / rp-community builders start; rp-community's erlc spec moves to ctx.roblox.erlc (decision 12: read-only by default).
Settled 2026-10-29: merged features are on in production (Twitch, Roblox sign-in, ER:LC feed). Founder questions pending: (3) persona messages ping mentionable roles (platform) (4) nickname-only opt-in (platform) (5) ctx.roblox.owns (platform).
Lead's calls on roblox: nicknames off by default; ranking from apps/roster off; 30-day age; GAME_EVENTS in v1 off, first cut.

## 2026-10-29 later
- Specs committed: roblox (44a08f14), streams (196727ec). Main merged again (cd308bfd): erlc, feeds, scheduled events, pins/emojis/stickers, games.status.
- Budgets (b7148b0b, 297f6e31, 2a8ee0c1): tiers 90/60/45 KB, core 96 KB, moderation flagship 160 KB, trivia bank +90 KB data. All-in-one needs script limit 1 MB (src/runtime/build.ts BUNDLE_LIMITS.scriptBytes) — do at integration.
- events splits into announce (69, tier 2) + events (70, tier 2). Moderation may lift server log into lib/logs (tier 3).
| builder | roblox | aecaf3db39d30d6cc |
| spec editor | verification.md (22 edits), seams.md (roblox + streams rows), rp-community.md (ctx.roblox.erlc, roster Roblox names), streams.md (YouTube via ctx.feeds) | a0153b321a663e070 |
- DON'T edit seams.md / verification / rp-community / streams specs while the spec editor runs.
- DONE 7ccc00d8: compose routes feed + erlc. Size rule d758d026: aim for tier, up to 1.5x with only must-haves. Next: verification builder, streams builder, applications builder (next slots).
- character BUILT (round 0): branch worktree-agent-aa745ef6f24026dc7, 77.6 KB/90, 13 tests. Critic round 1: aea7a3eec660b0f6c. Platform asks from it: AgentConfig limits.contextTokens; error.code on send errors; harness: record agent.reset, message() with attachments/DMs, tool() in a turn.
- giveaways BUILT (round 0): branch worktree-agent-a2c125bb371661b22, 66.8 KB (45 target, 67.5 ceiling), 15 tests + 1 skipped (when.ts). Needs a fix pass for core.command (bb86d898) + staff-log role mentions; then critic round 1 (queue it next free slot). Switch its when.ts to core's parser after events lands.
- core bb86d898: core.command(name) + README ping rule; broadcast to all builders.
| builder | applications | a70ece05eaed9dc95 |
- Queue for next free slots: giveaways critic r1; verification builder + streams builder (after spec editor a0153b321a663e070); leveling critic; wave 2 (store, collecting, rp-community).
- voice BUILT (round 0): branch worktree-agent-a9fec3989ae1c0976, 50.8 KB/60, 15 tests. Uses a BOT_NAME constant to prefix commands (core.command has no prefix) — settle in its fix round. Critic r1: queue next free slot.
| critic r1 | giveaways | a5aa828defa78eadc |
- moderation ceiling 190 KB (effa7023): keep import, Strikes, timed bans, learned examples; cut saving mode then appeals only if needed; log -> lib/logs.
- Spec editor DONE; specs committed 26fb0c7b (verification, rp-community erlc on ctx.roblox.erlc + Roblox roster, streams on ctx.feeds, seams). Lead's calls: one ER:LC server per bot (first to connect) OK for v1; erlc posts logs in v1 (cheap via events) OK.
| builder | verification | aff6caac73cfbb016 |
- Queue: voice critic r1; streams builder; leveling critic; wave 2 (store, collecting, rp-community); giveaways fix pass after its critic.
- events+announce+when.ts BUILT and MERGED into templates branch (3e0b014d): announce 83 KB, events 54 KB, core w/ when 95 KB, 41 tests. Critic r1 for announce+events: queue. Giveaways: switch to core parseWhen in its fix round.
- character critic r1 DONE: 2 blockers (note dup id; crisis bypass) + 12 should-fix -> forwarded to builder aa745ef6f24026dc7 (resumed). Then critic r2.
- helpdesk BUILT: worktree-agent-a13ce09170ecfc61e, 105.6 KB (now tier 1 target 90, ceiling 135 -> OK), 21 tests. Critic r1: queue.
- SIZE RULE FINAL (68866095): ceiling 135 KB any module (moderation 190), measured with all core helpers kept both sides; tier = target for critics; core whole <= 100 KB; all-in-one leaves 64 KB of 1 MB.
- Queue (next free slots, in order): voice critic r1, helpdesk critic r1, announce/events critic r1, streams builder, leveling critic, wave 2.
- moderation: 204.6 KB, ceiling 210 (appeals kept). lib/logs split out (13.8 KB): welcome reads core.module("logs")?.joinLog; moderation api activeStrikes; moderation:deleted/edited; logs:use-channel. Seams rows to add at integration (moderation builder reports them).
| critic r1 | voice | a9c94caad7c92160e |
| critic r1 | helpdesk | a9262f95054194d88 |
- Queue: announce/events critic r1, streams builder, leveling critic, wave 2 (store, collecting, rp-community).
- economy BUILT: worktree-agent-aa2d01b5aa009c387, 102.5 KB (target 60, ceiling 135), 20 tests / 43 scenarios. Critic r1: queue. Platform asks: kv without create-table per event; bot's own top role; prefilled forms / clearable role pickers; escapeMarkdown '-'.
| critic r1 | announce + events + when.ts (on templates branch) | (see next line) |
- Queue: economy critic r1, streams builder, leveling critic, wave 2.
- critic r1 announce+events: a5ba4b52a88156a94
- welcome BUILT: worktree-agent-a76e09a9d16b4d312, 101.9 KB (target 90), 18 tests / 59 scenarios; joinLog via logs; added Apis.logs.joinLog in events.ts (conflict-watch vs moderation's events.ts at integration). Critic r1: queue.
| builder | streams | ac07f7457daef669e |
- All-in-one estimate with real sizes: ~850 KB of 960 allowed.
- Queue: economy critic r1, welcome critic r1, leveling critic, wave 2 (store, collecting, rp-community).
- moderation BUILT: worktree-agent-ae7ddddc2d917711d, 203 KB (ceiling 210), 33 tests; logs module 13.7 KB, 6 tests, catalog order 12. Lockdown not built (LOCKDOWN off). Seams rows to add at integration: moderation:deleted, moderation:edited, logs:use-channel, activeStrikes, logs.joinLog, logs.channel, catalog row 12 logs. Harness asks: memberPermissions per user, fetchMember timedOutUntil, getChannel own channels.
- critic r1 moderation+logs: (next line id)
- critic r1 moderation+logs: a373a9a6a1160e4b5
- tickets BUILT: worktree-agent-a3fb922212ee316df, 118 KB (target 90), 18 tests / 71 scenarios. Commit a9404b44 doesn't build alone. INTEGRATION NOTE: tests/templates-welcome.test.ts ~line 230 clicks tickets:open:support without form -> needs modal "tickets-support" + fields. Critic r1: (next id)
- Wave 2 plan: merge tickets + economy (+ applications when built) into templates branch before starting store/collecting/rp-community builders.
- critic r1 tickets: a0b40c0e2baca7fe0
- character r1 FIXED (5c8b3498): 19 tests, 80.8 KB. critic r2: (next id)
- critic r2 character: a15edb01a7e0c176b
- giveaways critic r1 DONE: 3 blockers (staff-log pings, isBusy => ineligible winner, dates/parser switch) -> builder a2c125bb371661b22 resumed. Core ccd30cca exports isBusy + classifyRefusal. Briefs updated with the isBusy / ping / core.command checks.
- voice critic r1 DONE: 3 blockers (late speech rejoins; quiet clock on move; rename recipe) + drop BOT_NAME -> builder a9fec3989ae1c0976 resumed. INTEGRATION TODO: docs/guides.md "Voice bots" line (builder gives text).
- trivia: told ceiling 135 KB code + 90 KB bank; no cuts.
- helpdesk critic r1 DONE: 5 blockers (reused question ids -> wrong member; short rules dropped; import doubles notes; addressed cooldown; quiet channels lose questions) -> builder a13ce09170ecfc61e resumed. PING_ROLE default off for helpdesk.
- HARNESS TODO (lead): a fetch stub (rig.serve(url, response)) — helpdesk file import, streams, others.
- core/platform 6f15f55d: edit ignores ephemeral; formatNumber by hand (8 ms saved per event).
- announce/events critic r1 DONE: 3 blockers (alert reused; CODE_POSTS anchor/zone; presses unchecked w/ HOSTS=[]) + when.ts phrase fixes -> builder a3709b6ff416f4eae resumed (may touch when.ts/time.ts/panel.ts zone list). Re-merge into templates branch after.
- giveaways r1 FIXED (5b7c4559, 23 tests, 68 KB). critic r2: af18a1bf620057fbc
- voice r1 FIXED (df247ce8, 22 tests, 53.3 KB). critic r2: ae446314bc0c3a831. Guides line for integration: "A voice bot starts from the `voice` template (`use_template`): a character that joins calls by itself, answers when named, and has notes, games and call notes. Change its character in `lib/voice/persona.ts` and read `lib/voice/README.md` first."
- games BUILT (worktree-agent-a04c72e7464297089): trivia 116 KB + 85 KB bank, counting 19.6, dice 8.5; 19 tests. critic r1: af0786488e02ae057
- Queue: economy critic r1, welcome critic r1, wave 2 (merge tickets+economy first), leveling critic.
- tickets critic r1 DONE: 4 blockers (handoff side; mentions pull into private threads; unlimited staff pings; transcript DM leaks notes) -> builder a3fb922212ee316df resumed. DECISIONS: ROLE_PINGS default false in every module; drop prototype-compat migrations (prototypes never on main) — tell moderation & welcome in their fix rounds.
- character critic r2 DONE: 3 blockers (crisis when decide budget-out -> CRISIS_WORDS fallback; batch overflow drops crises; turn limit rests bot) -> builder aa745ef6f24026dc7 resumed. Decision 14 (decide own allowance) NOT built on platform: proposed session card task_ca2101aa.
- moderation critic r1 DONE: 8 blockers (day-one false positives: scam phrases + word list; birthday raid; clean-skip trusts clears; merged-card undo; step ban ignores undo; refused ban after DM; minors public note; logs embed size) -> builder ae7ddddc2d917711d resumed. LOCKDOWN removed; ROLE_PINGS false; no compat migrations; saving mode stays cut.
- roblox BUILT: worktree-agent-aecaf3db39d30d6cc, 134.6 KB (ceiling now 160), 11 tests / scenarios 1-48,54; GAME_EVENTS cut. events.ts: roblox events/answers/Apis + roster Apis (rankRoles Array<{role,dept}>) — roster builder must match. core.has added. Critic r1: (next id)
- critic r1 roblox: a80dbc4bacff4051c
- applications BUILT: worktree-agent-a70ece05eaed9dc95, 145 KB (> 135 ceiling) -> told to cut spec list in order to ~125, drop inPlace, ROLE_PINGS false. 43 tests. Then critic r1.
