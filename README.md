# camel-bots

Describe a Discord bot, try it, and it is in your server. The first application built on
[camelRun](https://run.camelai.com). See [PLAN.md](PLAN.md) for the design and milestones.

The previous build is archived as branch `legacy-codex` (and tag `legacy-codex-main`).

Bot code runs in v8-exec (`sandbox/`, vendored from qaml-ai/run). Build it once with `npm run build:v8-exec` (needs a
Rust toolchain); its tests skip locally without it, and CI builds it. Without seccomp on macOS, as in camelRun.

A cold event (a fresh v8-exec process, one `ctx.kv.set` and a `ctx.reply`, measured by tests/runtime.test.ts) takes
p50 8.2 ms and p95 12.8 ms on CI (Linux x86_64, seccomp on), and p50 4.3 ms and p95 5.6 ms on an M-series Mac
(no seccomp). A ~220 KB bundle takes about 11 ms at p50 on the Mac.
