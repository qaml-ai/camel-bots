# Guides only read_guide gives

Sections here are guide text no prompt includes; src/api/guides.ts says which topic each belongs to.

## Messages
<!-- index: messages: before writing or changing a `message` handler -->

- Ordinary messages require a `message` handler; commands, buttons, and forms do not.
- In its channels/threads a bot gets every message. A bot answering only when addressed sets `messageEvents: "addressed"`: only those come (`mentionsBot`: mention, name/prefix, reply, or DM); others cost nothing. Whole-channel handlers (filter, counter, XP) are exceptions: note why in `NOTES.md`, and skip `if (event.message.forOtherBot) return;`.
- Other bots/webhooks require `hearBots: true` (`"camel"` for camel bots only), setting `event.message.fromBot` (`camelBot`, `depth`), never self. Loop guard: depth >= 3 dropped; > 20 bot msgs/min/channel or > 6 bot-to-bot pauses 5m. Preview: `{ kind: "message", content: "hello", as: "pip", depth }` (`not_delivered` if blocked).
- Voice messages: `content: ""` + one `voice` attachment.
- **DMs (camel app)**: need `dmChat: true` (+ `message` handler; for 1:1 chat, not reminders). Users switch via **Talk to mochi**, **Chat in DMs**, or replying once. Prefixed `-# mochi` (`· can't read replies` without `dmChat`), 1 fewer layout component, max 4 rows. Own app: unaffected.
- Own app without Message Content: unaddressed preview messages arrive blank.
- **All channels**: every viewable channel/thread (own-app default until channels picked). Enable only when asked (Manage Server): own app `add_all_channels`; camel app `request_install` (`allChannels`) or `/camel add bot:<name> all_channels:True`. Revert via `uninstall` (`channel: "all"`), then add channels.
- Preview both an addressed message ("mochi, roll" or `replyTo`) and an unaddressed one.

## Messages and mentions

`ctx.reply`, `ctx.discord.send`, and `ctx.discord.edit` take a string, content/embeds/components, or a layout. Role pings use `pingRoles: [roleId]` + `<@&roleId>`:

```ts
await ctx.discord.send(channel, { content: `<@&${roleId}> An alert needs your attention.`, pingRoles: [roleId] });
```

