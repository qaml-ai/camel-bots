# Conversation-first bot workspace

Start with an idea and press **Send**. A new conversation creates the bot project
and sends the same idea to its agent. Send authorizes editing, testing, and one
project-scoped activation. The composer states that consequence. Explicit
“draft only”, “do not deploy”, and similar requests withhold deployment consent;
draft authoring does not require a Discord installation. A standalone publish
request uses the existing publish action without a paid coding request.

If activation needs Discord enrollment, preserve the idea and show setup before
starting a model run. The original Send resumes once after the verified callback.
The redirect handoff expires after ten minutes, carries the original operation ID
and activation intent, and matches the authenticated owner, CSRF session and owned
project. It is consumed before use, cleared on deletion/logout, and excludes
credential-like text. Editing the idea or switching projects invalidates a delayed
connection response before it can redirect or save consent. A query parameter or stale/foreign handoff cannot start work.

The conversation shows the request, agent replies, current work, and a result.
Retry retains the operation identity. First-project creation also retains its
request body and idempotency key across a lost response, so resending the idea
does not create a duplicate bot. Stop calls the guarded interrupt endpoint;
its receipt warns that work already sent may finish. Navigation keeps per-project
drafts and fences late responses from changing the selected conversation. The
selected project survives reload through its URL.

**Live** requires a started deployment receipt. Completion also requires the
current tested immutable source/package. Commands have separate readiness:
pending code activation is labelled **Code running · commands pending**; blocked,
disabled, uncertain or unconfirmed commands are not fully Live. Pending readiness
is polled through the existing read-only runtime endpoint; uncertainty does not
trigger an automatic retry. Command-bearing legacy releases without readiness
receipts remain unconfirmed. Fixture activation is always labelled **Simulated**.

**Details** retains the playground and its confirmed reset/recovery flow, source
files and versioned saves, release checks, publish/stop/redeploy/reconciliation,
status and logs, Discord connections, and confirmed deletion. Agent access is in
the secondary workspace menu. The optional ChatGPT consent link appears only when
the server reports that its provider-backed plugin is configured. Coding-only MCP
clients retain their existing scope; Send does not expand MCP grants.

## Local validation and screenshots

`npm run check` includes the existing browser regressions plus eight conversation
flows: empty creation/autonomous fixture activation, mobile/details, draft-only,
failed retry identity, navigation/interrupt, contextual enrollment and bounded
one-time resume, command readiness, uncertain creation, and delayed connection edits/switches.
Unit coverage includes activation intent,
current-release receipt matching, command readiness and redirect handoff fencing.
No real provider, paid model, cloud deployment or Discord action is claimed.

Screenshots in [evidence/chat-first](evidence/chat-first/) are captured from the
local fixture: empty desktop, conversation desktop/mobile, work in progress,
failure/retry and contextual setup. Regenerate with
`CAPTURE_UI_EVIDENCE=true npm run check`.
