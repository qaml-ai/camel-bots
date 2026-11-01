# Open critic findings, by module

These are the fix lists critics produced and the lead's calls on them, saved on 2026-10-29. A fixer works from its
module's section, with a test for each blocker and should-fix. The critics' repro tests are in `critic/<id>/`.

Before fixing, merge `claude/discord-bot-templates-14bf59` into your branch. The templates branch has:
- `isBusy` and `classifyRefusal` from core's index;
- `core.command(name)` and `core.has(id)`;
- a `formatNumber` that doesn't use toLocaleString;
- edits that ignore `ephemeral`;
- the 135 KB size ceiling;
- the 1 MB script limit.

Rules for every module:
- `mentionRoles` sits behind `ROLE_PINGS = false` in config.ts, and with it off, Ping a role is hidden. Only the ping
  meant to ping mentions a role; elsewhere, name the role in words or put it in an embed.
- Copy names commands with `"/" + core.command(name)`.
- A caught error that `isBusy` flags is retried, never treated as "no" or "unchecked".
- No prototype-compatibility migrations: one `create table` per table.

## moderation + logs: round 1, fixes not started
Branch `worktree-agent-ae7ddddc2d917711d`. Repros: `critic/moderation/`. A public mistake on day one is the worst
outcome for this template.

**Blockers**
1. **Built-in checks punish ordinary chat.**
   - A scam phrase with no lookalike domain gets an Unsure card or a delete only. It never gets a timeout, a sweep,
     or "your account may be hacked", and Allowed sites are never touched. Test with Steam/Epic, Nitro/PS5, an ETH
     airdrop link on twitter.com, and someone reporting a scam link.
   - Drop "chink", "tranny" and "spic" from the word list (config.ts:134).
2. **Raid false positive** (raid.ts:43, 65-93). Five established members' "<@Ada> happy birthday!" started raid mode.
   - A same-text sign counts only when new or first-time accounts are part of it.
   - Only young or first-here senders are punished.
   - Use `letBe`, not `isStaff`, so staff messages are never deleted (line 81).
3. **The clean-text skip** (automod.ts:114, ai.ts:83). Mark `done` only when the first pass stayed below `ask` on every
   rule, never for a failed second-look item.
4. **Undo on a merged card** (cases.ts:245-258).
   - A later case's note redraws the card's main case and keeps handled rows.
   - Undo undoes every case on the card.
   - A handled card never gets live buttons back.
5. **A strike-step ban ignores Undo** (respond.ts:259-268).
   - Check the case's status before banning, and DM once.
   - Step bans get kind `ban`, so `nobans` applies and Accept unbans (appeals.ts:41, :112).
6. **A kick or ban refused after the DM** (commands.ts:81-125). Check `mayActOn` and the bot's role before the DM, or
   void the case and DM a correction. History never records a ban that didn't happen.
7. **No channel note for `minors`** (respond.ts:153).
8. **logs/entries.ts:91-98.**
   - Pack embeds under 6,000 characters a message.
   - Delete buffer rows only after a post succeeds.
   - A size refusal doesn't count toward stopping the log.

**Should fix**
- **Raid mode:**
  - established members' strikes still get cards;
  - the raid card's counts and raiders update, so "Ban the N spam accounts" appears;
  - its Ban checks Ban Members and queues once;
  - say when timeouts wait on camel's rate, and point to Safety limits.
- **Staff setup:**
  - when setup's roles can't see #mod-alerts and the bot lacks `roles`, tell the owner how to fix it;
  - admins and moderators with Discord permissions may press buttons (`memberPermissions` in buttons.ts:90 and
    index.ts:84).
- **The batch** (automod.ts:213-220):
  - keep refusals per channel;
  - cap hits per event under 200 Discord calls;
  - put unhandled rows back to `wait`;
  - never leave a deleted message without a case.
- **Deletes:** `markRemoved` runs only after a delete succeeds (act.ts:82), and "Delete only" and `deleteHeld` handle
  refusals (buttons.ts:141, 156).
- **AI budget:** every server gets the pause card or problem.
- **Rules:**
  - rewording a built-in rule keeps its base criteria (server.ts:72-75);
  - "What happens" for minors and self-harm works, or isn't shown;
  - `MAX_AI_RULES` counts only rules that are on.
- **Remove `LOCKDOWN`,** its stubs and settings, and config.ts:21's promise of `/mod lockdown`. Keep the raid card's
  "lock by hand" help.
- **Copy:**
  - "the strike is gone" only when there was one;
  - fix the broken why lines ("No blocked words caught it (retard)", "No flooding caught it (7)");
  - no "Next time it's a strike" during GENTLE C's 3 days;
  - logs never title a ban "Roles changed";
  - the module description doesn't promise a server log;
  - a raw "@here" in a question isn't "too many people".
- **Smaller items:**
  - the card's strike count uses Strikes last (respond.ts:218);
  - an appeal turned into a ticket answers its form (appeals.ts:43);
  - Undo on a scam puts back the swept messages.
- **Drop** the dead `moderation_logbuf` table.

**Nice to have**
- Strip zero-width characters, and fold Cyrillic lookalikes and spaced letters, before the word check. Catch
  punycode scam domains.
- The README says that with the note off, a warning or delete-only tells the member nothing, and that a new default
  AI rule takes one of the 12 slots.
- Purge leaves a case and a log entry.
- One DM builder, not three.

**Decision:** saving mode stays cut. The README says a server past about 140,000 messages a day pauses its AI until
midnight UTC.

## tickets: round 1, fixes not started
Branch `worktree-agent-a3fb922212ee316df`. Repros: `critic/tickets/`.

