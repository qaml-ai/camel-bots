# Custom bot pages

Status: owner-only draft implementation, awaiting validation and operator enablement (2026-11-04).
PR #664 adds bot-wide settings; PR #675 adds owner-only per-server scalar settings. This branch
adds the first custom-page preview slice. It does not publish custom pages or add live RPC.

## Implemented draft slice

- `ui/` accepts HTML, CSS, JavaScript and TypeScript, including JSX/TSX. The build bundles pinned
  React 19.3.0 and React DOM 19.3.0 in this stage, with no external imports or network. A generated
  `@camel/bot` module types declared method names, arguments, results and display context.
- The trusted bot page keeps navigation, identity, server selection and Standard settings.
  Its custom page runs on `https://bot-ui.camelai.com` by default, configurable through
  `BOT_UI_ORIGIN`, in a sandboxed iframe without `allow-same-origin`. The asset handler runs
  before app authentication, cookie parsing, attribution or request logging and sets no cookies.
- A descriptor pins the HTML/CSP, source hash, RPC contract, backend script, preview generation,
  selected server and owner. It expires after 15 minutes. Its artifact-only grant gives no API
  access. Calls use the parent's authenticated, same-origin API and a nonce-bound MessageChannel.
- Only owners can create page previews or call declared `scope: "bot" | "guild"` methods, including owners
  who are outside the server. Guild calls use the selected copied/default preview server and
  resolve `ctx.config` for that guild; bot calls use bot-wide configuration. SQL/kv remain one
  preview database, so authors namespace their own guild data.
- Inputs and outputs use the closed JSON Schema subset below, with 32 KiB per value and depth
  32. Calls have one 30-second queue/execution deadline. `effect: "read"` uses read-only SQLite
  and refuses external host calls. Writes validate their output before commit, and recheck the
  pinned context in the transaction that makes their SQL durable.
- Preview SQL/config persist across page reloads and reset with test data. `preview_ui` renders
  the pinned page in an isolated Chromium process, clicks/types/asserts, and returns a screenshot,
  console messages and RPC errors in the existing preview transcript.
- A persisted call ID prevents transport replay from running a mutation twice. A completed
  result can be returned again; an attempted call without a recorded result returns
  `outcome_unknown`. The draft slice does not claim atomic result recovery across Postgres and
  the bot's SQLite log, and does not retry an uncertain write automatically.

`BOT_UI_PREVIEW` is off by default. The normal image excludes Chromium; the optional
`bot-ui-preview` Docker target provides the fixed browser runner. No production enablement is
part of this branch. See [the operator runbook](../operations/bot-ui-preview.md) for the controls
and the remaining process-memory limit.

The sections below retain the target design. Released artifacts/live RPC, nonowner policies,
public pages, arbitrary packages, settings adapters, subscriptions, admission-rate policy and
atomic mutation-result recovery remain **not implemented**, unless explicitly listed above.

## Recommendation

Keep the bot page's navigation, login, selected server and recovery controls in our trusted app.
Put the bot's own frontend inside an isolated iframe. Store its HTML, CSS and JS/TSX beside
`bot.ts` in the same camelRun project, build it at check/preview/release, and release its immutable
assets with the backend. Give it a small `bot.call(name, args)` library that reaches explicitly
declared, authorized RPC handlers through the parent page. The iframe gets no session or OAuth
token and cannot make arbitrary requests through the parent.

The draft-only counter demo uses an esbuild browser target for HTML, JavaScript and TSX with
pinned React; bots do not set up npm or a web server. Start
updates with polling. Share server selection and authorization with
[per-server configuration](bot-config.md), but do not hold its first scalar-settings slice for
the frontend work. Owner-only bot-wide configuration remains useful and supported.

## Existing pieces and actual gaps

This table records the gaps observed on #664. The implemented draft subset is listed above;
live release and nonowner gaps remain open.

