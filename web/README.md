# camel-bots web

The web app: describe a bot, build and try it, add it to Discord, watch it run. Vite, React 19, Tailwind v4,
shadcn/ui, TanStack Query and Router, zod. `npm run build` writes `../dist/web`, which the node serves at `/`.

## Run it

- **Mock mode** (no server): `npm run dev`, then http://localhost:5178. `?mock=new` starts signed out with no bots,
  `?mock=empty` signed in with none, `?mock=seeded` with three; `?fast` shortens every delay.
- **Against a local node:** start the node with `PUBLIC_URL=http://localhost:5178` (so sign-in comes back here and
  its CSRF origin check matches), then `VITE_API=real npm run dev`. /api and /auth are proxied to :8080 (or
  `API_TARGET`).

A build uses the real API unless `VITE_API=mock`; a real build carries no mock code.

## The API

`src/api/types.ts` holds the zod schemas every response is parsed with. `src/api/openapi.gen.ts` is generated from
the server's `../openapi.json` (`npm run gen:api`), and `src/api/openapi-check.ts` proves at compile time that the two
agree, so a server change that breaks the app fails `npm run typecheck`. `src/api/mock/` imitates the server.

## Tests

`npm run typecheck`, `npm test` (vitest), `npx playwright test --project=desktop --project=mobile` (against mock
mode), and `npm run shots` for every screen, light and dark, at 1440 and 390.
