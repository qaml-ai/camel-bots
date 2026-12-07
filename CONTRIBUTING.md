# Contributing

Thanks for helping. This file is the short version; [AGENTS.md](AGENTS.md) has the longer one.

## Set up

You need Node 24 (`engines` allows 22.12+) and Docker for Postgres.

```sh
npm ci
npm run build:workerd      # the bot runtime bundle the tests run bot code in
docker run -d --name camel-bots-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:16-alpine
```

To run the service itself, see the README's [Quickstart](README.md#quickstart) and [.env.example](.env.example).

## Typecheck and tests

```sh
npm run typecheck
npm test                                   # the whole suite; TEST_DATABASE_URL defaults to the container above
node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/<file>.test.ts   # one file
```

Run the tests for the files you changed, and the typecheck, before opening a PR. If you change:

- `web/`: `cd web && npm ci && npm test && npm run build`.
- `cloudflare-worker/`: `cd cloudflare-worker && npm ci && npm run typecheck && npm run deploy:dry-run`.
- `workerd/`: `npm run typecheck:workerd`, and `cd workerd && npm test`.
- `templates/`: `npm run typecheck:templates`.
- The HTTP API: `npm run openapi` and `cd web && npm run gen:api`, and commit both results; CI fails when they are
  stale.

A flaky test gets fixed, not rerun until it passes.

## Database migrations

Make each migration with:

```sh
npm run migration:new -- add_bot_labels
```

It creates `migrations/YYYYMMDDHHMM_add_bot_labels.sql`, stamped with the current UTC minute. Don't rename or edit a
migration once it is merged. Migrations run before the code that needs them is deployed, so make them expand-only:
add tables, columns and indexes; new columns nullable or with a default. Dropping or renaming something takes two
changes: first stop using it, then drop it later. Details: [docs/migrations.md](docs/migrations.md).

## Pull requests

- Keep each PR to one change, with tests for what it changes.
- Say what changed and why, and how you tested it.
- Don't put tokens, keys, `.env` values or real people's data in code, tests, logs or PR text.
- Write code and docs plainly: short sentences, the facts and the numbers. Match the file you are in.
- New limits default to none; add one only for an observed problem, with a message that says what to do next.
- `main` deploys to production once CI passes, so a maintainer reviews and merges.

For security issues, don't open a PR or issue: follow [SECURITY.md](SECURITY.md).

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE), the license of this
repository.