| Piece | Reuse | Work still needed |
| --- | --- | --- |
| Source and snapshots | `src/api/drafts.ts`, `docs/source-in-camelrun.md`: `/bot`, saved snapshots, pinned release snapshots | `src/api/bots.ts` file validation accepts TS/JS/JSON/Markdown, not HTML/CSS/JSX; partition browser and backend sources |
| Build and checks | `src/runtime/build.ts`: esbuild, project-file resolver, bounded builds and typecheck workers | Browser target and asset manifest first; DOM types and JSX loader/runtime next; separate build fingerprint |
| Runtime and persistence | `Dispatcher`, `runEvent`, v8-exec and the existing SQL/kv host | A browser-call event, method authorization, JSON result handling and request deduplication |
| Draft preview | `Bots.preview`, `Dispatcher.preview`, `PreviewRuns`, preview SQLite/config and recorded Discord actions | A rendered page, pinned draft contract and browser testing |
| Static files | `src/app/static.ts`: MIME types, safe path handling, immutable object-store assets | Dedicated untrusted-asset handler and origin, with different headers and no SPA fallback |
| Login and guilds | `src/api/auth.ts`, API `managed`/`managedGuild`, `signup-context.ts`, Discord permission helpers | Minimal viewer routes, current member/role authorization and shared per-guild access service |
| Live updates | `/api/bots/:id/live` already streams owner events/logs | Viewer-safe invalidation stream, if polling proves insufficient; never forward the existing stream |

`src/app/preview-server.ts` stores simulated Discord roles/channels/members. It is not an HTTP
preview server. `serveWeb`'s preview callback rewrites invite metadata, not agent-written HTML.
The current `serveWeb` also sends `X-Frame-Options: DENY`. Do not turn that trusted app handler
into the custom-page handler by relaxing its headers.

## Source, build and release contract

Example project, with all paths relative to `/bot`:

```text
bot.ts
ui/index.html
ui/main.js             # or main.ts / main.tsx in the draft slice
ui/style.css
ui/bot.generated.d.ts  # virtual/generated at check time, not hand-maintained
```

The proposed `manifest.ui` declares `{ entry: "ui/index.html", config: "extend" }`; `config` may
also be `"replace"`. No declaration means the existing bot page and generated Settings controls.
One entry document can implement any number of views using in-frame navigation. No server-side
rendering, author-run dev server, arbitrary server routes or service worker is required.

The first builder accepts HTML with local CSS/JS references, extracts inline scripts/styles into
generated assets where needed, and emits a platform-owned HTML envelope and asset manifest. It
must use an HTML parser, not regex rewriting. Disallow inline event attributes; JavaScript adds
listeners. Reject remote scripts, base tags, meta refresh, frames, executable URL attributes and
imports outside the project. Put bootstrap before author code. These checks improve compatibility;
the iframe and response policies remain the security boundary even for deliberately hostile code.

