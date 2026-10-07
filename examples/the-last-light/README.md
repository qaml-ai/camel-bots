# The Last Light

A ready-to-run surprise for Camel Bots: a community restores an abandoned lighthouse by solving three small mysteries. A path choice changes the story; every successful chapter credits one crew member. A warm harbor illustration lights up as the crew finishes.

This is an additive starter and standalone browser rehearsal. It does not alter the main product UI, runtime, active bot, source workspace, or live connections.

## Try it locally

From the repository root with the existing locked dependencies available:

```sh
bash deploy/build-worker.sh
node --import tsx examples/the-last-light/preview.ts
```

Open **http://127.0.0.1:4328**. Choose **Meet the keeper**, choose a path, and pick an answer. Switch the crew selector to Nova or Sol and choose **Rejoin the adventure** to get that participant's buttons. Try a wrong guess or ask the keeper for a hint. There is no timer, failure state, penalty or model call.

The page clearly labels **local rehearsal**, **simulated Discord**, **fixture builder** and **simulated hosting**. The source actually runs through the existing pinned `workerd` and restricted Mac sandbox on every request; no second browser game engine or host evaluation substitutes for the bot. Linux must use the existing authorized gVisor rehearsal configuration; there is no unsandboxed fallback. All art and story are original SVG/CSS/text with no external font or asset requests.

State defaults to ignored `.data/last-light-rehearsal/`. Stop and restart the command or reload the browser: progress, credited crew and transcript remain. `LIGHT_PORT` changes the port; `LIGHT_DATA_DIR` selects an independent local rehearsal directory. Loopback requests check Host, Origin and a fresh request token. The preview is a local fixture, not a production service.

**Reset rehearsal data** requires typing `THE LAST LIGHT`. It atomically switches to an empty native SQLite generation, keeps the previous generation, fences old buttons, and persists across restart. A repeated operation ID does not erase subsequent messages. Eight prior generations can be retained before the demo asks for a new data directory. No live reset command exists. Bot state and fixture transcript are separate databases; a crash between a committed Worker call and the transcript commit may leave the transcript behind progress. Rejoin reads the actual Worker state and reconciles the display. Native bot replay receipts are bounded to 64 recent invocations per channel; platform live receipts remain authoritative for effect fencing.

## Starter files and integration

`source/` is the importable bot project: `bot.js`, `bot.json`, `migrations.json`, and `README.md`. It uses the confirmed runtime contracts from base **3fbeb197205636cd5cd71053e3a60df338009362**, including revocable synchronous SQL, v1 mention rehearsals, and v2 message/command/button responses. Changes belong only to `examples/the-last-light/`; there are no core or shared UI changes to compose.

The integration owner is **01a11809-984e-72a5-921e-a6a8316750e1**. After core is stable, an owner can import the four source files as a new bot. Authorized live binding/registration remains a separate action. Enable only **Buttons**; no privileged intents, joins, DMs or non-mention subscriptions are needed. Actual live button replies are private and buttons are restricted to their original participant for 15 minutes. Shared progress is stored for the guild/channel; anyone can invoke quest for a current card. The fixture models those participant claims and hides other actors' private replies. Its fresh opaque claims regenerate on reload; it does not prove Discord delivery.

The included public `quest` and private `hint` command manifest uses platform registration: `/alias quest` for a shared identity or `/quest` for a private identity. V1 mentions work with numbered text choices. Automatic SDK checks run in disposable data, while this standalone preview retains its independent native state. Existing migration 1 should remain immutable.

## Verification

```sh
node --import tsx --test examples/the-last-light/tests.test.ts
node --import tsx --test examples/the-last-light/browser.test.ts
```

The focused tests cover both endings, hints/wrong choices, three users, stable author IDs, old cards, duplicate receipts, channel isolation, v1 messages, v2 commands, ignored events, native process restarts, preview server restart, scoped components, origin/token rejection and confirmed/idempotent reset. The real Chromium test covers the whole adventure, actor changes, private cards, reload, 390px mobile overflow and reset. Set `LIGHT_CAPTURE=true` when running the browser test to regenerate the evidence PNGs.

Evidence: [welcome](evidence/desktop-welcome.png), [first chapter](evidence/desktop-chapter.png), [completed harbor](evidence/desktop-complete.png), [phone](evidence/mobile-complete.png). See [verification record](evidence/verification.json) for tested base, checks and limits. The root `npm run check` is run separately because examples intentionally remain outside the shared root test configuration.
