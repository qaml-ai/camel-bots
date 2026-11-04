# Custom-page draft previews

Status: implemented for validation; disabled by default. This branch does not change production
DNS, infrastructure or settings. Enablement is an operator action after the browser, API and
storage tests pass. [Design and deferred work](../design/bot-ui.md).

The bot owner can open a draft page from its bot page or use the builder's `preview_ui` tool.
HTML/JS/TSX under `ui/` is compiled with pinned React 19.3.0 and React DOM 19.3.0. The page calls
declared owner-only RPC methods against the current preview SQLite/config generation. An owner
does not need to belong to the selected server. There are no live custom pages or live RPC,
nonowner views, public pages, arbitrary packages or external resource imports in this slice.

## Settings and image

| Setting | Default | Meaning |
| --- | --- | --- |
| `BOT_UI_PREVIEW` | `off` | `on` creates the custom-page service and exposes the owner preview/API and builder tool. Only `on` or `off` is accepted. Requires the normal `PUBLIC_URL` web configuration. |
| `BOT_UI_ORIGIN` | `https://bot-ui.camelai.com` | Dedicated asset origin. Must differ from the trusted app origin and have no path, query, fragment or credentials. HTTPS is required; HTTP loopback is allowed for local development. |

The normal final Docker image does not include Chromium. The optional image is built with:

```sh
docker build --target bot-ui-preview -t camel-bots:bot-ui-preview .
```

It adds Playwright 1.64.0 and its matching headless Chromium under `/opt/bot-ui-browser`. The
launcher starts only the fixed browser worker; bot code cannot supply a browser executable,
command, URL or package. `preview_ui` refuses to run without the launcher boundary. Test-only
unconfined hooks are not a production fallback.

Use the repository's operator deployment procedure to select this image and settings; do not
replace a running production container by hand. Setting the flag does not provision DNS/TLS or
choose a larger task size. The flag has no per-owner rollout list: when on, any bot owner with
the existing web API can use draft pages. Use a separate staging deployment for the first smoke.

## Origin and cookie checks before enablement

1. Provision DNS/TLS and route the configured asset host to the same node service. Its host
   routing must reach the dedicated asset handler before authentication, cookie parsing, request
   attribution, request logging or the trusted app's SPA fallback. Unknown asset paths return 404.
2. Keep the trusted app on its own origin. Its response CSP allows frames only from the exact
   configured asset origin; the frame has `sandbox="allow-scripts"` without
   `allow-same-origin`. The asset response repeats the sandbox and permits only the trusted app
   as a frame ancestor. Fetch, workers, external images/fonts/scripts, forms and nested frames
   are disabled by the asset policy. Directly opening an artifact has no authenticated parent
   channel and cannot call RPC.
3. Verify session, sign-in, attribution and other cookies remain host-only. The app must never
   emit `Domain=camelai.com` or `Domain=.camelai.com`, including in future changes. The repository's
   cookie audit covers app responses; operators must check other Camel applications too because
   the browser sends any existing parent-domain cookie to this sibling asset host. The asset
   handler ignores incoming cookies and sets none.
4. Check both trusted and asset headers in the browser without copying cookie values or artifact
   grants into logs, issue text or screenshots. Exclude the asset grant path from CDN, proxy and
   load-balancer access logs before enablement; the app handler itself does not log it. The asset grants read one expiring artifact; they
   do not authorize RPC or source access. Responses are `no-store` with `no-referrer`.

## Smoke and shutdown

Use a disposable owner bot with a page that reads and increments a preview counter. Check the
normal browser page and `preview_ui`: the page loads, calls its declared read/write methods,
survives reload with the same preview data, and resets with Reset test data. Check a copied server
and Bot defaults separately. Owner access outside the server should still work; a different user
must receive no descriptor or RPC access.

Keep Standard settings and the ordinary bot navigation reachable outside the frame. Try an
undeclared method, oversized JSON, an expired descriptor, a reset while a call waits, an external
navigation, and closing the preview during a call. The parent must drop the channel on navigation
or context change, and rejected/expired calls must not commit preview SQL. A read method must fail
when it tries SQL/KV writes or any external host call. Check the recorded preview run, assertions,
console/RPC errors and screenshot, not only the HTTP response.

Turn `BOT_UI_PREVIEW=off` through the operator settings/deployment procedure to stop new pages,
assets and RPC admission. The next restart takes the setting. Existing preview data remains;
ordinary Discord handlers and platform Settings keep their existing behavior. Do not merge or
deploy merely to clear a UI error. Preserve the failed run's non-secret identifiers and inspect
its errors before enabling again.

## Persistence and limits

`bot_ui_previews` stores the pinned HTML/CSP, backend script and contract, copied server,
owner, guild, generation and expiry. Authorization expires after 15 minutes. Expired rows and
their `bot_ui_calls` are removed when a new preview for that bot is created, or when the bot is
deleted; there is no background artifact garbage collector in this slice. `preview_runs` keeps
the existing transcript; preview SQLite/config use the existing reset generation.

Each RPC input/output is at most 32 KiB with depth 32. Queueing and execution share a 30-second
deadline. The runtime validates output before committing and rechecks owner/generation/copy
selection in the Postgres transaction that appends durable SQLite changes. Read calls always
roll back. A persisted attempt ID prevents a repeated transport call from running twice. A lost
result returns `outcome_unknown`; inspect the page's state before starting a new write. External
effects of write methods retain the normal preview limitation: SQL rollback cannot undo an
already completed external request. Automatic retry and atomic result recovery are not provided.

UI builds reuse the project budgets: 200 files, 256 KiB per file and 2 MiB total source. The build
worker has a 15-second deadline and a 384 MiB V8 heap limit. This heap setting is not a total RSS
limit for esbuild and subprocesses.

The browser run has a 30-second parent deadline, at most 20 steps and 100 RPC calls, a bounded
viewport and a 600 KiB screenshot. Its own UID, empty credential environment, private temporary
directory, network-denying seccomp policy and launcher cleanup isolate it from the app. The
launcher also sets per-process CPU, process-count and output-file limits and kills descendants
before the UID is reused. Chromium's own sandbox is disabled because the launcher supplies the
outer boundary; do not run the worker as the app user or remove that boundary.

There is **no per-job memory cgroup or aggregate browser RSS limit**. The task/container memory
limit remains the backstop shared with other work. Review task headroom and observe memory during
the staging smoke before enabling the browser image; a pathological page can otherwise force a
task restart. Per-owner RPC admission and broader production rollout remain follow-up work.
