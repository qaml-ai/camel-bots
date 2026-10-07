# BYOB profile metadata follow-up: local evidence

Verified October 7, 2026 in isolated `task-11/camel-bots-profile-tools`, from integration-owner-confirmed commit `d7d8f967b4abbbee0931558f86fb71ff273a9560`. The shared checkout was not edited. No live Discord, credential reads, grants, deployment, cloud mutation or push occurred.

- `dbd14d9` provides strict public metadata schema/projection, one read-only tool description and the live-check helper. Six focused tests and TypeScript passed before handing that committed dependency to the plugin owner.
- Optional `platform.listDiscordProfiles(ProjectScope)` is exported by the local and remote facades only when BYOB is configured. The local path uses the existing owner-scoped identity service; the remote path uses `identity.list`. Both enforce project ownership and reject private/managed or malformed output.
- Eleven combined helper/platform tests passed. They cover trusted owner scope, strict model input, private-field and unsafe URL rejection, canonical application Bot links, optional availability, zero credential/provider/profile/binding operations, foreign/deleted projects, current revoked generations, live authorization revocation and project deletion during remote reads.
- `npm run check` exited 0: 358 main tests, 357 passed, one Linux-only skip; formatting and TypeScript/Vite build passed; six UI e2e tests passed. Log: `/tmp/camel-byob-profile-read-check.log`.

The plugin owner separately owns the optional 13-to-14 closed catalog, existing `read` scope/security schemes, owner/project OAuth fencing and read-consent copy in commit `92f3452bd4d82875a25e0417162afe1f99f3c1cd`. Its local tests reported 17 targeted passes plus Chromium consent verification. The root integrator owns the app injection: `listDiscordProfiles: discordPlatform.listDiscordProfiles`.

A disposable tracked-source fixture at `/tmp/camel-profile-combined-d4lgg27y` combined this helper/platform work with the plugin owner's `chatgpt-mcp.ts`, `chatgpt-consent.ts` and MCP test changes. TypeScript and all 24 helper/platform/MCP tests passed; log: `/tmp/camel-byob-profile-read-combined.log`. Plugin evidence-document edits require ordinary integration with the newer base's document text; no production policy file was edited in this worker's checkout.

`camel_update_discord_profile` remains unavailable to public MCP and BuilderActions. Hosting deployment consent and caller-supplied `confirm: true` do not prove a human's confirmation of a Discord profile change. The existing browser editor retains session/origin/CSRF and explicit confirmation. No guessed browser editor URL is returned; metadata contains the canonical Discord application's Bot page and the tool description explains the editing fallback.