No capability needed; max 10 role ids (deduped; invalid fails; no `@everyone`/DMs; edits don't re-ping; personas keep only mentionable roles). `mentionRoles: true`: bot-wide role pings; `mentionEveryone: true`: `@everyone`/`@here` (3/ch/hr; never personas). `getRole(guild, role)` returns `{ id, name, mentionable } | null`; `listRoles` needs `roles` or `moderation`.

## Owner DMs

`ctx.discord.dm(user, message, options?)` needs `messages`, except a Chat in DMs click or a server owner (pass `{ guild }` from timers; 1/10m cooldown per bot and owner across restarts). Ordinary DM limits still apply.

## Previews
<!-- index: drafts: open_bot, check, save, preview kinds/options, preview_data, logs, versions -->

Send only fields for the tested event; read manifest/prior actions for names and ids.

- Message: `{ kind: "message", content: "hello" }` (non-empty text, or `attachments`; `as: "pip"` only with `hearBots`).
- Command: `{ kind: "command", command: "settings", options: { role: "Moderator" } }` (no `/`; omit `as` for owner, `alex`/`sam` for member paths).
- Button/select: `{ kind: "interaction", customId: "ticket:open", messageId: "<id>" }` (+ `values` for selects; omit form maps).
- Form: `{ kind: "interaction", customId: "apply", fields: { reason: "test" } }` (`fields`/`selected`/`checked` by manifest field ids; button forms add `modal` + `messageId`). Never send empty maps to open a form.
- Test-server defaults: people `you`/`alex`/`sam`; roles `Moderator`/`Member`; channels `try`/`general` (never invent roles like Staff).
- Schedule: name from `preview_transcript`; alarms fire once (re-set before re-testing). Fix missing inputs on refusal; never repeat invalid calls.

## Deciding with ctx.decide: moderation, classifying, routing
<!-- index: ai: before using ctx.ai, .decide, .transcribe, .images or .fetch -->

Use `ctx.decide` (not `ctx.ai`) for typed decisions (moderate, classify, route, triage, score): ~0.3s, cheap, calibrated probabilities. Batch all questions in one call; reserve `ctx.ai` for prose.

```ts
// One state: up to 32 questions by id. A state is text or JSON, 64,000 characters at most.
ctx.decide({ state: "text or JSON", questions: {
  spam: { type: "noul", instructions: "It is spam.", criteria: { true: "ads, scams", false: "normal chat" } }, // criteria optional
  topic: { type: "choice", instructions: "Its topic.", criteria: { billing: "payments", bug: "", other: "" } }, // 2-255 options
  urgency: { type: "score", instructions: "How urgent.", criteria: ["low", "medium", "high"] }, // 2-10 levels, lowest first
} });
// → { answers: {
//   spam: { type: "noul", noul: 0.97 },  // the probability it is true
//   topic: { type: "choice", choice: "bug", confidence: 0.8, probabilities: { billing: 0.1, bug: 0.8, other: 0.1 } },
//   urgency: { type: "score", score: 1.4, confidence: 0.6, probabilities: [0.1, 0.4, 0.5] } } } // score: expected level, 0 = first
// Up to 100 states, answered in parallel, in order; one failing doesn't fail the others (and isn't billed):
ctx.decide({ items: [{ state: "first", questions: RULES }, { state: "second", questions: RULES }] });
// → { results: [{ answers: { … as above } }, { error: { message: "…" } }] }
```

- A moderation bot is `ctx.decide` on each message with one `noul` question per rule (toxic, spam, scam links) and `messages: true` in its manifest: delete above a threshold, and post to a mod-log channel for the middle.
- A moderation bot starts from the `moderation` template (`use_template`), and changes its rules to fit.
- Thresholds (delete above 0.9, flag 0.5 to 0.9): tune from preview logs (`camel: ctx.decide …`). For `{ items }` backlogs, check `result.error` before `result.answers`.
- Allowance: $0.25/bot/UTC day first, then bot AI budget (previews use builder budget). Exhaustion sets `error.limit === "day"`, and `error.backAt` (epoch ms) when the platform knows when AI comes back (agents: `error.code === "budget"`, `error.limit: "day" | "turn"`, or `stopped === "budget"` + `stoppedBy`).
- Cards/banners/charts: `ctx.images.renderSvg(svg, { width?, height?, background?, name? })` or `encodePng({ width, height, rgba, name? })` (free PNGs, no JS encoders; `<image href>` takes `data:` PNG/JPEG, `asset:`, `pic_` ids and avatars, no other URLs/DOCTYPE; max 256 KiB, 2048px, 16/event).

## Limits
<!-- index: limits: before saying it can't: camel-bots and Discord limits, API keys -->

Check the SDK before refusing. Most gaps are camel-bots', not Discord's: say "camel-bots can't do that yet", offer the closest alternative, and offer `report_issue` (feedback) if asked again. Never blame Discord.

camel-bots limits (Discord allows):
- No YouTube/Spotify/SoundCloud voice streaming (no DRM workarounds). Offer `/play` for owner-licensed MP3/Ogg Opus/WAV files or links (`playAudio`), or a SQL link queue.
- No creating custom emojis/stickers from scratch; no runtime rotating presence (`update_app_profile` for static own-app status). `userInstall` needs an own app (reply-only). File URLs expire (~1d). `listMembers`/joins need `members: true` (use `getServer` for counts).

Discord limits: 25 options/command, 25 choices/option, 2,000 chars/msg, 5 rows; bulk delete < 14d; cannot act on server owner or >= bot role; DMs fail if closed.

Camel's app only: DMs to the owner, the server owner (once per 10 minutes) and people who used the bot in 7 days;
20 an hour, 100 a day, no server invites; 10 kicks or bans an hour, 30 a day. Own apps: none.

Possible (do not refuse): delete/purge (`messages: true`), modals, reaction roles, nicknames/timeouts, `getServer`, `listMembers`/`members`, avatars, `invites`, `audit`/anti-nuke, `voice` events, categories/voice channels, 100 grouped commands, ticket channels/threads, `history`, bot/app profiles, reposting <= 20 MiB (`ctx.fetch`), and `ctx.files`.

## Server, voice, boosts, invites and the audit log
<!-- index: moderation: before kicks, bans, timeouts, roles, reactions, members, purges, boosts, invites, audit log -->

- `botRole(guild?)` -> `{ id, name, position } | null` (`roles`/`moderation`; compare vs `listRoles`/`fetchMember`).
- `getServer(g?)`: name, icon, owner, `members`, `online`, `boosts`, `level` (no flag). `listMembers(g?, { limit: 1000, after })` needs `members: true` (no `member` handler needed).
- `listChannels(g?)`, `memberPermissions(g, user, ch?)`, `leaveServer(g)`, `moveMember(g, user, voiceCh | null)` (`moveMembers: true`).
- `voice: true` + `voice`: `action` (`join`/`leave`/`move`), `channel`, `from` (dedupe joins on restarts).
- `boosts: true` + `boost`: `event.boost.count`, `level` (needs system boost messages; no unboost).
- `invites: true` (Manage Server): `listInvites(g?)` (`code`, `inviter`, `uses`; diff on join).
- `audit: true` (View Audit Log): `audit` (`entry.action`, `user`, `target`) + `fetchAuditLog(g?, { action, user, limit })`. Anti-nuke: count deletes/bans per `entry.user`/min, act with `moderation`/`roles`.
- `createChannel({ type: "category" | "voice" | "stage" | "announcement" | "forum", category? })`. Previews: `voice`, `boost`, `audit`.

## Adding people to servers
<!-- index: join-servers: before adding consenting people to servers: authorize links, join buttons; own apps only -->

- Own apps only (`joinServers: true` + client secret/redirect via `request_client_secret`; offer `request_bot_token` on camel app).
- `const { url } = await ctx.discord.authorizeLink({ data: guild })` (30m expiry): send as link button (`url`); works in `userInstall`. Approval runs `authorized` (`event.user`, `event.data`; no `ctx.reply`, use DM/channel send).
- `addToServer(guild, userId, { roles })` (`added: false` if present). Limits: 10/m; > 50/10m pauses 30m; expires 30d unused or on revoke. Consent only—name target server; never mass-add/re-add leavers. Preview: `{ kind: "authorized", content, as }`.

## Roblox
<!-- index: roblox: Roblox verification, ranks, groups, games, ER:LC -->

- Use `ctx.roblox` (or the `roblox` template via `use_template`), never `ctx.fetch` to `roblox.com`/`roproxy` (cached/rate-limited; throws retryable `"try again in N s"` / outage errors when upstream is busy — never treat transient errors as "not in group" or remove roles on that basis).
- Reads (numeric ids, `null` if missing): `user(id | name)`, `users(ids)` (max 100), `avatar(id, { type: "headshot" | "bust" | "full", size })`, `groups(id)`, `rank(id, groupId)`, `group(id)` (w/ `roles`), `game(universeId)` or `game(placeId, { place: true })`.
- Verify via `ctx.roblox.linked(event.user)` (`{ id, name, displayName } | null`, never DIY codes, passwords, or browser cookies). If null: ephemeral reply with link button `await ctx.roblox.linkUrl()` + "Done" button. Preview: everyone links to id `1`. Rank sync: page `listMembers` (`members: true`), diff `linked` + `rank`, and preserve roles on transient upstream failures. The `roblox` template includes `/roblox setup` and read-only `/roblox status [member]` diagnostics for group, bindings, Discord permissions/hierarchy, last successful sync, and optional ranking credentials.
- Supported scope & manual fallback: do **not** scrape Roblox pages, ask for `.ROBLOSECURITY` cookies, proxy unauthenticated web APIs, or automate friends/followers/following lists or automated background-check scoring (Roblox's social-list endpoints are cookie-gated, not supported Open Cloud reads). Keep ordinary public profile links (`https://www.roblox.com/users/{id}/profile`) in `/roblox whois` or `/roblox status` so staff can review profiles manually.
- Ranks (optional, narrowly scoped Open Cloud): `robloxRanks: true` + `setRank(groupId, robloxUserId, "Officer" | 100, { reason, guild?, secret? })` using `ROBLOX_API_KEY` (`group:write` only via `request_bot_secret`, never cookies or broader scopes). No rank 0/255 or >= key owner. Limits: 120/m; > 60/10m pauses 30m. Staff-gate (`requires`) and log changes.
- ER:LC: `const s = ctx.roblox.erlc()` (`ERLC_SERVER_KEY` via `request_bot_secret`; never `ctx.fetch` to PRC/erlc.gg): `server()`, `players()`, `queue()`, `staff()`, `vehicles()`, `logs()`, `joinLogs()`, `killLogs()`, `commandLogs()`, `modCalls()`.
- ER:LC events: `erlc: { events: ["join", "leave"] }` + `erlc` handler (`event.entries`). Preview: `{ kind: "erlc", content: ":h hi" }` or `action`. `s.command(..., { reason })` needs `erlcCommands: true` (1/5s/server; staff-gated). Other RP APIs use `ctx.fetch` + secret.

## Twitch alerts
<!-- index: twitch: before a Twitch bot: go-live alerts, reads -->

- Uses camel's Twitch app: no keys, no `ctx.fetch`, no polling. Manifest `twitch: { channels: ["shroud"], events: ["online", "offline"] }` (`online` default) + `twitch` handler.
- Dynamic: `twitch: {}` + `ctx.twitch.follow(login)` / `unfollow` / `following()` (`status: "pending"` ~1m). Up to 100 channels/bot, 300/owner. Other people's servers and DMs share 50 per bot and 150 across the owner's bots.
- No guild/channel/user (`ctx.reply` throws): store channel/role in `ctx.sql`, post via `ctx.discord.send`. Event: `action`, `streamer` (`login`, `name`, `url`, `avatar`), `stream` (`title`, `game`, `thumbnail`, `startedAt`, `type: "live"`); fallback `ctx.twitch.stream(login)` if title/game missing.
- Post layout/embed + `stream.thumbnail` + link button to `streamer.url`; `pingRoles: [roleId]` + `<@&roleId>`. Dedupe repeats within 10m.
- Reads (60/m/bot, cached): `channel`, `stream`, `clips(login, { days, limit })`, `videos(login, { type, limit })`. Preview: `{ kind: "twitch", content: "<login>", action: "online" | "offline" }`.

## Tickets
<!-- index: channels: before threads/channels (tickets), history, page commands -->

Use private threads (`createThread`; close via `editThread(id, { archived, locked })`) or private channels (`createChannel` w/ `members`, `roles`, `permissions`; `roles: true` unlocks `addMember`/`removeMember`/`setPermissions`). Bot-created threads/channels hear all messages. Pick one style and stay consistent.

## Commands and forms a page sets

- `ui.methods` (owner/guildAdmin) manage per-server commands/forms for `call.guild.id` (save rows first; max 20/hr/server; manifest wins; previews don't push):
  - `setServerCommands([{ name, description, ephemeral?, form? }])` (max 10, no options, no manifest collision; `form` opens modal with submit `customId: "/" + name`).
  - `setServerForms({ "ticket-support": { title, fields } })` (max 10; code-named `ticket-<id>`; set before buttons/selects reference `modal`).
- `<Modal of={bot.data("form", { id: row.id })} />` (`live` in `Form`) previews Discord modals. Ticket UI: panel `Window` lists categories (`opens="category"`), category `Window` edits questions (`FieldList` + live `Modal`), save calls `setServerForms`.

## Outside APIs and their keys

- Store API keys via `request_bot_secret` (max 25/bot), never in chat, code, `NOTES.md`, or data. Set `hosts` (e.g. `["api.stripe.com"]`; required on shared bots; `inBody` only if API requires key in body).
- Read `ctx.secrets.STRIPE_KEY` (check undefined and direct user to bot page). Substituted only by `ctx.fetch` (URL/headers; `"Basic " + id + ":" + secret` auto-encoded) or `ctx.crypto.hmac`; echoed keys redacted. Previews use live secrets.

## Forms from selects
<!-- index: replies: before rich replies: sends, edits, embeds, buttons, selects, forms, panels, files -->

- `type: "select"` takes `disabled` + <= 25 `options` (`label`, `value`, `description?`, `default?`, `emoji?` Unicode or `<:name:id>` from `listEmojis()`; modal selects support `emoji` too). Use for bottom-sheet/icon pickers.
- Any select (`select`, `userSelect`, `roleSelect`, `channelSelect`) takes `modal: "<name>"`; submit carries `customId`, `values`, and fields (`customId` + modal + longest value <= ~90 chars). Preview with `customId`, `modal`, `values`, `fields`.
- Buttons, selects and form submits carry `event.permissions`: the presser's channel permissions by name, all for
  the owner or an Administrator, absent in DMs. Check these before a restricted action; no lookup or manifest flag.

## Chat in DMs

With `dmChat: true`, add `{ type: "button", dm: true }` (`label: "Chat in DMs"`, `customId: "dm"` default; no `url`/`modal`) on server greeting/help messages unless told not to. Click opens DM and fires `dmOpened: true`: greet via `ctx.discord.dm(event.user.id, ...)` (no `messages: true` needed; `ctx.reply` stays in server). Own app: plain button (warns). Preview with `customId` + `messageId`.

## User installs

- Own app only: `userInstall: true` on a command enables "Add to my apps" (any server/DM/group DM; incompatible with `requires`; never on camel app—offer `request_bot_token` + `switch_app`).
- When `event.context === "user"`, only `ctx.reply` and editing/deleting its own message work; other `ctx.discord` calls throw. Make self-contained. Preview with `userInstall: true`; share `userInstallUrl`.

## DMs with camelBot
<!-- index: conversation: which bot, ask_user, unanswered cards, DMs, ChatGPT, workers for several bots -->

- One DM chat holds you and every camel bot; people talk to one at a time. Chatting in DMs needs a bot's `dmChat`, not a server. Reach bots via **Try it here**, **Talk to mochi**, replying, or **Chat in DMs**. Never say it needs a server for that.
- You get only what is sent to you: never what bots send or get. `<dm>` names who they talked to, last bot, and whose each bot is (names are unique only per person). If a message clearly continues a bot's chat, say so and point them to **Talk to mochi** on its message; you can't switch them or add buttons.

## Talking in voice
<!-- index: voice: before voice: listen, ctx.voice, realtime model, persona, transcripts -->

`listen: true` requests Connect; `speak: true` adds Speak. A realtime model hears and answers calls.

- **Persona**: name/description + **first agent's instructions** + join `style`. Delegates facts/web/data/tools to that agent (key `voice-<server>`).
- **Auto-join**: `autoJoin: true` (default for talking bots) or `[channelIds]`; joins when a user enters, leaves alone, waits 10m after `/leave`.
- **Control**: `ctx.voice.join(channelId?, options?)` (defaults to caller's channel; posts listening notice), `leave(guild?)`, `list()`, `channelOf(user, guild?)`. Catch throws and reply with the message.
- **Options**: `voice`, `style`, `bargeIn: false`, `pauseMs`, `language`, `vocabulary`, `only`, `ignore`; manifest `wakeWords` for groups.
- **`speech` handler**: transcripts (`text`, `user`, `addressed`, `seconds`, `language`, `channel`; no bots). `ctx.reply` writes text chat only.
- **Programmatic**: `ctx.voice.say(text, { interrupt? })`, `prompt(instructions)`, `stop()`.
- **Audio (`playAudio: true`)**: `ctx.voice.play(url | attachment | file, { title?, volume? })` (owner-licensed MP3/Ogg Opus/WAV; no YouTube/Spotify/SoundCloud), `audio.pause()/resume()/skip()/stop()/volume(0..1)/state()`.
- **Removed (check rejects)**: `ctx.voice.converse`, spoken `ctx.reply`, `voiceReplies`, `speechEvents`, `followUpSeconds`.
- **Limits/preview**: leaves after 1m alone, 30m silence, 4h max, or budget exhaustion (speech bills AI; `play` is free). Preview: `{ kind: "speech", content, as }`; live voice test for audio.

## Voice characters
<!-- index: voice-character: before choosing a realtime provider or voice: IDs, previews, library ownership -->

- Set `manifest.voiceCharacter: { provider, id, name, previewUrl, publicOwnerId? }`. Providers: `openai` (default, e.g. `marin`), `gemini` (`Kore`), `grok` (`ara`), `elevenlabs` (library `voice_id` — required for cartoon/character voices; `style` alone won't match). Per-call override: `join(ch, { voice: { ... } })`. Manifest beats Settings → Voice.
- Never invent a voice ID from memory: call `search_voices` (default `elevenlabs`), show 2–3 preview links (or pick if asked), and save `name`, `previewUrl`, `publicOwnerId`. Never request provider keys; try a live voice test.

## Voice bots: characters, hosts, companions
<!-- index: voice-bots: before voice bots (characters, companions, note takers, game hosts): /join, /leave -->

- Talking voice bots start from the `voice` template (`use_template`): edit `lib/voice/persona.ts`, read `lib/voice/README.md`.
- Add `character` (`use_template`) for the same persona in text. Recorders/players have no template.
- If unclear, ask once (`ask_user`): persona, `wakeWords`, `speak` vs listen-only, `autoJoin: true` (default) vs `/join`-only. Always add `/join` (`channelTypes: ["voice"]`, optional) and `/leave`. Preview `/join`; suggest a live voice test.

```ts
export const manifest = {
  listen: true, speak: true, autoJoin: true, wakeWords: ["mochi"],
  agents: { mochi: { instructions: "You are Mochi, a cheerful cat. Short, playful spoken answers." } },
  commands: [
    { name: "join", description: "Join voice", options: [{ name: "channel", type: "channel", channelTypes: ["voice"], description: "Voice channel" }] },
    { name: "leave", description: "Leave voice" },
  ],
} satisfies Manifest;
export default {
  async command(event, ctx) {
    if (event.name === "leave") return ctx.reply((await ctx.voice.leave()).left ? "Bye!" : "Not in voice.");
    try {
      await ctx.voice.join(event.options.channel ? String(event.options.channel) : undefined, { style: "Playful and warm." });
      await ctx.reply("Joined! Say “Mochi” to talk.");
    } catch (error) { await ctx.reply(`Can't join: ${(error as Error).message}`); }
  },
} satisfies Bot;
```

- **Note taker / mod**: `listen: true` only; save `speech` to `ctx.sql`, summarize with `ctx.ai` or moderate in text chat.
- **Game host**: `speak: true`; agent + tools/SQL track scores; set `vocabulary`.
- **Recorder**: `listen: true, recordVoice: true`; `record.start()`/`stop()` -> `rec.files` (~7 MB/hr mixed or `tracks: "speakers"`), `recording` handler for auto-stop (`maxMinutes`, call end); `ctx.transcribe` <= 30m. Remind owner to get consent.
- No scheduled voice announcements without an active call: post to voice text chat instead.

## Templates: bots made of modules
<!-- index: templates: before changing a template bot (bot.ts composing lib/ modules): modules, core's helpers -->

- Template bots compose `lib/<id>/index.ts` modules via `compose([moderation, tickets, custom])` (`lib/core/index.ts`); each exports `defineModule({ id, title, manifest, settings, migrations, message, command, interaction, ... })`. Read `NOTES.md`, module `README.md`, and `lib/core/README.md` first.
- `message` runs in order until one returns `STOP`. Commands route by `event.group`: a preview names a grouped command alone (`command: "panel"`, not "ticket panel") unless ambiguous. One module = ungrouped (`/panel`); 2+ modules = grouped (`/ticket panel`). Buttons route by `<id>:` prefix.
- Modify module behavior changed in that module: its `settings.ts` defaults, then its code (preserve filenames; staff override via `/settings`).
- New features: add a custom module last in `compose([...])`: `defineModule({ id: "custom", ... })` in bot.ts, or `lib/<custom>/index.ts` (`<id>:` customIds, `<id>_` tables, own `group`, check `forOtherBot`/`mentionsBot`).
- Dashboard (`ui/<module>.tsx`): edit directly (never duplicate; never weaken access checks). Missing pages come via `template_updates`.
- Core helpers `(event, ctx, core)`: `await core.settings(guild)`, `core.post({ guild, channel, purpose }, message)`, `core.timers.set({ guild, kind, key, when })` (never `ctx.schedule`), `core.queue.add(guild, kind, items, lane)` (`job`), `core.isStaff(guild, user)` (`staff: true`), `core.cooldown(guild, user, name, ms)`, `core.emit`/`on`, `core.module(id)`.
- Append-only `migrations` (keyed by `guild_id`). `lib/core/` is rarely changed. Use `manifest.config` only for custom modules.

## Inbound webhooks
<!-- index: webhooks: inbound webhooks, signatures -->

Declare `webhooks: [{ name: "github" }]` + `webhook(event, ctx)` (or `ctx.webhooks.create/list/rotate/remove`; names `^[a-z][a-z0-9_-]{0,63}$`). Secret URLs appear on publish/`open_bot`/Settings → Webhooks (never log/post). POST only: 202 queued, 503 paused, 410 unpublished, 404 unknown/rotated, 429 limited.

Event: `name`, `method`, lowercase `headers` (sensitive stripped), `query`, `contentType`, `body`, `rawBody` (`Uint8Array`), `receivedAt` (ms). No guild/channel—post via `ctx.discord.send`.

Limits: 10/bot, 100/owner; 256 KB body, 64 headers/16 KB, 8 KB query; 30/m/hook, 60/m/bot, 120/m/owner or IP; 2k/day/bot, 5k/day/owner; 20 queued/bot. Dedupe retries by provider event id in `ctx.sql`.

Verify signatures on `rawBody` (secret via `request_bot_secret` w/o `hosts`) using `ctx.crypto.hmac("sha256"|"sha1"|"sha512", ctx.secrets.NAME, data)` (<= 1 MB) + `ctx.crypto.timingSafeEqual(a, b)`:

```ts
// GitHub (GITHUB_WEBHOOK_SECRET)
const expected = "sha256=" + await ctx.crypto.hmac("sha256", ctx.secrets.GITHUB_WEBHOOK_SECRET, event.rawBody);
const ok = await ctx.crypto.timingSafeEqual(expected, event.headers["x-hub-signature-256"] ?? "");
// Stripe (STRIPE_WEBHOOK_SECRET, whsec_...)
const parts = (event.headers["stripe-signature"] ?? "").split(",").map(p => p.split("="));
const t = parts.find(([k]) => k === "t")?.[1] ?? "";
if (!/^\d+$/.test(t) || Math.abs(event.receivedAt / 1000 - Number(t)) > 300) return false;
const signed = new Uint8Array(t.length + 1 + event.rawBody.length);
signed.set(Uint8Array.from(t + ".", c => c.charCodeAt(0)));
signed.set(event.rawBody, t.length + 1);
const sig = await ctx.crypto.hmac("sha256", ctx.secrets.STRIPE_WEBHOOK_SECRET, signed);
```

Parse JSON only after verifying. Preview: `{ kind: "webhook", webhook: "github", content: "{}", headers: {...} }`.

## Game servers
<!-- index: games: Minecraft/Bedrock/Source/FiveM -->

`ctx.games.status({ kind, host, port? })` (no flag/key/`ctx.fetch`): `minecraft` (TCP 25565, SRV if `port` omitted), `bedrock` (UDP 19132), `source` (query port 27015, uncompressed), `fivem` (HTTP 30120). Custom ports 1024–65535; hostname/IP only.

```ts
const s = await ctx.games.status({ kind: "minecraft", host: "play.example.com" });
await ctx.reply(s.online ? `${s.motd ?? s.name ?? "Server"}: ${s.players.online}/${s.players.max}` : "Offline.");
```

Returns `{ online, players: { online, max, sample? }, latencyMs, name?, motd?, version?, map?, raw? }` (<= 20 samples, 8 KiB raw, 1024 chars/str). Offline/timeout -> `online: false`; invalid/private IP/rate limits throw (3s max). 45s cache; poll >= 1m. Limits/node: 60/m/bot, 300/m/owner, 1000/m total, 300 uncached/m, 32 in-flight. Free; previews run live.

## Feeds
<!-- index: feeds: RSS/Atom/YouTube -->

Native feeds (no DIY XML polling): manifest `feeds: [{ url, name }]` + `feed(event, ctx)`, or `ctx.feeds.watch/unwatch/list`. Save target channel in storage (no guild/channel on `feed`). YouTube: `https://www.youtube.com/feeds/videos.xml?channel_id=UC...` (channel ID, not `@handle`).

Polled 5–15m (backoff 6h); first poll silent, then <= 10 new items oldest-first (edits ignored; paused skips). `event.feed = { url, name? }`; `event.item = { id, title, link, published, author, summary (<= 4k), image? }` (untrusted). `ctx.feeds.read(url)` -> latest 50 (5m cache). Preview: `{ kind: "feed", feed: "https://..." }`.

Up to 20 subscriptions/bot, 100/owner. Other people's servers and DMs share 10 per bot and 50 across the owner's bots. 30 reads/owner/m, 1 MiB, 30d/1000 seen IDs, public HTTPS <= 3 redirects (HTML/403 fails). Free.

## Digests

Keep per-source bookmarks in `ctx.kv` (last id/time), not "last 24h". On error, keep its bookmark, post others, note failure. Dedupe today's post; advance bookmarks only after send succeeds. For multi-server bots, declare manifest schedules with `scope: "guild"` so each installed server runs in its own isolated 30 s event (`event.guild` set) with deterministic jitter; in long loops check `if (ctx.timeLeftMs() < 5_000)` to save a cursor and continue via `await ctx.schedule.at("job:continue", 1_000, { cursor })`.

## Module example
<!-- index: module: before coding: files, manifest, commands, handlers, events, CPU and time -->

```ts
import type { Bot, Manifest, Tools } from "camel-bots";
export const manifest = {
  commands: [{ name: "roll", description: "Roll a die", options: [{ name: "sides", description: "Sides", type: "integer" }] }],
  schedules: [{ name: "daily", every: "0 9 * * *" }], // cron in UTC, or ms (60000 at least)
} satisfies Manifest;
export default {
  async message(event, ctx) {}, async command(event, ctx) {}, async interaction(event, ctx) {}, async schedule(event, ctx) {},
} satisfies Bot;
```

## Agent example
<!-- index: agents: before conversations (support, channel helpers) or bot tools: agents -->

```ts
export const manifest = {
  agents: { support: { instructions: "You are Acme's support agent.", builtins: ["web"], tools: ["lookup_order"] } },
  messageEvents: "addressed",
} satisfies Manifest;
export const tools = {
  lookup_order: { description: "Find an order", input: { type: "object", properties: { order: { type: "string" } } }, async run(args, ctx, call) {} },
} satisfies Tools;
export default {
  async message(event, ctx) {
    await ctx.agent(event.channel).send(event.message.content, { stream: true });
  },
} satisfies Bot;
```

## Storage calls
<!-- index: storage: before ctx.sql/ctx.kv: API, event transactions, SQL rules, limits, errors -->

- `ctx.sql.exec(sql, ...params)` → `{ changes, lastInsertRowid }`.
- `ctx.sql.query(sql, ...params)` → rows.
- `ctx.sql.batch([{ sql, params? }, ...])` (and `ctx.shared.sql.batch`) → `[{ rows, changes, lastInsertRowid }, ...]`: runs up to 500 statements atomically in one round-trip (prefer over sequential `exec`/`query` loops to stay inside the 30 s event wall limit).
- `ctx.timeLeftMs()`: remaining event wall-time ms (zero RPC cost); in long loops, break when `< 5_000`, save a cursor, and continue in a fresh event with `await ctx.schedule.at("job:continue", 1_000, { cursor })`.
- Events on each database shard run serialized one at a time in an implicit event transaction; `ctx.sql.transaction(async sql => ...)` adds nested savepoints and rolls back on throw (so conditional `UPDATE ... WHERE status = ...` safely prevents races/double-charges without external locks).
- `ctx.kv.get/set/delete/list(prefix)`: JSON values; `list` 1000 at most.
- Daily row limits (Limits below): write only rows that changed, keep a counter in one row (not a row per event), and never scan a whole table each schedule run (`WHERE` on an index).

## Configuration

`manifest.config`: `{ type, label, default }` (`boolean`, `text` `multiline`/`max`, `number` `min`/`max`, `select` `choices`, `duration` ms `10m`/`2h`/`1d`, `timezone` IANA, server pickers `channel`/`channels`/`role`/`roles` `""`/`[]` + `channelTypes`/`max`; handle deleted ids; optional `group`, `showIf`). Per-server default (`scope: "bot"` for bot-wide). `configChanged` fires on live Settings saves (`oldValues`, `newValues`, `changedKeys`, `revision`, `baseRevision`, `scope`, `guild`, `user`, `actor`). Limits: text 8k chars, schema/values 32 KiB.

## Per-server data
<!-- index: server-data: storage for every new bot and template -->

Every new bot/template sets `storage: "server"`: `ctx.sql`/`ctx.kv` isolate per server (no `guild` column) and keep pages visible on own-app public servers. Use `ctx.shared.sql`/`ctx.shared.kv` only for cross-server data (DMs/webhooks/feeds also use shared; no cross-DB transactions). Define tables in append-only `manifest.migrations` (`sharedMigrations` for shared)—never edit released migrations or switch storage without migrating data. Don't flatten template module migrations. `preview_data` takes `server`.

## Pages
<!-- index: pages: before a bot's web page: tables, charts, cards, windows -->

- `ui/<id>.tsx` (`ui/index.tsx` first): `@camel/ui` imports only, `export default (<Page>...</Page>)`.
- Components: `Page`, `Section`, `Text`, `Stat`, `Progress`, `Table`, `List`, `Chart`, `Form`+`Field`+`Submit`, `FieldList`, `Switch`, `Button`, `Tabs`+`Tab`, `Image`, `Settings`, `Person`, `Tag`, `DiscordLink`, `Window`, `Message`, `Modal`.
- Values: literals, `config.KEY`, `bot.data("name", args)` fields, or `(row) => ...` in `List`/`Table`. No JS logic—compute in handlers, format via `format` (`percent` `0.25`, `markdown`, `role`, `channel`; store ids). Max 64 fields, depth 16.
- `export const ui = { data: { name: { access, input, output, run(args, ctx, call) } }, methods: { ... } }`. `call` (`user`, `guild`, `rights`) is trusted; `args` untrusted—filter by `call.guild.id`. `access`: `"owner"` (default), `"guildAdmin"`, `"member"` (member methods edit only `call.user.id`; member data is public-only). Data is read-only; methods mutate.
- UI props: `<Person name avatar detail time>`, `<Tag text tone>`, `<DiscordLink channel message label | user name>`, Table cols (`avatar`/`tag`/`channel`/`message`/`progress`/`unit`), `<Progress value max label icon unit />`, `<Chart kind="line|bar|donut" stacked names={{...}} />`, `<List columns={3}>`, `<Section columns={4} | fold | tone="danger|warning" | fact>`, `<Tab title count>`, `<Message of={...} />`, `when`, `disabled`, `order`, `highlight="isMe"`, `zone={config.tz}`.
- Paging/search: `paged`, `search="hint"`, `filters`, `limit={10}`, `of={bot.data("x").rows}`. Handler accepts `q`, `page` (>=1), `limit` (clamp <=200), filters -> `{ rows, total }` with `id` per row; parameterize `q`, never log it.
- `<Window id="member" title="Member">{(row) => ...}</Window>` via `opens="member"` (only place `bot.data` takes `row`; keep Table <= ~5 cols + 2 buttons; max 1 nested Window).
- One `<Settings />` per page/Tab. Run `preview_ui` as `owner` and `member`, fix errors, link bots.camelai.com.

## Page forms
<!-- index: pages-forms: before a page that changes things: forms, switches, reorder -->

- `<Form action={bot.method("save")} args={{ id: row.id }} submit="Save">` holds `<Field name label hint default required type ... />`.
- Types: `text` (`multiline`), `number` (`min`/`max`), `boolean`, `select` (`choices`), `duration` (ms), `date` (`YYYY-MM-DD`), `datetime` (UTC ISO), `time` (`"18:00"`), `color` (int), `emoji`; `guildAdmin`: `channel` (`channelTypes`), `role`, `member`, `picture` (`pic_...` id usable as image URL). `multiple` -> arrays/chips (`max` <= 500, <= 32 KiB). `zone={config.tz}` (note in `hint`). `showIf={{ key, equals }}` hides conditionally.
- `<FieldList name label add max={10}>` (1–5 Fields in Form; ordered array; edit via `default={bot.data(...).questions}`). Editing Forms take `default` from `bot.data(...)`, not `row`.
- Live preview: `<Message of={bot.data("preview")} live />`, `<Text live>`, `<Tag live>` pass form values as args (declare in `input`).
- `<Submit action={bot.method("post")} label="Save and post" keep? />` (<= 2 extra buttons). `<Switch label value action args name? />` sends `{ ...args, on: boolean }`. Give Buttons/Switches/Reorder/FieldList separate methods.
- `reorder={bot.method("move")}` (non-paged, <= 200 rows) passes `ids` (+ `reorderArgs`); verify exact row set. `Button` supports `label={row.x}` and `confirm="..."` (<= 8 Fields, `submit`).
- `return call.refuse("...")` aborts & rolls back; `{ done: "..." }` shows toast (plain text <= 200 chars, never raw error messages).
- Validate data-driven choices, filters, reorder ids, and `args` in code. Non-owner/public-server handlers are scoped to `call.guild.id`.
