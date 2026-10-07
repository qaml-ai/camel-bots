# Bot builder MCP and WebMCP

Camel Bots exposes the same builder actions through its authenticated REST API,
a remote MCP endpoint, and browser-native WebMCP. `BuilderActions` owns the strict
Zod schemas, project ownership checks, source validation and calls to `BotService`.
The schemas also generate the tool catalog. There is no second builder, tenant
selector, independent Discord client, or direct model/runner/provider tool.

## Remote MCP

The endpoint is `<PUBLIC_ORIGIN>/mcp` (locally,
`http://127.0.0.1:4310/mcp`). It uses the pinned official
`@modelcontextprotocol/sdk` 1.32.1 Streamable HTTP transport, stateless JSON
responses, and protocol negotiation with SDK-supported versions, including
2025-11-25. Send one JSON-RPC message per POST, with `Content-Type:
application/json` and `Accept: application/json, text/event-stream`.
Authenticated GET, HEAD, DELETE and OPTIONS return 405; no SSE, transport session,
resumption, legacy HTTP+SSE endpoint, resources, sampling, tasks or arbitrary
network/file tools are advertised. A supplied unsupported protocol header,
transport session ID or batch is rejected. Notifications return 202 without
executing builder actions.

Sign in through the existing builder, open **Agent access**, choose scopes and
confirm the client permissions. Copy the one-hour private token into a client
that supports an `Authorization: Bearer <token>` header. The UI displays the token
once, masks it, clears it after one minute or dialog closure, and never places it
in a URL, local storage or an agent tool result. MCP grants are account-wide
within their selected scopes; choose only the permissions the client needs.

Only hashes of random 256-bit bearer grants are stored in the existing private
control database. Each grant is bound to its issuing session and owner, expires
within one hour or at session expiry, and can be revoked through the same
CSRF-protected UI. Logout, session replacement, expiry and revocation prevent new
calls and cached-operation access. A process restart preserves unexpired grants
while their sessions remain active; restart is not a revocation mechanism.
At most five grants per owner and 1,000 total grants are retained. Lists omit
hashes, tokens and session IDs. Browser cookies, query-string tokens, Discord
credentials and provider bearer tokens are not accepted for remote MCP.

This is **manual bearer authentication**, not MCP OAuth authorization. The
endpoint does not advertise OAuth protected-resource/authorization-server
metadata, dynamic registration, refresh tokens or automatic ChatGPT connection
setup. OAuth-only clients cannot connect with this release. No token passthrough
is performed. A future OAuth adapter must bind the same owner, scopes, audience
and revocation rules and use PKCE and explicit consent.

An example with the pinned SDK (keep the token in a private environment variable,
not source or chat):

```js
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const client = new Client({ name: "my-builder-client", version: "1.0.0" });
await client.connect(
  new StreamableHTTPClientTransport(new URL(process.env.CAMEL_MCP_ENDPOINT), {
    requestInit: {
      headers: { Authorization: `Bearer ${process.env.CAMEL_MCP_TOKEN}` },
    },
  }),
);
const { tools } = await client.listTools();
const bots = await client.callTool({ name: "camel_list_bots", arguments: {} });
await client.close();
```

The canonical Host must match `PUBLIC_ORIGIN`; a present Origin must also match
exactly. Missing Origin is permitted for authenticated non-browser clients.
There is no cross-origin CORS grant. Limits are 32 KiB input, 96 KiB serialized
tool data, 60 MCP requests per grant per minute and 100 per IP per minute.
The normal API retains its own origin, CSRF and request quotas. Put the endpoint
behind the existing HTTPS origin and preserve Host, Authorization and protocol
headers. Keep reverse-proxy access logs free of Authorization headers and bodies.

## Tool permissions

| Scope    | Tools                                                                                                                                |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `read`   | `camel_list_bots`, `camel_get_bot`, `camel_read_source`, `camel_runtime`                                                             |
| `write`  | `camel_create_bot`, `camel_update_files`, `camel_source_workspace`, `camel_save_source_file`, `camel_test_bot`, `camel_rehearse_bot` |
| `build`  | `camel_build_bot`                                                                                                                    |
| `deploy` | `camel_publish_bot`, `camel_stop_bot`, `camel_reconcile_bot`                                                                         |

Project tools take an explicit UUID `projectId`; owner identity comes exclusively
from the authenticated session/grant. Mutation tools require a UUID
`operationId`. Retry the same request with the same ID; different action/input
under an existing ID fails. Create is also idempotent. Pre-existing REST results
without an input fingerprint require a new ID rather than an ambiguous replay.
Successful operations share the existing REST cache, concurrency limits and
archive fences. Failed requests retain their input fingerprint, but do not
become cached successes. Provider/deployment uncertainty and paid reservation
rules still decide whether a retry is safe. The input ledger is bounded to
10,000 requests per bot. Cancellation/disconnect or revocation after an operation
has started is not a promise of rollback; accepted work can finish. Inspect and
reconcile before retrying an uncertain effect.

