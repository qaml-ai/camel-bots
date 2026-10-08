# camel-bots

Describe a Discord bot, try it, and it is in your server. The first application built on
[camelRun](https://run.camelai.com). See [PLAN.md](PLAN.md) for the design and milestones.

The previous build is archived as branch `legacy-codex` (and tag `legacy-codex-main`).

Bot code runs in v8-exec (`sandbox/`, vendored from qaml-ai/run). Build it once with `npm run build:v8-exec` (needs a
Rust toolchain); its tests skip locally without it, and CI builds it. Without seccomp on macOS, as in camelRun.

An event runs in a fresh v8-exec process; the pool keeps two started ahead (AGENT_V8_PRESPAWN). An event of one
`ctx.kv.set` and a `ctx.reply` (tests/runtime.test.ts) takes p50 6.7 ms and p95 11.1 ms on CI (Linux x86_64, seccomp on,
test files running alongside), and p50 1.4 ms and p95 2.5 ms on an M-series Mac (no seccomp). Without a process started
ahead it is p50 4.5–5.2 ms on the Mac. A ~220 KB script takes about 8.5 ms at p50.
