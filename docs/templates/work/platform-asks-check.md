Checked camelBots `origin/main` (`3217b934`) and camelRun’s current branch, `main` (`ee841acd`). Nothing changed; no `.env` files read. Bare paths below mean camelBots; `R/` means camelRun. Sizes are estimates; S is under a day.

| item | status | where | size | what people see | evidence (file:line) |
|---|---|---|---|---|---|
| 1 mentions per message | not done | camelBots only | M | Enabling role pings enables them across modules. | Bot-wide policy: `src/discord/host.ts:517` |
| 2 persona role pings | not done | camelBots only | S | Persona alerts show role mentions without pinging them. | Users-only payload bypasses ping expansion: `src/discord/host.ts:700` |
| 3 command prefix | not done | camelBots only | S | Instructions omit the shared app’s bot-name prefix. | `src/discord/commands.ts:379`; `templates/lib/core/names.ts:18` |
| 4 agent context/caller | partly done | camelBots only | S | Authors cannot cap conversation context; caller attribution already works. | Limits omit context: `src/app/agents.ts:265`; caller: `src/app/agents.ts:540` |
| 5 voice tool context | partly done | camelBots only | S | Voice tools receive null user/channel despite both being recoverable. | `src/api/agent-tools.ts:103`; `src/app/voice.ts:125` |
| 6 Discord error codes | not done | camelBots only | M | Modules match error wording to distinguish failures. | Bridge strips fields: `src/runtime/run.ts:872` |
| 7 nickname-only permission | not done | camelBots only | M | Nickname bots request the full moderation permission set. | `src/discord/host.ts:1523`; `src/discord/install.ts:52` |
| 8 Roblox ownership | not done | camelBots only | M | Authors cannot use a platform ownership check for passes or badges. | Existing API: `src/runtime/bot-sdk.d.ts:1347` |
| 9 rank breaker kind | done | camelBots only | S; none remaining | Rank counts are separate, though any trip still blocks destructive actions. | `src/discord/breaker.ts:47`; `src/discord/host.ts:1418` |
| 10 GET challenge | not done | camelBots only | M | WebSub verification receives HTTP 405. | `src/app/webhooks.ts:124` |
| 11 readable mentionable | partly done | camelBots only | S | Reading role metadata requires roles or moderation capability. | Field exists; gated read: `src/discord/host.ts:1695` |
| 12a server autoJoin | partly done | camelBots only | M | Authors have a global switch/channel allowlist, without server-specific settings. | `src/app/voice.ts:160`, `src/app/voice.ts:1057` |
| 12b realtime model | not done | camelBots only | S | Authors cannot select the mini model through join options. | Rejected option: `src/app/voice-options.ts:39`; supported upstream: `R/src/voice/realtime/openai.ts:35` |
| 13 server list | not done | camelBots only | S | Scheduled work must remember server IDs itself. | Internal list: `src/discord/directory.ts:501`; exposed surface: `src/runtime/bot-sdk.d.ts:1158` |
| 15 daily/turn budget codes | partly done | camelBots only | S | Authors distinguish daily exhaustion from turn exhaustion by words. | Both become budget: `src/app/turns.ts:103`; decide throws text: `src/app/ai.ts:438` |
| 16 decide allowance | not done | camelBots only | M | Decisions stop when the bot’s shared AI credit is exhausted. | Shared wallet: `src/app/ai.ts:422` |
| 17 AI failure codes | partly done | camelBots only | M | Later agent events have coarse codes; immediate failures require text matching. | `src/runtime/bot-sdk.d.ts:576`; `src/runtime/run.ts:872` |
| 20 own highest role | not done | camelBots only | S | A warning DM can precede a kick Discord refuses. | Own identity private: `src/discord/host.ts:929`; hierarchy refusal: `src/discord/host.ts:951` |
| 21 mentionsEveryone | not done | camelBots only | S | Text-based checks can flag an ineffective `@here`. | Raw/event mappings omit it: `src/discord/api.ts:223`; `src/discord/messages.ts:124` |
| 26 delayed reply/KV/rig fetch | not done | camelBots only | M | Delayed replies become posts; cleanup and fetch tests need workarounds. | `src/runtime/bot-sdk.d.ts:662`, `src/runtime/bot-sdk.d.ts:776`; `tests/template-harness.ts:475` |
| 27 polls/core/rig helpers | not done | camelBots only | M | Poll handling, resilient edits, and realistic tests need module workarounds. | `src/discord/messages.ts:124`; `templates/lib/core/core.ts:20`; `tests/template-harness.ts:151`, `tests/template-harness.ts:223` |
| 28 parent/owner DM | partly done | camelBots only | S | Helpdesk lacks parent-channel context and permission-free owner alerts. | Parent internal: `src/discord/messages.ts:281`; DM gate: `src/discord/host.ts:845` |

**3:** Members type `/<bot> end`, or `/<bot> giveaway end` when combined. `core.command` returns `end` or `giveaway end`; adding `/` produces incorrect shared-app copy today. Own-app copy is correct. (`src/discord/commands.ts:96`; `templates/lib/core/names.ts:18`.)

**1, 2, 11:** Three related changes: message-specific policy, persona role-ping support, and ungated role reads. Sends already set `allowed_mentions`; personas retain users-only settings, including through webhook execution. (`src/discord/validate.ts:139`, `src/discord/validate.ts:629`; `src/discord/personas.ts:225`.)

**4:** Yes, camelRun accepts agent/definition `runLimits.contextTokens`, minimum 20,000. camelBots doesn’t forward it. It already passes the requester as `from`, using `options.user` or `event.user`. (`R/src/session-config.ts:160`; `R/src/protocol.ts:13`; `src/app/agents.ts:653`, `src/app/agents.ts:540`.)

**16:** camelRun enforces credits; camelBots configures allowances. The former **$5/day** free bot allowance is now **$1/day** in main defaults; paid credits can extend spending. A separate decide bucket needs camelBots changes only: camelRun decisions already accept `bucket`. (`src/app/credits.ts:2`, `src/app/credits.ts:95`; `infra/terraform/variables.tf:180`; `R/src/api.ts:940`.)

**15, 17:** Exhaustion originates in camelRun credit/spend checks. Immediate sends and decisions become plain message-only errors. Completed agent turns expose `error.code: "budget"` for either daily or turn exhaustion; partial answers expose `stopped: "budget"`. Queued-start refusals can arrive upstream as strings. (`src/app/agents.ts:550`; `src/app/ai.ts:438`; `src/runtime/run.ts:872`; `src/app/turns.ts:103`; `src/app/credits.ts:54`.)

**5:** The realtime model supplies `ask_agent.request`; the agent supplies MCP tool arguments. camelRun already passes the speaker through `from`/actor, exposed as `identity.actor`; camelBots stores the channel but currently derives tool context from a nonexistent bot turn. (`R/src/voice/realtime/brain.ts:1036`; `R/src/voice-sessions.ts:1735`; `R/clients/typescript.ts:17`; `src/api/agent-tools.ts:110`.)

**12:** Server-specific autoJoin is camelBots configuration work. Model selection is also camelBots-only: camelRun already accepts `realtime.model`. (`R/src/voice-sessions.ts:641`.)

**28:** It is still `src/discord/messages.ts:281`: a **conditional** parent lookup for routing. The parent is already known on that path but isn’t emitted on MessageEvent.