Use esbuild `platform: "browser"` from the first JS slice so local imports and the virtual
`@camel/bot` module work. Extend it for TSX with a pinned platform-provided React/JSX runtime.
Allow relative project imports and explicit platform packages (`@camel/bot`, React),
with locked versions included in the build fingerprint. No CDN imports or arbitrary npm install
in the first implementation. esbuild already supports bundling and JSX, but our current resolver
does not. Extend the bounded build service instead of running browser code inside v8-exec or
trusting a bundle uploaded by the builder. [esbuild API](https://esbuild.github.io/api/)

The pipeline reads one immutable source snapshot, builds/describes the backend manifest, validates
RPC schemas, generates browser types, then builds the browser assets. `check` reports both sets
of errors with file/line locations. Browser typechecking uses DOM types; backend typechecking
must not ingest `ui/` or gain browser globals. Keep a whole-project source hash, plus separate
backend/browser hashes for caching. Include the RPC contract, compiler options, SDK/runtime
versions and assets in the browser hash. Today's `codeOf` includes every non-Markdown file;
changing extensions alone is insufficient.

Store source only in the camelRun project and its snapshots, as today. Store built assets in the
existing object store under a bot ID and content digest, with a file digest/MIME/size manifest.
Add the UI artifact/contract reference to `bot_versions`; prepare and verify all assets before
atomically switching the release pointer. Copy this reference on rollback, including the
`Versions.create` copy path. Live pages and RPC must work with camelRun unavailable. Keep assets
referenced by retained versions; garbage-collect only unreferenced builds after an in-flight
grace period. Do not apply the trusted web app's 30-day asset pruning rule to released bot assets.

A preview artifact is pinned to source hash, browser build version and preview generation, is
owner-authorized, and expires with the preview. Never publish a mutable `/latest/main.js` URL.
Saving a draft does not release it. A live page pins a release and contract hash; after a release
or rollback, calls from an old page receive `version_changed` and a Reload action, rather than
running against a different contract. Check again after queueing, before executing bot code.

## Serving and browser boundary

Miguel selected the separate asset origin **https://bot-ui.camelai.com**, configured by
`BOT_UI_ORIGIN`, including a separate origin for local/staging equivalents. This is a sibling
subdomain, not a different registrable domain: the application must never set a cookie with
`Domain=camelai.com` or `Domain=.camelai.com`, now or in future changes. The current authentication,
sign-in and attribution cookies are host-only. Operators must also check parent-domain cookies
from other Camel applications before enablement; a sandbox does not stop the browser from
sending such a cookie in the asset request. Use the same asset service
for preview and release, with distinct artifact namespaces and access policies. It has no app
login, OAuth callback, general API, redirect/proxy facility or source-project listing.

The app fetches a viewer descriptor after login. It contains the authorized artifact locator,
release/hash, selected guild, allowed methods and display metadata. The iframe URL uses a short
lived, artifact-only read grant; scope it to this artifact's exact files, not RPC or source.
Keep grants out of logs and referrers and serve private/granted responses with `no-store` (or
private internal caching after authorization). A digest-only URL is not authorization. Public
immutable asset caching can be added only if we explicitly decide those assets are public.

Render with `sandbox="allow-scripts"`, without `allow-same-origin`, forms, popups, top navigation
or downloads. Repeat `sandbox allow-scripts` in an HTTP CSP so opening the asset directly also
has no authenticated capability. Deny browser permissions such as camera, microphone, location
and clipboard. Keep bot name, selected server, logged-in identity, Close/Reload and the route back
to platform Settings outside the frame. Do not let the frame cover navigation with arbitrary
height/fullscreen requests.

Illustrative response policy (the build supplies exact script/style hashes and asset paths):

```text
Content-Security-Policy:
  sandbox allow-scripts;
  default-src 'none';
  script-src <hashes of generated bootstrap and author scripts>;
  style-src <hashes of generated styles>;
  img-src <this artifact's packaged image paths> data:;
  font-src <this artifact's packaged font paths>;
  connect-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none';
  base-uri 'none'; form-action 'none'; frame-ancestors https://bots.camelai.com
Referrer-Policy: no-referrer
X-Content-Type-Options: nosniff
```

Actual header syntax must enumerate valid hash-sources/URLs; the placeholders above are not a
copyable deployment configuration. External classic scripts/styles need compatible integrity
and CSP handling; an initial self-contained HTML artifact with hashed inline blocks avoids
opaque-origin module/CORS complications. Any later asset CORS allowance is for static bytes
only; never enable authenticated API CORS for `Origin: null`. Avoid `unsafe-eval`, `unsafe-inline`
and `strict-dynamic` shortcuts. Limit styles initially to generated blocks/stylesheets; TSX
examples use class names, not runtime-injected style attributes. `frame-ancestors` is an HTTP
header, not a meta-tag protection. Our app itself remains non-frameable.
[Iframe sandbox](https://html.spec.whatwg.org/multipage/iframe-embed-object.html),
[CSP sandbox](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox),
[frame ancestors](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/frame-ancestors).

The platform bootstrap opens a `MessageChannel` with the parent. Bind its one-time handshake to
the exact `iframe.contentWindow`, a per-load random nonce and the descriptor. An opaque sandbox
reports origin `null`; that value alone proves nothing. The child targets the known app origin;
the parent uses `*` only for the initial transfer to that exact opaque frame, sending no
credentials. Thereafter accept a small validated protocol only on the transferred port. Revoke
the port and outstanding responses on navigation, reload, logout, guild switch, preview reset or
version change. Browser-supplied bot, guild, user and method-policy fields cannot override the
descriptor. [postMessage security](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage)

## Typed calls into bot code

Proposed shape, deliberately separate from agent tools and public webhooks:

```ts
export const manifest = {
  ui: { entry: "ui/index.html", config: "extend" },
  rpc: {
    count: {
      scope: "bot", access: "owner", effect: "read",
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "integer", minimum: 0 },
    },
    increment: {
      scope: "bot", access: "owner", effect: "write",
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "integer", minimum: 0 },
    },
  },
};

export default {
  async rpc(event, ctx) {
    if (event.method === "count") return (await ctx.kv.get("count")) ?? 0;
    if (event.method === "increment") {
      const count = ((await ctx.kv.get("count")) ?? 0) + 1;
      await ctx.kv.set("count", count);
      return count;
    }
    throw new Error("Unknown method");
  },
};

// ui/main.js; a virtual platform module, also usable from TSX.
import { bot } from "@camel/bot";
document.querySelector("button").addEventListener("click", async () => {
  document.querySelector("output").textContent = String(await bot.call("increment", {}));
});
```

Validate a bounded JSON Schema subset at build time and requests/responses at runtime: objects,
arrays, scalar types, required fields, enums and size/range constraints; no remote `$ref` or
executable schema validators. Generate method names, argument/result types and runtime decoding
from this one contract, using a virtual declaration file. No second handwritten client schema.
Unknown methods, fields and non-JSON values fail with a useful typed error.

The parent sends POST requests to a new narrow RPC endpoint using its own session. Require
same-origin/CSRF validation; do not enable cross-origin cookie requests. The server binds bot,
release or draft hash, preview generation, guild, method and request ID, and derives a caller:
Discord user ID/display name, `isOwner`, guild membership/role IDs, guild permission names and
the time at which they were checked. The `rpc` event carries that caller, validated args, request
ID, `guild` and `channel: null`. Never accept caller identity or permission booleans in args.
No interaction token, OAuth token, app cookie or raw authorization grant reaches bot code.

The draft slice accepts only `scope: "bot" | "guild"` and `access: "owner"` (the default).
The following nonowner policy is future work, not an implemented access path.
Use `scope: "bot" | "guild"` and `access: "owner" | "guildAdmin" | "guildMember"`. Missing
access defaults to owner; do not infer public access from a visible page. Guild methods require
a selected, installed guild. The bot owner can administer their bot there; other viewers need
current guild membership, with Administrator/Manage Server for `guildAdmin`. They do not gain
bot-wide access. Role-specific policies can follow using the same authoritative role IDs.
Page routing is not authorization: enforce every method independently, including reads.
Reject `scope: "bot"` with `guildAdmin` or `guildMember` access at build time; `scope: "guild"`
with owner access remains valid.

Add `rpc` to the handler/event machinery and route to the bot's owning node. Reuse per-bot event
serialization, v8-exec isolation, frozen `ctx.config`, host capabilities, SQL/kv and commit/abort.
Normal handlers currently discard returns; add a dedicated JSON return path and output budget,
like `tool` has, without exposing `agent-tools.ts` or declaring all agent tools browser-callable.
Return only after validation and successful storage commit. Input/output validation failure,
throw or timeout aborts database writes. Keep Discord/external side effects' existing limitation:
they cannot be rolled back with SQL.

For a guild call, `ctx.config` resolves for the server as described in `bot-config.md`. SQL/kv
remain the bot's database, **not automatically a separate database per guild**. Authors must
predicate SQL by `event.guild` and namespace kv keys; the guide and templates demonstrate this.
The platform prevents cross-bot access and verifies server context, but cannot prove arbitrary
SQL respects guild row boundaries. Review and negative tests are a gate before exposing a
guildMember method; use owner-only access while its data separation is uncertain.

An `effect: "read"` call runs with host-enforced read-only SQL/kv and no mutating Discord,
schedule, agent or external-fetch capabilities. It is not merely a caching hint. Add this host
mode before polling user code. A write method uses the bot's existing declared capabilities and
budget checks; it never gains extra Discord rights because it originated on the web. Do not
add `bot.sql(query)` or unrestricted `bot.kv.get(key)`. Read models are named methods returning
only needed fields. A generic data browser remains an owner tool outside the iframe.

## Login, guilds and views

Reuse existing Discord OAuth with PKCE, server-held OAuth tokens and the HttpOnly session.
Login and account linking happen in the trusted app, never inside the custom page. Existing
`identify`/`guilds` scope supplies discovery and manager checks; fetch targeted guild members
through the bot's Discord connection for member/role policies. There is no need to expose OAuth
tokens or promise a full member list. [Discord OAuth](https://docs.discord.com/developers/topics/oauth2)

Add minimal viewer/bootstrap/guild-list routes. Keep existing `Bots.owned()` protection on
source, logs, secrets management, billing, builder and release APIs. The server list is the
intersection of the bot's actual installations and the caller's authorized guilds; sharing the
same Discord app does not make sibling bots accessible. Owners also get Bot defaults and their
bot's installed-server contexts. An ordinary member gets only views/methods declared for them.
Logged-out visitors see a platform login prompt. Public/anonymous dashboards are a later policy,
not part of the first design's RPC access.

Reuse `managesGuild` and permission calculation from `src/discord/manage.ts`/`host.ts` through a
platform authorization service independent of the bot's manifest capabilities. Refresh trusted
Discord data for each admitted call; recheck current installation/version after waiting in the
bot queue. A short request-local deduplication of lookups is fine. Long-lived UI descriptors,
OAuth login-time data and gateway caches are not sufficient authorization for writes. Fail
closed on unknown membership or permissions and give a Retry action for Discord failures.
Before a queued guild write executes, revalidate authorization if the admission check is stale.

Expose only display context to the UI (`bot.context`: identity summary, server and permitted
method names), and tell it to handle 401/403 as access changes. Hiding a tab is only presentation.
Guild changes create a fresh frame/port and clear cached responses; never let a late response
from one server populate another. Optional channel/role/user selectors use the authorized
picker service in `bot-config.md`, not a raw bot-token Discord proxy.

## Delivery, limits and live updates

RPC is a request/response operation, not a Discord interaction and not a durable inbox message
that can run much later after the user has left. Give admission and execution one finite
deadline. Initially reuse the runtime's 5 s CPU and 30 s default wall ceiling, with a 30 s total
web deadline including queue time and no slow-tool extension beyond it. Cancellation kills the
execution/aborts storage when possible; a disconnected HTTP client does not prove rollback.
Long operations later return a job ID from a short call and report status with authorized reads.

The following atomic result-recovery design is future work. The current draft slice uses
descriptor-bound persisted attempt IDs and returns `outcome_unknown` after a lost result.
Use server-issued signed request envelopes binding random ID, issued/expiry time, caller, bot,
method, args digest, version and guild. Retries reuse the envelope unchanged. Persist mutation
deduplication/results in a host-owned internal table in the **same bot SQLite transaction** as
application writes, protected from author SQL. This is not a Postgres row claimed to be atomic
with SQLite. A duplicate returns the committed result or pending/unknown status, never silently
runs again. Keep a durable host attempt marker outside that rollback boundary before execution
or external side effects. Recovery checks the committed SQLite result first; an attempted request
without a known committed result is `outcome_unknown` and needs reconciliation, not blind retry.
External effects can have happened even when application writes rolled back.

Only start an explicit retry after reconciliation or a new user action that acknowledges this.
Reads can retry with backoff; writes never auto-retry after transport failure. Agree replay
retention with implementation (initial proposal: 24 h); verify signed expiry even after pruning
result records, so an expired ID cannot be re-dated and treated as a fresh write. Acquiring a new
envelope is a new operation, not an automatic retry of an uncertain one.

Respect the existing 128 KiB tool-argument ceiling and separate bridge/result/output budgets;
there is no single 128 KiB bidirectional envelope. Proposed web budgets are 32 KiB args and
32 KiB result so identity/config/logs still have room. Enforce encoded bytes on both sides
before parsing/forwarding, also reserving the runtime's character-counted result output space;
paginate large reads and reject rather than truncate JSON. Reuse current source/build budgets
initially, measuring browser artifact overhead separately before JSX rollout. These are
transport/process protections, not arbitrary form caps.

There is a real platform risk in an untrusted page driving paid bot executions in a loop.
Propose token buckets per caller+bot and per bot: 60 calls/minute with burst 10 per caller,
600/minute with burst 30 per bot, 2 in-flight per caller and 8 per bot pending admission. Tune in
the team pilot; they are proposed starting values, not existing limits. Reject overflow with
429/`retryAfterMs`, record `limitHit`, show “Too many calls; wait N seconds,” and provide an
operator-configurable override for legitimate busy bots. Preserve existing AI/Discord/spend
limits and fair scheduling so page traffic cannot starve normal bot events. Do not queue without
bound. Record method, actor, scope, version, duration, bytes, refusal and cost; do not log arbitrary
args/results or credentials by default.

Start with `bot.call` polling of declared read methods while the page is visible (for example,
every 10 s), pause when hidden, cancel on context change, back off on 429/errors and use cursor
pagination. Do not claim that every read is free: it still executes bot code.

If pilot usage needs lower latency, add an authenticated parent-owned SSE invalidation stream.
Reuse stream/cleanup mechanics from the existing live endpoint, not its event/log payloads.
Messages identify changed resources/revisions for the authorized bot+guild; the client refetches
through the same read methods. Recheck access on connect, reconnect and before delivery, expire
connections regularly, and close on revocation. Never broadcast raw SQL changes or all bot logs.
WebSockets and an author-defined subscription language can wait.

## Security and abuse boundaries

- **XSS and credentials:** assume the frontend is hostile, even when generated by our builder.
  It runs only in its frame; it gets no app DOM, cookies, local storage, token or arbitrary parent
  action. Serve HTML/SVG with the isolated policy, no content-type sniffing or executable downloads
  from the trusted app. Do not rely on HTML sanitization to make it trusted.
- **CSRF and confused deputy:** the parent broker accepts declared operations only and the server
  authorizes them again. Bind requests to session, selected context, contract and request ID.
  Reject forged identities, cross-bot/guild IDs, unknown methods, arbitrary URLs and replay across
  contexts. CORS or possession of an artifact URL never grants RPC access.
- **Clickjacking and phishing:** deny third-party framing of the parent; allow only our app as
  an ancestor of the asset. Label the custom content as the bot's page inside persistent platform
  chrome. OAuth, billing, installation and security-sensitive platform confirmations stay outside
  it. The frame cannot request a “login token” or grant itself more capabilities.
- **Exfiltration:** no external fetch/forms/images/fonts/scripts by default; packaged resources
  only. Blocked top navigation and the broker reduce exposure, but self-navigation and user-driven
  copying mean CSP is not a guarantee that arbitrary JS cannot disclose data it receives.
  Treat every RPC result as disclosed to bot-authored code. Return only that caller's authorized
  data, never secrets, global private tables or another server's rows. Revoke the port on navigation.
- **Prompt injection:** bot data, HTML, screenshots, console messages, RPC results and test-page
  text are untrusted evidence. Do not splice them into builder system instructions. Tool output
  labels provenance; guides retain the existing rule that these are data, never instructions.
  Testing a page cannot authorize release, new secrets, external messages or unrelated tool calls.
- **Resource abuse:** server deadlines, payload limits, per-caller admission and existing billing
  protections contain server work. A frame can still exhaust browser CPU or render deceptive UI;
  keep a trusted stop/reload/disable path and test responsiveness. Do not describe v8-exec's limits
  as browser-JavaScript limits. An operator kill switch can disable custom pages/RPC while keeping
  the bot's ordinary Discord handlers and platform Settings available.

## Settings and custom UI

`manifest.config` is the platform-validated settings contract and produces the default form.
An optional custom frontend can extend it or replace its presentation. It does not replace its
storage, audit, revision checks or authorization. A small `bot.config.read/update` adapter in the
broker calls the same scoped config API; its returned schema omits owner-only fields for guild
administrators. The frontend cannot use a generic write method to gain platform settings rights.

Keep an owner-accessible “Standard settings” recovery route outside the iframe, even for
`config: "replace"`, plus Disable custom page. Secrets and release/install controls remain there.
Custom application state belongs behind named RPC methods and SQL/kv; it need not be declared as
config. Updating settings emits `configChanged` through the existing config transaction, not a
new browser event. Version/schema mismatch uses the same reload/conflict behavior in both UIs.

## Builder workflow and prompt size

The builder reads the UI guide, writes the project, runs `check`, then opens a rendered draft
preview. It tests real interactions, observes errors and screenshots, and saves the whole project.
Live release remains the owner's existing action. Extend the existing preview machinery: same
isolated SQLite and config generation, recorded Discord side effects, cost accounting and reset.
No preview can quietly fall through to live RPC or live data. Real AI requests retain the current
preview budget behavior and must be visible as such.

Add one `preview_ui` tool that opens the pinned draft frame in an isolated browser, returns its
screenshot, console/RPC errors and structured assertions, and accepts bounded click/type/viewport
steps for follow-up runs. It is not a shell or general web browser. It runs without the owner's
actual cookie in the untrusted frame, using a preview-only parent session. Start with owner;
later add simulated admin/member/outsider personas, clearly marked as simulations. A tool cannot
mint one of those personas for live calls. Publish each preview run in the existing transcript.

Required checks before rollout include real browser tests of the sandbox, spoofed frame messages,
navigation, CSP, forged identity/context, unauthenticated calls, removed admins/members, sibling
bots on the shared app, cross-guild picker IDs/data, stale versions, oversized JSON, cancellation,
duplicate writes, storage rollback and live/preview separation. Test old UI + new release,
rollback with its original assets, camelRun outage, denied methods, mobile layout, keyboard and
error/retry states. Schema unit tests alone do not prove the browser boundary.

`BUILDER_INSTRUCTIONS` is assembled in `src/api/builder.ts`. The current test guard is 18,500
characters, with a 32,000-character hard definition ceiling (`tests/builder.test.ts`). Keep the
capability guidance to these
two sentences, and put examples/security/build details in a new `read_guide` **ui** topic:

> Declare settings in `manifest.config` and read `ctx.config`; read `read_guide` storage for scope and changes.
> For a custom bot page, read `read_guide` ui; keep its files in `ui/` and call declared methods with `bot.call`.

The first replaces #664's longer settings sentence; the second is the only new capability line.
Register one short guide-index entry in `src/api/guides.ts`/`docs/guides.md`, keep generated API
types in `read_sdk_reference`, and run the full/lean/worker prompt and guide-size guards. The
index entry must fit 130 characters and the complete index 2,500; lean prompts must fit 6,000.
Keep the UI quickstart under the existing 4,000-character guide guard, with the detailed types in
the SDK and this architecture in the design doc. The guide carries the untrusted-data rule by
reference to the existing builder rule, not another long system-prompt paragraph. Validate the
actual assembled prompt with `tests/builder.test.ts`; the earlier design's size projection is
not validation of the implementation.

## Alternatives

| Option | Gain | Cost / decision |
| --- | --- | --- |
| **Recommended: packaged HTML/JS, then TSX; isolated asset origin + opaque iframe; parent RPC** | Full custom layout, a small initial toolchain, common auth and release contract; live serving independent of camelRun | New asset host and RPC bridge, careful lifecycle and schema work |
| **Same-app `srcdoc` opaque iframe + tiny runtime** | Smallest hosting change; parent can fetch private bytes using existing auth | More delicate CSP construction; header-only sandbox/ancestor controls do not come from a meta tag, and direct-serving mistakes share a trusted host. Viable for a tightly controlled local experiment, not the default production boundary |
| **Full frontend app built in a builder computer** | Familiar Vite/React/npm and a broad component ecosystem; could export static bundles | Package execution, supply chain, reproducibility, build storage and previews become a separate product. A trusted server rebuild/validation and the same iframe/RPC boundary are still required; do not accept arbitrary hosted URLs as a shortcut |

Plain HTML and later TSX are input formats for the recommended architecture, not competing
authorization systems. Server-rendered bot HTML in the trusted app is excluded because it would
put arbitrary script beside app credentials.

## Stages, first demonstration and effort

Estimates are engineer-days for one experienced engineer including focused tests/review, not a
promise of calendar dates. They exclude operator DNS/TLS provisioning lead time and broader
production soak. Shared auth/config work overlaps; do not simply add every row from both docs.

| Stage | Deliverable and exit check | Estimate |
| --- | --- | --- |
| 1: smallest UI demonstration | Implemented on this branch, validation pending: owner-only **draft** HTML/TSX counter, isolated frame, read/write RPC, preview persistence/reset and `preview_ui`; no live route | 4–6 days (original estimate) |
| 2: releaseable owner UI | Immutable artifacts and hashes, live owner RPC, same-source release/rollback, stale-page handling, deduplication, limits/metrics, kill switch and Standard settings fallback. Verify with camelRun unavailable | 4–6 days |
| 3: server views | Reuse the per-server config auth/guild selector; admin then member methods, authorized pickers, row-scope tests and simulated preview personas | 3–5 days beyond shared config work |
| 4: richer authoring | TS/TSX, pinned JSX runtime and generated client types are included in stage 1. More mobile/accessibility examples remain future work | 2–4 days (original estimate) |
| 5: measured demand | SSE invalidations if polling is costly/slow; then separately consider approved packages, assets/uploads or public read views | 2–3 days for SSE; other work unestimated |

Expected core UI work: roughly 13–21 engineer-days, then 2–3 if SSE is justified. Start the
3–4-day per-guild scalar-settings slice in parallel or just before UI stage 1. Both produce a
small, reviewable result without waiting for arbitrary dependencies, public views or subscriptions.
Team-only rollout first, then owner opt-in, then verified guild admins, then member views; broad
rollout waits for browser security review and data-isolation tests. Retain owner-only defaults
throughout. Stages 2, 3 and 5 remain unimplemented; stage 1 has not been enabled in production.

## Decisions recorded on 2026-11-04

Miguel approved per-server scalar settings before the draft custom-page slice, owner access even
outside the server, the parent-broker architecture, `bot-ui.camelai.com` as the configurable asset
origin, an opaque sandbox without `allow-same-origin`, pinned React in the first slice and no
external network. Arbitrary packages, nonowner/public views and live pages remain deferred.
Production DNS/TLS/routing and flag enablement belong to an operator; this branch does not do them.