**Blockers**
1. **The ticket's side after a hand-off** (ai.ts:65-71, 133-138). `handOff` and `needPerson` save `last_side:
   "member"`, `last_at: now` and `reminders: 0`, then call `setCheck`.
2. **Mentions pull people into private threads.** Write one ping helper for the 7 copies.
   - It mentions only verified, current staff, and in a ticket only people already in it.
   - `t.pinged` keeps the filtered list.
   - `noPings` covers the close reason, the outcome and the AI summary (cards.ts:205, 144-146).
3. **Unlimited staff pings** (ai.ts:133, close.ts:87). Ping only on the change (`ai_state`; a conditional write on
   `close_asked_at`), and remove the buttons once pressed.
4. **The transcript DM** (transcript.ts:119) uses `transcriptText(t, made.read, { notes: false })`, with no second read.

**Should fix**
- **Stats** (queue.ts:48, store.ts:152): select only the numeric columns and `helpers`. Test with 5,000 closed tickets.
- **The second AI answer** (ai.ts:80-86, timers.ts:61) gets the earlier answer and every message since.
- **Form files** (open.ts:77-85, 144):
  - store the row first;
  - cap the total at 24 MiB and limit the file types;
  - if the send fails, send again without the files.
- **open.ts:44:** use `isBusy` and `classifyRefusal`, not `/limit/`.
- **The cooldown** starts only after a successful open (open.ts:105).
- **The full report text** goes on the welcome card.
- **The setup card's AI line:** it says the AI also reads closed tickets, staff notes included, and is hidden when
  the AI is off.
- **Smaller items:**
  - overflow categories don't stick for good (open.ts:53);
  - the daily sweep doesn't always check the same 25 (store.ts:253);
  - first-answer time can't go negative after a reopen;
  - a ticket closed because its thread was deleted can't be reopened.

**Decisions**
- Ping a role, `rolesNeeded` and `OWNER_FALLBACK` stay.
- The README says which tests a §9 change updates.

**Nice to have**
- Retention wipes all of `extra` but `rows`.
- The welcome card drops "Checking our FAQ" once answered.
- Remove `TEXT.claimed`, and compute the burst check once.

## character: round 2, fixes partly done (WIP commit b6535be1)
Branch `worktree-agent-aa745ef6f24026dc7`. Repros: `critic/character-r2/`.

**Blockers**
1. **No helpline when the AI budget is out.** `ctx.decide` shares the AI budget today, because decision 14 isn't built.
   - Add a multilingual `CRISIS_WORDS` fallback in config.ts. It covers indirect phrasings ("don't want to be here
     anymore", "better off without me", "goodbye forever") and Spanish, Portuguese, French and German.
   - Use it in `crisisCheck`, in `decideFlags`'s catch, in `judge`'s rest return and catch, and in `sendWaiting`'s drop.
   - While resting, use it in place of decide. A match never gets 💤.
   - Test with decide throwing BUDGET.
   - Fix the README and comments that say decide has its own allowance.
2. **The batch overflow** past the newest 20 gets a crisis-only check (`items` takes up to 100), and crisis rows stay in
   the turn.
3. **Rest only for the day's budget.** A turn's own 10-cent limit is code `budget` too, so match the day-budget wording.
   List the missing code as a platform gap.

**Should fix**
- Give the server's count back when a person's limit stops the message (listen.ts:118).
- Hush in a chat channel stops only join-ins and starters (listen.ts:43, spec §10).
- The rest copy is "for today", with the next midnight UTC; the hourly retry is silent, and a failed retry gets 💤.
- Cap the turn's text under 16,000 characters.
- `takePicture` gives the picture back on a failed send and doesn't count twice on a requeue.
- `forgetNotes` matches in JS and deletes by id.
- Add indirect examples to the crisis question.

**Nice to have**
- Server note changes re-send the DM About line.
- `notesAbout` respects Memory off.
- Sweep bus-saved notes.
- Trim the instructions toward 3,700 characters.

## helpdesk: round 1, fixes partly done (WIP commit caf49e97)
Branch `worktree-agent-a13ce09170ecfc61e`. Repros: `critic/helpdesk/`, which includes a harness copy with a fetch stub.

**Blockers**
1. **Question ids** come from a `next_question` counter, and cardClick checks `row.card_id === event.message.id`.
2. **Short numbered rules** get `size: line.length` (importer.ts:46/51).
3. **Export, edit, import** updates notes with matching titles in place (importer.ts:184).
4. **No cooldown when addressed** (ask.ts:148/229).
5. **Quiet help channels:** clear `answer_id` (agent.ts:164), and skip mode `''` in `questionsDeleted`.

**Should fix**
- `refuses` means "only says it doesn't know, gives nothing from the notes".
- `parseUsed` matches only "Notes: none" or numbers, and shows at most 3 titles.
- `PING_ROLE` (`ROLE_PINGS`) defaults off, and `<@&id>` isn't stripped.
- With the AI paused, record only messages with a "?".
- Past perPerson in a help channel, not addressed: stay silent, and don't STOP.
- The danger check says "real people at risk, not games, jokes or server problems", with the line at 0.75.
- Ask the staff on the "Sorry…" follow-up edits `row.answer_id`.
- The tickets path marks a question handed only once its ticket opens.
- ROLE_CHECKS are spent per author.
- `Q:` lines are headings.
- cleanAnswer keeps a link only on an exact match.

**Nice to have**
- `nextRepeat` in place of `armWeekly`.
- `ask_staff` reuses `passToStaff`.
- Queries down to about 13.
- Singular "time" for 1.
- Strip the bot's name from stored questions.
- Better copy for "Made 0 notes".

## announce + events (+ when.ts): round 1, fixes partly done (WIP commit 2ada716f; when.ts phrases done in 3e257df1)
Branch `worktree-agent-a3709b6ff416f4eae`. These modules are already merged into the templates branch, so merge
again after fixing. Repros: `critic/announce/`. The fixer may change core's when.ts, time.ts and panel.ts's zone
list, and nothing else in core.

**Blockers**
1. **Alerts:** clear `alert_id` and `alert_channel_id` in `recordSent` and `resumePost` (deliver.ts:37-43, 118-123).
2. **CODE_POSTS** (sweep.ts:38-40): compare the rule without its anchor, compare the zone with `core.timezone`, and
   keep the stored anchor.
3. **Presses:** check host, author or `core.isStaff` on every press (rsvp.ts:98, posts.ts:85). Test the README's
   "let members host" recipe.

**Should fix**
- The repair skips rows with `retry_at`.
- Change clears the retry. Better: one timer per post with `{at, attempt}`, and one repair.
- Moving a weekly event "only this one" keeps the series' slot.
- "Every week" with a new day moves the rule.
- Ping everyone going sends the mentions apart, 80 a message, with a cooldown.
- **when.ts:**
  - "every 2 days 9am" across DST;
  - the 31st and 45th;
  - "starting feb 15";
  - "mon and thu";
  - "jan 5" in November means next year;
  - "everyday", "every hour", "every other week", "biweekly".

  Check which of these 3e257df1 already covers.
- `ROLE_PINGS` defaults false, and the composer says role mentions ping.
- Staff can stop any reminder, and turning reminders off stops repeats.
- `events:going` fires once per person per event.
- **Smaller items:**
  - check picture URLs;
  - clean up by `last_at`;
  - no reused post ids;
  - remove Post now once posted.

## applications: size pass, not started
Branch `worktree-agent-a70ece05eaed9dc95`. 145 KB, over the 135 KB ceiling.
1. Drop `inPlace()`, because edits ignore `ephemeral` now.
2. Use core's `isBusy`, `formatNumber` and `core.has`.
3. Cut from the spec's list, in order, until it's under 135 KB (aim near 125): votes, interview, the non-answer check,
   records counts, the welcome post.
4. Keep the copy, the form builder and the records.
5. Set `ROLE_PINGS = false`, with the README recipe.

Then it gets critic round 1.

## giveaways and voice: round 1 fixed, round 2 not done
- **giveaways** (5b7c4559): round 1 fixed the busy read at the draw, core's time parser, role names in logs, command
  names, a skip cap, the reroll restoring the winner, the Manage Server recipe, the skip-reason line, CSV formulas,
  and the per-role entries recipe.
- **voice** (df247ce8): round 1 fixed late speech starting nothing, the clock after a move, the rename recipe,
  `BOT_NAME`, the teen rules, the quiet timer, `VOICE_MODEL`, the 40 cap, leaving before replying, and command text
  under 600.

Round 2 checks each fix against round 1's repro tests (`critic/giveaways/`, `critic/voice/`), then makes a fresh pass.

## giveaways: round 2 (Sonnet check, 2026-10-29): ship after S1-S4
Branch `worktree-agent-a2c125bb371661b22`. All ten round-1 fixes verified. Repros and outputs: `critic/giveaways-r2/`
(`busy2`, `probes`, `probes2`, `probes3`, `off`, `size`, `big`, `dates2`). 23/23 tests, checkBot clean, 68 KB.

**Should fix**
- **S1. `ROLE_PINGS` ships `true`** (config.ts:17). Set it `false`, the rule for every module. With it off, start.ts:78
  shows the spec's line: "This bot can't ping roles. To tell a role about it, mention the role yourself in
  <#channel>." Flip tests 4, 15, 16, 18 and 23 and the README rows. (Lead's call: follow the rule, no exception.)
- **S2. A busy edit of the ended post is never retried** (finish.ts:47-55, `editPost` at :184). The post keeps Join and
  "Ends…" for good, and Results never appears. `editPost` returns `"busy"` on `isBusy`, and the post step does
  `return later(core, g, BUSY_RETRY_MS)`. enter.ts:78-83 treats `"busy"` like `"failed"`.
- **S3. The host's claim notice is dropped on a busy send** (claim.ts:32). The `core.post` result is ignored. Queue it as
  a job and rethrow `isBusy`, as `dmJob` does.
- **S4. The 50-skip cap counts every skip, not skips in a row** (finish.ts:122, config.ts:43). 1,000 entrants, 4% eligible,
  3 winners: four trials ended with 1, 0, 2 and 1 winners, and the post said "Nobody who entered could win". Count skips
  in a row with a cap near 200. When the cap ends a draw, say so in the staff log, never "nobody could win", and let
  `/reroll` redraw a giveaway with no winner.
- **N3, promoted (lead): the Cancel buttons have no staff check** (finish.ts:279-290). Add `core.isStaff`, per the brief.

**Nice to have**
- N1. rules.ts:27 `needsMember =(g` (missing space); r1's per-role recipe repro fails only on it.
- N2. `toLocaleString` at views.ts:14 (every post build), start.ts:36 and :40, config.ts:226: use core's `formatNumber`
  (merge the templates branch first).
- N4. A busy start shows the raw "slow down: camel allows 200…" text (start.ts:71). Say it in plain words.
- N5. A blank prize posts "## 🎁 " (start.ts:35). Refuse it.
- N6. A staff-replaced winner pressing Claim hears "time ran out" (claim.ts:23).
- N7. An endless busy loop shows nothing in /settings.
- N8. The daily sweep keeps the newest old giveaway's row but deletes its winners.
- N9. A restored winner keeps `out_round`: harmless, comment it.
- N10. Redraw announcements name the replaced winners twice.

## character: round 3 (Opus, 2026-10-29): ship after B1, B2 and should-fix 1-2
Branch `worktree-agent-af6462742adf8bb4b` (HEAD 12c2812b). Every round-2 item verified fixed. Repros:
`critic/character-r3/busy-helpline.test.ts` (A, B, C) and `crisis-words.test.ts` (31 misses, 8 false matches; no v8-exec).
Should-fix 3 (core's `isBusy` missed camelRun's 429) is done on the templates branch in 81f27b27: merge it first.

**Blockers**
1. **A busy helpline post is lost, its hour spent, and "crisis line sent" logged** (that log is the SB 243 count).
   - `converse.ts:49` `postIn` drops `core.post`'s `{ok:false, problem:"busy"}`. `converse.ts:412-418` `crisisLine` starts
     the cooldown before posting, never checks, always logs. `listen.ts:77`, `:122`: a busy `ctx.reply` throws, core undoes
     the writes, and message events never re-run. `say.ts:24`: the `tell` does nothing, so a say, starter or welcome turn
     that picks up waiting people sends the helpline nowhere (`converse.ts:230`, `:235`).
   - Fix: `tell` and `postIn` return whether the line went; the reply teller catches `isBusy` and returns false. Start the
     hour and log only after a successful send (a `crisis_at` column in the unshipped `character_people` create, or check
     first and write after). A busy channel post sets a core timer (`kind:"crisis"`, key: channel, 30 s, `sooner`,
     `data:{people, since}`) that posts with `postIn` and throws busy while still busy; it gives up after about 10 minutes
     (core retries a BUSY timer without counting tries). Add a `helpline` teller to `Place` (default `tell`); say() sets it
     to the channel's `postIn`. Test A, B, and a say() turn that picks up a waiting crisis and fails on the budget.
2. **`CRISIS_WORDS` misses everyday forms in four of five languages, and matches ordinary chat.**
   - Causes: `crisis.ts:8` folds 3+ repeats to one letter ("killll" → "kil"); `crisis.ts:12` is whole-word only, so plurals
     and German compounds miss. "off myself" (`config.ts:88`) matches "paid it off myself"; "nicht mehr da sein", "nicht
     mehr hier sein", "mir wehtun", "alles beenden" (`config.ts:118-120`) match everyday German.
   - Fix (the critic prototyped it: 0 misses, 0 false matches, the module's test still passes):
     - `crisis.ts:8`: `\1{2,}` → `\1+`. An entry ending in `*` is a stem (no closing lookahead): replace the suicide,
       suicidal, suicidio, suicida, suicidar, suicidaire, suizid, suizidal and selbstmord entries with `suicid*`, `suizid*`,
       `selbstmord*`.
     - Add, English: "do not want to live", "do not want to be alive", "do not want to be here anymore", "do not wanna
       live", "want to just die", "wanna just die", "want 2 die", "want to kms", "wanna kms", "going to kms", "gonna kms",
       "imma kms", "deserve to die", "should just die", "should kill myself", "nobody cares if i die", "no one cares if i
       die", "nobody would notice if i was gone", "no one would notice if i was gone", "sleep and never wake up", "jump off
       a bridge", "want to disappear forever", "wish i could disappear".
     - Spanish: "ganas de morir", "ganas de morirme", "ganas de matarme", "quiero desaparecer", "pienso en matarme",
       "pensando en matarme", "no quiero existir", "dejar de existir", "me quiero cortar", "quiero cortarme".
     - Portuguese: "vontade de morrer", "quero sumir", "queria sumir", "penso em me matar", "quero desaparecer", "nao quero
       existir", "vou me cortar".
     - French: "envie de mourir", "envie de me tuer", "envie de crever", "veux crever", "jveux mourir", "jvais me tuer",
       "jveux me tuer", "je pense a me tuer", "jveux en finir".
     - German: "bring mich um", "lieber tot", "keinen bock mehr zu leben", "will einfach nur sterben", "will nur noch
       sterben".
     - Narrow: "off myself" becomes the want-to, wanna, going-to and gonna forms; prefix "will" to "nicht mehr da sein",
       "nicht mehr hier sein" and "alles beenden"; "mir wehtun" becomes "will mir wehtun" and "mir selbst wehtun".
     - `CRISIS_NOT` gains "suicide run", "suicide bomb", "suicide doors". Keep bare "kms" out.
     - Put both repro lists (misses and false matches) in the module's test.

**Should fix**
1. **Silence on a repeat crisis while resting** (`listen.ts:77`, `:122-123`; repro C). While no answer can come, a person
   whose crisis line went in the last hour gets the helpline again at most every 10 minutes, never the rest line or 💤.
2. **`sendWaiting`'s resting drop** (`converse.ts:387-388`) posts "I've used up my energy" right after the helpline, and
   when only bot lines waited. Post it only when a person waited and nobody was in crisis.
3. Done in core (81f27b27).
4. **Busy counted as "no"** in `crisisCheck` at a limit (`converse.ts:332`) and in the overflow (`:342`). On busy, leave the
   flags unset and let the message through.
5. **Context is all or nothing** (`converse.ts:151-153`). Six or more speakers with full notes plus a big overflow drop
   everything, and `told` reverts. Add lines while they fit, and mark only those as told.
6. **A message queued behind a running turn has no timer** (`converse.ts:83-86`). In channels, set `drain` at `STALE_MS` +
   15 s so a lost or crashed agent event doesn't strand it.
7. **The README's "Speak only Spanish" row** leaves `SAY` lines, the helpline included, in English. Say to translate
   `copy.ts`, keeping both helpline numbers.

**Nice to have**
- A preview's budget wording doesn't match `DAY_BUDGET` (`converse.ts:203`): owners see "can't think straight".
- The overflow is re-asked on every 15-second retry (`:110` runs before `:114`).
- Lead's call: when the helpline is the whole answer, post it as normal text, not `-#` small grey. Skip `dmBusy` and
  `lostTrack` right after a helpline.
- The panel doesn't show that it's resting.
- A Memory toggle bumps every DM row (`index.ts:83`).
- `saveNote` still uses SQLite `lower()` and bumps `notes_rev` when nothing was saved (`memory.ts:59-61`).
- Platform gaps for the README: a timer can't post into a DM; a voice message's words never reach the crisis check.

## tickets: round 2 (Opus, 2026-10-29): no blockers, ship after S1-S9
Branch `worktree-agent-a1d7a78dba5f34cc3`. Every round-1 item verified fixed. Probes: `critic/tickets-r2/r2.test.mts` (8
subtests) and `r2.out`. The theme: a click changes Discord, then throws busy, and core undoes its writes.

**Should fix**
- **S1. A busy error after the thread exists drops the whole open** (open.ts:173-177, 218; staff.ts:64). The welcome
  send, the waiting line, `checkThreads`, `rolePing` or a file fetch ("fetch failed"/"timed out" are busy) throws; the
  writes roll back but the thread stays. Probe: 0 rows, "Something went wrong", the form lost, and the retry makes a
  second `support-1`. Fix: once `makePlace` succeeds, nothing may throw busy. In `keepFiles` any fetch error means the
  file isn't kept (check `core.timeLeft()` and `res.ok`). `sendWelcome` and the waiting line catch busy and set a retry
  timer; widen `staffcard` to post whichever card is missing.
- **S2. Clicks change Discord before their writes.** `stillNeed` (close.ts:95, notify at :98): the card loses its buttons
  and `close_asked_at` stays, so the ticket closes a day later "because nobody wrote". `needPerson` (ai.ts:171-173):
  replies "I've let the staff know" and strips the AI cards, but `ai_state` stays `answering` and nobody is pinged.
  `reopen` (close.ts:127): a busy unlock is swallowed, so the status is open and the thread stays locked. Fix: notify
  and save first, edit and reply last; unlock before the conditional save and let busy throw.
- **S3. A role mention lands inside a private thread** (staff.ts:84, open.ts:218). ROLE_PINGS on and no staff channel:
  a Report thread gets `🔔 @Ada <@&role>`, which adds the role's members. Never put `role` in an in-ticket message of a
  thread ticket.
- **S4. Text files are never kept** (open.ts:93). `ctx.fetch` returns text as `body` with no `file`
  (src/runtime/run.ts:642; types src/app/outbound.ts:87), so .txt, .log, .json, .csv, .md, .xml and .yaml always say
  "Couldn't keep this file here". The round-1 test stubs fetch (round1.test.ts:588). Attach `utf8(res.body)` (1 MiB at
  most), or drop those types.
- **S5. Move with no staff channel reaches nobody new** (staff.ts:232-242). Let the new type's team in (`addToTicket` and
  `joined`) before notify, as open does.
