# camel-bots web

The web app: describe a bot, build and try it, add it to Discord, watch it run. Vite, React 19, Tailwind v4,
shadcn/ui, TanStack Query and Router, zod. `npm run build` writes `../dist/web`, which the node serves at `/`.

## Run it

- **Mock mode** (no server): `npm run dev`, then http://localhost:5178. `?mock=new` starts signed out with no bots,
  `?mock=empty` signed in with none, `?mock=seeded` with three, `?mock=needs-token` with a fourth on its own Discord
  app that needs a new token, `?mock=problems` with that one and two more own-app bots, one whose app isn't in its
  server yet and one whose app is turned off, `?mock=free-app` with a Discord app connected before and running no bot,
  `?mock=apps-full` with five (the most), `?mock=apps` with juniper on its own app and four apps no bot uses (five apps,
  the most one account can have); `?fast` shortens every delay, `?mockBots=slow` or `=fail` makes the list of your bots
  slow or fail, and `?fail=switch` moves a bot on its first switch of app but says Discord refused its commands (a 502;
  switching again retries), `?fail=switch-manifest` the same with its commands at fault (a 422); `?mockApps=off` is a
  server without people's own Discord apps, and `?mockApps=fail` one whose list of them fails.
  "Use your own Discord app" offers a sample
  token in mock mode, and adding that app to a server goes through a pretend Discord page in a new tab.
- **Against a local node:** `npm run dev:web-api` at the repo root runs the real node (Postgres from `DATABASE_URL`,
  v8-exec, SQLite, the web API) with Discord and camelRun faked at their HTTP edges; sign-in goes through the fake
  Discord as "rowan". Then `VITE_API=real npm run dev` here: /api and /auth are proxied to :8080 (or `API_TARGET`).
  The node's `PUBLIC_URL` must be http://localhost:5178, so sign-in comes back here and its CSRF origin check
  matches. The builder chat can't stream from the fake camelRun; the app says so and offers to retry.

A build uses the real API unless `VITE_API=mock`; a real build carries no mock code.

**The Discord-style UI** is the default (`src/lib/ui-flag.ts`). It's dark only, with Discord's colours under `.discord`
in `src/index.css`. For now the classic UI is still reachable: `?ui=classic` switches this browser to it (remembered,
with its light/dark toggle), and `?ui=discord` switches back. The Discord-style UI has its shell
(`src/components/discord/`): the rail (camel-builder, your bots, + and the account menu) beside each signed-in page, and
its own sign-in page; its home, the chat with camel-builder (`src/pages/discord/chat/`); a bot's page (`src/pages/discord/bot/`), which
is its dashboard (Activity, Versions, Channels, Settings and the Switch app picker), with the private token field
(`src/components/discord/token-field.tsx`); and the create flow (`src/pages/discord/create/`, `/new?step=`), which **+**
opens and where someone with no bots yet lands (`?mock=empty`). The bot page's Build button opens the current builder
(`?tab=build`) for now; the other pages inside are still the current ones. In mock mode, a bot token for an own app is
its id in base64, `.GmOcK1.`, then any 20 or more letters (with "reset" in them, Discord refuses it; with "grant", its
app has Requires OAuth2 Code Grant on; with "elsewhere", its Interactions Endpoint URL points to another service; with
"nopicture", it has no picture yet).

## The API

`src/api/types.ts` holds the zod schemas every response is parsed with. `src/api/openapi.gen.ts` is generated from
the server's `../openapi.json` (`npm run gen:api`), and `src/api/openapi-check.ts` proves at compile time that the two
agree, so a server change that breaks the app fails `npm run typecheck`. `src/api/mock/` imitates the server.

## Tests

`npm run typecheck`, `npm test` (vitest), `npx playwright test --project=desktop --project=mobile` (against mock
mode; set `E2E_PORT` when another checkout's suite may be running, since an existing dev server on the port is reused), and `npm run shots` for every screen, light and dark, at 1440 and 390.
