# Founder decisions for the templates

The founder approved all 16 recommendations on 2026-10-29. A decision that changes what a template does is a
one-line constant in that module's `config.ts`, so flipping one later is a one-line change. Where a spec says
something else, this file wins.

| # | Question | Decision | Where |
|---|---|---|---|
| 1 | How moderation's AI starts in a new server | **C. In between.** It removes from 90% sure at once, but AI rules give no strikes for the first 3 days ("This time it's only a warning"). | moderation `GENTLE`, option C |
| 2 | Protect minors: delete or leave up for staff to report | **Delete at once** and time the author out. | moderation rule 4 |
| 3 | Who urgent moderation cards ping | **A ping list that starts with the owner.** Staff add or remove themselves with one button. | moderation §5.4 |
| 4 | How often the AI character joins in unasked | **"Rarely"**: at most 6 a day per server. | ai-character config.ts |
| 5 | Casino games in the economy | **On**, with virtual coins only, and a setting to turn them off. | economy config.ts |
| 6 | Command names | **Flat for a bot with one feature** (`/mochi join`), **grouped once modules are combined** (`/mochi voice join`). | core `COMMAND_NAMES = "single-flat"` |
| 7 | Verification's Manage Channels | **Off by default**, with guided setup that says which channel to make. | verification config.ts |
| 8 | The trivia question bank | **Agent-reviewed**, and 2 sample rounds are played before it ships. | games (trivia) |
| 9 | Real-money gambling bots | **camel-builder refuses to build them.** | camel-builder prompt |
| 10 | Robux | **The middle option.** In-game items are allowed. Selling game currency for real money is refused. | store, economy |
| 11 | Franchise names (Pokémon, anime, games) | **Only on request**, emoji art only, called "fan-made". Never private people, never their pictures. | collecting, ai-character |
| 12 | ER:LC (the police roleplay game's API) | **Register with the game now.** Ship read-only, with the key kept by the platform's secret store. | rp-community (erlc) |
| 13 | Companion-chatbot laws (California SB 243) | **No counsel needed**, the founder's call on 2026-11-01 after the character template had been offered since #570: it is a bot a server owner runs in their own server, not us operating a companion chatbot with consumers. Kept on the list so nobody re-opens it as an open question. | ai-character |
| 14 | `ctx.decide` and AI budgets for big servers | **`ctx.decide` gets its own allowance.** Big servers are raised case by case. Credits come later. | platform |
| 15 | The mini realtime voice model | **Test it by ear first**, then decide. | voice |
| 16 | Role pings | **A platform opt-in.** `pingRoles` selects roles per message without a capability, including mentionable roles on personas. The manifest's `mentionRoles` keeps bot-wide role pings; `mentionEveryone` is unchanged. Existing templates still use their manifest flags. | every template that pings |

Decision 12 came before the secret store. Now that the store exists (`ctx.secrets`, sent only by `ctx.fetch`), the
ER:LC key is a bot secret rather than a database row.
