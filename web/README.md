# camel-bots web

The web app: describe a bot, build and try it, add it to Discord, watch it run. Vite, React 19, Tailwind v4,
shadcn/ui, TanStack Query and Router, zod. `npm run build` writes `../dist/web`, which the node serves at `/`.

## Run it

- **Mock mode** (no server): `npm run dev`, then http://localhost:5178. `?mock=new` starts signed out with no bots,
  `?mock=empty` signed in with none, `?mock=seeded` with three, `?mock=needs-token` with a fourth on its own Discord
  app that needs a new token, `?mock=problems` with that one and two more own-app bots, one whose app isn't in its
  server yet and one whose app is turned off, `?mock=free-app` with a Discord app connected before and running no bot,
  `?mock=apps-full` with 25 (the most), `?mock=apps` with juniper on its own app and four apps no bot uses (five of
  the 25 one account can have); `?fast` shortens every delay, `?mockBots=slow` or `=fail` makes the list of your bots
  slow or fail, and `?fail=switch` moves a bot on its first switch of app but says Discord refused its commands (a 502;
  switching again retries), `?fail=switch-manifest` the same with its commands at fault (a 422); `?mockApps=off` is a
  server without people's own Discord apps, and `?mockApps=fail` one whose list of them fails. `?mockEmail=discord`
  (the default), `=added` or `=none` is the person's email, for Get help; a code to add one is always 123456 (000000 has
  expired; `bounce@…` can't be sent one, `limit@example.com` has had too many). `?mockHelp=fail` fails the first help
  request, `?mockHelp=limited` all of them, and `?mockHelp=changed` answers the first with a 409 request_changed (the app
  sends it again as a new request); what's sent is in `window.mockHelp`. `?mockTeam=help` is a team reply to one.
  `?mockCredits=<n>` gives the account n credits and product links; `?mockCredits=plan` adds camelBot Plus; `?mockBuyArrives` has a click on a product give its credits, as a purchase would.
  `?mockBudget=<fraction>` uses that fraction of a $1 builder day; `?mockOutOfAi` refuses chat sends with `free_ai_used`.
  `?mockTimers=more` gives mochi's test channel a reminder due in 4 minutes, beside its daily roll.
  `?mockMedia` has a bot answer a message that mentions it with a voice message, a song and a video, in the test
  channel's own players (`src/pages/bot/preview/media-player.tsx`); `?mockMedia=fail` sends files that can't be played.
  In every seeded state, Dice Goblins also has another person's camel bot (goblin-gm) with a look of its own, so a
  bot's Settings show a shared server's identity (Look in Discord).
  `/mock-discord/controls` (mock mode only) shows every Discord control (`src/components/discord/controls.tsx`) in each
  state, `?theme=light`, `dark` or `discord`.
  "Use your own Discord app" offers a sample
  token in mock mode, and adding that app to a server goes through a pretend Discord page in a new tab.
- **Against a local node:** `npm run dev:web-api` at the repo root runs the real node (Postgres from `DATABASE_URL`,
  v8-exec, SQLite, the web API) with Discord and camelRun faked at their HTTP edges; sign-in goes through the fake
  Discord as "rowan". Then `VITE_API=real npm run dev` here: /api and /auth are proxied to :8080 (or `API_TARGET`).
  The node's `PUBLIC_URL` must be http://localhost:5178, so sign-in comes back here and its CSRF origin check
  matches. The builder chat can't stream from the fake camelRun; the app says so and offers to retry.

A build uses the real API unless `VITE_API=mock`; a real build carries no mock code.

**The UI** is Discord-style (docs/discord-ui.md): dark only, with Discord's colours under `.discord` in
`src/index.css`. It has its shell (`src/components/discord/`): the rail (camel-builder, your bots, + and the account
menu) beside each signed-in page, and its own sign-in page; its home, the chat with camel-builder
(`src/pages/discord/chat/`); a bot's page (`src/pages/discord/bot/`), which is its dashboard (Activity, Versions,
Channels, Settings and the Switch app picker), with the private token field (`src/components/discord/token-field.tsx`);
and the create flow (`src/pages/discord/create/`, `/new?step=`), which **+** opens and where someone with no bots yet
lands (`?mock=empty`). In mock mode, a bot token for an own app is
its id in base64, `.GmOcK1.`, then any 20 or more letters (with "reset" in them, Discord refuses it; with "grant", its
app has Requires OAuth2 Code Grant on; with "elsewhere", its Interactions Endpoint URL points to another service; with
"nopicture", it has no picture yet).

## The API

`src/api/types.ts` holds the zod schemas every response is parsed with. `src/api/openapi.gen.ts` is generated from
the server's `../openapi.json` (`npm run gen:api`), and `src/api/openapi-check.ts` proves at compile time that the two
agree, so a server change that breaks the app fails `npm run typecheck`. `src/api/mock/` imitates the server.

## Tests

`npm run typecheck`, `npm test` (vitest), `npx playwright test --project=desktop --project=mobile` (against mock
mode; set `E2E_PORT` when another checkout's suite may be running, since an existing dev server on the port is reused), and `npm run shots` for every screen at 1440 and 390.

`npm run e2e:production` tests the production build and real API client, including the Discord install return and
startup recovery. The cached-404 cases use a local HTTP server and the browser's real cache (Playwright request
routing disables caching): a failed entry, stylesheet, or preloaded dependency gets refreshed and the page reloads
once, preserving its address. Persistent failures stop at a recovery screen, which tells the server once (`POST
/api/app-error`, for operations: docs/operations/observability.md, "After a sign-up"); so does a page showing its error,
and a signed-in start says so once a browser (`POST /api/me/booted`, web/src/lib/app-start.ts). The suite also takes a
brand-new account from `/` into the create flow, on a desktop and a phone, with and without the Terms dialog, and checks
both reach the server. It uses port 5187 by default and never connects to Discord or the production API.
Run `npx playwright install webkit` once and `npm run e2e:production -- --browser=webkit` to check Safari's engine
too; CI runs the production suite in both Chromium and WebKit.
