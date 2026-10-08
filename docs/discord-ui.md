# Discord-style UI: design notes

Status: **prototype**. The clickable prototype in `web/prototype/` uses fake data only. It never calls the server, camelRun or Discord, and it is not part of the web build. Delete the folder once the real UI has these ideas.

The web app's dev server serves it: run `npm --prefix web run dev` (or the "web" preview config), then open http://127.0.0.1:5178/prototype/. Type check it with `web/node_modules/.bin/tsc --noEmit -p web/prototype/tsconfig.json`.

The dashed **Options** menu in the prototype strip:

- **Start as**: a returning user with 3 bots, or brand new (opens the create flow, with no side nav yet).
- **Next name or picture change**: "Too soon" makes Discord refuse an own app's name or picture change.
- **Checking a token finds**: all good, Message Content off (the default, as for a new Discord app), Code Grant on, or Discord rejects it.
- **Show "Demo mode" label**.
- Things to try in the chat, and other places to look: the create flow (also straight at step 2), a test channel, dashboards, a bot's settings, the Switch app picker, a bot whose own app's token stopped working (quizzy moves to Pebble), Discord apps up to the limit of 5, the Camel's app vs your own comparison, and a simulated token paste.

Facts below were checked against `main` at `cc5e868`: the rebuild described in `PLAN.md`, `docs/builder.md`, `docs/bot-authoring.md`, `docs/storage.md`, `openapi.json` and the web app in `web/src`, including bring your own (`src/discord/apps.ts`, `/api/apps*`, `web/src/pages/bot/identity/`).

## Design decisions

Heuristic: keep Discord's look, plain words, show only what the moment needs, and drop anything that's only there for show.

- **One side nav.** The rail holds camel-builder (top), your bots, **+** for a new bot, and at the bottom only your avatar (the account menu).
- **One ongoing chat with camel-builder.** You talk about a bot by @mentioning it. camel-builder changes and tries bots; it never publishes them.
- **The right side follows the bot being discussed.** It's that bot's private test channel (`#try-mochi`) beside the chat. With no bots it shows camel-builder's intro.
- **Its header is one row**: "[🎲 mochi ▾] ● Live in #dice-tower · Unpublished changes [Dashboard]".
  - **Switching bots: one picker (decided).** With several bots, ▾ lists them. It follows the chat (typing `@mochi` moves it). **Keep testing mochi here** sits in the same menu and pins it; a small pin shows next to the name. The tab strip and the scope chip were tried and dropped. When a change names no bot, camel-builder asks "Which bot?", and that card keeps **All bots** (one change per bot).
  - **Add to Discord** shows only after the bot has answered a test, and only until it's in Discord.
  - The channel row is `# try-mochi 🔒`; the lock's tooltip says "Only you see this. Nothing goes to Discord." **Reset test data** sits in a **⋯** menu that appears once the test bot has saved something.
  - The panel is one component (`RightPanel`), so it's easy to rework into per-bot chats.
