# camel-bots

Describe a Discord bot, try it, and it is in your server. The first application built on
[camelRun](https://run.camelai.com). See [PLAN.md](PLAN.md) for the design and milestones.

The previous build is archived as branch `legacy-codex` (and tag `legacy-codex-main`).

Bot code runs in v8-exec (`sandbox/`, vendored from qaml-ai/run). Build it once with `npm run build:v8-exec` (needs a
Rust toolchain); its tests skip locally without it, and CI builds it. Without seccomp on macOS, as in camelRun.