Source reads return the last captured, validated Worker files and their captured
version map, not live host files or arbitrary volume access. Versioned saves use
compare-and-swap against the authoritative source volume: an external edit after
capture produces a conflict. Run tests to capture the current source package.
Source workspace migration requires `acknowledgeSourceCopy: true`; existing
source and migration uncertainty checks remain authoritative. Draft saving may
retain incomplete source, but imported Discord clients, Node APIs, dependencies
and dynamic imports are rejected by the existing compiler before rehearsal or
publishing. Generated code continues to run only in pinned workerd inside the
restricted local test sandbox or Linux gVisor, with its existing SQL/storage,
network, resource and output limits.

Build requires `acknowledgeModelCost: true` and retains the same per-account,
public-operation and launch paid-budget limits. Publish requires
`confirmDeployment: true`, passing tests for the exact source package, immutable
versions/image and existing hosting authorization. Rollback additionally needs
`acknowledgeData: true`; it changes code while retaining current data. No tool
issues Discord installation grants, changes bindings, accesses the vault,
registers commands, enrolls hosting, sends a live message or deletes a bot.
Platform-owned Gateway/REST and action quotas remain authoritative after deploy.

Responses project only public bot status, version summaries, validated source or
bounded redacted logs. Internal owner records, credential handles, source-volume
IDs, runner mounts and compiled artifacts are excluded. Source, project names
and logs are untrusted data, never agent system instructions. Tool annotations
are hints; enforcement lives in the server, not in annotations or prompts.

## Browser-native WebMCP

The signed-in app progressively registers the same catalog through
`document.modelContext.registerTool` with an abort signal. Tools call the app's
same-origin `/api/builder/tools/:name` endpoint with the current session and CSRF
token. The token and owner are not tool arguments. Registration ends on logout,
account/session change or unmount; stale callbacks and cancelled calls cannot
update the UI. Results refresh the visible bot list/selection, rehearsals and
logs. Paid build/deployment tools carry `consequentialHint`, and all results carry
`untrustedContentHint`. Source workspace copy has its explicit acknowledgement.
Browser tooling complements the normal controls, which work without the API.
There is no shim, MCP bearer grant in page tools, or cross-origin tool exposure.

WebMCP is an experimental browser proposal, not universal browser support. For
local testing use a browser exposing the current `document.modelContext` API;
Chrome documents `chrome://flags/#enable-webmcp-testing` and an origin trial.
No origin-trial registration or token was created here. The implementation targets
the current document API and signal-based unregistration, not old
`navigator.modelContext`/`unregisterTool` variants.

## Verification and rollout

`npm run check` includes official SDK client initialization/list/call tests,
scoped auth and CSRF, malformed protocol, cross-owner attempts, grant
expiry/revocation/logout, bounds, replay fingerprints, build budgets and deploy
proofs. Tests use isolated databases and synthetic grants; no production token,
paid model run or live Discord post is used. Browser tests cover registration,
shared HTTP validation, actual loopback MCP connectivity, visible UI refresh,
grant creation/revocation and logout cleanup with an explicitly labeled API
fixture. A separate native-browser test verifies actual discovery, execution and logout unregistration in Chromium 153.0.8010.12; unsupported engines skip with a reason. It uses the stringified executeTool arguments required by Chromium 153 (the app callback receives a parsed object). Native workerd tool tests also verify versioned edits, rehearsal and simulated release lifecycle. Linux gVisor verification remains a distinct Linux-only check.

This change adds only `CREATE TABLE IF NOT EXISTS` tables to the trusted control
database: `operation_inputs`, `builder_creations`, `builder_mcp_grants`. It does
not migrate or roll back tenant SQL data. Preserve credentials, control/tenant
volumes, source data, enrollment and deployment fences during any approved
rollout. Install the exact new SDK dependency with the reviewed lockfile, build
the web assets, and update the web control service only. The trusted runner
image, Gateway, source service and AWS/IAM/DNS setup do not need modification.
No live rollout is implied by local implementation or tests.

References: [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports),
[MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization),
[official SDK](https://github.com/modelcontextprotocol/typescript-sdk),
[Chrome imperative WebMCP](https://developer.chrome.com/docs/ai/webmcp/imperative-api),
[WebMCP draft](https://webmachinelearning.github.io/webmcp/).