- **Test channels run the draft, the way Discord would.**
  - The welcome says "Only you see this. Try `/mochi roll` or just say something." It only mentions that test data is kept apart from the live bot's once there is a live version.
  - **Commands match the promise everywhere** (one helper builds every command string from the bot's app, always lowercase): a bot on Camel's app uses `/mochi roll` (the picker, the reply line, errors such as "On Camel's app, mochi's commands start with its name"), and a bot on its own app uses `/roll`. The same goes for builder steps ("Tried /mochi roll"), the dashboard's activity, and "How people use it".
  - You type as yourself, with no @mention needed: bots see every message in their channel.
  - Replies can carry embeds, buttons and selects (clickable: they send an interaction), reactions, and "Only you can see this" replies.
  - A reply header like Discord's (a curved line, your small avatar, "illiana used /mochi roll") says what each reply answers.
  - Replies come from **camel** (the camel mark on a white disc, the same mark as the rail, everywhere camel appears as an author or app), or from the bot's own app.
  - **Phones:** the chat header has a **Try** button, and the test channel opens full screen with a back arrow. "Try it" in the chat does the same.
- **Statuses are Draft, "Live in #channel" (+n) and Paused**, plus a publish state: "Up to date" or "Unpublished changes". Dots only when they mean something: green when live, yellow when it needs you ("Needs a new token", "Needs adding to Dice Goblins").
- **The chat stays quiet.**
  - Builder work folds into one line, "Built mochi · checks passed ✓" or "Updated mochi · checks passed ✓", live while it works. The file steps are inside the expanded view.
  - The bot card's buttons turn into its status ("Live in #dice-tower") once it's in Discord. Its **Try it** hides when the panel already shows that bot.
  - Adding a bot to Discord the first time also publishes it, so that's one line: "illiana put @mochi live in #dice-tower".
- **Publishing is always your click.** After a change, camel-builder shows the publish card. The dashboard has **Publish changes** when there's something to publish, and its Versions tab can publish a newer version or roll back (after a confirm).
- **Adding to Discord is one dialog**:
  1. Pick a server you manage. Servers where camel already is are tagged **Ready**; ones you can't manage say "Needs Manage Server". After you pick one, the list collapses to it, with **Change**.
  2. One footer button whose label changes: **Approve in Discord** (when camel isn't in that server yet; Discord's page then has **Authorize**), then **Add mochi to #dice-tower**. The first add also publishes the bot.
  3. The success screen says "mochi is live in #dice-tower", with **Open in Discord**, **Done** and **See its dashboard**.

  Add more channels any time and remove them one by one. No limits are shown: the API has none, and connections don't expire. Adding is blocked when another bot in that server has the same name.

- **What people type** (dashboard → Channels, "How people use it"): `/mochi roll`; `mochi, roll` anywhere in the server; `@camel roll` in a channel where it's the only bot; or a reply to one of its messages. With its own app: `@Mochi …` and `/roll`.
- **Pause** replaces Stop: a card in the chat, or the switch in Settings. Resume the same way.
- **Rename** (Camel's app): in Settings, or a rename card when you ask camel-builder. "Lowercase, because it's also the command." `camel`, `help` and `settings` are reserved, and two of your bots in one server can't share a name.
- **Delete erases the bot's data for good.** The dialog offers **Download a copy first**, then asks you to type the name. camel-builder can't delete; it points to the dashboard.
- **The bot page is the dashboard.** No Build | Dashboard tabs. A **Build ↗** button next to **Publish changes** (tooltip "Opens the chat with camel-builder") opens the chat with that bot focused, its test channel beside it, and "@mochi " in the message box with the cursor after it and a soft blurple glow for about a second. A finished mention like that doesn't open the bot suggestions; when you type one, the suggestions take space above the message box (pushing the chat up) rather than covering a card's buttons. A draft about another bot is kept for that bot (it comes back when you build it again, with a toast saying so); a draft about no bot gets the mention in front. Clicking an @mention in the chat and the ✎ in the test channel's header do the same.
  - Stats (uses in the last 24 hours, errors, typical reply time) appear once the bot has been used.
  - Activity: a problem row says what failed in plain words ("Failed on /mochi roll for kit in #dice-tower") with **Ask camel-builder to fix** (it fills in "@mochi the roll command is failing, can you fix it?", the same way Build does) and the technical error behind **Details**; a thin warning accent marks it in the full list. With no problems there's no filter at all; with some, a small chip above the list ("⚠ 2 problems") filters to them, turning into "Showing 2 problems ×" (a toggle button with aria-pressed). No Errors tile and no repeated "Activity" heading: the chip and the tab do that. Versions appears from the second version. Then Channels and Settings.
  - No disabled "Up to date" button: the status line says it.
  - **Settings holds only settings**, nothing repeated from elsewhere:
    - **Discord app**: camel APP or your app's name and APP, with one line ("Camel's app. Replies as camel, with `/mochi roll`." or "Your app. Replies as Pebble, with `/roll`."), and **Change**, which opens the Switch app picker. Your own app adds a **⋯** menu for what's rarely needed: Refresh from Discord, Replace token, Open Discord's developer site ↗. The Message Content note shows here only when it's off and the bot reads ordinary messages.
    - **Name** and **Picture**. On Camel's app the name is the command and the picture shows in Camel only. On its own app both change Discord too (below).
    - **More**: pause, download its data, delete.
  - **Problems show above the tabs, with the fix in the notice**, so every tab shows them: "Discord stopped accepting Pebble's token, so quizzy isn't answering. It keeps its channels." with **Paste a new token** (a private token box opens in the notice); an app that's turned off, with **Change app**; "Pebble isn't in Dice Goblins yet, so mochi can't answer there." with **Add to server ↗**. One at a time: the token first.
- **Making a bot: one stepped flow, the same for everyone.** **+** and a brand-new user's first screen open it. Progress dots at the top: a wide one for the current step, done ones go back in one click, and "Step 2 of 3". Every step uses one 720 px column, starting a comfortable distance from the top with the heading in the same place. **Back** (left edge of the column) and **Continue** (right edge) sit right under the step's content, not pinned to the window; they only stick to the bottom (`position: sticky`) when a step is taller than the window, and only then does a short fade above them show that more is scrolling underneath (the same for the phone bar). On phones they stay in a bottom bar, and the flow is a full-screen sheet (no rail). Every choice is kept going back and forth. Nothing is built until the last step.
  1. **What should your bot do?** One big box with no resize handle: it grows with the text from about 4 lines to half the window, then scrolls. Example chips. Enter continues.
  2. **Choose how your bot appears in Discord.** "This changes how your bot looks and how people talk to it in Discord. You can switch later." (The bot isn't named yet, so the title doesn't use a name; the examples use the suggested one.) Camel's app is pre-selected and marked Recommended. Picking your own app adds a step: the dots go from 3 to 4 right away.
     - **One preview, the picked option only.** One Discord window (about 260 px, messages bottom-aligned under one earlier message, so it's never empty) plays four scenes at a human pace (typing about 60 ms a character, holds on each moment, about 2.5 s on the end, then a short crossfade). Text tabs above it, like Discord's own ("Commands · Chatting · Profile · DMs" on a thin line, the active one bright, the others muted), jump to a scene, also with the arrow keys. The active tab's underline is the progress: it fills over the scene, then the next tab takes over. Hovering or focusing holds on the current scene: it plays to its end and waits, with the line full (no "Paused" label). Picking the other card switches the window to that option, keeping the scene. What differs gets a soft blurple outline and a small inline label; there's no caption under the window.
       1. **Commands:** "/" opens Discord's picker; the command is listed under camel (`/quizzy trivia`) or under Quizzy (`/trivia`), and the reply comes from camel or Quizzy.
       2. **Chatting:** on Camel's app people start with its name ("quizzy, trivia"); on your own app they @mention it through Discord's member autocomplete, which makes the @Quizzy pill. The reply comes from camel or Quizzy.
       3. **Profile:** clicking its name opens Discord's profile popout beside it: camel's (the same for every Camel bot) or Quizzy's own picture, About me and custom status ("🎯 Playing trivia"). The label sits on the card's edge.
       4. **DMs:** a DM with Quizzy, or with camel, which passes it to the Camel bot used last (said once, in the label on the reply).

       Reduced motion shows each scene's end frame, with the tabs only. The earlier variants (two previews side by side, two lanes at once) were dropped: the owner dislikes two previews animating together.

     - **Layout (decided):** from 1100 px wide, the cards stack on the left (360 px) with "See every difference ›" and Back and Continue under them, and the tabs and preview on the right; it fits without scrolling at 1280×720, 1440×900 and 1920×1080. Below 1100 px and on phones it's one column: tabs and preview, then the two cards (side by side, stacked on phones), then Back and Continue.
     - **The cards**, three short facts each, with commands as Discord slash-command chips: Camel's app: "Replies as camel" · "Commands like /quizzy trivia" · "Ready now, nothing to set up". Your own app: "Replies with its own name and picture" · "Commands like /trivia" · "About 5 minutes on Discord's developer site. We walk you through it." After a token check, the last line reads "Connected: Quizzy ✓" with the app's current name. Commands always use the cleaned name ("Dicey Bot" → `/dicey-bot`).
     - **See every difference ›** sits right under the cards (never under the button bar) and opens the comparison: the four that matter most first (who replies, slash commands, talking to it, setup and upkeep), then **More differences** (its profile, direct messages, adding it to a server, sharing a server with other Camel bots). Each row has a plain label, then for each option a small Discord-style example (author row, chips and pills, a profile mini-card, a DM list row, a member row) and one sentence. The column headers stick while it scrolls. Two columns on desktop, stacked on phones.

  3. **Connect your Discord app** (your own app only), below.
  4. **Name your bot**, below. The button is **Create mochi**; then the chat opens with mochi focused and camel-builder building it.
- **From the chat.** "Make a bot that…" still works without leaving the chat: camel-builder names it and builds it on Camel's app; its picture card says "Shown in Camel only. **Use my own app instead**", which opens the connect step for that bot. Asking "@penny use my own Discord app" offers **Use my own app**.
- **Connect your Discord app.** You only give Camel the bot token; Camel sets the app's interactions endpoint itself.
  - Three short steps, always visible: **Create an application** (New Application in the Developer Portal ↗, name it Mochi), **Copy its bot token** (Bot → Reset Token → Copy, with **How do I find my token?** one click away), **Paste it here**. The field says "🔒 Kept secret. camel-builder never sees it."
  - The token is checked as it's pasted, or about 300 ms after typing stops when it looks like a token (the dots stay, with a spinner; POST /api/apps/check, nothing saved). There's no Check button: **Continue** is enabled as soon as the field has text and checks it before moving on, and Enter (the keyboard's "Go") does the same. When it works, steps 1 and 2 tick themselves and step 3 shows "Found Mochi APP" with the avatar read from Discord.
  - Only when they apply: **Requires OAuth2 Code Grant** turns the card amber, explains that adding it to servers won't work until it's switched off on the Bot page (**check again**), and the button says **Continue anyway**. Message Content off shows **Turn it on** only for bots that read ordinary messages (judged from the description: a dice bot that uses commands doesn't need it). If a bot needs it later, camel-builder offers **Turn on Message Content** in the chat.
  - A found or failed check is kept when going back and forth. "Or use one you connected before: Pebble" replaces the steps with "Using Pebble, which you connected before.", the found card and **Use a different app**; step 2's title then uses the bot's final name ("Pick how Pebble shows up"). **Use Camel's app instead** is a text link under the steps.
- **Name your bot.** "We suggested one. Change it if you like." Live previews carry the explanation, updating as you type or pick:
  - Camel's app: **In Discord**, a small window where the command picker shows `/quizzy trivia` (the name highlighted), a message "quizzy, trivia" (the name highlighted), and the reply from **camel** with camel's mark and the label "replies come from camel"; **In Camel**, the bot's picture and name as in the side nav. One line under them: "Your picture shows in Camel. In Discord, quizzy's replies come from camel." The rules (lowercase, reserved names, a clash with another of your bots) only show when broken, with a one-click fix.
  - Your own app: name and picture prefilled from Discord; changes update Discord too. One **In Discord** preview: `/trivia` listed under the bot's own name and picture, and its reply ("your bot's own name and picture"). No throttle note on first create; if Discord says it's too soon, a friendly message with **Keep Quizzy**. About me and custom status live in the bot's Settings later (**More profile options**).
- **Your own app, after that.**
  - **Token card.** When an own app's token needs replacing, camel-builder shows a private token card. Pasting a token into a message box opens that card instead.
  - **No list of apps.** An app shows where it's used: a bot's Settings shows the app it runs on, and the Switch app picker lists all of them. Connecting one happens in a bot's context (the create flow, **Change → Connect another app**, "Use my own app" in the chat, or a token pasted into the chat).
  - **Switching: the Switch app picker** (Settings → Discord app → **Change**). It lists Camel's app and every app you connected; the current one is tagged **Now**.
    - One app runs one bot: an app that runs another bot says "Runs quizzy. One app runs one bot." and can't be picked.
    - An unused app whose token stopped working is tagged **Needs a new token**; picking it opens a private token box in its row (`PUT /api/apps/{id}/token`), and it can be picked once Discord accepts the token.
    - Each unused app has **Disconnect**, confirmed in its row ("Its commands are cleared. You can connect it again with its token."). No ⋯ menu inside the dialog: the dialog cut it off.
    - **Connect another app** opens the connect step. At 5 apps it's greyed out: "You have 5 apps, the most one account can have. Disconnect one you don't use first."
    - **Picking asks first**, in plain words: "Move mochi to Pebble?" · "Replies come from Pebble instead of camel." · "Commands change from `/mochi roll` to `/roll`." · "mochi takes Pebble's name and picture, in Camel too." (or, back to Camel's app, "Its name becomes pebble, in lowercase, because it's also the command.") · "It keeps its channels. Pebble isn't in Dice Goblins yet: you'll add it next." · "Helper Bot stays connected, free for another bot." The button says **Switch to Pebble**.
    - Then, as before, each server the new app isn't in yet gets **Add to server ↗**. After moving off one of your apps: "Helper Bot is free now. **Disconnect it**".
  - **Its profile.** Name and Picture in Settings change Discord too: "Changes it in Discord too. Discord allows about two name changes an hour.", with Discord's wait message ("Discord limits how often a bot's name can change. Try again in 58 minutes.") when it's too soon. A small **More profile options** link shows About me and custom status (placeholder like "🎯 Playing trivia"), with **Save to Discord**. While Discord isn't accepting its token, they're locked: "You can change it once Discord accepts its token again."
  - **The 5-app limit** also shows in the create flow's connect step, as a notice (the layout is unchanged): "You've connected 5 Discord apps, the most one account can have. Use one you connected before, or Camel's app instead. To free one up, open a bot's Settings and click Change next to its Discord app." Continue stays off unless you pick one you connected before.
- **One name per bot (decided).** A bot on its own app uses its Discord name and picture in Camel too, and edits sync both ways (`PATCH /api/apps/{id}` for the Discord side). Moving a bot onto an app takes the app's name and picture; moving back to Camel's app keeps the name, lowercased. Camel's app: the name is the command, and the picture only shows in Camel. A read-only "Change it in Discord ↗" stays the fallback if Discord editing ever fails.
- **The account menu** (your avatar at the bottom of the rail; no gear and no Settings dialog): your name, "Signed in with Discord", and **Sign out**. That's all the API has at the account level (`GET /api/me`, `POST /auth/logout`). Each bot's settings live on its page.
- **Agent access was dropped on purpose (2026-10-08).** Add it back only if the backend gets user-facing grants.
- **No bot description editing.** What a bot does changes only through the chat (`PATCH /api/bots/{id}` takes a `description`, but it isn't shown).
- **Plain labels and one demo label.** The "Demo mode" pill covers the create flow; dialogs that look final (publish, add to Discord) keep a short demo note.

**Progressive disclosure** (show what this moment needs; keep the rest one click away):

- The create flow asks one thing per step; the connect step only appears for your own app.
- App choice: three short sentences per choice and one scene at a time; the full trade-offs are behind **See every difference**.
- Connect: **How do I find my token?** folded; the result, Code Grant and Message Content notes only after the check and only when they apply; Message Content only for bots that read ordinary messages; "use one you connected before" only with a free app.
- Name: no throttle note on first create; About me and status moved out of the flow; **Upload a picture** opens the samples.
- Side panel: one header row; the pin inside the ▾ menu; **Reset test data** in a ⋯ menu once there's test data; the "only you see this" note as a lock tooltip; **Add to Discord** after the first test reply.
- Chat: build steps folded into one line; bot cards turn into a status line once live.
- Dashboard: stats once used; a problems chip only when there are problems; a notice above the tabs only when something stops the bot answering; Versions from v2; pause, download and delete under **More**.
- A bot's Settings: rarely used app actions in a **⋯** menu; About me and custom status behind **More profile options**; Message Content only when it matters.
- The Switch app picker: a token box only in the row you pick; Disconnect asks in its row; "Pebble is free now" only after moving off it.

Decisions made in these passes (worth a second look):

- The test channel shows replies from **camel**, as Discord will. The bot's own name and emoji only appear in our chrome.
- **Turn it on** (Message Content) and profile edits made before **Create** are applied at Create, since the app is only connected then.
- Emoji colours and pictures for bots on Camel's app are prototype-only: the API stores `avatarEmoji`.
- Whether a bot "reads ordinary messages" is guessed from its description; the real check could come from its manifest (does it handle `message` events?).
- The which-bot card offers **All bots**; with per-bot agents that means one change per bot (backend fan-out).
- In the Switch app picker, an app in use says "Runs <bot>". With one name per bot that's often the app's own name ("Pebble · Runs Pebble"); it's still true, but worth a look.
- An app whose token stopped working while it runs a bot is fixed from that bot's dashboard notice, not the picker (it can't be picked anyway).

## Trade-offs shown to people

What the bot can do is the same either way. We don't promise extra Discord permissions for own apps.

- **Camel's app**
  - Pros: ready in one click; no Discord setup and no token to look after; Camel handles Discord's approvals.
  - Cons:
    - In Discord it shows up as "camel": camel's name, picture and member-list entry, not your bot's.
    - People start messages with its name (`mochi, roll`), and its commands sit under its name (`/mochi roll`).
    - Its name must be unused by other Camel bots in that server.
    - DMs to camel go to whichever Camel bot that person used last.
    - It shares one Discord app with other people's bots, so if Discord limits that app, every Camel bot feels it.
- **Your own app**
  - Pros: your bot's own name, picture and profile; people @mention it directly; top-level commands (`/roll`); DMs go straight to it; independent of other bots.
  - Cons: you create it in the Developer Portal and give Camel its token; if you reset the token in Discord, you update it in Camel; past 100 servers you handle Discord's verification yourself.

The choices show three plain sentences each; **See every difference** shows every row with a small Discord-style example and one sentence per option: who replies, slash commands, talking to it, its profile, direct messages, adding it to a server, setup and upkeep, sharing a server with other Camel bots.

## How the UI maps to the new API

| UI                             | Backed by (`openapi.json`, `src/`)                                                                                                                                 | Notes                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Your bots, statuses            | `GET /api/bots`: `status` (`draft`, `live`, `paused`, `error`), `releasedVersion`, `draftChanged`, `bindings`                                                      | `error` ("its latest event failed") isn't shown; it could use the yellow dot |
| New bot (the create flow)      | `POST /api/bots` (`name`, `description`) creates the bot and its builder agent; own app: `POST /api/apps/check`, `POST /api/apps`, `PUT /api/bots/{id}/app`        | Names suggested like `web/src/lib/naming.ts`; see the open question below    |
| Chat with camel-builder        | `POST /api/bots/{id}/builder/session`: one camelRun agent per bot                                                                                                  | One chat over per-bot agents; "All bots" fans out                            |
| Builder work line              | Builder tools `list_files`, `read_file`, `write_file`, `check`, `preview`, `logs`                                                                                  | Labels like `web/src/lib/steps.ts`                                           |
| Test channel                   | `POST /api/bots/{id}/preview` (`message`, `command`, `interaction`); actions `reply`, `send`, `edit`, `react`; `DELETE /api/bots/{id}/preview` resets              | The scratch database persists between previews                               |
| Slash commands                 | Manifest commands, one top-level command per bot (`/mochi roll`)                                                                                                   | Discord's limits (100 bots per server) are checked at release                |
| Publish, versions, roll back   | `POST /release`, `GET /versions`, `POST /rollback`                                                                                                                 | No uncertain-publish state in the new API                                    |
| Add to Discord                 | `GET /api/guilds` (`canManage`, `botInstalled`), `GET /api/guilds/{id}/channels`, `GET /api/bots/{id}/install` (one authorization), `POST /api/bots/{id}/bindings` | No binding limits or expiry                                                  |
| Remove from a channel          | `DELETE /api/bots/{id}/bindings/{guildId}/{channelId}`                                                                                                             |                                                                              |
| Rename, icon, pause            | `PATCH /api/bots/{id}` (`name`, `avatarEmoji`, `paused`)                                                                                                           | Collisions and reserved names: `src/discord/directory.ts`                    |
| Dashboard                      | `GET /events`, `GET /logs`, `GET /live` (server-sent)                                                                                                              | Stats computed in the browser, like `web/src`                                |
| Download its data              | `GET /api/bots/{id}/export`                                                                                                                                        |                                                                              |
| Delete                         | `DELETE /api/bots/{id}` (`BotStore.destroy`)                                                                                                                       | Erases for good; no pending state                                            |
| Prefix (`m!roll`)              | The edge supports a prefix (`src/discord/directory.ts`)                                                                                                            | Not in the web API (`UpdateBot` has none), so not shown                      |
| Switch app picker, app row     | `GET /api/apps`, `POST /api/apps` (at most 5), `DELETE /api/apps/{id}` (only with no bot), `PUT /api/apps/{id}/token`, `POST /api/apps/{id}/refresh`               | Statuses `ready`, `needs_token`, `disabled`                                  |
| Message Content **Turn it on** | `POST /api/apps/{id}/message-content` (apps in fewer than 100 servers)                                                                                             |                                                                              |
| Own app's profile              | `PATCH /api/apps/{id}` (name, avatar, banner, About me, custom status)                                                                                             | Names change about twice an hour; banner isn't in the prototype              |
| Switch app, Add to server      | `PUT /api/bots/{id}/app` (`appId`, or null for Camel's app); `GET /api/apps/{id}/guilds`; the app's `installUrl`                                                   | Channels are kept; commands move                                             |

## The co-founder note's issues on the rebuild

| #   | Issue                                                                                                         | Status                                                                                                                                                                                                                                          | In the prototype                                                                                                            |
| --- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1   | Several bots in one channel needed generated codes                                                            | **Resolved**: name or prefix at the start, replies, bare `@camel` for the only bot                                                                                                                                                              | "How people use it", test channel, chat replies                                                                             |
| 2   | Slash commands under generated names                                                                          | **Resolved for Camel's app**: `/mochi roll`                                                                                                                                                                                                     | Slash suggestions in the test channel                                                                                       |
| 3   | Only @mentions and slash commands                                                                             | **Partly**: buttons, selects, modals, DMs, every message in bound channels and schedules work; member joins and reactions don't (the edge's intents are only GUILDS, GUILD_MESSAGES, DIRECT_MESSAGES and MESSAGE_CONTENT, `src/discord/api.ts`) | Buttons, selects, reactions sent by bots, schedules. Welcome bots use a command (`/penny welcome`), as in the real examples |
| 4   | Own bot's name and picture from Camel                                                                         | **Resolved**: `PATCH /api/apps/{id}` changes name, avatar, banner, About me and status on Discord (names about twice an hour)                                                                                                                   | Prefilled from Discord in the create flow; Name, Picture and More profile options in Settings; Discord's wait message       |
| 5   | Playground forgot everything                                                                                  | **Resolved**: the preview database persists, with Reset test data                                                                                                                                                                               | Test channels remember until reset                                                                                          |
| 6   | One builder agent per bot                                                                                     | Unchanged, by design                                                                                                                                                                                                                            | One chat over per-bot agents                                                                                                |
| 7   | Server connections expired, and own bots paused after a restart                                               | **Resolved**: `discord_bindings` has no expiry, and own apps have no paused state (only `ready`, `needs_token`, `disabled`)                                                                                                                     | No expiry or paused states                                                                                                  |
| 8   | camel-builder can't ask for a bot token securely                                                              | **Partly**: the web flow takes the token (`POST /api/apps/check`, `POST /api/apps`); camel-builder has no tool to ask for it                                                                                                                    | The connect step; the chat's token card (for a new token) is still ahead of the backend                                     |
| 9   | Other bring-your-own gaps: no reason for `revoked`, a new token drops channels, a removed app can't come back | **Resolved**: `needs_token` with `statusDetail`; `PUT /api/apps/{id}/token` keeps everything; a disconnected app can be connected again                                                                                                         | Needs a new token, with the reason; channels kept after a new token                                                         |

## Open backend questions

- **What does creating a bot need?** The flow knows the app choice and the name (and, for your own app, a checked token and any profile edits) before the first build, but `POST /api/bots` takes only `name` and `description`. Today that's five calls in order: `POST /api/apps`, `PATCH /api/apps/{id}`, `POST /api/apps/{id}/message-content`, `POST /api/bots`, `PUT /api/bots/{id}/app`. Should `POST /api/bots` take an `appId` (so the bot never exists on Camel's app, and a shared-app name check doesn't apply), and should it reject names outside the shared app's pattern and reserved list up front?
- Should the token be connected on **Continue** in step 3 (so **Turn it on** and profile edits apply right away), at the cost of a connected app if the user then leaves the flow?
- One name per bot: the real web app keeps a separate Camel name for own-app bots ("mochi keeps its name in camel bots"); the decided design syncs them. The backend needs to rename the bot when the app's name changes (and the reverse).
- Message Content: can the backend tell whether a bot reads ordinary messages (from its manifest), so the notice only shows when it matters?
- What makes an app `disabled`, and what should its owner do?
- Should the check warn about an app whose interactions endpoint points elsewhere (`endpointElsewhere`), as the real dialog does? The prototype doesn't show it.

## Not in the prototype

- The `error` status, a prefix setting, DMs and thread handling in the UI, editing schedules, and the code viewer (the real app has one).
- An own app's banner, the "connects elsewhere" warning, real picture uploads (sample pictures only), and "Start from one of my bots" (the API can't copy a bot).
- A light theme. Phones: the create flow (a full-screen sheet), the chat, the test channel (full screen from **Try**), a dashboard's tabs, Settings, the account menu and the Switch app picker work; the rest of the dashboard (Activity rows overflow sideways) and other dialogs aren't tuned for phones yet.