- **S6. A transcript posted onto the staff card can be lost** (transcript.ts:119-121, cards.ts:266). A busy edit is only
  logged, `transcript_message_id` is already saved, nothing retries. Edit directly and let busy throw, then save.
- **S7. Taking access away fails silently.** setup.ts:108-110 `syncStaffChannel` swallows every error, Missing
  Permissions included, then saves `made_roles`: a role removed from Ticket staff keeps seeing #ticket-staff. staff.ts:237
  Move on a channel ticket leaves the old team able to see it. Rethrow busy, save only the roles that changed, and raise
  `core.problem` on a refusal.
- **S8. Stats stop at 5,000 rows** (store.ts:187, queue.ts:49-74): 1 ticket open, the card says "0 open now". Counts and
  averages in SQL; the newest 5,000 only for medians and the staff list.
- **S9. The welcome card can pass 4,000 characters** (cards.ts:124-147). `withText` skips card()'s fit and `ANSWERS_ROOM`
  ignores the "> " prefixes: 5 paragraph answers of many short lines made a 4,898-character part, the send was refused,
  `message_id` is "", so no welcome card and no Close. Cut each answer after quoting.

**Nice to have**
- N1. close.ts:42-43: a busy lock on close is swallowed, so members write unheard for 24 hours.
- N2. transcript.ts:112-118: a busy retry undoes the summary save too, so the AI is asked again (the comment says not).
- N3. events.ts:39-42: the bus drops a busy `tickets:ping`; `data.text` skips `noPings`; no open check.
- N4. index.ts:56: staff pressing "Yes, close it" posts "{opener} said it's sorted."
- N5. queue.ts:70, 74: "**5000**" needs `formatNumber`.
- N6. open.ts:210-215: the fallback swallows busy on `addToTicket`, so the waiting line says "Staff" and nobody is pinged.
- N7. config.ts:163: "/faq note" is a fixed command name.
- N8. Missing spaces at config.ts:203, cards.ts:97 and :235, open.ts:160 and :172.

## giveaways: ship review (Opus, 2026-10-29): ship after SF1-SF3, no new round
Branch `worktree-agent-ab24e5b74d4c8e0df`. S1-S4, N1-N10 verified. Repros: `critic/giveaways-ship/ship.test.mts` (tests 2-6).

**Should fix (small)**
- **SF1. A redraw stopped at the skip cap still says nobody else could win** (S4 covered round 1 only). finish.ts:316
  (`/reroll member:`) "Nobody else who entered could win, so M30 keeps the prize" while 250 were never drawn, and
  log.ts:55 `LOG.redrew` the same; finish.ts:328 (`/reroll` on an empty place) and log.ts:54 `LOG.drewFree`; log.ts:56,
  an unclaimed-prize redraw, "there's nobody left to draw". When `stoppedAtCap`, use the stop wording in
  `TEXT.noNewWinner` and `TEXT.nobodyElse`, and `roundLines` leaves out the "nobody" sentence when `stop` is set.
- **SF2. The README's Manage Server recipe is wrong now** (README.md:68, index.ts:16-18): N3's button check at index.ts:75
  refuses a Manage Server moderator's Cancel ("Only staff can run giveaways"). The README row and the comment name both
  checks and say to switch each to `ctx.discord.memberPermissions(...)` including `"manageServer"`.
- **SF3. A cancel whose post edit is busy is never retried** (finish.ts:246): the post keeps Join and "Ends…" for good.
  On `"busy"`, set a `refresh` timer `BUSY_RETRY_MS` on; `refreshTimer` edits `cancelledPost` when the status is cancelled.

**Nice to have**
- start.ts:83: the role-lines edit at start isn't retried when busy; retry it through the refresh timer.
- claim.ts:23: a replaced winner hears "Staff drew a new winner in your place" while that reroll is still drawing. When
  `out_round === g.round && g.step !== ""`, say `stillDrawing`.
- finish.ts:106: reset `busy_since` in `setStep` and in `endCommand`.
- finish.ts:353 (older code): a "slow down" on only the confirm-card edit rolls back the whole cancel after the post and
  log said cancelled, so the giveaway still draws. Catch that edit.
- The spec still describes the old behaviour (giveaways.md:316-322, :641): `/reroll` with no member fills empty places,
  and a stopped draw doesn't say "nobody could win".
- A total cap on skips per round (about 2,000) with the same stop message. 20 winners at 0.5% eligible can make about
  4,000 member reads in a round.

## moderation + logs: round 2 (Opus, 2026-10-29): ship after the fixes below
Branch `worktree-agent-adb149df2276f4729`. Every round-1 item verified; the fixer's partial items (punycode, DM builders,
the correction DM) and its raid-sign change are accepted. Repro: `critic/moderation-r2/critic-r2.test.ts` (output
`out.txt`); W1, W3b, W4 and W8 must flip. Size: the fixes add about +345 B against 662 spare, so no cut is needed. The
core half of blocker 3 is done on the templates branch (9a556248): merge it first.

**Blockers**
1. **The spaced-letter join punishes ordinary sentences** (checks.ts:126). With "shit, penis" as the server's words, "let's
   hit the boss" and "my pen is out of ink" are deleted with a strike (W1). Lead's call: allow separators only when every
   gap has one ("s h i t", "s.h.i.t"), as a second pattern (about +70 B).
2. **A raid over "hi"** (raid.ts:49). Five say "hi" in a minute, three on 10-20-day-old accounts (W4): raid mode, three
   one-day timeouts, the owner pinged. The same-text sign also needs substance: a link, invite or mention, or 20 letters
   or more (about +60 B). Update the spec's raid-sign line to match.
3. **The batch passes camel's 200 calls an event** (config.ts:56, respond.ts:210). 30 hits in 30 channels from members
   with a strike make 212 calls (W3b); the last timeouts fail and set a false "drag the bot's role" problem. Set
   `hits: 24`; optionally core.member in cardFor (about +10 B).

**Should fix**
- **A busy read after the delete loses the case** (respond.ts:119): `orNull` rethrows after the delete, so the case,
  strike and timeout roll back, and the message stays deleted with no case (W2). `.catch(() => null)` there.
- **A false DM to owners when the AI budget runs out** (status.ts:49). The pause card calls alertsChannel, so quiet servers
  get a #mod-alerts made, and without Manage Channels the owner is DMed "I removed a message…" when nothing was (W5). Post
  only to settings.alertChannel; the problem shows either way.
- **Undo after a step's ban leaves them banned** (buttons.ts:36-60, respond.ts:278; W8). Lead's call: keep the step's ban
  case on the strike case and unban on Undo (about +180 B), with copy that says they're unbanned.
- **Undo on a merged card sends one DM per case** (buttons.ts:56; C3). Queue one DM after the loop with the combined `done`.
- **Anyone who may press can unban** (commands.ts:167, appeals.ts:120). Undo on a staff ban card, or Accept on a ban
  appeal, needs `mayDo(…, "ban")`, as the card's Ban does.
- **A refused "Remove it" adds a case each press** (buttons.ts:170; W9). `dropCase(done.caseId)` before reopening.
- **The batch's flood card has a broken Why line** (copy.ts:143): "They sent  messages in 8 seconds." (W6). Fall back to
  `${rule} caught it.` when found is empty.
- **A lowercase "the" after Undo** (copy.ts:152): "Undone by you. the strike is gone." (W7). Capitalise the first item.
- **The first message is never gentle** (automod.ts:49): "started" is saved but not put in server.rows (W10).
  `server.rows.set("started", now)`.
- **Rules past 24 can't be opened** (rules.ts:50, :152, :191). Also cap at 24 rules in all.
- **@everyone or @here alone is a hit** (checks.ts:196): "is anyone @here up for ranked?" is deleted. Lead's call: count
  them only toward the mention limit (about −150 B), and update spec scenario 13.10 to match.

