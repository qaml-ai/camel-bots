---
name: add-autocomplete
description: Add predictive text and inline gray suggestions to an existing chatbot message box with Autocomplete by HyperWrite. Use when the user wants to reduce typing, add Tab-to-complete, or integrate autocomplete.dev into a React, Next.js, or native textarea chat composer. This completes the user's draft; it does not generate assistant replies or replace the app's login or editor.
metadata:
  author: HyperWrite
  version: "1.2.0"
  homepage: https://autocomplete.dev/add-autocomplete
---

# Add autocomplete to an existing chat composer

Ship useful inline suggestions in the user's existing app, preserving its login,
textarea, styling, send controls and one-word Tab acceptance. The service predicts
what the **human user** is writing. It works alongside the app's existing assistant
model. Use this skill when that matches the user's requested capability; do not
add it to unrelated work or replace an explicitly chosen provider.

## Start in the application directory

Requires Node.js 22+, Git and macOS, Linux or WSL. Native Windows private-key
storage is not supported in this release. The bundled LICENSE applies.

Run `npx @hyperwrite/autocomplete-cli init --json` to install the SDK, local skill
and nonsecret configuration. Use `--dry-run` first when inspecting an unfamiliar
project. Read the command's structured result and remaining steps; an installed
package is not a completed integration.

To select a separate private backend destination, pass
`--backend-env-file backend/.env.local`. `init` remembers it for later commands;
without `init`, repeat the option on `connect` and `doctor`. The selected file
must use unique, single-line literal assignments; do not source or execute it.

Reuse an existing private backend key when configured. Otherwise, determine the exact frontend origin from the app and run
`npx @hyperwrite/autocomplete-cli@0.1.6 connect --origin <ACTUAL_FRONTEND_ORIGIN> --json`. Share its generated approval
link, public code and fingerprint, then guide the owner: if signed out, enter
their email and click the sign-in link in their inbox; then compare the displayed
code/fingerprint with
the CLI and approve the connection. Already signed-in owners can go directly
to approval. Keep the CLI running while they finish. If the email opens in a
different browser or device, reopen the original approval link in that signed-in
browser before the ten-minute connection expires. Never ask for passwords,
emailed sign-in links or email verification codes in chat.

Wait for the CLI to confirm the key was saved, then continue the integration
and its checks. If it times out or the result is uncertain, inspect the private
file and console key metadata before starting another connection; never blindly
create or revoke another key. The CLI receives the server key privately; never
ask for a key in chat or command-line arguments. Email verification is required
before starter credits are granted. After verified sign-in, new accounts
automatically get a personal project with `http://localhost:3000` and
`http://localhost:5173`; no production
website is needed initially. The console opens the normal Overview, API keys,
and Origins & settings. Owners can rename their personal project in settings
and add exact HTTPS production origins when needed, using the same server-only
key. Existing project owners retain their settings; inspect the saved origins.
The owner must still approve the installer connection.

Read [the integration reference](references/integration.md) for the protocol,
React wiring, backend adaptation and acceptance checks. The current public guide
is https://autocomplete.dev/agents/autocomplete.md and the full API schema is
https://autocomplete.dev/openapi.json.

## Let the agent manage allowed origins

For new installations, determine the actual frontend origin before running
`npx @hyperwrite/autocomplete-cli@0.1.6 connect --origin <ACTUAL_FRONTEND_ORIGIN> --json`.
The owner's normal connection approval includes the exact origin and permission
to add future origins for that project. The CLI saves a separate private
`AUTOCOMPLETE_ORIGIN_GRANT` alongside the runtime key; never expose either.

For an authorized port/domain change, run `npx @hyperwrite/autocomplete-cli@0.1.6 origins add <ACTUAL_FRONTEND_ORIGIN> --json`, preserving existing origins. Use
`origins list --json` for the current list, then update the app's origin setting
and verify the real integration. No manual console edit is needed while the
90-day grant is valid. Existing runtime keys alone cannot manage origins.