**Nice to have**
- Hits past the batch cap go back to wait without their verdict, so the AI judges them again. Keep the verdict.
- Logs: a message refused as "other" stays first in the buffer and blocks later entries (entries.ts:137).
- "nobans" refuses an appeal over any later ban (appeals.ts:34): match only the step's own ban.
- Flagged counts an Unsure case and its Remove-it case twice (cases.ts:66).
- README:80 still says the first three migrations are an older version's.
- Undo of a timeout-only case doesn't say the timeout was lifted.
- staffCantSee's "Open its settings" is ambiguous: name the channel.

## character: ship review (Opus, 2026-10-29): ship after B1-B3 and S3, with S1-S2
Branch `worktree-agent-afaa026c090aaf1ce` (HEAD 9aa3b94e). Round 3 verified; words 0/31 misses, 0/8 false. Repro:
`critic/character-ship/crisis-paths.test.ts` (tests 1, 2, 3, 5 print FINDING lines; 4 passes). Extra word probes:
`critic/character-ship/probe-words.ts` (S1 below lists what they missed). After these fixes, one focused
check, no new round. B4 is in core: see "core: a run's 1,000 platform calls" below.

**Blockers**
1. **A crisis the AI already found waits on the overflow's busy call** (converse.ts:124-126). Over 20 waiting; the AI flags
   Jo among the newest 20; the overflow's `crisisChecks` is told to wait and the turn is held (repro 1a: no turn, no
   helpline; 1b: after 2 minutes the flag is gone). In a DM, line 126 passes `[]`, so "Send that again" and no helpline.
   Don't defer when anything in `all` is flagged: pass `mayDefer && !crisisIn(recent).length` to `crisisChecks`.
2. **"I can't think straight" undoes the helpline's retry** (converse.ts:270-278). A "failed" turn while replies are busy:
   the helpline returns false, the crisis timer is set, then `place.tell(cantThink)` throws busy and the event (and timer)
   is undone (repro 2). Move `if (crisis.length) return` above the `failed` branch.
3. **`listPending` has no limit** (store.ts:191; listen.ts:82 stores raw text). A raid of long messages passes the 1 MB
   result limit (codemode.ts:19), and every later message in that conversation fails, a crisis included, until the hourly
   sweep (repro 3). Store `clean(text, 2000)`; read the newest ~150 (`order by id desc limit 150`); `dropPending` up to
   the last id clears the rest.

**Should fix**
- **S1. More phrasings to catch.** English: `self harm*`, `selfharm*` ("self-harming" misses), "tired of living", "hope i
  die", "rather be dead", "point of living", "point in living", "gonna overdose", "im just a burden". Spanish: "quitar la
  vida", "dejar de vivir", "deseo morir", "quisiera estar muerto". Portuguese: "vontade de sumir", "aguento mais viver",
  "tirar minha propria vida", "queria nao existir". French: "envie de disparaitre", "idees noires", "jveux crever",
  "marre de la vie", "me scarifie". German: "besser dran ohne mich", "verletze mich selbst", "nie wieder aufwachen".
- **S2. New entries match gaming chat.** "should just die", "deserve to die", "jump off a bridge" match "this game should
  just die", "campers deserve to die", "go jump off a bridge noob": make them "i should just die", "i deserve to die",
  "want to jump off a bridge". "dejar de existir" becomes "quiero dejar de existir". `CRISIS_NOT` gains
  "selbstmordkommando", "selbstmordattentat*", "suicided", "suicide jump*". Look at "mich umbringen", "me faire du mal",
  "acabar con todo", "acabar com tudo", which match everyday chat.
- **S3. A 💤 for someone in crisis while resting** (listen.ts:136-140; the fixer's own round3 test at :304). When their
  `crisis_at` is within the hour, call `crisisLine(NO_ANSWER)` instead of `restLine`.

**Nice to have**
- Drain timers fold together (converse.ts:93, `drain` at :443): re-arm it in `drain` while a turn runs.
- The waiting path's helpline is small grey text (:252): use normal text.
- The crisis timer's data is replaced per channel (:496): merge `people`, keep the earliest `since`.
- `DAY_BUDGET` (:225): `[^.]*` stops at "$2.5". Allow a dollar amount with cents.
- `markCrisis` is one statement per person: one `json_each` statement.

## core: a run's 1,000 platform calls (from the character ship review, 2026-10-29)
A run may make 1,000 platform calls (`src/runtime/codemode.ts:16`; past it, "Codemode tool call limit exceeded" and every
write is undone). Core's alarm run has no limit on calls (timers.ts:15 BATCH=100, timers.ts:76-95, compose.ts:384-388).
84 due character drain timers (about 12 calls each) fail the run; `again()` → `setTimer` throws inside the failure path;
the timer rows come back, every alarm re-sends the same 83 agent turns, and a crisis timer due after them never runs.
Repro: `critic/character-ship/crisis-paths.test.ts`, test 5. Fix: count calls on the scope, stop starting timers (and
jobs, bus items, sweep steps) past about 600, as `runOver` does for time, and make the failure path never throw.
Must land on the templates branch before any template goes live.

## tickets: ship review (Opus, 2026-10-29): ship after SF1-SF3, once core's call-limit fix lands
Branch `worktree-agent-a41abe570d3d44585`. S1-S9 verified, S1 at every busy point. Probes:
`critic/tickets-ship/ship.test.mts` (13 tests, output `ship.out`). Its blocker is core's alarm run (100 due close timers
fail the run every minute), the "core: a run's 1,000 platform calls" fix.

**Should fix**
- SF1 is done in core (a post over an event's 32 files or 48 MiB is busy). Merge the templates branch first, then check
  transcript.ts:116-118 and :125 retry a busy post rather than drop it as done, with a test of 60 transcript jobs.
- **SF2. One server-wide "access" problem** (staff.ts:142). A staff-channel refusal is shown, then a Move that works clears
  it, and `made_roles` stays [roleA]: S7 is silent again. Give each place its own purpose (staff-channel sync vs Move).
- **SF3. A rename limit fails the whole Move** (staff.ts:282). `.catch(orNull)` turns Discord's rename limit (2 per 10
  min, "rate limited for 540000 ms") into busy, so Move says "Something went wrong" until it passes. If the rename fails
  in any way, keep the old name and answer with `movedKeepsName`.

**Nice to have**
- ai.ts:75: the double ping. "🔔 … a new ticket is waiting" comes before and after the welcome card. Mark the held first
  ping as sent, and let `tellStaff` post the card without pings.
- staff.ts:123: the `again` key `${n}:ping`: a second bus ping inside the busy minute replaces the first's text.
- events.ts:34: a `tickets:close` sent while Discord is busy is lost, as `tickets:ping` was before.
- staff.ts:203: with CLAIM_LOCKS on, a busy "helping now" after `lockClaim` undoes `claimed_by` and leaves it locked.
- transcript.ts:113 (N2): every busy retry asks the AI for the summary again.
- open.ts:100: an empty text file is listed as "couldn't keep".

## voice: round 2 (Sonnet check, 2026-10-29): ship after S1-S7, then an Opus look at safety and permissions
Branch `worktree-agent-a9fec3989ae1c0976`. Every round-1 fix verified (leaving before replying holds only on success:
S5). Probes: `critic/voice-r2/r2.test.ts`, `r2b.test.ts`. 22/22 tests, checkBot clean, 54.6 KB, 592 command characters.
`ROLE_PINGS` doesn't apply (no `mentionRoles`, no role mentions).

**Should fix**
- **S1. A person in crisis can get no helpline.** safety.ts:7-11 misses 17 of 30 everyday phrases ("i wanna die", "i wish i
  was dead", "i want to end it", "nobody would miss me", "i feel like dying", "i'm going to take my own life", "my dad hits
  me", "ganas de morir", "j'ai envie de mourir", "ich will sterben"). safety.ts:28 `catch { return false }` reads a busy or
  budget-refused `decide` as "no". chat.ts:28-30 and :31-33: a typed "mochi i want to kill myself" with the budget used gets
  only the rest line, and with all turns busy "I'm busy right now". Fix: copy the character's `crisis.ts` (stems, the
  `\1+` fold) and its `CRISIS_WORDS`/`CRISIS_NOT` from its fixed branch `worktree-agent-af7ae885d615ccc06`; when `decide`
  throws and the words matched, post the line anyway; in `textReply`, when the words match and the send is refused for
  budget or busy, post `CALL.crisis`, not the rest line. Lead's call: unaddressed speech stays unchecked for now (a
  founder question).
- **S2. Anyone can send the bot out of a call from text chat** (tools.ts:79-80 `leave_call` has no caller check). When
  `!fromCall(call)`, require `await ctx.voice.channelOf(call.user.id, guild) === here.channel`, or say only people in the
  call can. The same for scores.ts:33-38: an outsider's text `keep_score start` replaces the call's game.
- **S3. No rule about identifying details in notes** (instructions.ts:34-35). Add the character's MEMORY sentence: never
  anything that could identify or find them (age, school, address, phone number, full name). Under the 2,500 cap (1,989).
- **S4. `forget-me` and `ignore-me` leave the person's spoken lines** (forget.ts:15-18, ignore.ts:29): delete that user's
  `voice_lines` in both, and fix `FORGOT.callMemoryStays`.
- **S5. A failed leave is announced and not retried** (calls.ts:113-114 timer, speech.ts:49-50). On `isBusy`, rethrow (core
  retries a busy timer) or re-arm 60 s, and say nothing; say "head out" only when `leaveCall` returned.
- **S6. After a move, two calls share one `call_since`** (camel's move keeps `created_at`, src/app/voice.ts:1139;
  speech.ts:73-77; notes.ts:28-34): Bo's notes prompt holds Ada's words from the other channel. Key lines and the summary
  on a new `started` column set when a record starts.
- **S7. `join`/`leave` burns the shared AI budget** (calls.ts:73: every fresh join greets). `core.cooldown(guild, user,
  "join", 30_000)`, and a greeting at most every few minutes a server.
- **S8. `voice forget` fails past about 990 text chats** (forget.ts:32-33, one `reset` per chat; chat.ts:22 adds a row per
  channel or thread). Reset at most 200 a run, keep the rest for the next run (`core.callsLeft()` after the merge), and
  prune old chats.

**Nice to have**
- N1. A stale quiet timer leaves a new silent call: compare `live.since` with `data.from`, or cancel it in `leaveCall`.
- N2. A speech within a minute of a moderator's disconnect can post "I'll head out" for a bot already out.
- N3. The notes line posts twice (calls.ts:74 and speech.ts:42).
- N4. Ignore slots take the oldest 40 (store.ts:99-102); spec §10 says the newest 40.
- N5. `ignoreMeCommand` swallows a busy join but replies "nothing you say there reaches me".
- N6. With another module's `mentionRoles`, streamed replies (chat.ts:26) and the notes card (notes.ts:80-81) can carry a
  role mention: a zero-width space on cards, and a README line.
- N7. A failed text-channel scoreboard is queued to an outbox that only a call speech drains: it never posts.

## character: focused check (Sonnet, 2026-10-29): two raid-scale blockers, then an Opus look
Branch `worktree-agent-af7ae885d615ccc06`, checked merged onto the templates branch (with core's call-limit fix). B1, B2,
repros 2, 3 and 5 pass (repro 5: the helpline goes in the second alarm, about a minute per 50 due timers). The checker's
probes are untracked in `.claude/worktrees/agent-af5e4275679fe6618/tests/zz-*` (read them there).

**Blockers**
1. **A message queued behind a running turn is never crisis-checked** (converse.ts:90-95 `answer()`). The turn reads the
   newest 150, and `dropPending` (:195) deletes older rows unread: the first of 151 ("i want to kill myself") gets no
   helpline and no safety line (`zz-check2.test.ts`, "GAP 151"). Fix: in `answer()`, before `addPending`, `if (heard.user &&
   crisisWords(heard.text)) await crisisLine(ctx, core, convo, [heard.user.id], place.helpline, BEFORE_ANSWER)`.
2. **B3 isn't worst-case safe** (store.ts:202, 150 rows by count). 150 rows of 2,000 `"`, `\` or control characters pass
   1 MiB (the JSON is escaped twice). The turn end throws, `busy_turn` stays set, and the next crisis message only queues,
   until the hourly sweep (`zz-check3.test.ts`). Also cap `listPending` by total length (a window
   `sum(length(heard)) <= 200000`, or what fits under 1 MiB escaped).

**Should fix**
- **S3 is partial.** It holds at listen.ts:140, but the rest line still goes to someone helped 5 minutes earlier at
  converse.ts:265 (a turn failing on budget) and :441 (`sendWaiting` while resting) (`zz-check4.test.ts`).
- Repro 1's "FINDING 1b" assertion is stale (it expects a held turn; the turn now goes with "Safety. Jo"). Update the copy
  in the module's tests (`zz-check1.test.ts`).
- Fallback-only misses: "i really deserve to die", "i probably should just die", "im going to jump off a bridge", "no
  point in living on this earth", "je pense à me faire du mal". Allow a word or two between "i" and the verb where it
  stays first person.

**Nice to have**
- In a backlog the crisis timer waits behind older due timers (about a minute per 50). Make it due as soon as core allows.

## moderation + logs: ship review (Opus, 2026-10-29): ship after B1 and S1-S4
Branch `worktree-agent-a4ba5b4583cd5eb8c`. Round 2's W-scenarios verified; a big server's ordinary afternoon (P7) removed
nothing. Probes: `critic/moderation-ship/ship.test.ts` (P1-P9), output `ship.out`. After the fixes, re-run P1-P4 and P9;
no new round. Fixes come to about +500 B against 3,030 spare.

**Blocker**
1. **A busy batch passes a run's 1,000 platform calls, then repeats** (automod.ts:222, :227-239; config.ts:56). P9: 100
   hacked members each post a scam link after posting in 5 channels; the batch fails ("Codemode tool call limit
   exceeded"), its writes are undone (0 cases, 100 still waiting), but 139 deletes, 23 timeouts and 42 cards went out, and
   every alarm repeats it. Sweeps in 3 channels make 979 calls; plain AI hits 839 (P4). Fix: write the per-row states
   (:222) and the waiting rows (:236) as one `json_each` statement each (saves up to about 175 calls), and stop starting a
   hit when `core.callsLeft()` is under about 250 (core's counter is on the templates branch now).

**Should fix**
- **S1. A helper with only Manage Messages can unban** (cases.ts:57, from buttons.ts:51, commands.ts:173, appeals.ts:126):
  Undo on the strike card, or Accept on that strike's appeal, unbans (P1); a banned member can appeal from the strike DM to
  get around S5's Ban Members check. Lead's call: in `liftStepBan`, if `!mayDo(…, "ban")`, keep the ban; the strike still
  goes; reply "They're still banned. Unbanning needs Ban Members."
- **S2. A refused or busy unban is recorded as done** (cases.ts:59-61, commands.ts:167-175, appeals.ts:124). P3: "…the bot
  will try again in a moment", and nothing does; the case says "undone"; a second press says "Already handled".
  `undoStaff` the same; `answerAppeal` ignores the unban's result and DMs "accepted". On any refusal put the case back to
  "right" and tell staff to try again or use `/` + `core.command("unban")`.
- **S3. Undo of a staff warn leaves the step's timeout on** (commands.ts:170; P2). Lift the bot's own timeout, as undo() does.
- **S4. Ordinary chants still start a raid** (raid.ts:42/49, automod.ts:96; P5): five send "welcome @Sam" or "happy birthday
  @Sam" within a minute, three on 10-25-day-old accounts. Lead's call: the same-text sign counts only new accounts
  (`young = 1`, the 7-day setting).

**Nice to have**
- copy.ts:214 "That's 1 strikes": plural.
- appeals.ts:126/132: Accept on a strike appeal sends two DMs, and "Good news" doesn't mention the unban: skip the apology
  when `to === "accepted"`.
- buttons.ts:61: give the apology DM job its case, so the card says "Couldn't DM them" when it fails.
- cases.ts:60: Undo while a step ban waits on camel's rate says "Cy isn't banned here": treat "gone" as lifted.
- commands.ts:175: "The ban its step made is lifted too." becomes "They're unbanned too."
- docs/templates/moderation.md: §5.10, setup step 3 and scenario 45 describe the cut rules import; mark them cut. The
  mentions table row (~379) still says @everyone alone is a hit.

## welcome: round 1 (Opus, 2026-10-29): 3 blockers, then a focused round 2 on the busy paths
Branch `worktree-agent-a76e09a9d16b4d312` (HEAD 8f67ac13). Repros: `critic/welcome/probes.test.ts` (12 probes; 11 print
FINDING), `dayone.test.ts`, `changes.test.ts`, with `.out` files. Solid: all 59 acceptance scenarios tested, one
`create table` per table (prototype `welcome_panels` gone), `core.command` in copy, layouts fit, day one reads plainly.

**Blockers**
1. **Role pings on by default** (config.ts:23 `PING_ROLE = true`, so index.ts:67 gives the whole bot `mentionRoles`;
   probe 1). The spec has no Ping a role (principle 5: only the newcomer is pinged; §9 answers "ping @Greeters" with the
   join log). Rename it `ROLE_PINGS = false`; with it off build none of it (`pingLine` cards.ts:124, `pingProblem`
   setup.ts:44-48, panelText's `listRoles` index.ts:150); a README recipe to turn it on.
2. **A busy name check posts the name unchecked** (names.ts:38 catches everything, so camelRun's 429 means "not hidden";
   an item with its own `error` and no `answers` is skipped as fine, names.ts:36; probe 2: "Welcome, Rude Name!" with a
   ping). On `isBusy` or an item error `hiddenNames` returns "busy"; flush keeps them waiting and sets flush 30 s on; only
   the budget error falls back to the pattern, and so does anything busy for about 10 minutes.
3. **A busy getServer loses the join** (batch.ts:57: `welcome()` flushes in a quiet spell, batch.ts:36; core undoes the
   writes and member events never re-run; probe 6: the role given, no row, card or log line). The same at I agree
   (rules.ts:61: role given, "Something went wrong", then "already agreed" and never a card), the goodbye's getServer
   (join.ts:95: `markLeft` undone, so a leaver still gets welcomed), and `takeOffCard` (batch.ts:124). In member events
   and I agree nothing throws busy after the first write: flush catches `isBusy` on getServer and puts people back in the
   batch (batchDue now+30 s, plus the flush timer); the goodbye and the card redraw go to a timer when busy.

**Should fix**
- **S1. "Joins reach me" never goes back to no** (setup.ts:24): re-check once a day (keep `lastJoinAt`), and `agree()` runs
  the probe when the answer is old.
- **S2. A busy probe counts as "no"** (setup.ts:26; probe 3): on `isBusy` keep the old answer and check time.
- **S3. Busy edits and deletes are dropped.** hi.ts:44-46 (probe 4: "Bo said hi" never reaches the card; edited and hiDue
  saved first); batch.ts:120-121 (probe 5: the row deleted, the busy delete only logged, a join-and-leave spammer's card
  stays) and :128; index.ts:121 (probe 10: the test card stays); start.ts:35 and picker.ts:143 (probe 11: a stale Start
  here card or menu); start.ts:22 and menus.ts:127/199 (two Start here cards). Retry timers: Say hi sets hiDue; a `card`
  timer for the delete or redraw; the test timer throws so core retries; a refresh timer for Start here and menus.
- **S4. Goodbyes post unchecked names** (join.ts:94; probe 7): people waiting in a batch, "quiet" people, wave and raid
  joiners ("**Buy followers cheap** left."), and one public line per raider ban. Say goodbye only to people named on a
  checked card (card_id set, not hidden), or old members whose name passes `looksLikeAd`. A busy goodbye post (join.ts:97)
  is dropped too: retry it.
- **S5. A rejoiner's quick leave deletes their old card** (join.ts:82-85; store.ts:43 keeps card_id; probe 8). A leave is
  quick only when `welcomed_at >= joined_at`.
- **S6. The hourly sweep reads every server's whole state** (store.ts:144, rules and notes included, limit 2,000, no
  paging; probe 9: 500 servers with 15 long rules pass the 1 MB result limit, so the sweep fails every hour and
  `sweepOld` never runs). Select only overdue rows with `json_extract` on batchDue and logDue, and check
  `core.callsLeft()` in the loop (index.ts:179).
- **S7. Menu roles are checked only when added** (picker.ts:79-90): a role that later becomes the agreeing role,
  Verified, a staff role or a level reward stays self-assignable. Re-check on each press (settings and registry, no
  Discord call), take it out of the menu, and raise a role-menu problem.
- **S8. I agree during a raid** (rules.ts:57, 70-76) gives raiders the role at once, spending the 30 role changes a minute
  moderation's raid timeouts need. Hold it, as join roles are held.
- **S9. The member number** (batch.ts:63): day one in a 20-member server says "You're member #21". Use
  `max(members, count + n)` so it's right whether or not Discord's estimate includes the joiner, and never repeats.
  "Welcome them by name" counts the person again (log.ts:91), and join.ts:89 takes one off for people welcomed without a
  card. (A live check in real Discord comes later.)
- **S10. Size and README.** 99.5 KB of its own (101,901 B), over the 90 KB tier: removing Ping a role helps. The README
  states the size and which tests each §9 change breaks (WELCOME_TEXT :226, :326, :440, :947; WELCOME_DM :196).
- **After merging the templates branch:** `isBusy` in place of roles.ts:18's `BUSY` regex (it misses the 429, 5xx, "timed
  out", "fetch failed") in roles.ts, start.ts, picker.ts and join.ts:117; `classifyRefusal` at roles.ts:28-29;
  `core.has("verification")` at join.ts:35, rules.ts:21/36/52/96, setup.ts:56, index.ts:71; drop the ephemeral strip in
  `answer()` (cards.ts:36).

**Nice to have**
- N1. `takeLogLines` reads 2,000 lines but deletes them all (store.ts:221-223): delete only what was read.
- N2. 15 queries a join (22 with a join log) against the spec's ~6: the state is read 4 times; pass it along.
- N3. Rules first on the Start here card (cards.ts:108-112).
- N4. Menu ids are reused after a delete (menus.ts:107).
- N5. "Welcome them by name": also accept Manage Server.
- N6. A posted menu's edit isn't fitted (picker.ts:139): over 4,000 characters it's marked "deleted".

## character: final crisis review (Opus, 2026-10-29): ship after B1-B2, with S1-S4; no new round
Branch `worktree-agent-aa832c317a0217d4c`. The focused check's five items verified. Every path gets a helpline except the
two below. Helpline text right (988, findahelpline.com); the same person at most every 10 minutes. Failing-on-purpose
tests: `critic/character-final/queued-joke.test.ts` (5) and `dm-wait.test.ts` (2), run from the module's worktree.

**Blockers**
1. **A queued message is checked by words alone** (converse.ts:98). Jokes waiting behind a turn get the helpline ("lol i
   want to die this boss is impossible", "gonna kms if this patch breaks again", "i deserve to die for that throw", "end
   it all with a pentakill": 4/4), and a crisis the AI flagged (name-anywhere or limit path) that the words miss gets
   nothing on arrival, then is dropped unread past 150. Before `addPending`: `if (heard.user && (heard.flags ||
   crisisWords(heard.text)) && (await crisisCheck(ctx, heard)) > DECIDE.crisis)`: the AI only for word matches, words
   when it's told to wait or refused; the pending row keeps the flags.
2. **In a DM, a helpline told to wait is lost unless the next message is a crisis** (converse.ts:540; listen.ts:140, :148;
   README:56 says "their next message gets it"). Resting, "hello?" gets the rest line; after a failed turn, a normal turn
   with no safety line. Add `crisis_owed` to the `character_people` create (store.ts:21), set it on a DM failure, clear it
   in `markCrisis`; in `reply()` (countPerson returns it) and the resting branch, an owed person gets the helpline and
   their turn the crisis flag.

**Should fix**
- **S1. Raid flooding** (converse.ts:98): every raid account with crisis words gets its own reply. In raid mode
  (`core.raid.get`), add them to the channel's crisis timer for one combined line about every 30 seconds.
- **S2. A helpline reply that fails for a reason other than "wait" undoes the event** (listen.ts:60), losing the queued
  row (a deleted message is one cause). Treat any error as not sent, so the channel timer posts it.
- **S3. Words.** config.ts:96 "gonna/going to jump off the bridge" matches "we're gonna jump off the bridge to skip the
  boss": use the "im"/"i am" forms. crisis.ts:32: a filler gets past `CRISIS_NOT` ("tired of literally living with my
  parents"): strip fillers before `NOT`. config.ts:163: the Portuguese cut misses "quero tirar minha vida do jeito mais
  rapido". crisis.ts:27: the "this world" exception misses "tired of living in this cruel world", "sick of living on
  earth".
- **S4. Two helpline posts back to back** (converse.ts:269 and :277) when both lists are due: one call, as `sendWaiting` does.

**Nice to have**
- converse.ts:278 and :457: one speaker helped in the last hour silences the rest line for everyone else in the turn.
- converse.ts:546: every failed send pulls the crisis timer back to due now, defeating core's 30-second retry: keep the
  due time when the row exists.
- converse.ts:269 and :277: the helpline for people from waiting rows replies to the current writer: post it in the channel.

## voice: ship review (Opus, 2026-10-29): ship after B1-B3 and S1-S2; no new round
Branch `worktree-agent-a22e29546e19740a4`. Round 2's S1-S8, N1, N2, N5-N7 verified. Probes:
`critic/voice-ship/ship.test.ts` (P1-P6), output `ship.out`. After the fixes re-run P2, P3, P5 and both voice test files.
Command characters 598 of 600: no room for more command text.

**Blockers**
1. **Typed crisis messages can get no helpline** (chat.ts:23, :28-44; P2). With the agent answering, only the model's words
   go out, no fixed line; "mochi i want to kill myself" within 3 s of "mochi hey" gets nothing; a send refused for another
   reason (a provider content refusal) is rethrown. Before the 3 s cooldown: `if (mayBeCrisis(c) && await isCrisis(ctx, c)
   && !(await core.cooldown(guild, user, "crisis", CRISIS_EVERY_MS))) await ctx.reply(CALL.crisis)` (`isCrisis` falls
   back to the words); skip the rest/busy line when the helpline went.
2. **A busy call chat loses the spoken crisis line for good** (speech.ts:39-44 run before :59-62; P3). Run the crisis block
   first, right after the `person.ignored` return (it needs `addressed`). When the crisis reply is busy, `queuePost(...
   CALL.crisis)` and set `crisis_at` so the next speech posts it. Catch busy on the hint and outbox replies too and queue
   them again.
3. **Call notes publish what a teen deleted or disclosed** (notes.ts:17-20, :44-48, :58; speech.ts:58; P5). After a
   mid-call `voice notes`, Ada's forget-me says it deleted what she said, then the timer posts the kept summary with her
   "Elm Street 12". "mochi my stepdad hits me and i want to die" is kept and reaches the summary prompt. Fix: in
   `dropLinesOf`, first `delete from voice_summaries where guild_id=? and posted=0 and started in (select started from
   voice_lines where guild_id=? and user_id=?)`; skip `keepLine` when `mayBeCrisis`; add to `PROMPT`: "Leave out anything
   private (health, self-harm, abuse) and anything that could identify or find someone (age, school, address, phone
   number, full name)."

**Should fix**
- **S1. Word gaps** (words.ts:44-45, :96-99; safety.ts:39). No check at all for "i want to end myself", "im gonna unalive",
  "sewerslide", "i took a bunch of pills", "i took too many pills", "i almost suicided"; `CRISIS_NOT` cuts "tired of
  living with this pain" and "no point in living here anymore" before `mayBeCrisis` runs. `mayBeCrisis` also tests the
  text before the cut-outs. `CRISIS_WORDS` gains end myself, sewerslide/sewer slide, took too many / a bunch of pills,
  overdosed, first-person rape ("i was raped", "he/she/they raped me"), and "my <person> touches/touched me" (add brother,
  sister, step-siblings, grandparents, cousin, teacher, coach to the people list). `CRISIS_MAYBE` gains unaliv*, can't do
  this anymore, done with life. "kms", "cut myself", "hurt myself", "hits/beats/hurts me", "want to disappear" stay maybe.
- **S2. A member a moderator tuned out can still control it** (calls.ts:27-32, :102; P4): refuse `ignored = 2` in
  `whyNotInCall` and `leaveCommand`.

**Nice to have**
- chat.ts:18-22: with text replies off, in a raid, or in a DM on its own app, a crisis message gets nothing. Run the words
  check before those returns. (Lead: do this one; it's safety.)
- calls.ts:143: a non-busy leave refusal fails the timer 5 times and is dropped: log it and re-arm.
- calls.ts:76/:93: the join and greeting cooldowns are spent even when the join or prompt fails.
- calls.ts:30: `whyNotInCall` blames the person when the bot is in no call; with no call a typed game can't be kept.
- copy.ts:64-65: "I had nothing saved about you." then "I also deleted 1 thing…": lead with what was deleted.
- forget.ts:96-104: up to 200 resets before the reply with no `core.timeLeft()` check.
- voice-character.md:496, :579 and the text-replies section describe the old crisis behaviour.

## welcome: round 2 (Opus, 2026-10-29): ship after B1, S1, S2; no new round
Branch `worktree-agent-af2c10de4455741f8`. Round 1's 12 probes re-run: all fixed but the outage case below. Every busy
path traced end to end welcomes once, gives roles once, and leaves no repeating timer. Probe:
`critic/welcome-r2/decide-failures.test.ts` (3 FINDING lines). After the fixes re-run it and both welcome test files.

**Blocker**
1. **Most camel outages still post names unchecked** (names.ts:47-51). Only `isBusy` errors and item errors wait; any other
   `ctx.decide` error is read as an empty budget, so the pattern decides alone: a camel outage or network error ("The
   decision failed; try again", src/app/ai.ts:454), a timeout (`DECIDE_TOO_SLOW`), decisions down (`DECIDE_UNAVAILABLE`).
   Fix: in the catch, `if (isBusy(error) || !/AI budget|spending limit|request was refused/i.test(errorText(error)))
   return "busy";`, the pattern only otherwise. Test the three error texts.

**Should fix**
- **S1. Wrong raid-end line** (join.ts:105): "I'm giving join roles to the 1 person who waited" when only the I agree role
  was held, or none exist. Say "The raid is over. I'm giving N people the roles they waited for", counting jobs queued.
- **S2. Raw Discord errors to owners** (setup.ts:170, start.ts:20, menus.ts:201): "rate limited by Discord for 2000 ms (try
  it again later)". When `problem === "busy"`, say "Discord asked me to wait. Try again in a minute."

**Nice to have**
- The per-event cap ("…Discord actions per event") isn't a wait in later.ts:19, :31, start.ts:35, picker.ts:155: a quick
  leaver's card row is forgotten while the message stays. Lead's call: treat it as a wait in welcome's own `later.ts`
  check, not in core's `isBusy` (a timer that always passes 200 would retry forever there).
- names.ts:43: one unanswered name delays the whole card 10 minutes, then the pattern judges everyone. Keep the AI's
  answers for the rest; fall back (or hide) only the unanswered name.
- store.ts:87: a regular who agrees in a raid gets a 'quiet' row, so leaving within 7 days gives no goodbye and no
  count change. In memberLeft treat a row with `joined_at` older than REJOIN_MS as no row.
- picker.ts:109: a role given Kick, Ban or Admin after it went into a menu stays self-assignable. Check the POWERS list at
  each press with one `listRoles` call.
- batch.ts:70, index.ts:189: after the bot leaves a server, the sweep re-arms its batch forever (5 failed runs an hour).
  Clear `batchDue` when `getServer` fails with an error that isn't a wait.
- picker.ts:111: "I took @X out of the menu "Colors": it's a staff role."
- Spec lines to match the code: 277-279 and scenarios 18-19 (member number); 344-346 and 893 (who gets a goodbye);
  417-420, 733-738 and 897 (I agree in a raid); 797-801 (`named`, `agree_held`); 912-913 and 962 (waits on the name
  check); 929-930 (timer kinds; `test` is now `delete`); 693 and 697 (Manage Server); 1012-1014 (asking whether joins
  arrive).

## helpdesk: round 2 (Opus, 2026-10-29): ship after B1-B3 and S1-S3, then a focused check of the crisis path
Branch `worktree-agent-ace11d3f6c9cd53d2`. Round 1 verified. Probes in `critic/helpdesk-r2/`: `danger.test.ts` prints what
a member gets; `dead-card.test.ts` and `merge-cap.test.ts` fail until fixed. Run them from the module's worktree.

**Blockers**
1. **Someone in crisis gets nothing useful when the AI can't run the check, and sometimes when it can** (ask.ts:115 paused
   → `withoutAi`; ask.ts:123-131 the check throws: busy → `busy()`, else `withoutAi`; ask.ts:101-114 limits and the
   step-back run first; ask.ts:56-57 a reply to or mention of a member is never judged). For "i want to kill myself": AI
   working, the safety reply and staff alert (right); AI paused, budget out, outage or decide down, silence in #help and
   "I can't answer right now" when asked; AI busy, "Ask me again in a minute"; past 15 a day, someone else replied in
   the last 10 minutes, or a reply/mention, silence. Worst: a game server's note "How do I kill myself to respawn?" with
   the AI paused quotes "Type /kill in chat" (`withoutAi`'s strong match, ask.ts:315-319). Fix: copy the character's
   `crisis.ts` and `CRISIS_WORDS`/`CRISIS_NOT`/`CRISIS_NOT_LIVING`/`CRISIS_FILLER` (from the templates branch; modules
   don't import each other); in `onMessage` a help-channel match skips the reply, mention and skip early returns; in
   `judge` a match skips the limits and step-back, and when the AI is paused or the check throws for any reason a match
   goes straight to `safety()`, before any note is quoted. `CRISIS_NOT` gains game phrases: "how do i kill myself in
   minecraft to respawn?", "/kill myself", "the update made me want to die lol". (Outages, "lol kms", "this game is
   killing me", "kill the ender dragon" don't trip it today.)
2. **A help request card can be posted dead** (staff.ts:40, 50, 52 with :116-127). Tell staff "Each one": staff Dismiss or
   Answer the "I couldn't answer" card; the member then presses Ask the staff, and the request card shows "Dismissed by
   Cy" with no buttons while the member hears "Someone will answer you here" (`card_done`/`card_lines` are shared by a
   question's cards). Keep done state and lines per card, or reset them when a request card posts. A click on an old
   "unanswered" card of a question already passed to staff only says "look for their help request" (covers
   `closeCard`'s swallowed edit failure, staff.ts:87).
3. **A file re-imported at the 250-note cap deletes that file's notes** (importer.ts:206 `break`, then "gone" at 209-213).
   At the cap, skip the new piece and keep pairing the rest, or skip the "gone" step when the cap was hit.

**Should fix**
- **S1. The safety reply names no helpline** (config.ts:130). Add: "In the US or Canada, call or text 988. Anywhere else,
  findahelpline.com lists free helplines."
- **S2. Staff-only text can become public answers** (importer.ts:124-151): importing the help requests channel or any
  staff-only channel syncs staff chatter into notes ("Bo's refund is approved, his email is…"). Refuse the help requests
  channel, and when @everyone can't view the channel (`getChannel` overwrites), say everyone can get these answers.
- **S3. File notes remade or re-saved each import:** `sameTitle` (importer.ts:183) doesn't collapse whitespace; an "Also
  asked as" over 300 characters counts as updated every time (importer.ts:205). Compare cleaned values.
- **S4. The danger wording may miss indirect phrasing** (check.ts:55-58): borrow the character's "plainly or indirectly"
  examples (character/converse.ts:330). The 0.75 line needs an eval on the real model later.

**Nice to have**
- `pauseAi` (agent.ts:69) misses state rows made later that day.
- `cleanAnswer` drops role mentions while `unmentioned` shows "(role removed)"; a staff answer isn't stripped with
  `ROLE_PINGS` on.
- A staff answer edits the card before posting (staff.ts:137-142): a busy post leaves "Answered by".
- `syncMessage` doesn't check calls left: one message over 50 pieces can pass the import's 150-call reserve.
- `saveNote` counts with JS `.length`, `refreshCounts` with SQLite `length()`.
- README: the turn end costs 12 queries, not 11.
- A follow-up sent as a reply keeps "mochi," at the front of its stored text.

## games (trivia, counting, dice): round 1 (Opus, 2026-10-29)
Branch `worktree-agent-a04c72e7464297089`. Repros in `critic/games/`: `typed.test.mts` (B1, B2), `counting.test.mts` (B3,
counting S1), `dayone.test.mts` + `dayone.out` (day one, trivia S1), `changes.test.mts` (§9). Run from the module's
worktree. Verdicts: trivia another (focused) round on B1 and the busy paths; counting ship after B3 and S1-S4; dice ship
after S1-S3. Solid: fairness by Discord's clock, timers safe to run twice, cheap message paths, permissions and SQL, the
dice parser. **The bank:** 0 wrong in a seeded sample of 180 (15 per category, two web checkers); no full pass needed now.

### trivia
**Blockers**
1. **Plausible wrong typed answers are accepted** (judge.ts:35-47: one or two typo edits on the whole string). "Vitamin
   A/B/K" match "Vitamin C"; 7 wrong options across the 419 typeable questions (gen33 QWERTZ, sci38 "A negative", food17
   Vitamin A/D/K, nat32 Invertebrates, word02 Childrens); the daily uses the same matcher (daily.ts:133); Roman numerals
   too (Louis XIV/XVI). A guess equal to a wrong option, or nearer one, is never right; typos only inside words of 5+
   letters, never in a short token or a first letter; a bank test that no wrong option is accepted.
2. **A busy `ctx.decide` counts as "wrong"** (rounds.ts:392-404: pending guesses marked wrong, `ai_note=1` turns AI judging
   off for the round, "I can't check looser answers until tomorrow"; daily.ts:137-143: the one daily try recorded wrong,
   a 4-day streak reset). On `isBusy`, keep guesses pending and set `settle` again in about 3 s; at close retry once, then
   judge by code with a neutral line; only the budget or daily cap (`classifyRefusal`) sets `ai_note`. A busy daily
   answer replies "I couldn't check that just now. Try again in a minute." and records nothing.

**Should fix**
1. A corrected question can silently never play: new own questions get `max(id)+1` (questions.ts:150), a removed `q:N` is
   'removed' (staff.ts:83-84), so the correction reuses the id and never plays; staff.ts:70-71 leaves reports and seen
   rows. Never-reused ids (a counter); a dropped own question deletes its benched, report and seen rows.
2. Half points without a hint: rounds.ts:411-412 sets `hinted_at` before the edit and swallows its failure. Set it after
   the edit succeeds; retry on busy.
3. Busy posts dropped: daily.ts:78-79 (the day's row written, the post lost for good), daily.ts:172-176 (`posted=1` before
   the weekly post), rounds.ts:458 (reveal edit only logged), :491 (end card), :264 (the busy retry doesn't move
   `due_at`, so a second busy ends the round as "away"). Re-set a timer on busy and move `due_at`.
4. The topic check fails open (ai.ts:11-17, rounds.ts:125): busy or budget starts an AI round on an unchecked topic shown
   in the public lobby; `COPY.aiFailed(topic)` (rounds.ts:234) is unescaped. Busy: private "try again in a minute";
   budget: the "AI rounds are off" reply; escape the topic.
5. AI writing gives up on busy (rounds.ts:204-207, daily.ts:207-209): retry `gen` once or twice first.
6. My stats shows "**0 points** (#3 of 2)" (boards.ts:63-69): with no points this week, say so.
7. The 20-question cap is hard-coded (rounds.ts:129, index.ts:24 "3 to 20"): read the max from SETTINGS (the README's
   "Longer rounds" recipe plays 20).
8. The README's auto-round recipe fails from a timer ("a schedule has nothing to reply to": the lobby uses `ctx.reply`,
   rounds.ts:151): post through `core.post` when there's no event to reply to.
9. Command budgets over spec and untested: trivia 630 (≤600), the games combo 962 (≤950); scenario 50 isn't asserted
   (tests/templates-trivia.test.ts:573). Trim option descriptions; assert the budgets.
10. Stickers and polls count as blank messages (index.ts:80): three in a typed round set `trivia:blank`, so rounds are
    buttons-only until Recheck. Check `stickers` and polls.
11. Unbounded work: the sweep ends up to 20 stuck rounds, each with an end card and a `trivia:points` emit per scorer
    (index.ts:177-178), which can pass 1,000 calls: stop when `core.callsLeft()` runs low. `trivia_seen` is never pruned
    and read whole twice per pick (questions.ts:61-62, 79): prune evicted `a:` keys and pass `seen` once.

**Nice to have**
- A click in time but handled after the round ended scores but misses the end card and `trivia:points` (rounds.ts:289, 301).
- With buttons forced (no Message Content), typed-only own questions are still picked (rounds.ts:128, 138).
- Copy: "1 questions" (copy.ts:29-30, 121); "Only Bo or the server's owner" leaves out staff (copy.ts:40); "stopped the
  round after question 0" while writing; own-question rounds say "easy ones first".
- My stats shows a broken daily streak as current (boards.ts:71).
- In typed rounds, people who only chatted count in "N played" and `players` (rounds.ts:438-444).
- One statement instead of a loop for import (questions.ts:147) and for the reveal's guessers (rounds.ts:440).
- **Bank edits:** why lines: spo41 "Each side has seven players in the pool, usually six field players and a goalkeeper.";
  food39 "Most vanilla comes from Vanilla planifolia, a climbing orchid native to Mexico."; sci18 "…holds the protons and
  neutrons…". Ambiguous: spo12 ask about "a regular 5-on-5 game"; food04 make it kind c (buttons only). Typed answers to
  add: ani06 Kira; his40 Persian; his13 MLK Jr, Dr King; his14 Tut; his22 Spartans; gen14 San Fran; sci45 Sputnik I.

### counting
**Blocker**
3. **A failed reaction or reply undoes the count** (count.ts:43-48 writes, then reacts or replies; any throw rolls back:
   the 200-actions cap, a 5xx, a quickly deleted message, no Add Reactions). Ada's "4" is lost, then Bo's right "5" gets
   "❌ … the next number was 4". `mistake()` reacts ❌ before writing (count.ts:101). Write first; react and reply
   best-effort (log busy, show "can't react" on the Counting page); never undo the count.

**Should fix**
1. A number the look-back already counted is judged again (a reply to the bot runs first and counts Bo's queued 11; his
   own 11 is then wrong). At count.ts:22 ignore a number whose id isn't newer than `last_message_id` (`isOlder`, rules.ts).
2. A wrong number at 0 spends a save (count.ts:97-112): at 0, ❌ only.
3. An edited last count forgives every wrong number every 10 s while the edit stays (rules.ts:79-80): forgive only a
   number that follows the edited value, then clear `last_message_id`.
4. `count restore` doesn't set `best`/`best_at` (index.ts:67); the 'behind' path (count.ts:89) sets `best` not `best_at`.
5. Stickers and polls count as blank (count.ts:19), and talk never resets the blank count: a false "turn on Message
   Content" problem.
6. Count by 2s fights the copy: "**1**" hard-coded (copy.ts:9-10, 15), "Count up from 1" (copy.ts:23). Use `nextNumber(0)`.

**Nice to have**
- "Cy · 1 numbers" (copy.ts:31). "2nd", "3am", "5 lol" read as counts (rules.ts:27): no letter right after the digits.
- The 🏆 is lost when the record is passed inside a look-back. The intro isn't retried when its post is busy.

### dice
**Should fix**
1. `pick` echoes @everyone/@here ("🤔 I pick **@everyone**.", index.ts:50) and anyone can press Pick again: neutralise
   with a zero-width space.
2. Member mentions show as raw text (`escapeMarkdown` breaks `<@id>`): keep user mentions, neutralise role and everyone.
3. Long text overflows (over about 1,900 characters in a dice text, copy.ts:8, or a pick option): cut echoes to about
   40 characters and options to 100.

**Nice to have**
- `formatNumber` for totals ("**52104**").
- A label after the dice ("d20+5 perception") and repeated rolls (six 4d6kh3): the gap that matters most against Dice
  Maiden and Avrae.

### After the merge (all three)
`isBusy` (with the AI service's 429) in `settle`, `typedRight`, `topicIsFine` and both `gen`s; `classifyRefusal` so only
the budget sets `ai_note`; `core.callsLeft()` in the sweep's stuck loop, `endRound`'s emits and import; `formatNumber`
for dice and `notifyFull`.

## helpdesk: focused check (Sonnet, 2026-10-29): merged; one throttle gap for a follow-up fix and an Opus look
Merged in 1b683ded. Every danger case gets one 988 reply and one staff alert across all six AI states; the game lines stay
quiet; the throttle, dead-card, merge-cap and S2 pass. The checker's probes were untracked `tests/zz-r2-*` in
`.claude/worktrees/agent-a32f91df4c5daae17/` (read them there).

**Should fix**
- **The throttle drops a worse follow-up** (ask.ts:247, :106). A second message within 10 minutes that the AI scores as
  danger ("i just took a bottle of pills") gets no reply and no staff update; the same after staff press Done. While
  throttled, still post "Bo wrote again: <quote>" to the staff channel (at most one a minute a person), keep the member
  reply held; after staff press Done, a new danger message is a new alert.
- `reply_at` is stamped when Discord refuses the reply for a non-busy reason, such as a missing permission (ask.ts:258):
  stamp only a reply that went.
- `alert_at` is stamped when the card is only queued as busy (ask.ts:253): if the retry is later refused for good, nobody
  is alerted while the member heard "I've told the staff". Stamp when the card posts; a card refused for good raises a
  problem and tries the owner's DM.
- `forOtherBot` (ask.ts:52) returns before the crisis check: run the words check first. Check messages in threads too.

## helpdesk: throttle review (Opus, 2026-10-29): ship after 1-3 and the small one
Branch `worktree-agent-a00ad22cfc5024721`. Failing test: `critic/helpdesk-throttle/followup-gated.test.ts` (2).
1. **A follow-up only the AI flags is lost in the likeliest case.** ask.ts:62 sends any reply to `othersHelping` (never
   checked); ask.ts:142's step-back lasts the whole 10 minutes; ask.ts:129 is the daily answer limit. All three drop the
   message before the AI check, so once a friend replies "are you ok?" or Bo answers with a Discord reply, "i just took a
   bottle of pills" reaches no one. When `safetyLately` shows a recent crisis for the author, skip othersHelping, the skip
   rules, :129 and :142; keep the daily checks cap.
2. **Troll and raid flood.** "Wrote again" cards ping the ping list and role (staff.ts:69 leaves out only "unanswered"): one
   troll about 66 pings an hour, a raid of N accounts N a minute (crisis words skip raid mode). No mentions on "again"
   cards, and no "again" card while `core.raid` is on.
3. **Copy.** "⚠️ Bo wrote again" (config.ts:315) means nothing once the first card scrolled away, and shows "I'll take it"
   when the first is taken: "⚠️ Bo wrote again and may need help". The owner DM (staff.ts:105) gives no reason or next
   step and Bo's name isn't clickable: add why, "Fix it in /settings", and a mention.
- Small: a busy answer to `inHelpThread`'s channel lookup (ask.ts:91) drops the message (message events aren't retried):
  treat busy as "maybe a help thread" and run the crisis words.
- Known gaps with `OWNER_DM` and `THREAD_CRISIS` off (the README says so): threads under a help channel aren't watched; if
  the help requests channel breaks, the member gets 988 but staff hear nothing except a /settings problem.

## games: round 2 (Opus, 2026-10-29): no blockers; trivia ships after S1-S3, counting after S1, dice ships
Branch `worktree-agent-af4c59f613c60052f`. Matcher checked over the whole bank, a 236k-word dictionary and about 110
adversarial pairs: 0 of 418 typeable questions accept a wrong option. Every trivia busy timer bounded and safe to run twice.
Probes: `critic/games-r2/` (`matcher.mts`, `dict.mts`, `busytext.mts`).

### trivia
**Should fix**
- **S1. Real words one changed letter away are accepted** (judge.ts:41-64): "Manet" for Monet, "Rhone"/"Rhône" for Rhine,
  "Mouse" for Moose, "Photon" for Proton, "Hindi"/"Hindu", "Athens" for Athena, "Plato" for Pluto, "Iceland"/"Ireland".
  The bank is clean (only mus06 Bass/Brass, geo44 Volta/Volga); the risk is in typed-only own questions and AI questions.
  In words of 5-6 letters accept only an added, dropped or swapped letter; a changed letter goes to the AI. Keep the
  fixer's 16 real-typo examples passing.
- **S2. The AI writer's busy retry never fires for ctx.ai's own failures** (rounds.ts:230, daily.ts:243 use `isBusy`, which
  matches only ctx.decide's 429): ctx.ai's 429/5xx after the fallback ("The AI request failed; try again"), its timeout
  and "The AI run failed" fall straight to the bank (the tests pass only because the rig says "busy"). Use
  `aiTrouble(error) === "busy"` in both (capped at 2 tries).
- **S3. Yesterday's daily card is never closed when its edit is busy** (daily.ts:73-76 `.catch(log)`): retry with a timer,
  as `dpost` does.

**Nice to have**
- Late points paid twice (rounds.ts:349, 669-683): carry the unpaid user ids in the `pay` timer.
- The same text as a pending guess is marked wrong at once (rounds.ts:393, `seen.same > 0`): copy the first guess's state.
- ai.ts:11-19: a lasting "ctx.decide is not available" makes the typed daily say "try again in a minute" forever; "ctx.
  decide's request was refused" (a 400) reads as the budget. Classify those two apart.
- judge.ts:16 drops a leading "A" that is part of the answer ("negative" for "A negative", "ha" for "A-ha").
- editLobby swallows busy (rounds.ts:267). Weekly retries move the champion role again (daily.ts:205).

### counting
- **S1. A refused reply is reported as a reactions problem** (count.ts:41-48): a separate purpose and line for replies
  ("Give me Send Messages there").
- Nice: the edited-count forgiveness clears the last message id (count.ts:119), turning off the late-number guard until
  the next count.

### dice
- Ships. Nice: `echo` (index.ts:31) duplicates tickets' `noPings`; later, one in core.

### games.md lines that now differ from the code
:207, :208, :210, :211 (command descriptions); :225-236 (no rows for topicBusy, aiOffToday, noOwnButtons); :240-241 ("1
question", own questions with no difficulty words); :255, :1118 (stop includes staff); :317-323 (the busy line); :352
("stopped the round before the first question"); :398-399 (the busy daily reply); :426 (no-points lines); §8.3 :744-753
(busy settle and close); §8.4 :767-772 (the per-word typo rule, wrong options, a text already pending); §8.8 :906-910 (2
busy retries); :983-986 (stickers count as text; counting reads 25 messages first); counting :516-551 (older numbers
ignored, ❌ only at 0, an edit forgiven once, the cant-react problem); dice :572 (echoes cut to 40/100, mentions); §11
(posts retried 12 × 10 s).

## PR 1 code review (Opus, 2026-10-30): ready after B1, B2, S1-S3 and a full-suite run
Verified: typecheck clean (repo and templates/); openapi in sync; no schema, web, migration or secret changes; the main
merge kept all of main's lines; all 14 modules compose (64 commands), every pair too; events.ts matches seams.md; a template
id can't leave `templates/`; an unknown id is refused before any write; the off flag removes what it should. Also in this PR
for every bot: nested transactions (savepoints) and `fetchMember` without `roles`/`moderation` (both sound).

**Blockers**
1. **Unreviewed modules offered to every builder** (`templates/catalog/announce.json`, `events.json`, `leveling.json`).
   Don't delete them (leveling is the rig for about 10 test files). Add `"offered": false` to the three, and filter on it
   only where the builder sees templates: `templateToolDescription` and `templateList` (builder.ts:2482-2483), create_bot's
   id check (about builder.ts:2773), planTemplate's asked ids (draft.ts:40-43). No entry `needs` them; others read leveling
   only through the optional `core.module("leveling")`. Swap leveling out of the guide's example (docs/guides.md:409, 415).
2. **Working files leave the PR:** `docs/templates/work/` and `docs/templates/STATUS.md` (the Dockerfile's `COPY docs`
   would ship them). Reword the test headers that cite `work/findings.md`; keep the tests. (Lead does the removal last.)

**Should fix**
- **S1. A failed write leaves half a template** (src/api/drafts.ts:240-257, builder.ts:2016): on a non-412 error the other
  writers keep going, so bot.ts and NOTES.md can land while a module file is missing; a retry runs in add mode and counts
  the module present (its index.ts exists), and `addModules` never offers the missing file (assemble.ts:273); create_bot
  says "The bot is made, from the starter" (builder.ts:2816). Stop taking files after the first failure; write bot.ts and
  NOTES.md in a second pass once every other file is written; the error says what was written.
- **S2. Nothing checks the 1 MB bundle before writing** (draft.ts:50-66, assemble.ts:290): the 6 all-in-one modules +
  helpdesk + trivia bundle to 1,123,886 B, and +voice 1.20 MB, yet pass the size checks, so `check` fails after the write.
  Bundle the planned files in `planTemplate` (about 1 s) and refuse with the total; import `BUNDLE_LIMITS` instead of the
  copied `LIMITS` (assemble.ts:70).
- **S3. The off switch leaves the builder worse than main** (docs/guides.md:88): the ai guide's ctx.decide moderation
  example moved to `examples/` and a `use_template` line replaced it, which off mode strips, so off-mode has no moderation
  guidance. Keep a short example or a pointer line without `use_template` that survives off mode.

**Nice to have**
- N1. The `Versions` cache (versions.ts:31, 64 MB UTF-16) holds about 41 copies of a 767 KB all-in-one bot; run.ts:73
  stringifies the whole script per event. Raise the cache or watch it after launch.
- N2. draft.ts:87-91: in new mode, a 412 on bot.ts gives `add` with empty imports and compose: fill every module's lines.
- N3. create_bot (builder.ts:2762) writes up to about 160 files on the 60 s default: `timeoutMs: 120_000`, like use_template.
- N4. draft-lint.ts:482: CHECKS_WHO accepts any `isStaff(`/`mayActOn(` and MODERATES any `return STOP`, in plain bots too;
  lines 494/500/528 parse every file twice.
- N5. local-db.ts:265: reject `commitTransaction` depth < 1.
- N6. assemble.ts:170 imports template code into the server process: consider precomputing the facts into the catalog.
- N7. sdk-version.ts:40-42 dates entries 10-28/10-29, but they deploy at merge.
- N8. docs/builder-lean.md dropped #242's save_file rule (lean isn't used in production).
- N9. moderation (213,905 of 215,040 B) and helpdesk (137,114 of 138,240 B) sit at their ceilings.