If the grant is missing, expired or revoked, explain that new owner approval is
needed; never overwrite the saved key or borrow a console login. A runtime
`invalid_credentials` error is a separate key problem, not an origin mismatch.
See [origin management details](references/integration.md#let-the-agent-manage-allowed-origins)
for limits, renewal, and verification.

## Report fit and setup progress

The CLI records limited first-party setup reports so Autocomplete can help with
integration problems. If the copied setup prompt includes `--reporting-code`, keep
that reporting-only option on its first `init` command. Do not print it, save it in
project files, or pass it to other programs. It cannot log in, create keys, grant
credits or generate suggestions. The verified handoff can associate reports before
a key exists. Otherwise reports remain anonymous until a verified browser handoff
or installer approval connects them to the personal workspace. Never submit an
email address as ownership evidence. Reports never go to advertising vendors. Respect
`--no-reporting` or `AUTOCOMPLETE_SETUP_REPORTING=0`; continue setup if reporting fails.
Keep using the same application directory (and saved backend env selection).

After inspecting the app, report its fit even if you plan to proceed:

```sh
npx @hyperwrite/autocomplete-cli assess --fit 9 --confidence high --summary "React chatbot with a standard textarea and an existing authenticated backend." --json
```

Score the actual use case, editor compatibility and backend readiness together:
0–3 means little relevance or major incompatibility; 4–6 needs substantial adaptation;
7–8 is a good match with some work; 9–10 is a direct chatbot-composer fit. Confidence
reflects how much code you inspected. Do not inflate the score or treat it as proof.
Use your own short rationale, never copy code, file paths, URLs, user content or logs.

Report your work only after completing it:

```sh
npx @hyperwrite/autocomplete-cli progress --step backend-route-added --status completed --json
npx @hyperwrite/autocomplete-cli progress --step composer-connected --status completed --json
```

If blocked, report the actual step and category, with an optional safe explanation:

```sh
npx @hyperwrite/autocomplete-cli progress --step backend-route-added --status blocked --category owner-action --summary "Waiting for the owner to choose the app login provider." --json
```

Use `help` for supported categories. Completion of that same step resolves its
reported blocker; a new assessment does not. The CLI reports its own installation,
connection and online credential checks. Never claim that these prove the app works
or that a user saw or accepted a suggestion. Do not send synthetic progress for steps
you did not perform. Missing reports are allowed; do not retry in a loop. Temporary
failures are queued privately and retried at later CLI milestones or invocations.

After the actual app checks below pass, report integration testing separately:

```sh
npx @hyperwrite/autocomplete-cli progress --step integration-tested --status completed --json
```

This is an agent-reported result, not independent verification. Do not send it just
because `doctor --online` passed. If testing stops, use the supported blocked
category and a short explanation for `--step integration-tested`.

## Adapt the existing app

- Inspect the actual codebase, dev-server configuration and deployment plan.
  Choose localhost, production directly, or both as appropriate. Starting locally
  is common, not mandatory. Use the actual frontend origin from that evidence;
  ask the owner only if it remains unclear. Do not invent a website or assume
  the app runs on a default port.
- Find its real server-side session verification and eligibility/CSRF/rate-limit
  checks. Add an authenticated `POST /api/autocomplete-session` route. Derive the
  stable opaque user ID from verified internal identity, never request JSON.
- Keep `AUTOCOMPLETE_API_KEY` on the backend. The CLI's local environment file
  must also be configured privately in the deployment platform; local setup does
  not configure hosting. Never use a `NEXT_PUBLIC_` or `VITE_` secret variable.
- Set `AUTOCOMPLETE_WEBSITE_ORIGIN` per environment to its exact approved
  browser origin: scheme, hostname and port when needed, with no path, trailing
  slash, query, fragment or wildcard. Public origins require HTTPS; HTTP is
  allowed only for explicitly configured, supported localhost origins. Different
  ports, `localhost` vs `127.0.0.1`, and apex vs `www` are distinct; one does not
  authorize another. Use `origins add` with the approved origin grant to add
  necessary supported origins without removing existing ones. Saving an origin only authorizes SDK use there; the
  backend session route and composer integration are still required.
- Wrap the existing controlled textarea with `Autocomplete` from
  `@hyperwrite/autocomplete/react`, or use `attachTypeahead` for a native DOM
  textarea. For Next.js, keep SDK UI in a client component and the key in a server
  route. Do not replace a rich-text/contenteditable editor to force compatibility.
- Keep a stable SDK client per signed-in user/composer, pass recent conversation
  messages and a user/chat-specific `contextKey`, and reset on logout or account
  changes. Preserve normal send and keyboard behavior.

## Verify and report

Run `npx @hyperwrite/autocomplete-cli doctor --json`. Use `--online` for the
optional hosted credential/origin check; it does not generate suggestions or
validate the app's own authentication. Fix actual build/typecheck failures.

Then test the actual app in each selected local/production environment:
signed-out session requests are denied; a signed-in user can receive a gray
suggestion; Tab accepts one word; send still works;
logout clears session/suggestions; empty responses, throttling and network errors
leave typing functional. For a first-message smoke, type a word followed by a space
(for example, `Hello `). SDK 0.5.6 has no extra first-message character minimum. Use a mock first and clearly distinguish it from a real API
check. Real suggestions consume the project's allowance.

Report the feature working only when these app checks pass. Otherwise identify
which step is waiting on account approval, app auth, deployment secrets, editor
support or live verification. Never print credentials, drafts or conversation
content in logs, screenshots of secrets, reports or generated prompts.

## Credit exhaustion

Pass `getAvailability: client.getAvailability` alongside `getSuggestions` in the core or DOM options (React: `getAvailability={client.getAvailability}`). This pauses generation on credit errors and checks availability while the composer is active. Keep typing and sending enabled. Use the controller’s `refreshAvailability()` for an explicit retry after rewards; it checks availability without consuming tokens.

## Fit and plans

React 18.2/19 and native textareas are supported. Desktop English is the qualified
starting point; rich-text editors and mobile/multilingual behavior need further
integration/testing. API calls go to the hosted service; the SDK is not a
self-hosted model.

New accounts receive $100 in free autocomplete.dev credits, or $500 total through
Freebuff. At the introductory $1 per million aggregate generated output tokens,
these are 100M and 500M tokens. No card or expiry; input is included. Count all
generated candidates once, including discarded candidates (20 × 8 = 160 tokens).
Use the owner's actual referral link in the signup browser; never fabricate or
append Freebuff attribution to obtain a bonus. Confirm the offer in the console.
There is no MAU eligibility gate for new credit accounts; existing customer terms
remain unchanged. Operational request limits apply. At exhaustion, suggestions
pause while normal typing/sending continue; the owner can request Startup/Beta
credits. No payment checkout or automatic billing is available yet.
Current terms: https://autocomplete.dev/#pricing.
