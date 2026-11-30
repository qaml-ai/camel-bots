# camel pages (v1)

Status: design, implementation-ready (2026-11-08). Decision by Miguel, 2026-11-08. Nothing below exists yet unless a
file:line says so. Line numbers are on main at `19f8b672`. "#677" means branch `codex/bot-ui-preview`.

## Decision in one paragraph

A bot's pages are `ui/*.tsx` files that may import only from `@camel/ui`. When a draft is checked, we parse them with
the TypeScript compiler, never run them, validate them, and compile them to a JSON component tree. camelBots renders
that tree with its own React components. Values in the tree are literals, `config.<key>`, `bot.data(name, args?)`
results, and fields of the row inside a list template. Clicks call `bot.method(name)`. Data and methods are handlers in
the bot's `ui` export, run by the runtime like `tools` (bundle.ts:157, prelude.js:501). No bot code runs in a browser.
Pages appear in three places:
- on the bot page, for its owner;
- in Settings → Server settings, for server managers;
- in Discord Activities, for everyone in the Activity.

A bot with no `ui/` gets a generated page that shows only `<Settings/>`. The iframe in #677 (`docs/design/bot-ui.md`)
becomes a later escape hatch. We keep its server parts: the JSON schema contract, read-only execution, idempotent call
ids, preview generations and `preview_ui`. We drop its asset origin and iframe.

## 1. `@camel/ui` v1

### Components

Each component's props are listed exactly. "V" means a value (see the binding grammar below). Every other prop takes a
literal.

| Component | Props | Notes |
| --- | --- | --- |
| `Page` | `title: V`, `access?: "owner"\|"guildAdmin"\|"member"` (default `"owner"`), `refresh?: "live"\|"off"` (default `"live"`) | It must be the root and appear exactly once. `access` decides who can open the page. Each data or method in it is also checked on its own. |
| `Section` | `title?: V`, `description?: V`, `columns?: 1\|2\|3` | Lays out its children in a grid. On a phone this is always 1 column. |
| `Text` | `tone?: "default"\|"muted"\|"success"\|"warning"\|"danger"`, `size?: "sm"\|"md"\|"lg"`, `format?: Format`; children: JSX text and `{V}` | Always rendered as plain text. Newlines are kept. |
| `Stat` | `label: V`, `value: V`, `format?: Format`, `hint?: V` | A KPI tile. |
| `Table` | `of: Data`, `columns: Array<{ key: string; label: string; format?: Format; align?: "start"\|"end" }>`, `numbered?: boolean`, `empty?: string`, `limit?: number` (default 50, at most 200); optional child template `(row) => <Button/>` for one actions column | `key` is a field of the row, given as a dotted path. On a phone each row is shown as a stacked card. |
| `List` | `of: Data`, `empty?: string`, `limit?: number` (default 50, at most 200); child: `(row) => JSX` | A repeated template. |
| `Chart` | `of: Data`, `kind: "line"\|"bar"`, `x: string`, `y: string \| string[]`, `label?: string`, `format?: Format` | At most 4 series and 500 points. It is an SVG drawn by our own component, so we add no new chart dependency (web/package.json has none). |
| `Form` | `action: Method`, `submit?: string`, `confirm?: string`, `args?: Record<string, V>`; children: `Field` | The fields' values are merged over `args`. The method's input schema checks the result. |
| `Field` | `name: string`, `label: string`, `type: "text"\|"number"\|"boolean"\|"select"`, `default?: V`, `choices?: Array<{label,value}>`, `min?`, `max?`, `multiline?`, `required?` | Only allowed inside a `Form`. |
| `Button` | `action: Method`, `label: string`, `args?: Record<string, V>`, `confirm?: string`, `tone?: "default"\|"danger"` | `confirm` opens our confirm dialog first. |
| `Tabs` / `Tab` | `Tab`: `title: string`, children | Switching tabs only changes what is shown. Data in hidden tabs loads when the tab opens. |
| `Image` | `src: V`, `alt: string`, `width?: number`, `height?: number` | See "Images" under Security. |
| `Settings` | `fields?: string[]` (default: all of them) | Renders `manifest.config` fields with the shipped `ConfigForm` (web/src/pages/discord/bot/config.tsx:81). It saves through the existing config APIs, and their rights apply. It is not a method. |

`Format` is one of `"number"`, `"percent"`, `"date"`, `"datetime"`, `"relative"`, `"duration"` (ms) or `"user"`.
- Dates are ISO strings or epoch ms.
- `"user"` takes a Discord user id. The server swaps it for `@name` from the guild's members, up to 100 per page load,
  through the host's `fetchMember` (src/discord/host.ts:1930). An id it cannot resolve renders as the raw id.

### Binding grammar

A page file is `import … from "@camel/ui"` plus `export default (<Page …>…</Page>)`. Nothing else may appear at the top
level. Every expression inside `{}` must fit this grammar:

```text
V      := Literal | ConfigRef | DataRef | RowRef
Literal:= string | number | boolean | null | [Literal*] | { key: Literal* }   (no spreads, no computed keys)
ConfigRef := config.KEY                         KEY ∈ manifest.config
Data   := bot.data("NAME") | bot.data("NAME", { key: Literal|ConfigRef|RowRef, … })
DataRef:= Data ( .ident | [integer] )*          a field of the result
RowRef := ROW ( .ident | [integer] )*           ROW = the template's single parameter
Method := bot.method("NAME")
Template := (ROW) => JSX                         only as the child of List or Table
```

These are all rejected: operators, calls other than `bot.data` and `bot.method`, template strings, conditionals, `&&`,
`.map`, variables, hooks, other imports, JSX spread, `dangerouslySetInnerHTML`, `style`, `className`, and intrinsic
lowercase tags such as `<div>`. To format text, use `format`. To decide what to show, write a data handler that returns
it. A `bot.data(...)` that appears several times with the same args is fetched once per load.

### What the viewer sees

- **Loading:** each component bound to data shows our skeleton (web/src/components/ui/skeleton.tsx). Data loads in
  parallel, and each component shows as soon as its own data arrives.
- **Errors:** an inline "Couldn't load this. Try again." (our string, translated) with a Retry button. The owner also
  gets a closed "Details" under them: open, it shows the bot's error message and the run id, which they can follow to
  Activity. A failed method shows the same kind of error as a toast and keeps the form's values. `403` shows "You no
  longer have access", and `409 version_changed` shows "This page was updated. Reload".
- **Empty:** a result of `[]` or `null` shows the `empty` text, or "Nothing here yet" by default.
- **A missing field** (a DataRef path that is not in the result) renders as `—`. In a preview it also adds a builder
  warning.

### Example: leaderboard bot

```tsx
// bot.ts
export const manifest = { config: { weekStart: { type: "select", label: "Week starts", default: "mon",
  choices: [{ label: "Monday", value: "mon" }, { label: "Sunday", value: "sun" }] } } };
export const ui = {
  data: {
    top: { access: "member", input: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100 } } },
      async run({ limit = 10 }, ctx, call) {
        return ctx.sql.query("select user_id, points from scores where guild = ? order by points desc limit ?", call.guild.id, limit);
      } },
    week: { access: "member", async run(_args, ctx, call) {
        const [row] = await ctx.sql.query("select count(*) as players, sum(points) as total from scores where guild = ?", call.guild.id);
        const days = await ctx.sql.query("select day, sum(points) as points from daily where guild = ? group by day order by day", call.guild.id);
        return { ...row, days };
      } },
  },
  methods: {
    resetWeek: { access: "guildAdmin", async run(_args, ctx, call) {
        await ctx.sql.query("delete from scores where guild = ?", call.guild.id);
        return { ok: true };
      } },
  },
};
```

```tsx
// ui/index.tsx
import { Page, Section, Stat, Table, Chart, Button, Settings, Tabs, Tab, bot, config } from "@camel/ui";

export default (
  <Page title="Leaderboard" access="member">
    <Tabs>
      <Tab title="This week">
        <Section columns={2}>
          <Stat label="Players" value={bot.data("week").players} format="number" />
          <Stat label="Points" value={bot.data("week").total} format="number" hint={config.weekStart} />
        </Section>
        <Table of={bot.data("top", { limit: 25 })} numbered empty="No points yet"
          columns={[{ key: "user_id", label: "Player", format: "user" }, { key: "points", label: "Points", format: "number", align: "end" }]} />
        <Chart of={bot.data("week").days} kind="bar" x="day" y="points" label="Points per day" />
      </Tab>
      <Tab title="Manage">
        <Button action={bot.method("resetWeek")} label="Reset this week" tone="danger" confirm="Clear every score in this server?" />
        <Settings />
      </Tab>
    </Tabs>
  </Page>
);
```

A member sees the "This week" tab. The `Button` and `Settings` are pruned for them (see §3), so the "Manage" tab is
empty and is not shown. A server manager sees both tabs.

### Example: ticket bot

```tsx
// in bot.ts: data openTickets { access: "guildAdmin", run → [{ id, title, user_id, opened_at, channel_id }] },
//            data stats { access: "guildAdmin", run → { open, closedToday, medianCloseMs } },
//            methods close { access: "guildAdmin", input: { id: string, reason?: string } },
//                    reopen { access: "guildAdmin", input: { id: string } }
// ui/index.tsx
import { Page, Section, Stat, List, Text, Button, Form, Field, Settings, bot } from "@camel/ui";

export default (
  <Page title="Tickets" access="guildAdmin">
    <Section columns={3}>
      <Stat label="Open" value={bot.data("stats").open} />
      <Stat label="Closed today" value={bot.data("stats").closedToday} />
      <Stat label="Median time to close" value={bot.data("stats").medianCloseMs} format="duration" />
    </Section>
    <Section title="Open tickets">
      <List of={bot.data("openTickets")} empty="No open tickets">
        {(t) => (
          <Section>
            <Text size="md">{t.title}</Text>
            <Text tone="muted">by </Text><Text format="user">{t.user_id}</Text>
            <Text tone="muted" format="relative">{t.opened_at}</Text>
            <Form action={bot.method("close")} args={{ id: t.id }} submit="Close" confirm="Close this ticket?">
              <Field name="reason" label="Reason" type="text" />
            </Form>
          </Section>
        )}
      </List>
    </Section>
    <Section title="Settings"><Settings /></Section>
  </Page>
);
```

## 2. Compiler and validator

- **Where it runs.** It lives in a new `src/shared/pages/compile.ts`, which is pure and has no I/O. `Bots.checkDraft`
  (src/api/bots.ts:1497) calls it after the bundle succeeds, because it needs the `manifest.config` keys and the
  described `ui` export. Check, save (`saveOptions.validate`, src/api/builder.ts:2638), preview and release then all
  get the same result. A compile error is a **problem**, so it blocks the save, the same as a bundle error. A compile
  warning goes in `warnings`, next to `lintDraft` (src/api/draft-lint.ts:489).
- **Parser.** It uses `typescript`'s `ts.createSourceFile(path, text, ES2023, true, ScriptKind.TSX)`. The repo already
  imports this in src/api/draft-lint.ts:3. The compiler only walks the syntax tree. It does no typechecking and runs
  nothing.
- **File rules.**
  - Extend `FILE_TYPES` (bots.ts:160) to accept `.tsx`, but only under `ui/`.
  - `codeOf` and `this.types` must leave out `ui/`, so the backend bundle and typecheck never see JSX.
  - Each `ui/<id>.tsx` is one page, and its id comes from the file name (`[a-z][a-z0-9-]{0,31}`). `ui/index.tsx` is
    the default page. At most 10 pages are allowed.
- **Cross-checks.**
  - Every `bot.data` and `bot.method` name must exist in `ui.data` or `ui.methods`.
  - `config.KEY` must exist in `manifest.config`.
  - Literal `args` must match the input schema (#677's `jsonValueProblem`).
  - When a data entry declares `output`, DataRef and RowRef paths, and `Table`/`Chart` keys, are checked against it.
    A missing path is a problem. With no `output`, it is a preview-time warning.
  - A `Method` inside a page whose `access` is broader than the method's is allowed: it is pruned at render (§3).
- **Tree format.** The output is stored per page:

```json
{ "v": 1, "id": "index", "title": {"lit": "Tickets"}, "access": "guildAdmin", "refresh": "live",
  "data": [{ "name": "stats", "args": {} }, { "name": "openTickets", "args": {} }],
  "methods": ["close"], "configKeys": [], "sourceHash": "…",
  "root": { "t": "Page", "c": [ { "t": "Stat", "p": { "label": {"lit": "Open"}, "value": {"data": 0, "path": ["open"]} } },
    { "t": "List", "p": { "of": {"data": 1, "path": []} }, "row": { "t": "Section", "c": [ { "t": "Text", "c": [ {"row": ["title"]} ] } ] } } ] } }
```

  A value is one of `{lit}`, `{config: key}`, `{data: index, path}` or `{row: path}`. Args can hold `{row}` and
  `{config}`. A data entry with a row ref in its args is not allowed in v1; there is no per-row fetching. `v` is the
  tree version. The renderer supports a fixed set of versions, and a new version means a new renderer case, never a
  rewrite of stored trees. Trees are saved on the version: add `bot_versions.pages jsonb`, copied on rollback the same
  way `manifest` is. The draft's trees come from `checkDraft` each time.
- **Limits.** These are transport bounds, not product caps:
  - a page source can be up to 64 KiB;
  - a tree can be up to 64 KiB of JSON, 600 nodes and nesting depth 24;
  - a page can have up to 30 distinct data fetches;
  - a data result can be up to 64,000 JSON characters, as P2 implements. The earlier 256 KiB proposal is superseded:
    v8-exec has 128,000 output characters for logs and the result together. Chunked returns can come later.
- **Errors the builder sees.** These use the `{ path, line, message }` shape already used for problems
  (builder.ts:2641). Each message says what to do next, for example:
  - `ui/index.tsx:14: "rank" isn't a field of bot.data("top") (fields: user_id, points); add it to the data's output or use one of those`
  - `ui/index.tsx:9: only @camel/ui components can be used here; <div> → use Section or Text`
  - `ui/index.tsx:21: expressions can't compute; return "winRate" from the data handler and show it with format="percent"`
  - `ui/index.tsx:30: bot.method("closee") isn't in ui.methods (have: close, reopen)`

## 3. Data and methods

**Declaration.** Use a named `ui` export, shaped like `tools`:

```ts
export const ui = {
  data:    { NAME: { access?, input?: JsonSchema, output?: JsonSchema, run(args, ctx, call) } },
  methods: { NAME: { access?, input?: JsonSchema, output?: JsonSchema, run(args, ctx, call) } },
};
```

- The prelude describes it as plain data, without the functions (copy `describeTools`, prelude.js:502).
  `loadScript` validates it (bundle.ts:199) using #677's `rpcMethodProblem` and `jsonSchemaProblem`
  (`src/shared/bot-ui.ts` on #677). The described `ui` is saved on `BotManifest` (types.ts:1221) the same way `tools`
  is.
- `input` defaults to `{type:"object", properties:{}, additionalProperties:false}`.
- #677's `scope` goes away: every page call runs in a server. On the bot page the owner picks one of the bot's servers,
  or the preview test server in a preview.
- Names follow `[a-zA-Z][a-zA-Z0-9_]{0,63}`. At most 32 data and 32 methods.

**Event.** Add `PageEvent { kind: "page"; bot; guild; channel; at; op: "data"|"method"; name; args; call }`, which runs
`ui[op][name].run(args, ctx, call)`. Its JSON return path copies `tool`'s (run.ts:152). It runs as a `"barrier"`, as
tools do (dispatcher.ts:96). The `call` object the bot sees is built only by the server:

```ts
call = { id, user: { id, name }, rights: "owner" | "manager" | "member", guild: { id, name },
         channel: Snowflake | null /* Activity channel */, surface: "web" | "activity", instance: string | null, preview: boolean }
```

Nothing a browser sends becomes part of `call`. No OAuth token, Activity token or interaction token ever reaches bot
code.

**Access levels.**
- `owner`: the bot's owner.
- `guildAdmin`: `GuildAccess.rights(...) ∈ {owner, manager}` (src/api/guild-access.ts:49), checked now.
- `member`: anyone who passes `guildAdmin`, plus a verified participant of an Activity instance in that guild (§5).

`access` defaults to `owner`. A member can see or do only what is declared `access: "member"`. That keeps members
read-only by default. A member-access **method** is allowed, but `check` warns: "members can call this: make sure it
only touches the caller's rows (call.user.id) and this server's (call.guild.id)".

**Pruning.** The server prunes the tree for each viewer before sending it. Any node bound to data or a method above the
viewer's rights is removed, along with any `Tab` or `Section` that ends up empty and `Settings` for anyone who is not a
manager. The browser never learns the names of methods it cannot call. Each call is still authorized again on the
server.

**A method runs only as a page offers it.** A method that no page of the version names (no Button, Form, Switch or
reorder in any of its trees: `tree.methods`) is refused as a missing one, 403 `page_forbidden` "You no longer have
access", before anything runs. A bot can have one: an update never adds a module's page the bot never had, and an owner
can delete a page. So every method that runs gets the Field checks of the pages that offer it (below). Which pages offer it is the bot's,
not the caller's: who may call it is the access check's, and a Field the caller's own pages don't offer takes nothing
from them.

**A read runs only as a page fetches it.** The same goes for a data handler that no tree of the version fetches
(`tree.data`, which holds every `bot.data(…)` a page writes: in a value, a `when`, a label, a live part, a Window).
A bot can have one: the owner deletes a module's page and keeps its export, the owner's own module has `ui`, or one
module's page brings the export while another's is skipped. It's bot-level too (2026-11-18, the update path's review,
finding A1): a page the caller can't open still counts, and who may read is the access check's. The generated Settings
page fetches nothing, so a bot with only it reads nothing through the page API.

**An argument runs only as a page sends it.** A call carrying an argument name that no offering of its handler sends,
in any tree of the version, is refused the same way: 403 `page_forbidden`, before anything runs (`pageOfferedArgs` in
`src/api/page-fields.ts`, 2026-11-18). So a page that still names a method but has lost the Field that checks one of
its args (an owner's edit, or an update that adds an arg while an old page stays) never lets that arg run unchecked.
Only names are checked against the trees. A Button's `args={{ case: row.case_id }}` offers `case`, whatever the row
gives, and a picker's value still gets its Field check (below). The names are the ones the web sends:
- to a method: its Fields, FieldLists and Switches (a Switch's name, "on" unless it gives one), the `args` of each
  Button, Form (for its Submits too), Switch and reorder (`reorderArgs`), and a reorder's `ids`. A FieldList's row keys
  are its own check.
- to a data handler: the args of each of its fetches (a list's first state included), `q` over a list with `search`,
  and every name a Form sends over a fetch that a live Message, Modal, Text or Tag in it reads for its own words (a
  Message's or Modal's `of`, a Text's words and `zone`, a Tag's `text` and `tone`: `livePartFetches`). A read the part
  uses only in a `when`, an `unless` or a Message's `time` takes none of the Form's names, since the web sends it none
  and no Field checks them there.

A handler's arg that no page sends (an option kept for an old page, or for a later one) can't be reached from a page
until one sends it. Nothing else calls the page routes: the web takes every name from the tree it draws.

**This doesn't say who may send a name.** The names are the bot's, from every page, as the methods are, so rights stay
the access check's. Anyone who may call a method may send any name some page sends to it, even one only a staff part
or a page they can't open sends: a member calling a member-access method can send the `force` that only the staff
Button writes. An arg is checked only by its own Field (a picker's value is refused if it isn't this server's, and a
checked Field the caller's own pages don't hold takes nothing from them). An `args` name and a plain text, number or
select Field are never checked, so the handler decides what each caller may do with them (`call.rights`).

**Reads cannot write.** A data handler runs with `beginEvent(…, { readOnly: true })`, as #677 does in
`src/storage/bot-database.ts`. The host refuses these in reads:
- mutating `ctx.discord` calls;
- `ctx.schedule`;
- agents;
- `ctx.ai` and `ctx.images`, which cost money on every view;
- `ctx.fetch`.

Discord reads are allowed: `fetchMember`, `listRoles` and channel reads. A refused call throws
`HostError("data handlers only read; do this in a method")`. Methods use the bot's normal capabilities and budget.

**Idempotency.** Every Button, Form submit and retry carries a client-generated call id. Use #677's dedupe
(`bot_ui_calls` claim and result, `src/api/bot-ui.ts` lines 131–139 on #677), moved into the bot's SQLite transaction as
the #677 doc recommends (bot-ui.md:279). Reads are not deduped. A write is never retried automatically, and a lost
answer is reported as `outcome_unknown`.

**Deadlines.** One 30 s wall deadline covers both queueing and the run (`RPC_LIMITS.wallMs`). CPU and memory limits are
the normal event limits.

**Rate limits.** We size these above real use, so they never block paid use (AGENTS.md:116).
- There is no per-bot cap. Methods already go through the existing AI, spend and Discord limits.
- One abuse guard per viewer and bot: 300 calls a minute, burst 60. A page load with 30 fetches stays far under that.
- Over the guard, the call returns `429` with `retryAfterMs` and logs `limitHit`. The page says "Too many updates; trying
  again in N s".
- Live refresh is coalesced so it cannot multiply calls (§5).
- We measure all of this in the pilot.

**Preview vs live.**
- A preview uses the draft's trees, `previewStore(bot, generation)`, the preview config and recorded Discord actions,
  as in #677's `Dispatcher.preview` with `checkUi`.
- Live uses the released `bot_versions.pages` and the live store. Every call carries the version. A version mismatch
  returns `409 version_changed`.
- A preview cannot fall through to live data.

## 4. Web rendering

- **Shared types.** `src/shared/pages/tree.ts` holds the tree types, the value resolver and the pruning. The web app
  imports it as `@shared/pages`, the same way config.tsx imports `@shared/bot-config`.
- **Renderer.** It lives in `web/src/pages/discord/bot/page/` (`render.tsx` with one trusted component per node type,
  and `use-page.ts` for data, calls and the SSE stream). It is built from the existing shadcn primitives in
  `web/src/components/ui/`. Every bot string goes through React text children; there is no HTML path.
- **Theming.** It uses the existing tokens and the `.dark` class (web/src/index.css:6, 67), so it gets dark mode for
  free.
- **Mobile.** Sections fall to one column under `md`, tables become cards, and charts scale to the container width.
- **i18n.** Our own labels ("Retry", "Nothing here yet", "Reload", confirm dialog buttons) go through `t()` and all the
  `web/src/i18n/*.json` files (`check:i18n` enforces this). Bot strings are shown as written.
- **API routes.** They go in src/api/api.ts next to `/api/bots/:id/config` (api.ts:1179):
  - `GET  /api/bots/:id/pages?guild=&preview=` returns the list of pages this viewer can open, as
    `{id,title,access,sourceHash,generated?}` (the fields are described under the plan table below).
  - `GET  /api/bots/:id/pages/:page?guild=&preview=` returns the pruned tree, version and resolved config values.
  - `POST /api/bots/:id/pages/data` takes `{guild, preview, version, fetches:[{name,args}]}` (at most 30 per request)
    and returns results or errors per fetch.
  - `POST /api/bots/:id/pages/call` takes `{guild, preview, version, id, method, args}`.
  - `GET  /api/bots/:id/pages/events?guild=&preview=` is the SSE stream (§5).
  - Every route authorizes through `GuildAccess` (or ownership for `preview`). Managers use the same routes; they do
    not need the `/api/guilds/...` shape.
- **How people reach a page.**
  - Owner: the **Dashboard** tab on the bot page (web/src/pages/discord/bot/page/page-tab.tsx; `?tab=page`, its first
    name, still opens it). It lists the live pages, each with who it is for, and a page that is only in the draft as
    "Not live yet". A row opens the page at full size, `/bots/:id/dashboard?page=` (dashboard-view.tsx), and with
    `preview=true` the draft, under a bar with "View as" and Publish. A row sends no `server`: the full-size view opens
    on the first of the owner's own servers, and its server menu puts `server=` in the address when another is picked.
    Who the draft is looked at as is in the address too (`as=admin` or `as=member`, left out for the owner's own view),
    so "Open full size" in the chat keeps it.
    A server someone else added the bot to with its public link is in the owner's bindings too, marked `other: true`
    by the bots list. Its pages refuse the owner there (403: in that server the owner is anyone), so the dashboards
    never read it: the tab's live list, the full-size view and its server menu use the owner's own servers only, and a
    `server=` that names such a server opens the first own one, like any unknown id. A bot that is only in other
    people's servers lists its draft, says nothing about what is live, and has no server to open at full size.
    On an own app, the owner and editors keep their full pages in servers other people own, unless link-added.
  - Manager: Settings → Server settings → server → bot (web/src/pages/settings/servers-section.tsx:76). This shows
    the bot's pages instead of only `BotServerSettings`. A bot without `ui/` keeps today's view, which is the
    generated Settings page. `ServerBot.hasServerSettings` (guild-access.ts:18) becomes `hasPage`, so a bot with a page
    is listed even when it has no server fields. A closed manager gets only the generated Settings page, even when
    the bot has custom pages. Without server fields, that bot has no page for them.
  - **Unsaved settings are never dropped by a press** (web/src/pages/discord/bot/page/unsaved-guard.tsx). While a
    Settings block has unsaved changes, a press that would take them away does not happen, the way Discord's own
    settings do it: the unsaved changes bar turns red and shakes once (no shake with reduced motion), and a hidden
    alert line says "Save or reset your changes first." on every such press. After Save or Reset everything works
    again. Held back at full size: another page, another server, "View as" and "Back to you", Edit and "Back to
    chat". In the chat's window: the page tabs, "View as" and "Back to you", the channel side of the switch, the bot
    picker when it shows another bot or takes the pin off, and on a phone the back arrow and whatever sends a message
    for the person (the chat takes the window's place there). On any page: a `<Tabs>` tab, when the tab being left
    holds the unsaved block. Not held back, on purpose: closing or reloading the browser tab, the browser's back,
    "Open full size", and camel-builder changing the draft under an open page. The server settings screen keeps its
    own way: its page select and its back button ask "Discard unsaved settings?".
    Kit 4: a Form that edits what is saved (a Field or FieldList in it starts from the bot's data, its settings or the
    row) is such a block too, while what it shows differs from how it started: the same bar shows (Reset, and "Save
    changes", which sends that Form), and the same presses are held back. A Form that makes or tries something (its
    fields start empty or from fixed words) holds nothing back. In a row's Window, the Window's own Buttons and
    Switches and its close (Escape, the cross, a press outside, a phone's back arrow) are held back too, since
    "Update" or "Delete" would act on what is saved and leave the edits behind; the bar floats at the bottom of the
    window's body there (web/src/pages/discord/bot/page/window.tsx).

### The member door

The About page offers `/b/<code>/dashboard` when pages are on and a released page survives at `guildAdmin`, or server
settings provide its generated page. A generated page without a server setting does not count. It shows the line only to
signed-in people who have a page to open: the owner, or someone with a listed server. A server is listed only when a
released page survives at the viewer's level: `member` for members, `guildAdmin` for managers. This applies to owner
servers and link-added servers. Members also need released per-server storage in link-added servers.
Public-link resolution does not select page trees. The About API and shared-server list share one cache by bot and
release version. It keeps both viewer levels in at most 500 entries (oldest out first). Pages and manifest are read
only on a miss. Pages off skips the About read. The shared-server list skips availability when no server is allowed.
`GET /api/public-bots/:code/dashboard` checks sign-in, the public link, then the pages switch. `shared()` takes one
viewer guard token before any ownership, Discord or installation read, for owners and non-owners alike. It reads the
person's Discord list before installation, reads only installations among that list's ids once, then reads the
candidate public-link server rows, link block and released storage in one query, then each candidate's app server
ownership and released config in a second. It decides rights in memory using the same helper as `pageRights`. Owner servers admit members and managers. Public-link servers admit managers and,
with released `storage: "server"`, members. A team block refuses both in link-added servers on every page route. In a stranger's server on an own app,
`storage: "server"` admits members and managers as usual; with one database, members get no page and managers are
closed: only generated Settings, and only with server fields.
After counting candidates, it takes `min(n, 60) - 1` more tokens when positive,
for a total of `max(1, min(n, 60))`, including denied candidates. Names and icons come from that person's list.
Owners and editors skip Discord and get their full dashboard's bot id; other people get it only if
they manage a listed server. A closed manager without server fields is omitted. The log line's `closed` counts every
candidate closed for the viewer, members included. Plain members get `botId: null`. Non-owners without Discord tokens get Auth's 403
`discord_required` on this endpoint; ordinary page membership still treats them as belonging to no servers.

The code also scopes `GET /api/public-bots/:code/pages`, `GET .../pages/:page`, `POST .../pages/data` and
`POST .../pages/call`. These use the same page authorization and pruning, refuse preview and view-as, and keep the bot
id out of member responses and addresses. Replacing or turning off the link ends access through that code.
Turning off the link alone keeps pages available through the bot id in installed servers, where the bot still works.
Live loads compare the release version from the rights read with the page build and ask for a reload if it changed.
Data batches cost `max(1, fetches.length)` guard tokens. An empty batch returns `[]` after refusing preview/view-as
where applicable, without creating a user-name cache entry.

PageRoutes caches guild lists per session for 30 seconds. Reads can lag a kick or a lost Manage Server permission by
that much; method calls clear that page cache and refresh before dispatch. The page cache also stores failures.
GuildAccess also keeps a failure-only cache by session id, shared by member and manager lookups, including token
refresh failures: 401 for 30 seconds; 429 and 503 for Retry-After seconds (five if absent, capped at 60). It sweeps
expired entries on each lookup and rethrows the same ApiError while an entry lives, without asking Discord or
refreshing a token. Successes are not cached there. Pages, settings, channels, roles, server bot lists and api.ts's
managed-server reads (guild lists, channel lists, preview server and bindings) all share it; a fresh page method does
not bypass it. The managed-server routes retain Auth's `discord_required` error for tokenless sessions; preview
server GET still keeps its source and empty choices when the lookup fails. A cached Discord failure does not stop
owners or editors from loading or calling pages in owner servers; their dispatch proof uses an empty guild list if
the page snapshot failed.
For non-owners and non-editors, both `pageRights` and settings `authorize` read the person's Discord list before
checking only the requested guild's installation, using the same app-presence rule as `configGuilds`. Both include
the public-server existence check in their first owner query, even for an absent installation or bot (a left join
keeps one row for a missing bot). Installed and absent servers therefore do the same public-server DB work, and
Discord failures answer identically for both. After a successful read,
pages give non-owners and non-editors the same 403 `page_forbidden` with "You no longer have access" for an absent
bot or installation and insufficient rights. Settings, channels and roles give owners, editors and managers of
that server 404 "No such bot in that server" for absent bots or installations. Everyone else gets the same 403
`not_a_manager` with "You can't open this in that server." for absence or insufficient rights; the server bot list
uses that neutral denial too. Owners and editors bypass Discord only in owner servers and retain 404 for absent
installations on pages too.

An own-app server is a stranger's when its `app_guilds.owner_id` names neither the bot's owner nor an editor. A missing
row or null owner is a stranger's too; Camel's-app bots never use this classification. The owner and editors keep
their rights outside link-added servers. `pageRights` and `memberPageRights` read this classification, released storage
and config fresh, including absent bots (`memberPageRights` in a second query beside P7b's). Only Discord membership is cached, so a server transfer
or release changes page rights on the next request.

The app's gateway keeps `owner_id` fresh on `GUILD_CREATE` and `GUILD_UPDATE`. After a missed `GUILD_UPDATE`, a
handed-over server stays open to its new managers until the next `GUILD_CREATE`; those managers had full pages
before the handover.

Moving a bot back to Camel's app keeps its bindings, as before P8: that is the maker's choice to keep the bot there, and on
Camel's app a bound server is the maker's, so P8's rule (own apps only) no longer applies to it.

Closed managers get `compilePages({}, manifest)` pruned with empty data and method access maps. No custom trees,
config references, data handlers or methods survive. Both the route and its fresh check refuse data and methods with
403 `page_forbidden`, and the dispatch authorizer checks again before bot code runs. Closed managers without server
fields, closed members, absent bots or installations and non-members get the same 403 "You no longer have access"
after the same ownership/release query and Discord read. Settings and their pickers keep their existing rights.
Members of servers that added the bot through its public link get member page rights when the released manifest has
`storage: "server"`. One-database bots stay managers-only there. `pageRights` reads released storage fresh in its first
query, even for absent bots, and checks it again at method dispatch. A member page shows its server's own data. Data
the bot shares across servers shows in all of them. Dashboard sign-ins have their own `dashboard` after-sign-in code,
so someone opening another person's bot is not described as a failed builder.

## 5. Discord Activities

Status: built (2026-11-20). Anyone in a server can open a bot's pages inside Discord, on the shared camelBot app and
on own apps. The lead's build spec made twelve decisions, D1 to D12. They are below as built. Line numbers are on the
`act-join` branch.

**Direction (Miguel, 2026-11-08):** Activities are a general camel-builder capability, not only a way to open pages.
Any bot could later offer one, such as a game, a poll or a shared board. A page shown in an Activity is the first case,
and the one built.

### What Discord gives us

Verified at docs.discord.com/developers:
- **One Activity per app.** The shared camelBot app has one Activity for every camel bot in a server. An own app has
  one bot, so its Activity is that bot's.
- **No API turns Activities on or sets URL mappings.** Both are in the Developer Portal (Activities → Settings, and
  Activities → URL Mappings). `PATCH /applications/@me` has no field for either. Turning Activities on creates a global
  `PRIMARY_ENTRY_POINT` command (type 4) named "Launch". iOS and Android are checkboxes in the same settings.
- **Unverified apps are limited.** Until Discord verifies an app, only its team and up to 50 testers can open its
  Activity, and only in servers under 25 members. Verifying needs the app owner's ID check, in the portal's App
  Verification tab.
- **Launching.** The interaction response `LAUNCH_ACTIVITY` (type 12) opens the app's Activity for the person who
  pressed. It takes no data: no `custom_id` and no page. So we record the press before we answer. Discord's Launch
  command keeps its default handler, `DISCORD_LAUNCH_ACTIVITY`, and its starts never reach us.
- **The instance read.** `GET /applications/{app}/activity-instances/{instance}`, with the app's bot token, answers
  `{application_id, instance_id, location: {guild_id?, channel_id}, users: [ids]}`, or 404 once it has ended. A
  location with no `guild_id` is a DM or a group DM. The SDK's `instanceId`, `guildId` and `channelId` come from the
  iframe's query string, so we don't trust them. We trust this read.
- **Proxy and CSP.** The iframe's origin is `https://<app id>.discordsays.com`. Its proxy maps `/` to
  `bots.camelai.com/activity` and blocks every other host. Cookies would need `SameSite=None; Partitioned`, so we use a
  bearer.
- **SDK.** `ready()`, then `commands.authorize({client_id, response_type: "code", prompt: "none", scope})`. Our server
  exchanges the code at `/oauth2/token` with the app's client secret, with no `redirect_uri`. Then
  `commands.authenticate({access_token})`.

### The decisions as built

**D1. Another way into the pages that exist.** The Activity shows every page the person may open for that bot in that
server, with the web's rights and pruning: `pageRightsFor` (src/api/guild-access.ts:63), closed managers, P8's stranger
rule and "pages opened by others stay in their server". So every bot with a page, all 20 templates included, works.
GuildAccess takes a viewer (a cache key, the user, and a reader of their server list) rather than a web `Session`
(src/api/guild-access.ts:19). The web and the Activity share one path, and the web's tests prove it kept its
behaviour. A session's viewer reads the server list with the person's own Discord token (src/api/activity.ts:208).
`judgeBot` checks which bots a person may open (src/api/activity.ts:385).

**D2. `<Page activity>` picks the page that opens first.** It is written alone (src/shared/pages/compile.ts:295). A
second marked page is refused: "Only one page can open first in Discord." (`page_activity_twice`,
src/api/pages.ts:110). The page list's answer has an optional `activity: true` (src/api/page-routes.ts:336). The shell
opens the page the person picked, else the button's page, else the marked page, else the first
(web/src/activity/pages.ts:13). A page no longer in their list counts as none.

**D3. Discord's Launch command stays as Discord sets it.** We don't PATCH it and there's no portal step for it.
`settle` (src/api/activity.ts:289) picks the bot, skipping any the person may no longer open:
1. their own press in this channel in the last 5 minutes (`activity_launches`, by app, server, channel and person);
2. an own app's one bot;
3. the instance's bot (`activity_instances`), set by whoever settled first. People who press Discord's Join land here;
4. the one bot in this server with a page for them;
5. otherwise the picker (GET /activity/api/bots), or `empty: "no_bots"`.

With `empty: "no_bots"`, `noBots.manages` says whether the person manages this server. `noBots.mine` lists up to five
bots they own or edit here on this app that have no page to open, so the shell can point them to a next step.

A session that settles on a bot adds the instance's row if there is none (`on conflict do nothing`,
src/api/activity.ts:397). Picking from the picker (POST /activity/api/bot) reads the instance again first, so someone
who left can't set the bot for later joiners.

**D4. A bot's button.** `{ type: "button", label, activity: true, page? }` becomes custom_id `act:<bot>:<page>`
(src/discord/validate.ts:115). Only validate.ts makes one. It takes no `customId`, `url`, `modal` or `dm`, and `page`
has a page file's name shape (src/discord/validate.ts:322). The node answers the press before any bot code runs
(src/discord/activity-launch.ts:42). It records the launch with the app's real id: `config.discord.applicationId` for
the shared app, the own app's id otherwise. Then it answers `{ type: 12 }` in the HTTP body. Both endpoints send the
press there: the shared app's `camel` handler (src/app/node.ts:767) and an own app's `intercept`
(src/discord/interactions.ts:148). An unknown page opens the bot's first page.

**D5. When Activities are on.** The shared app: when its global commands include a `PRIMARY_ENTRY_POINT`, read at node
start and every 10 minutes (src/discord/activity-launch.ts:25). The web reads this as `sharedActivity` on GET /api/me.
An own app uses `discord_apps.entry_point_command is not null`. Refreshing the app reads its commands from Discord,
so the checklist updates immediately. A press while Activities are off answers "This screen can't open in Discord yet."
On an own app, its owner and editors get a link to that bot's dashboard setup on camelBots. The shell is served
either way. It does nothing without Discord's SDK handshake.

**D6. Sessions.** POST /activity/api/session `{app, code, instance, ancestors?}` (src/api/activity.ts:366):
1. Count the address before reading the body (at most 2 KiB), then check the body's shape, with a code shaped like
   Discord's (20 to 64 letters and digits; else 400), then the app. It must be the shared app, or a ready own app with
   a stored client secret. An unknown app gets the same 401 `activity_code` as a code Discord refuses, so nobody can
   tell which apps have a secret here.
2. The code is exchanged with that app's secret (src/api/activity.ts:139), decrypted only now. Both scopes, `identify`
   and `guilds`, must come back. An own app's `invalid_client` drops its stored secret. Every answer is counted by the
   invalid-request guard (src/discord/invalid-requests.ts).
3. GET /users/@me with the token. A banned account is refused here, and at every later lookup.
4. The instance read (src/api/activity.ts:183) must list the person. With no `guild_id`, the answer is a session with
   `guild: null` and `empty: "dm"`.
5. Settle the bot (D3). Store `activity_sessions`: the sha256 of a random 32-byte bearer, and the Discord token sealed
   with TokenVault under `activity:<id>`. It lasts at most an hour, and never past Discord's token. An own app's
   `activity_seen_at` is set.
6. Answer with ActivitySessionResponse (src/shared/activity.ts).

Guards, each through `limitHit`, with an IPv6 address counted by its /64: 600 starts a minute
per address (Discord's proxy shares addresses), then at most `ACTIVITY_REFUSED_CODES_PER_MINUTE` (20) codes Discord
refused a minute per address. Each exchange reserves its place before it goes out, and gets it back when Discord
accepts the code, so requests sent at once can't all pass; only refusals keep their place, so junk codes can't lock real
people out. At most 120 starts a minute per app and instance also limits rotating addresses. Then 10 starts a minute
per Discord user after /users/@me. The Worker enforces the address and instance limits through a Durable Object.
If that limiter is unavailable, sign-in continues and a structured warning is logged; a confirmed quota refusal is
still a 429. Local guards still apply. Any 429 from
Discord's token endpoint holds every exchange on the node for its Retry-After, at most a minute: our exchanges share Discord's OAuth limits with web
sign-in. Choosing a bot (POST /activity/api/bot) has its own 10 a minute per Discord user, checks the bot before the
instance, and reuses an instance read up to 2 seconds old.

Code exchanges and people's own Discord reads (the web's and the Activity's, through `Auth.askDiscord`) go through the
invalid-request guard before they go out (src/discord/invalid-requests.ts `guardedFetch`), each as a class of its own
(`activity-exchange`, `user-tokens`), which counts Discord's answers and the requests still waiting on one. A flood of
refusals in one class is held at that class's own cap (CLASS_INVALID_MAX: 40 exchanges, 100 reads in 10 minutes), and
every class at its cap stays under the node's soft line, so bots' requests go on. While it's held, a sign-in answers
429 `activity_busy`, and a person's Discord read fails as Discord being unavailable does. People's reads also count per
person: one account's dead token is held alone at CLASS_ACTOR_MAX (30), long before the class fills, and from the
class's middle (50) people with 5 of their own are held first (CLASS_OFFENDER_MIN). An own app's exchanges count by
the app (10), so a secret
reset in Discord's portal holds that app's sign-ins alone; the shared app's count by no one, as Discord's proxy sends
many people's from one address. The `/users/@me` read right after an exchange (the Activity's and the web sign-in
callback's) is never held for its class, only at the node's or the address's ceiling, so a full class never leaves a
code spent and unread; it isn't retried, and its refusals count for the exchange, so they hold the next exchange
instead. Both flows check the token's scopes first (`identify`), so trimming them on Discord's screen can't make that
read refused on demand. At most
`ACTIVITY_EXCHANGES_IN_FLIGHT` (20) code exchanges are in flight per node, which bounds a burst from many addresses
before Discord's first 429 comes back. Only codes Discord refuses (its 4xx but 429) keep their address's place, so
real people's sign-ins during a Discord outage don't use up an address.

A session in a DM or group DM is never stored: nothing is sealed, and its bearer names no one. It opens no page, and
only POST /activity/api/app-error takes it (counted by address). The shell doesn't renew it.

A session ends early, so nothing asks Discord about it again:
- when Discord answers 404 for its instance: every session of that instance goes, and the node remembers the instance
  as ended for a minute;
- when an instance read no longer lists the person, or names another server or channel: that person's session goes;
- at the first 401 from Discord on the session's own token (it can't be refreshed: src/api/activity.ts:254);
- when the person is banned (src/app/bans.ts:207).

Later requests get our own 401, and the shell's renewal makes a fresh start. The hourly sweep deletes expired sessions,
and their sealed tokens with them; launches and instance rows go after a day (src/api/activity.ts:466, run from
src/app/node.ts:1464). A renewal doesn't revoke the old session's Discord token in v1: the SDK may still be using it.

**D7. Page routes behind a session.** `/activity/api/pages`, `/pages/:page`, `/pages/data`, `/pages/call` and
`/pages/img` take the members' routes' bodies (src/api/api.ts:1577-1651). The bot and the server are the session's. A
`guild` in a query or a body must be the session's. Calls carry `surface: "activity"` and the session's instance and
channel. `call.instance` was checked when the session started and is checked before every method; reads don't check it
again. Every `pages/call` reads the instance again (cached 15 seconds, src/api/activity.ts:237) and the rights fresh.
A queued method finds its session again by hash at dispatch, every time (src/api/page-routes.ts:223). The Activity's
channel tells a page call which server it is in, but a method still needs the bot added to a channel to post there, as
on the web (src/discord/host.ts `#checkChannel`). There's no preview, view-as or picture upload. Images use `?k=`, an
HMAC of the session id (src/api/activity.ts:287), never the bearer. A Form's pickers have their own routes,
`/activity/api/servers/:guild/bots/:bot/{channels,threads,roles,emojis,members}`: the web's answers, for the session's
viewer, with the web's rights (the bot's owner in that server, or its admins) and guards; the server and bot in the
address must be the session's. `PAGES_ENABLED=false` turns all of it off. Members may call a method only when the bot
declares it `access: "member"` (Miguel, 2026-11-08), and `check` warns about each one.

**D8. Serving.** `GET /activity` and `/activity/` serve dist/web/activity.html. `/activity/assets/*` serve the same
files as `/assets/*`. Any other `/activity/...` outside `/activity/api/` is a 404, with no SPA fallback
(src/app/static.ts:62-108). Activity responses carry the Activity CSP (src/app/static.ts:19) and no X-Frame-Options.
The main app keeps `X-Frame-Options: DENY`. `/activity/api/*` reads no cookie and is outside the cookie CSRF rule
(src/api/api.ts:2055). Everything but POST /session needs `Authorization: Bearer`.

`frame-ancestors` lets discordsays.com pages frame the shell, as well as discord.com, because we can't yet confirm
that mobile and the popout never nest the Activity inside one. To decide with data, the shell sends its frame's
`location.ancestorOrigins` (origins only, at most 5) as `ancestors` in POST /session. When supplied, every origin must
be HTTPS on discord.com or discordsays.com (including subdomains), without credentials, a path, a port or a query.
The outer Discord shell is allowed as well as the Activity proxy. Browsers without ancestorOrigins may omit it;
Discord still verifies the code and the person's membership in the instance. `activity_session_started` logs the
valid origins.

**D9. The shell.** web/activity.html → web/src/activity/main.tsx. It draws a bot's pages with `MemberDashboard`
(web/src/pages/discord/bot/page/member-dashboard.tsx:61), which the members' door (`/b/<code>/dashboard`) draws with
too, so the two look the same. The open page is React state, not the address.
- `@discord/embedded-app-sdk` is pinned at 2.5.0.
- The flow: `ready()`, `authorize` (web/src/activity/discord.ts:46), POST /api/session, `authenticate`, then the bot or
  the picker (web/src/activity/session.ts:32).
- The bearer is held in memory only. It is renewed 5 minutes before it ends, and on a 401.
- `configureApi({ base, bearer })` (web/src/api/runtime.ts:20) points `request()` and the image links at the
  Activity's routes. The main app never calls it.
- Words use the person's Discord locale. Phones' safe areas use `--discord-safe-area-inset-*`
  (web/src/activity/activity.css:10). Links open through `openExternalLink`. Nothing loads from another host.
- A manager's Settings block is a card that opens their settings on the web (web/src/activity/app.tsx:188). When it is
  the only block on a page titled Settings, the card leaves out its own title.
- Switch bot sits where the server menu would. A tree newer than the shell asks the person to close it and open it
  again (web/src/pages/discord/bot/page/render.tsx:157).

**D10. Setting it up (redesigned 2026-11-22).** The first card, built in #879, listed every portal step at once and
sent the client secret to the Settings tab. In the live test the owner couldn't find where the secret goes (they
opened the bot's Secrets form), mixed up Client ID and Client Secret, and didn't know what was being set up. So it is
now one card plus a focused window, with progressive disclosure: only the next step shows, and details are a layer
deeper. The code is web/src/pages/discord/bot/page/in-discord/.

- **The card** is second on the Dashboard tab, under the bot's link, whenever the bot has a page. It shows a picture
  of Discord built from the bot's real names (the App Launcher listing the app, then the dashboard opening), one line
  saying what this is, and **Set it up**. Halfway through it says what's next ("2 of 4 done. Next, add the Client
  Secret."). Once done, it shrinks to two rows (from the App Launcher; from a button the bot posts, with **Add an Open
  button**, which asks camel-builder), the unverified-app note folded behind More, and Setup details (a dialog).
- **Shared-app bots** get the same picture with camelBot and nothing to set up, while `me.sharedActivity` is true
  (Camel's app has Activities on; on since 2026-11-22). After the owner tries it or asks for a button, the card
  settles to the rows (remembered in the browser).
- **The window** shows one portal page per step, each with a drawn sketch of that page (lettered rings on the exact
  control), a button to that exact page, the value to copy, and a live check where we can check. The order is the
  portal's: **Enable Activities stays locked until a URL mapping is saved**.
  1. URL Mappings: `/` → `bots.camelai.com/activity`. We can't see it; the browser remembers the owner did it, and
     `seen` checks it.
  2. Activities → Settings: Enable Activities (Discord asks to create the Launch command: Confirm, then Save
     Changes), and tick iOS and Android. `on`, from the entry point command. **Check now**, and coming back to the
     tab, call POST /api/apps/{id}/refresh, which reads the app's commands at once.
  3. OAuth2: one redirect, and the Client Secret pasted right in the window. We ask for our install callback rather
     than `https://127.0.0.1`: Discord needs any one redirect for the Activity, and the secret also makes Add to
     Discord one screen, which needs ours. `redirect` (below) folds that line once Discord shows it. The browser
     catches a pasted Client ID (all digits) or bot token and never sends it; Discord checks the secret on paste.
     When camelBots already has the secret, this half starts ticked.
  4. Open it once in Discord, in a server under 25 members (the app's server list carries Discord's member counts,
     and the smallest one under 25 is offered). The window polls `seen` and says "It works".
- **The link in Discord.** An owner or editor who presses an Activity button while Activities are off gets a link to
  `/bots/<id>?tab=dashboard&setup=discord`, which opens the window at the first step not done (editors see the card:
  only the owner can save the secret).
- **Settings.** The "Add to Discord in one screen" row keeps its form, with the same secret box, and says the secret
  also opens the dashboard in Discord. Turning it off asks first while Activities are set up.
- **In camel-builder's chat (2026-11-23).** camel-builder sees each bot's `inDiscord` (open_bot in full, list_bots in
  a line, list_apps per app: `inDiscordBrief` and `activityNext` in src/api/apps.ts) with the next step in the window's
  words and its exact portal page. `request_activity_setup({ bot })` answers at once for Camel's app, a bot with no page,
  an editor (only the owner sets it up) or an app already ready; otherwise it is a url input at the setup link above,
  shown in the web chat as a card that opens this same window over the chat (web/src/pages/discord/chat/cards.tsx), and
  in a DM as a "Set it up" link. The server answers it once the app is ready (Activities on, the Client Secret, and a
  redirect or a sign-in: `Builder.activityReady`, from the app refresh, the secret's save and the first sign-in);
  closing the window first answers it as closed. The tool's description gives the order (a page, then this tool, then
  `<Page activity>` and an Open button by `work_on_bot`), plain words and a link for every outside step: the builder
  prompt had no room (its 18,500-character cap). Telling a presser that an unverified own app won't open
  in a server of 25 or more was left out: Discord documents neither the limit nor a reliable "verified" flag.

`bot.app.activity` is `{ on, redirect, clientSecret, seen }` (src/api/apps.ts `activityChecklist`). `redirect` comes
from the app's last known OAuth2 redirects: `ours` means the install callback is there, `other` means another redirect
is there, and `none` means the list was empty. Until Discord shows the list it is null. The app refresh, the
five-minute app check and the install redirect check record it.

**D11. No new live updates.** The shell refetches the way the web does: after a call, and with the 5 second stale
time. A page with `refresh: "live"` (the default) refetches its data every 15 seconds while it is visible
(web/src/pages/discord/bot/page/use-page.ts:221). The SSE stream stays P7's.

**D12. Words**, through t() in every language (web/src/activity/app.tsx):
- loading: three dots, no words;
- a DM: "Open this in a server", "Bot pages only open in servers. Open camelBot in a server channel.", then
  camelBot's offer (below);
- no bots, someone's own bot here without a page (`noBots.mine`): "<name> has no page yet", "Ask camel-builder to add
  one. Then people in this server can open it here.", and "Ask camel-builder", which opens the chat about that bot on
  the web with "Add a page that people can open in Discord." in its box (`/bots/<id>?ask=`); with several, a list of
  them, each row its own chat;
- no bots, anyone else: "No bot pages yet", "Bots made with camelBot can have a page here. This server has no page you
  can open yet.", then camelBot's offer: "Make your own bot" ("Make a bot for this server" for someone who manages it,
  `noBots.manages`), "Tell camelBot what you want, and it makes the bot (for your own server). Free to start.", and
  "Make a bot", which opens `/new?ref=discord-activity` (`discord-activity-dm` from a DM), so sign-ups from here count;
- a button that leaves Discord has "Opens bots.camelai.com" under it: Discord asks before it opens, the person knows
  where to beforehand;
- the picker: "Pick a bot", each row the bot's picture and name;
- an error, and a session that couldn't be renewed: "Couldn't open this", "Something went wrong. Try again in a
  moment.", and "Try again".

### Accepted (founder, 2026-11-20)

- **Own-app sessions.** Someone who controls the app's URL mapping can catch the code of anyone who opens the
  Activity and, through our endpoint, get that person's identify+guilds token and a session with their rights on that
  app's one bot. That is Discord's Activity model (the app's developers already receive their users' tokens); we accept
  it. An own app's owner and editors get owner rights in their sessions, which aren't confined to one server, so their
  sessions are only as safe as the app's URL mapping. The comment in `start` says so (src/api/activity.ts).
- **Activity sign-ins can be turned away.** Someone holding many IPv6 /64s (about 100 junk codes a second per node), or
  sending junk codes through Discord's proxy (whose addresses real people share), can keep a node's 20 exchange slots
  full. While the flood lasts, people starting the Activity on that node read "Try again in a minute". No data is
  exposed, and bots and web sign-in are unaffected. The follow-up: verify Discord's proxy signature headers in real Discord, then key the
  limits by the signed user.
- **A full class holds everyone's on that node.** Since 2026-11-22 this feature's two classes have caps of their own
  (`guardedFetch`), so neither can reach a node's soft line: 100 refused reads in 10 minutes (the busiest process had
  19, almost all Discord's per-person 429s, in the two weeks before) hold every person's server lists on that node, and
  40 refused or waiting exchanges hold its Activity sign-ins, until those age out. Any account can get its own reads
  refused on purpose (spend its Discord limit with its token from outside, then ask through us), so filling
  `user-tokens` takes about twelve accounts: two to reach the middle, then 5 each, and the same twelve fill every node.
  While two hold the middle, a real person with 5 refused of their own is held too. A Discord 429 on the token endpoint
  counts too: two bursts of 20 in 10 minutes fill `activity-exchange`, and so do four own apps whose secrets were reset
  (10 each). And if Discord can be made to refuse a just-issued token's `/users/@me` on demand (none in the two weeks
  before; it would take Discord keying that limit per person, or the grant revoked between our exchange and our read),
  each class with such a read fills from one source: about 40 Activity opens from one account and one address
  (`activity-exchange`, the shared app's by no one), or 30 codes from three /64s (`web-signin`, `install`,
  `public-install`, `bot-authorizations`, `roblox-link`).
- **Someone else can get a person held.** The session cookie rides top-level navigations from other sites
  (`SameSite=Lax`), and the API's GETs take them, so a page that keeps reloading ours in a window it opened, at
  `/api/guilds`, makes Discord refuse reads that count for the signed-in visitor: 30 hold their server lists, settings
  and page checks on that node until those age out (up to 10 minutes), or 5 while someone holds `user-tokens`' middle.
  Each visitor counts as a person of their own, so such a page with a dozen visitors at once fills the class. An own
  app's developers, who can hold its users' tokens (Accepted, above), can do the same through its Activity. The
  follow-up: refuse cross-site GETs that read Discord as the person (Sec-Fetch-Site, with Origin or Referer when a
  browser leaves it out), and share a person's server list across nodes for a second. With `user-tokens` full, signing in on the web
  still works (its `/users/@me` read is never held for the class), but an Activity sign-in spends its code and then
  fails choosing the bot, which reads the person's servers: opening it again works once those age out. With either
  full, the bots go on.
- **The per-address limits' client cap.** The session route's per-address limit is a `ClientLimit`, which keeps at
  most 10,000 clients a minute and refuses new ones past that, as every ClientLimit in the API does. A flood from more
  than 10,000 /64s in one minute could refuse others' sign-ins until the minute ends. (The refused-codes count evicts
  its oldest addresses instead.)
- **Shared-app bots show their emoji**, not their picture, in v1. Own-app bots show their app's Discord avatar.
- **Kit 5 page pictures don't load** in the Activity in v1.

### Not in v1

- A settings form (the card opens them on the web), preview, view-as and picture upload.
- Revoking a session's Discord token when the shell renews it (the SDK may still be using the old one). Expired
  sessions and their sealed tokens are deleted within the hour (D6).
- Discord's proxy signatures (§7's optional check).
- A guide or prompt line for camel-builder. It learns the prop and the button from the SDK reference's doc comments
  (src/runtime/bot-sdk.d.ts). The eval is docs/operations/builder-eval.md, "Activities".
- Live updates beyond D11.

## 6. Builder

- **The always-loaded prompt** is at its 18,500-character guard (tests/builder.test.ts:169). The only change there is to
  replace one line, net ≤ +40 characters. If it still does not fit, trim words elsewhere in the same PR:
  > For a bot page or Discord Activity, read `read_guide` pages.
- **New guide topic `pages`.** Register `pages: { code: true, parts: [{ doc: "guides", section: "Pages" }] }` in
  `TOPICS` (src/api/guides.ts:83). The guide must stay under 4,000 characters (tests/builder-guides.test.ts:131), and
  its index line under 130 characters (same file, line 43).
- **Checking with `preview_ui`.** Keep #677's tool name and step schema. It renders the draft page with our renderer in
  #677's headless browser worker (`src/ui/browser-worker.ts` on #677), using an owner preview session against preview
  data.
  - Its steps click by `label`/`text` instead of CSS selector, since pages have no author markup, and take
    `as: "owner"|"manager"|"member"` to show what each persona would see.
  - It returns a screenshot, the pruned tree, data and call errors, and assertions.
  - It runs in previews only.
  - It answers whoever may preview the bot, as the message `preview`, `preview_data` and the web's preview do: its
    owner, its editors, and its manager agent in a brief's run, as that brief's person (`Bots.worked`). The test
    server is the bot's one choice (`preview_copies`, by bot, whoever picked it), read as the person who asks, with
    their roles there (`ServerCopies.read`, as the message preview reads it; a chosen server they don't manage and the
    bot isn't in is the made-up one for them). The preview database is the bot's, and under `storage: "server"` that
    server's. `preview_ui` makes no copy and changes no choice; "View as" only narrows what they see. Its page builds count
    against the bot's owner's 30 a minute, as the web's do, whoever asks. Before #790 it asked for the owner
    (`Bots.owned`), so the manager agent could not check a page in an editor's brief, nor an editor's camel-builder at
    all. The v2 builder (`toolServerV2`) has none of the preview tools.

Draft guide text (DRAFT: for Claude to finalize and measure):

```md
## Pages
<!-- index: pages: a page for the bot (stats, lists, buttons, its settings) on its web page and as a Discord Activity -->
A page is `ui/<id>.tsx` (`ui/index.tsx` first) that imports only from `@camel/ui` and is `export default (<Page>…</Page>)`.
Components: Page, Section, Text, Stat, Table, List, Chart, Form+Field, Button, Tabs+Tab, Image, Settings.
Values are literals, `config.KEY`, `bot.data("name", args)` (and its fields), or the row in `(row) => …` under List/Table.
No other code: no variables, operators, conditions or .map. Compute in the data handler; format with `format`.
Declare handlers in `export const ui = { data: { name: { access, input, output, run(args, ctx, call) } }, methods: {…} }`.
`call` is trusted: `call.user`, `call.guild`, `call.rights`. Always filter rows by `call.guild.id`.
`access`: "owner" (default), "guildAdmin" (Manage Server), "member" (anyone in the Activity). Give members only what
they should read; a member method must touch only `call.user.id`'s rows.
Data handlers only read (no writes, ctx.ai, fetch or Discord actions); methods do the changes and run once per click.
Pages update for everyone after a method or any write. A page with no ui/ is its Settings.
After saving, check it: preview_ui (as: owner, then member), fix problems, then tell the person it's on the bot's page and
in Discord with /camel page.
```

## 7. Security review

- **No untrusted code in browsers.** Page files are parsed, never run, and only the JSON tree leaves the server. The
  renderer is our code. It has a fixed switch over node types, and an unknown type renders nothing and logs. Bot output
  (data results) is JSON that only flows into text children and attributes we choose.
- **XSS boundary.**
  - Every bot string is a React text child or a `title`/`aria-label` attribute.
  - There is no `dangerouslySetInnerHTML` and no markdown. Links are not in v1.
  - URLs only reach `Image.src`, and nothing reaches `href`.
  - `style` and `className` are refused at compile time, and the renderer drops them as well.
- **Images.** `src` must be `https:` on this allow-list:
  - `cdn.discordapp.com`
  - `media.discordapp.net`
  - our object-store image host, so bots get `ctx.images` results

  Our server proxies every image through `/api/pages/img?u=`. That one path validates the URL, fetches the image (at
  most 5 MB, `image/*` only), and returns it with `content-type` taken from a sniff, plus `content-disposition:
  inline`. This hides viewer IPs from third parties and works under Discord's CSP through the mapping.
- **Authorization.** Each `data` and `call` request is authorized against the bot, the guild (installed, through
  `configGuilds`), the viewer's current rights and the item's `access`, and for Activities the instance's participants.
  This happens in the request and is checked again for writes before execution. It fails closed on Discord errors
  (`failClosed`, guild-access.ts:124). The pruned tree is presentation only. A guild id in the body has to match the
  session; it never sets it.
- **Activity tokens.**
  - Discord access tokens stay on the server, sealed. They go to the browser only once, for `authenticate`, and are
    never logged or given to bot code.
  - Our session bearer is a random value stored as a hash, valid for 1 hour, and bound to `(app, instance, user,
    guild, bot)`.
  - Code exchange uses `redirect_uri`-less Activity OAuth and accepts only the app ids we serve.
  - Optionally, check Discord's proxy signatures (`X-Signature-Ed25519`) on `/activity/api/*` (slice A2).
- **Cross-bot isolation.** The shared app's instance is bound to one bot at launch. Sibling bots in the same server
  cannot be called through it, because the server derives the bot from the session.
- **Abuse and cost.**
  - Reads are read-only, with no AI or fetch, so a page loop costs CPU only. The per-viewer guard (§3) and refresh
    coalescing bound it.
  - Methods keep every existing spend limit.
  - An operator kill switch `PAGES_ENABLED` turns off the page routes and Activity shell; Discord handlers keep running.
  - Logs record the method, actor rights, duration, bytes and outcome, never the args or results.
- **Member data.** Bot SQL is one database per bot, not per server (bot-ui.md:225). A member's data must be filtered by
  the handler. The guide and `check`'s warning say this. Separate storage per server is the later isolation story, so
  until then member methods stay explicit opt-ins.

## 8. CTO steps and slices

**Manual steps (Miguel).**
1. Shared camelBot app, Developer Portal:
   - Activities → Settings: Enable Activities, tick iOS and Android, orientation Unlocked.
   - URL Mappings: `/` → `bots.camelai.com/activity`, plus the staging app → its staging host.
   - Check the Installation contexts (Guild Install, which is already there).
   - Confirm whether `EMBEDDED` or public availability needs a request to Discord.
2. Set the entry point handler to `APP_HANDLER`. This is possible in the portal or by PATCHing the entry point command;
   slice A3 does the PATCH, but it needs the go-ahead. (Not needed: §5's D3 leaves the Launch command as Discord sets
   it.)
3. Approve that `bots.camelai.com/activity/*` may be framed by `*.discordsays.com`/`discord.com`. No new domain, DNS or
   Terraform is needed.
4. Decide whether member methods (writes) are allowed in v1 or kept owner/admin only. Recommended: allowed with the
   warning.

**Slices** (one PR each; ∥ means it can run in parallel).

| # | Slice | Depends |
| --- | --- | --- |
| P1 | `src/shared/pages/` tree types, resolver and pruning, plus the compiler with tests. `.tsx` under `ui/` in `FILE_TYPES`, with `ui/` left out of `codeOf` and typecheck | — |
| P2 | `ui` export: prelude describe, `loadScript` validation, `PageEvent`, read-only host mode (port #677 `beginEvent readOnly` and host refusals), dedupe table in bot SQLite | — ∥ P1 |
| P3 | `checkDraft` wiring: compile problems and warnings, `bot_versions.pages`, rollback copy | P1, P2 |
| P4 | API routes (pages, page, data, call), `GuildAccess` authorization, guard with `limitHit`, preview vs live, `PAGES_ENABLED` | P3 |
| P5 | Web renderer components and the owner Page tab with server picker and preview toggle, plus i18n. (The tab was replaced by the Dashboard tab and the full-size view, see "How people reach a page".) | P1 (mock API) ∥ P4 |
| P6 | Server settings integration and `hasPage`; generated Settings page for bots without `ui/` | P5 |
| P7 | SSE `changed` stream and client refetch coalescing | P4 ∥ P5 |
| P8 | `preview_ui` for pages (port #677 browser worker, label steps, `as` personas) and the `pages` guide with the prompt line | P4, P5 |
| A1 | Done (2026-11-20). Activity spike on the staging shared app: shell entry, mapping, `authorize`→`/activity/api/session`, instance verify; settles the unconfirmed points. The facts are §5's "What Discord gives us" | Miguel step 1 ∥ P1–P3 |
| A2 | Done (2026-11-20). Activity sessions, rights, `member` access, member pruning: §5's D6 and D7. Refetching is D11's, not events through the shell. Proxy signatures are not built | A1, P4, P7 |
| A3 | Done (2026-11-20), differently: Discord's Launch command keeps its handler and the session picks the bot (D3). No `/camel page`. The button is `{ type: "button", activity: true, page? }` (D4). `activity_launches` is keyed by app, channel and person, not by instance | A2 |
| A4 | Done (2026-11-20). Own-app Activities: the Dashboard tab's checklist (D10), client-secret exchange (D6), mapping detection by `activity_seen_at`. No `own-apps` guide line: no guide text ships | A2 |
| I1 | Image proxy with allow-list | P5 (∥) |

Run P1, P2, P5 (on mocks) and A1 at the same time. Then P3 → P4. P6, P7, P8 and I1 can then run in parallel. A2–A4 come
last.

### P3 storage and validation notes

P3 uses the same page compilation after bundling for draft checks, saved and draft previews, and releases. Page
problems use the existing bundle problem's `file` field internally; the builder's existing mapping exposes it as
`path`. Compiler warnings include the page path and line. Each member-access method adds one warning, whether or
not a page uses it.

`bot_versions.pages` stores an array of compiled trees, ordered by source path (since kit 2: by `order`, then by
source path; see section 9). A bot without page files gets an
manager-accessible `index` page titled "Settings", containing `Settings`. Older versions have NULL pages; rollback copies
that absence without recompiling historical sources. Rendering that legacy fallback belongs to the page API slice.
The full source hash includes page files and excludes Markdown notes.

### P6 server settings

Server settings opens the released pages with a fixed server and the viewer’s current rights.
The list uses `hasPage` for pages accessible to that viewer, including generated Settings pages.
The generated page has `guildAdmin` access; Settings nodes use the server settings APIs.
Discord Activities are on hold; this surface adds no Activity integration.

### P4 wire contract

The web routes are implemented in `src/api/page-routes.ts` and registered in `src/api/api.ts`. Lists and data batches
are plain arrays; a tree is `{tree, version, config, warnings?}`; a successful call is `{ok:true, result}`. The
`claude/pages-p5` client's route shapes match. The tree response includes the configured `PAGES_IMAGE_HOST` as `imageHost`, so the renderer and proxy accept the same object-store host. `guild:null` is accepted only for previews, where it selects the test
server. A live request must choose an installed server. Preview versions are numeric fingerprints of the source and
preview generation, rather than live release numbers. Errors use the existing API envelope; batch errors carry
`status`, `code`, `message` and optional `retryAfterMs` individually.

A list entry is `{id, title, access, sourceHash, generated?}`: `access` is who the page is for (`member`, `guildAdmin`
or `owner`), and `generated` marks the Settings page made from the bot's settings. `sourceHash` is the page's change id,
the same value as its tree's `sourceHash`, on the live routes and in the preview alike. It is new whenever the page's
file changes, so one read of the list tells which pages changed, without opening each (the preview window's "unseen
changes" dot compares it with what this browser last saw). It comes from the build the list already makes. It is the
page's own file only: a change in `bot.ts` leaves it as it was, and the generated Settings page always has the same
one. A preview takes no other server than its test
server, so the web sends none. On the preview routes the owner may add `as=owner|admin|member`. `admin` is the owner
themself with only a server admin's rights (the test server is theirs; Alex and Sam are plain members), and `member` is
Sam (`previewPageViewer` in src/api/bots.ts, which `preview_ui`'s manager and member use too). It only shows less than
the owner's own view, never more. A live request with `as`, or an unknown value, answers 400.

The P4 request explicitly admits verified ordinary server members on web pages, extending §3's Activity-only member
rule. They receive only `member` pages, nodes and handlers. Managers still need Manage Server and an installed bot;
an owner may be outside the selected server. The request and the executor both check access, including before replay
of a method result. The executor receives a session hash and the servers the request's own rights check judged by (none for an owner or a preview, and a later check that needs them refuses), stripped before crossing into the sandbox. Data requests share one Discord answer. Methods refresh it before dispatch, and again after a turn wait over three seconds. Only the selected server's entry crosses internal events; long-wait checks resolve the session hash locally. Preview checks compare saved-source and reset metadata without reading or bundling source.

`format="user"` is resolved server-side, through the bot's Discord host. Lookups share a 100-id budget across a
viewer's data batches for the same bot, server and version for 60 seconds. Unresolved ids remain ids. Config values
are resolved for the selected server; only keys referenced by the pruned tree are sent. Data and row bindings remain
references for the trusted renderer to resolve, including hidden tabs' lazy data loads.

`PAGES_ENABLED=false` disables these routes, including the image proxy. It defaults on in development and tests (and
unless explicitly disabled in production). `PAGES_IMAGE_HOST` identifies the operator's exact object-store image
hostname; no wildcard hosts or URL credentials are accepted. Today `ctx.images` returns bytes, so uploading those
images to a URL remains the bot's existing file path. SVG images are rejected as active content; supported sniffed
formats are PNG, JPEG, GIF, WebP and AVIF. Activities remain on hold; SSE belongs to P7.

P2's result limit supersedes the earlier 256 KiB proposal: a page data or method result is at most 64,000 JSON
characters, matching tools. v8-exec allows 128,000 output characters for the result and logs together. P4 keeps
those limits and rejects 70,000-character results. Chunked returns are deferred.


Page admission permits at most 2,000 queued or running page calls per bot per node, shared by live and preview calls.
Excess calls return `page_calls_queued` and record `limitHit`. Page calls waiting for the bot's turn are counted apart
from its own events (`pages` in `StorageTurns` and `BotDatabase`, since 2026-11-18): only the bot's own waits
(`ownBacklog`) decide its shedding (`BACKLOG_CAP`, `ADDRESSED_CAP`, and the `bot_overloads` notice), `BACKLOGGED` and
its moderation waits. So however many page calls wait, the bot's own addressed messages and background events are
never dropped for them, and its own waits aren't cut short. The order in the turn doesn't change: a page read still
passes the bot's background work, as a click does, and a method keeps its place. Page calls are bounded by their own
limits: each viewer's 300 a minute per bot (burst 60, `PageGuard`, on each web node), at most 30 fetches a request,
these 2,000 per bot per node, and each call's 30 s deadline, at which a call still waiting leaves the line.

The image proxy requires sign-in, charges the viewer's
300/minute guard (burst 60), and permits four concurrent fetches per viewer within 16 per node. Image responses are cached privately.

## 9. Kit 2

Status: built (2026-11-10). The second set of page parts: a window that asks with fields, a bot's own words for "no",
people, labels and links into Discord, big lists, a window for one row, page order and hiding. Sections 1 to 8 stay as
they were written; where this section differs, this section is what the code does. The compiler is
`src/shared/pages/compile.ts`, the tree is `src/shared/pages/tree.ts`.

### The rule for the tree

Open tabs never update by themselves. A tab can run a web build that is days old, and it gets the newest tree. So a
tree this compiler makes has to be safe in last week's renderer. That renderer draws nothing for a part it does not
know, ignores a prop it does not know, and refuses a tree whose `v` is not 1. The rule that follows from it:

1. `v` stays 1. `PAGE_TREE_VERSION` does not change.
2. New things are new node types and new optional props. Nothing else.
3. Every new prop holds a value shape that exists: `{lit}`, `{config}`, `{data, path}`, `{row}`, or `{args}`.
4. New child parts go in `c` or `row`. No new slot.
5. A new node type carries no data value in its own props, unless showing nothing for it is fine and a failed fetch for
   it cannot happen in an old tab.
6. Every new prop is safe to ignore: the old tab shows less, or asks less, and the server still decides.
7. A tree that uses nothing new is byte for byte what it was. Old stored trees need no migration.

Two things give the next pass more room. `resolveValue` answers `undefined` for a value shape it does not know (it
used to throw). And a tree has an optional top-level `kit` number: the compiler writes `kit: 2` (`PAGE_KIT`) only when
the page uses something from this section, so a newer renderer can tell an older tab to reload. A Page's `order` alone
is not that: it only moves the page in the list, and an old tab shows the list in the order it gets, so a page from
before that only gives its place has no `kit`. The top-level keys are written in this order: `v`, `kit?`, `id`,
`title`, `order?`, `access`, `refresh`, `data`, `methods`, `configKeys`, `sourceHash`, `root`.

The test of the rule is `onlyKnownShapes` in `tests/pages-compiler.test.ts`: it walks a tree and fails on a node key
other than `t`, `p`, `c`, `row`, or a value that is not one of the five shapes. It runs on every fixture tree. Every
page fixture from before kit 2 compiles to the same bytes as before.

### The new parts

| Part | Props | What it is, and what an old tab does |
| --- | --- | --- |
| `Person` | `name: V`, `avatar?: V`, `detail?: V`, `time?: V` | A round picture, the name, and a small grey line. `time` is a date from data or the row. A List row that starts with a Person is drawn like a Discord message. Old tab: nothing where it is. |
| `Tag` | `text: V`, `tone?: V` | A small label. The tone (`default`, `muted`, `success`, `warning`, `danger`) comes from the data handler, so one row can be amber and the next green. Old tab: nothing. |
| `DiscordLink` | `channel?: V`, `message?: V`, `user?: V`, `label?: string`, `name?: V` | A link into Discord, made from ids. `channel` (with `message` or not) or `user`, never both. `label` is fixed words; `name` in its place draws a #mention or an @mention. A page still can't hold a web address. Old tab: nothing. |
| `Window` | `id: string`, `title: string`; child: `(row) => JSX` | One row's details. It is a child of `Page`, and a Table or List opens it with `opens="<id>"`. Its content sits in `row`, and its own props are fixed words. Only inside a Window may `bot.data` take the row: `bot.data("person", { user: row.user_id })`. A `<Person>` or a `<Text title>` first is its head: it reads the row, never a fetch, so it is whole the moment the window opens. A `<Text title>` is always that first part. At most 8 on a page; no Tabs, Settings or Window inside; a list inside can't have `opens`. Old tab: nothing, rows do not open, and the Window's fetches never run. |

### The new props

| On | Prop | What it does, and what an old tab does |
| --- | --- | --- |
| every part but `Page`, `Tab`, `Window` | `when: V` | Hides the part while the value is false, 0, empty or missing. It is for looks: the handler still checks. On a Field it is allowed only in a Button's window, reads the row or a setting, and the Field can't also be `required`. Old tab: the part always shows. |
| `Page` | `order: number` | Sorts a bot's pages: low first, pages with no `order` after them, then by file path (`compilePages` in `src/api/pages.ts`). `ui/index.tsx` with no `order` counts as 0 in that sort, so it is first unless another page asks to be, and nothing is written into its tree for it. The first page in the list is the one that opens, and the one `preview_ui` shows when no page is named. Old tab: pages in the new order, the server sorts. |
| `Section` | `tone: "danger"\|"warning"` | A notice box for Text, DiscordLink and Buttons. No `columns` with it. On the page or in a Window, not in a row. Old tab: a plain Section. |
| `Section` | `fact` (bare, with a `title`) | A small label over one Text, Tag, DiscordLink or Person. No `columns`, `tone` or `description` with it. Facts that follow each other share a row; a fact that is a sentence goes in `<Section columns={1}>`. In the tree: `"fact": { "lit": true }`. Old tab: a small card with the title over the value. |
| `Text` | `title` (bare) | The title of a Button's window, or the first part of a Window. It takes no `tone`, `size`, `format` or `quote`. Old tab: the Button's label is the title, as before. |
| `Text` | `quote` (bare) | Someone's words. No `format` with it. Old tab: the same words as plain text. |
| `Button` | children | With `confirm`, the Button asks first in a window. Its children go in that window: one `<Text title>`, Texts, a Person, and Fields. The Fields reach the method beside `args`. At most 8 parts and 5 Fields; a Field's name can't be an arg's name. Old tab: asks with the label and the `confirm` words and sends no fields, so the method's `input` decides. |
| `Table`, `List` | `paged` (bare) | Pages of rows. `of` must end in `.rows`; the handler gets `page` (from 1) and `limit` in `args` and returns `{ rows, total }`. 25 rows a page unless `limit` says otherwise. The compiler writes the first state into the fetch's args (`page: 1`, `limit`, each filter's first choice). Old tab: page one, no pager. |
| `Table`, `List` | `search: string` | A search box; the words are its grey hint (1 to 60 characters). The handler gets `q`. Old tab: no box. |
| `Table`, `List` | `filters: Array<{ name, label, choices }>` | Pick lists over the rows, 4 at most, each with 2 to 25 choices. The handler gets the picked choice's value under `name`. `q`, `page` and `limit` are kept names. Old tab: the first choice of each, no pick lists. |
| `Table`, `List` | `opens: string` | The id of the Window a row opens. Old tab: rows do not open. |
| `Table` column | `avatar`, `tag`, `channel`, `message` | Each names another field of the row: a picture beside the name, the tone of a label, the ids of a link into Discord. One kind per column, and no `format` with them. Old tab: the `key` field as plain text. |

Every compile refusal says what to write instead, because an AI builder reads it: the messages are the second guide.

### Saying no

`call.refuse("You need Ban Members")` in a data handler or a method stops the handler and undoes its database writes.
The page shows those words (plain text, cut at 200 characters) to whoever pressed. A Discord action already taken can't
be undone, so a handler checks first and acts after. Anything else thrown is still a crash. The type is
`PageCall.refuse` in `src/runtime/bot-sdk.d.ts`: a handler's `call` is the SDK's `PageCall`, the one name a bot's code
uses. The server's `PageCall` in `src/shared/bot-ui.ts` is the same trusted context without `refuse`: it is plain data
on its way to the sandbox, and the sandbox adds `refuse`.

### Who sees what

Pruning is as before (`prunePage` in `tree.ts`): a part whose data or method the viewer may not use is left out. A
Window is pruned by the same walk: a member still gets its fixed words and the pressed row's fields when its data is
for admins, but none of its fetches or methods.
`preview_ui` runs a Window's fetch with the first row of the first list that opens it and has a row, trying the lists
in the page's order, and lists each Window after the page with what opens it. Only when every list that opens it is
empty does it say "not run: no rows to open".

`format="user"` can't read a Window's own row (a Stat's `value` or a Text's words at the Window's level): the compiler
refuses it. The name lookup rewrites the field in the rows of the list that holds it, and the Window's fetch sends that
same field as an arg, so the handler would get a name where it wants the id. The Window shows the person with a
`<Person>`, or the list's handler returns the name. A list inside the Window still takes `format="user"`.

### Versions and rolling back

A page's tree is made when the bot is saved and kept with that version. Nothing is migrated. A rollback stores the
older version's own tree again, which has no `kit` and no `order`, and that is fine. Rolling the web back is safe at
any time: it is the old tab. Rolling the API back after bots have saved pages with the new parts still serves the
stored trees, but the older compiler refuses those page files at the next save.

## 10. Kit 3

Status: built (2026-11-11). The third set of page parts: pickers in forms, a progress bar, donut and stacked charts,
folds, icons, units, grids of cards, a preview of a Discord message, and a compiler that reports every problem at
once. Section 9's rule for the tree holds unchanged: `v` is 1, every new thing is a new node type or a new optional
prop holding a value shape that exists, and a page that uses nothing new compiles to the same bytes as before.
`PAGE_KIT` is 3; the compiler writes `kit: 3` only when a page uses something below, and a page that uses kit 2 parts
and nothing newer still says `kit: 2`. Fixtures are in `tests/fixtures/pages/kit3/`.

What led here: a builder probe (2026-11-11) wrote dashboards for six typical bots (leveling, tickets, economy,
giveaways, moderation, a game server) from the Pages guide alone. It faked pickers with "Role ID" text boxes in four of
them, faked progress bars with Stats in four, had pie, area and stacked charts refused, and needed 8 to 12 compile runs
per page because the compiler named one problem at a time.

### The new parts

| Part | Props | What it is, and what an old tab does |
| --- | --- | --- |
| `Progress` | `value: V`, `max?: V` (100), `label?: V`, `hint?: V`, `tone?: V`, `format?`, `unit?`, `icon?` | Discord's progress bar: a round bar with the label on the left and "1,240 / 2,000 XP" on the right. Old tab: nothing. |
| `Message` | `of: V`, `time?: V` | What the bot will post, drawn as Discord draws it (see "Message"); `time` is when it posts, else now. Old tab: nothing. |

### The new props

| On | Prop | What it does, and what an old tab does |
| --- | --- | --- |
| `Field` | `type`: `channel`, `role`, `member`, `date`, `datetime`, `duration` | Pickers (see "Pickers"). Old tab: a text box; the server checks what comes back. |
| `Field` | `multiple` (bare), `max`, `channelTypes` | Pick several (select, channel, role, member), at most `max` (25); which kinds of channel, `"thread"` among them to take threads (see "Pickers"). Old tab: one value, any kind; the server refuses what doesn't fit. |
| `Chart` | `kind="donut"`, `stacked` (bare, on bars) | A donut of one `y` over the `x` names; bars stacked from 2 to 4 `y`. Old tab: bars side by side. |
| `Button` | `disabled: V` | The button stays in its place, faded, and can't be pressed while the value is true (a full giveaway's Enter). For looks: the method still checks. Old tab: a button that can be pressed. |
| `Text` | `spoiler` (bare) | Words hidden until pressed, as Discord's spoilers (a flagged message's words). Old tab: the words. |
| `Chart` | `names` | Words for each `y` field in the legend and tips: `names={{ warns: "Warnings" }}`. Not on a donut. Old tab: the field names. |
| `Section` | `fold` (bare, with a `title`) | Closed until clicked; data read only inside it loads when it opens, like a hidden Tab. Rows may be folds (a FAQ). Old tab: an open Section. |
| `Stat`, `Progress`, titled `Section` | `icon` | One of `PAGE_ICONS` (lucide names in `src/shared/pages/tree.ts`), never a URL. Old tab: no icon. |
| `Stat`, `Progress`, Table column | `unit` | Words after the value: "2,500 coins". Old tab: the value alone. |
| Table column | `progress` | Names the field holding the max: the cell is a small bar of `key` over it. At most 4 in a Table and 8 on a page (`PAGE_LIMITS.progressColumns`, `pageProgressColumns`: each is a bar in every row). Old tab: `key` as text. |
| `List` | `columns: 2\|3` | Rows drawn as cards in a grid (shops, giveaways). One column in a narrow window. Old tab: one column. |
| every part `when` takes | `unless: V` | Written `when={!row.x}`: hides the part while the value is true. Old tab: the part always shows. |

Progress and Message read data, as Person and Tag do: an old tab fetches it, shows a grey shape while it loads and
then nothing, or the error line if that fetch fails (as the new tab would). The reload line above the page says why.
An old tab ignores `unless`, so a part hidden that way shows there, and a Field hidden that way still sends its
default: the handler still checks, as with `when`.

### Done words

A method that returns `{ done: "Banned. Told them by DM." }` has those words shown to whoever pressed, in the page's
toast (where a failed method's words go), in a success style, and the Button or the Form's button shows a check for a
moment, as Discord's "Copied" does. Plain text, cut at 200 characters; nothing is drawn over the page. Nothing else in
a method's result is shown. An old tab shows nothing.

### Pickers

What reaches the method: a channel, role or member is its Discord id, and with `multiple` a list of ids; a `select
multiple` is a list of the choices' values; `date` is `YYYY-MM-DD`; `datetime` is UTC ISO, picked in the viewer's own
time zone; `duration` is whole milliseconds.

Channel, role and member pickers list a server's channels, roles and people, so only admins get them. The compiler
refuses one in a Form or Button whose method has `access: "member"`. The lists come from the routes Settings' pickers
use, which check manager rights, and a new member search, `GET /api/servers/:guild/bots/:bot/members?q=` (a name, or an id to name a member already
picked); a preview
uses the test server's. Then the server checks what comes back, before the method runs: it finds the method's picker
fields in the version's trees (a picker, date or duration Field, or one with `multiple`, has one type under its name across a bot's pages, and no
`args` of that method may use its name: `compilePages` refuses both, so the server never checks an arg as a Field;
plain text, number, boolean and select Fields may differ, as before), and a
channel must be in the server as the bot's app sees it (and of a kind `channelTypes` allows; threads: below), a role one the role
picker offers, a member someone in the server, a list without repeats and no longer than `max`, a `select multiple`'s
values among its choices (of their own type: a choice `1` is the number 1, not "1"), dates well formed, a duration
within the widest range its Forms give. Which arguments are checked comes from all the version's trees; what each may
hold comes only from the Forms and Buttons on the caller's own pages (pruned for their rights), so a choice, a channel
kind or a range only an admin's form offers is refused to a member, and a field none of their forms offers takes
nothing from them. A member sending a picker field gets 403. A bad value is 400
`field_invalid` with words for the person and the field's `name` (`field` in the error), so the words show
under that field. An old tab's text box is checked the same way. On a bot's public dashboard (`/api/public-bots/:code/pages`), where the
page knows the bot only by its code, a picker can't load its list and takes a pasted id or mention; the server checks
it the same way. When Discord says the bot's app has left the server,
the check is 400 `field_invalid` with no field, "The bot isn't in this server any more.", shown over the buttons (a
409 would have the page offer a reload).

Channels and roles are checked against the pickers' 30-second copy of the server (one per bot app and server, shared
with Settings' pickers). When an id isn't in it and it is more than 5 seconds old, the server is read again, at most
once every 5 seconds per server however many ask, so made-up ids can't make each call ask Discord. That read waits at
most 1.5 seconds on a rate limit and is done within 3; past that, or when Discord fails to answer, the call is 503
`page_unavailable` ("Couldn't check that. Try again shortly."), never a pass. Each Discord request it sends costs the
viewer who made it one of their page budget. A save in Settings still reads the server fresh each time.

Threads (2026-11-18). A server's channel list has no threads, and Discord's own /settings offers them, so a setting can
hold one. A channel Field takes threads only when its `channelTypes` names `"thread"`; without `channelTypes` it takes
every kind but threads, as before, and a bot config setting's kinds never include threads. Where a Field takes them:

- **The check.** A channel id the list doesn't have is read by itself (`GET /channels/{id}`, through the bot's app or
  the shared one, as the list is) and passes when Discord says it is a thread, archived or not, whose `guild_id` is the
  page's server. Anything else (gone, another server's, a channel of another kind, one the app can't see) is refused
  with the usual words. The read keeps the list's rule: at most once per id, app and server every 5 seconds however many
  ask, a read under way or one that ended in that time answering the others, its failure too; the same waits. A call's
  thread fields may name at most 25 ids the list lacks between them (all one Field's `multiple` holds; past it, the
  field that passed 25 has the usual refusal and nothing is read, `limit_hit` `page_thread_checks`). Each one the
  check can't answer from memory (a read of the last 5 seconds, or a refusal kept a minute) costs the viewer one of
  their page budget, taken before any is read (security review of threads, M1); one it can is free, as a person already
  found is, so a live preview read again every half second doesn't run the budget out (code review, M1). The ids are
  read one at a time, and the first that isn't a thread stops the check. A preview checks against the test server's
  channels only.
- **Its refusals** (security review of threads, H1). Another server's channel, or a thread under a channel the app
  can't view, is Discord's 403 Missing Access (code 50001): the usual refusal, and it counts against the node's
  address (`src/discord/invalid-requests.ts`). The read is the bot's page traffic (`<bot>:page`, as the host's page
  lookups are), so the guard holds that bot's checks (1,000 refused in 10 minutes, or 50 near the node's ceiling) long
  before every bot on the node stops; a check that bot's own count holds is the usual refusal. One held at the node's
  or the address's ceiling is the page's busy answer, as a member check past the bot's share for pages is: 429
  `page_calls_queued`, "The bot is busy. Try again in a moment.", Retry-After 5 s. A hold is no answer of Discord's, so
  neither is kept for the next asker (code review, L1). And the
  read goes through `lookupChannel`, which remembers a 403 or 404 for a minute whoever asks, so cycling refused ids
  asks Discord about each once a minute.
- **The picker.** Its list adds the server's active threads, each under its channel, from
  `GET /api/servers/:guild/bots/:bot/threads` (the channel list's rights): only threads whose channel the channel list
  has, so none under a channel the bot can't see; no archived ones (one saved before still passes the check); a private
  thread only when Discord says the bot's app is in it, else whether it can see it isn't known and it is left out, as a
  channel whose view check couldn't be made is. As with private channels, whoever may open the list (the server's
  managers, the owner while in it) sees those names, names only. One read of Discord's active threads per bot app and
  server, kept 30 seconds and shared while under way, as the channel list is, and at most once every 5 seconds however
  many ask, a refusal too (security review of threads, L1), as the picker check's lists are; the page asks for it only
  for a Field that takes threads. The page sets each thread in under its own channel, and offers it only when the
  Field offers that channel too (its kind is in `channelTypes`), so a thread never sits under another channel: a
  forum's posts need `"forum"`, an announcement channel's threads `"announcement"`, and `channelTypes={["thread"]}`
  alone offers none (code review, M2). A thread saved before still passes the check.

People cost a Discord lookup each, so a call names at most 25 people across all its member fields (more is
`field_invalid` on the field that passed 25, "Pick at most 25 people.", and `limit_hit` `page_picked_people`), and
each is looked up once. Someone this viewer's page found in this server in the last minute (the 100-name lookup that
`format="user"` and mentions share) counts as found; each one asked of Discord costs one more of the viewer's page
budget (300 a minute, 60 at once, per viewer and bot), charged before any is asked. The member search is charged one a
search from that same budget, and asks Discord through the bot's app alone, without listing the server's channels. The
same words in the same server are answered again from a 10-second copy (per bot app and server, so every bot on the
shared app shares it). The budget is per bot, so a stranger who adds several public bots to their own server has that
budget for each of them. The search is off, 404, when pages are. A member picker names the people already chosen (a
default, or a pick from before) with that search, by id: one page load names at most 50 of them, 4 at a time through
one queue for the page (`MemberNaming` in `web/src/pages/discord/bot/page/use-page.ts`); anyone past them shows as
"Unknown member", as someone nobody could name does.

Every page lookup of a person (names, mentions, member picks) goes through the bot's Discord host, so it counts in the
bot's action window on the node that serves the page: 200 actions per 10 s, one window for all its public servers
(`<bot>:public`) and one for the rest. A page lookup is taken only while that window is under half full
(`PAGE_LOOKUP_SHARE`; past it `limit_hit` `page_lookups`, the name stays an id and a pick asks to try again shortly),
so however many people use pages at once, the bot's own events always have at least 100 actions per 10 s. That half
is one for all of a public bot's public servers on the node, not one per server: someone picking many people in one of
them can make names and picks wait a few seconds in the others. The lookups of one call or fetch read the bot's public
servers once between them.

A page call's own Discord actions (a data handler's reads, a method's posts, edits and role grants) are held to the same
half (since 2026-11-18; `limit_hit` `page_actions`). An action takes room only while the window, the bot's own actions
included, holds fewer than 100. The share holds per node, since each node has its own windows. Calls run on the node
that owns the bot, in the same window as its own events, with the lookups that node serves. A page's lookups count on
the node that serves the page, which need not own the bot: there they are held to half of that node's window, and they
never reach the owner's. So a bot's pages can ask Discord up to 100 times per 10 s on its owner and 100 more on each
other web node serving them, and the bot's own events always keep at least 100 actions per 10 s on their node. That is
the action window. The bot's other caps are held the same way (below), and page calls waiting for its turn never shed
its events (§8, page admission). Three things a page can still do are outside the share. What a method starts (an
alarm, an agent turn) runs later as the bot's own event, with the whole window. Every bot on Camel's app shares one
Discord token, whose global rate (50 a second) is below what several bots' shares add up to. And a page read still
passes the bot's background work in its turn, as a click does. The action past the
share throws "slow down: the bot's own Discord actions come first. Try again in a few seconds" in the handler, without
asking Discord. A handler that catches it goes on with what it has (moderation's dashboard shows fewer details). One
that fails with it, uncaught (its error is those words, `PAGE_BUSY`, after the host refused one of its actions:
`pageBusy` in `src/app/dispatcher.ts`), is the page's busy answer, as when too many page calls wait: 429
`page_calls_queued`. Its Retry-After is the time until what refused has room again (the host's `busyMs`: the oldest
slot in the way ageing out of its window), held to 1 to 10 s, since the share and the slice are 10 s windows; a full
page queue's stays a second. A fetch asks once more by itself after that wait. If that fails too, it says "Too many
updates. Try again in N s." next to its Retry button, promising no try of its own. A method, which is never tried again
by itself, says "The bot is busy. Try again in a moment." (any 429 of a method's), and its kept record says busy too
(`BUSY`, as `REFUSED` is), so a retry with its call id is told busy again. A member field whose check (its lookup) is
refused for the share or the slice gets the same busy answer, with the same wait (`PageBusyError`, in `present`), not
"Couldn't check that".
It is not the bot failing, so it leaves no event row. A handler that catches the refusal and then fails for a bug of its
own is that bug, with its row, as are the same words thrown when nothing was refused. A method's writes are rolled
back as for any failure; what it did in Discord before the refusal stays done.

Each viewer gets a slice of that share: a third, 33 per 10 s, for their lookups and calls together (`PAGE_VIEWER_SLICE`,
`#shareRoom` in `src/discord/host.ts`, since 2026-11-18). A slot is taken first under `<key>:viewer:<call.user.id>` (the
call's own viewer, never what the page sent) in the same limiter, then in the share, and the viewer's slot goes back when
the share is full. So it takes three people to fill the share, and one person looping a page leaves the rest of it for
everyone else's. Past the slice, the same busy refusal as past the share, logged as its own limit (`limit_hit`
`page_viewer_slice`, at 33). A third, not a quarter: on moderation's dashboard a load, a member's window, a timeout
and the refetch after it take an owner about 22 actions, and clearing open cases at one every 3 s about 30, which a
quarter (25) can't hold. A page that names many people at once (over about 30 with `format="user"`) shows the rest as
ids for up to a minute, as past the share: a name refused is kept as its id in the viewer's names, which last 60 s
(`userNames` in `src/api/page-routes.ts`), and it spends one of their 100 name lookups a minute, so a reload within that
minute shows the ids again.

A page call's other caps are held to half the same way (`#pageRoom` in `src/discord/host.ts`): its creates (100 per
20 s), moderation and role actions (the bot's rate, 120 a minute unless its owner changed it), deletes of others'
messages (60 a minute), DMs (10 a minute) and people added to servers (10 a minute). Each takes room only while that
cap's window, the bot's own uses included, holds fewer than half, and never waits for room. Past it the call gets the
same busy refusal at once, so a page call never holds the bot's turn waiting on a cap its own events need. Camel's
app's lasting counts (kicks and bans 10 an hour and 30 a day, DMs 20 an hour per bot) stay bot-wide, as they were.

### Message

`<Message of={bot.data("welcome")} />` takes what `ctx.discord.send` takes (`Message` in `src/runtime/bot-sdk.d.ts`):
words, content with embeds and rows, or a layout. The renderer draws it as the bot posts it: its picture, name, APP
tag and time; Discord's markdown, parsed by our own code into React text (never HTML); embeds; buttons and selects,
which do nothing; layouts. Links are link-colored words with no address behind them. Images follow `Image`'s rules,
and `attachment://` files are grey placeholders. Mentions are Discord's pills, with names the server adds to the data
answer (`mentions`), never names from the bot's data: users from the same 100-name lookup as `format="user"`, roles
from the server's roles, channels for admins, and for members only channels the whole server can see ("No Access"
otherwise). The whole server sees a channel when the @everyone role (its id is the server's) has Administrator, or has
View Channel in its server permissions with no @everyone overwrite on the channel or its category denying it, or when
the channel's own @everyone overwrite allows it (as Discord computes; a category's deny counts too, which is stricter).
A server that opens channels only to a "Verified" role so shows them as "No Access" to members. When the roles or
overwrites can't be read, no channel is seen. Channels and roles are read as a picker check reads them (the 30-second
copy, Discord asked again at most once every 5 seconds per server, short waits, each request charged to the viewer);
when Discord fails, the fetch still answers, without those names. A data request's fetches look up their mentioned
people 8 at a time between them (`PAGE_MENTION_LOOKUPS`). A page draws at most 40 Messages whole (`MESSAGE_BUDGET`),
counted in the page's order across the whole page, a list's template once for each row its `limit` lets it draw (50
when it has none); past that a Message shows its head and first line until pressed. In a preview, the test server's channels are everyone's, except those
of a copied server that its @everyone can't see (worked out the same way from the copy).

### Every problem at once

A page reports up to 20 problems in one check, not only the first: a part with a problem is skipped and its
neighbours are still checked. The names builders guess (Grid, Card, Alert, ProgressBar, Embed, Accordion, pie, area…)
are answered with what to write instead. Every problem has a `code` and the `part` (and `prop`) it was on, and a
refused check or save records them as an ops event, without the message, the source or any value. That count is how we
learn what builders reach for next.
For an unknown tag or prop, the name written is kept when it looks like one (letters and digits, at most 32),
else `other`: it is a name camel-builder chose in code, never a person's words or a value, and it is what says which
parts to build next.

A check's work follows the page's size, whatever the page holds (security review B2, finding 1: a 60 KB page held the
node for 35 s). A problem is reported once per place and code, and only a new one costs its message's part and prop.
Every refusal counts toward a budget of 200 (`PAGE_REFUSAL_BUDGET`), repeats included; past it, or past 20 problems,
the check stops with the "There are more problems" line. A Window's reads are checked once for each schema of the
lists that open it, and a read is not checked again once it is refused. Its sends are kept once, with the rows of each
list that opens it, and are never multiplied out (`openerSends`). The node limit is checked while the page is read: at
the 601st component the check stops, and the problem says how many components the page has. `compilePages` bounds its
checks across pages the same way, and a place that sends a field another page shows is refused once, naming the first
such page.

The events are `ops_events` rows of kind `page_refused` (subject: the bot), kept 14 days, at most 60 a minute. They
are recorded by camel-builder's check and by a release; a save refused with no check before it is not counted, since
the save tool's own check is not told which bot it is. Read them with:

```sql
select detail->>'code' as code, detail->>'part' as part, count(*) from ops_events
where kind = 'page_refused' and at >= now() - interval '14 days' group by 1, 2 order by count(*) desc;
```

### Tables on phones

A Table on a phone, or in a narrow window, stays a table and scrolls sideways, with its first column pinned so each
row can still be read (the founder's call, 2026-11-11; it was a stack of labelled cards, and ten rows came to 5,400
pixels). This is how every Table looks, kit 1 and 2 ones too: nothing changes in what a Table accepts or sends. Row
windows, the actions column, the pager, search and filters work as before.

### Tabs from before kits

A tab from before kits (no `kit` in its requests) still gets the server's "Reload this tab" line on a newer page. A
kit 2 tab draws its own line for a kit 3 tree, so the server no longer adds a second one.

## 11. Kit 4

Status: built (2026-11-12). The editing kit: rows of fields saved at once, words as chips, fields that show with
another field, a switch that saves when pressed, dragging a list into order, a message preview that follows the form,
colour, emoji and time fields, time zones, help words, Discord's markdown and role mentions, a count on a tab, and four
tiles in a row. Section 9's rule for the tree holds unchanged: `v` is 1, every new thing is a new node type or a new
optional prop holding a value shape that exists, and a page that uses nothing new compiles to the same bytes as before.
`PAGE_KIT` is 4; the compiler writes `kit: 4` only when a page uses something below, and a kit 3 page still says
`kit: 3`. Fixtures are in `tests/fixtures/pages/kit4/`.

What led here: a builder probe (2026-11-11) wrote eight editing dashboards (welcome messages, reaction roles,
auto-replies, level rewards, auto-mod, scheduled posts, a shop, a ticket panel) with kit 3's parts, and a design critic
scored them 4 to 6 out of 10: creating a thing took two steps, a change took two saves, colours and emoji names were
typed by hand, and previews changed only after saving. The founder approved all eleven parts it ranked (2026-11-11).
Picture upload and a staff level were left out.

### The new parts

| Part | Props | What it is, and what an old tab does |
| --- | --- | --- |
| `FieldList` | `name`, `label`, `add?`, `min?`, `max?` (25), `hint?`, `default?`; 1 to 5 child Fields in `c` | Rows of fields inside a Form: people add, remove and drag rows, and the method gets a list of objects, `[]` when empty. Only directly in a Form. Old tab: not drawn or sent, and the server refuses the call ("This page changed. Reload it to save."). |
| `Switch` | `label: V`, `value: V`, `action`, `args?`, `name?` ("on"), `hint?`, `disabled?` | An on/off that saves when pressed: a Settings row on the page or in a Window, the switch alone in a Table's actions column or at a List row's end. One call at a time, the last wanted state wins, a failure or `call.refuse` flips it back. Old tab: nothing. |

### The new props

| On | Prop | What it does, and what an old tab does |
| --- | --- | --- |
| `Field` | `type`: `color`, `emoji`, `time` | A colour (an integer, as an embed's `color`; Discord's role colour picker), one emoji (unicode, or `<:name:id>` from the server's own, listed by `GET /api/servers/:guild/bots/:bot/emojis` for managers), a time of day (`"HH:MM"`). Old tab: a text box; the server checks what comes back, and turns a typed `#rrggbb` into the integer. |
| `Field` | `multiple` on `text` | Words as chips: a list of 1 to 100-character words, at most `max` (25, up to 500). Old tab: a string, which the server refuses. |
| `Field` | `showIf: { key, equals }` | Shows the field only while an earlier sibling has that value (or one of a list): the same shape as Settings' `showIf`. A hidden field isn't drawn, checked or sent, and the server drops it from any call that would hide it. Old tab: every field shows; the server still drops hidden ones. |
| `Field`, `FieldList` | `hint` | Help words under the label (fixed words, `config`, or a Window's row). Old tab: none. |
| `Field` | `zone` | A canonical IANA name or a timezone setting: a datetime is picked in that zone, and the zone is named under the field. Old tab: the viewer's own zone. |
| `Field` | `choices` as a value | From data, `config` or a Window's row. A `select multiple` with such choices is checked for its shape only; the method checks membership. Old tab: the same. |
| `Message` | `live` | Inside a Form: re-reads its own data with the form's current values as args, about 500 ms after the last change, keeping the last answer up meanwhile. Beside the form from 720px of room, under it below. Old tab: nothing. |
| `Button` | `label` as a value; `submit` | Words from the row or data; `submit` names the button in the window `confirm` opens (needs `confirm`). Old tab: the label resolves as before; `submit` is ignored. |
| `List`, `Table` | `reorder`, `reorderArgs` | A drag handle on each row (pointer, long press on touch, keyboard). The method gets `{ ...reorderArgs, ids }` in the new order. Only on a whole list of rows: not with `paged`, `search`, `filters` or cards. Old tab: no handles. |
| `Text`, Table column | `format`: `markdown`, `role`, `channel` | Discord's markdown with mentions and `</command>` pills, a role id as its coloured mention, or a channel id as its mention. Names and colours come from the server; channel names follow §10's member visibility rule. Old tab: the raw text. |
| `Tab` | `count` | Discord's red count badge, from data or config; loads while the tab is hidden. Old tab: ignored, never fetched. |
| `Section` | `columns={4}` | Four tiles from 880px of room, two below. Old tab: no columns. |
| Table/List filter | `choices: "field"` | The filter's choices are that field of the list's answer (`of` ends in `.rows`). Old tab: no pick list. |
| `empty`, `unit` | values | `config`, or a field of the data the part already reads. Old tab: the same. |

A row template or a Window's content may be a fragment `<>…</>`: it compiles byte for byte to an untitled `<Section>`,
with no kit.

### The rules the server keeps

- **Rows of fields** are checked cell by cell, each by its Field's type as a top-level field is: pickers against one
  channel list and one role list per call, people inside the call's 25. A bad cell is `field_invalid` with its path
  (`questions.2.channel`). `checkAcross` compares a field by path across a bot's pages.
- **One kind of caller per list method.** A method with a FieldList is called only by Forms holding that list, and a
  reorder method only by its list: the compiler refuses anything else, and the method's `ids` is a field of its own
  that nothing else may name. When two stored declarations of one field disagree, the call is refused, never checked as
  either.
- **Hidden fields** are dropped by a pure function of the args and the caller's own pruned pages, after the size preflight and before value checks.
  A field may still be named like a Form arg (the field wins, as before), but no caller of the same method may send
  an arg named like a Field with `showIf`. A select controlling showIf needs literal choices with no outer spaces.
- **Size and work.** Args over 32 KiB are refused first. Before visibility or normalization, sent FieldLists must
  contain at most their `max` objects; chips and multiple picks must fit their `max`; showIf controllers must fit
  their own fields. Checks then walk submitted keys, not every declared cell for every row. Declarations, offerings
  and visibility rules are cached per version and viewer level. The existing 600 parts per page, 10 pages, 5 cells per
  FieldList and 25 rows still bound declarations; no further authoring cap was added.
- **Mention work.** A page has at most 64 name paths (`PAGE_NAME_FIELDS`), each at most 16 fields deep
  (`PAGE_NAME_DEPTH`), across user, role, channel, markdown and Message reads. A Window's reads count once per opener,
  including its prefix. The compiler refuses more with a code, a part and words asking for names from the data handler.
  Older stored pages keep the first 64 short paths in tree order; the rest show ids. These flat paths are prepared once
  with the version's viewer trees: at most 10 × 64 for a bot. Tries, merges, the name-path cache and its node budgets
  were removed. Identical data-name, format and path fields walk once. Direct walks share 6,000 steps per charged
  token, up to 50,000 (`PAGE_NAME_STEPS`), across every format and fetch in a request. Each concrete place is recorded
  once, with at most 2,000 positions (`PAGE_NAME_POSITIONS`) across the request.
  Stored `"*"` and `"00"` fields stay literal; only the private wildcard visits array items. A cut walk finds fewer ids.
  During Discord lookups, keep serialized answers and the ids' concrete positions; copy names into those positions
  afterward. Completed fetches also wait as JSON. Builds and their preparation closures are released before that wait.
  The view cache counts eight times the tree and name-field JSON bytes, plus keys, against its 16 MB cap. It evicts
  least recently used entries and drops entries idle for ten minutes. A data request loads its build once. Preview
  compilation is shared by bot, draft source hash, saved hash and preview generation, for at most 30 seconds and eight
  builds per node, least recently used. Failed drafts use that same cache; thrown errors and transient bundle failures
  ("does not load", "took too long") do not. Config and authorization are still read per request; names remain scoped to
  the viewer. Name-budget sweeps run at most once
  a second. Names past any runtime budget stay ids; the fetch still succeeds.
- **Live previews.** A handler used by a live Message gets the same field checks as its Form's method before it runs,
  including server membership, row checks and the 25-person budget. A bad fetch answers `field_invalid`.
- **Old colour inputs.** All-digit strings mean decimal integers; `#rrggbb` and bare six-digit hex containing a letter
  mean hex. The handler gets an integer. A custom emoji's name and animated flag must match the server's.
- **Costs.** The 100-name minute budget is per viewer and bot across servers and preview versions. Cached names stay
  scoped to their server. Preview compilation costs measured in review require a limit of 30 builds per minute per
  owner account across bots (cache hits cost none), with 429, `retryAfterMs`, `limitHit("page_preview_builds")` and
  "Too many previews at once. Try again in a few seconds." Names beyond the remaining name budget stay ids, and the
  fetch still succeeds. Live preview names still cost one page token each, charged without refusing a completed fetch.
  Discord emoji images, like avatars, have a day-long private proxy cache. The emoji route reads through the same
  shared path as the picker check, costs one token a request, and is off with
  `PAGES_ENABLED`.
- **Pruning drops a prop, not its part,** for Tab `count` and List/Table `reorder` (with its method name). Pruning a
  FieldList also drops its Form, since that Form cannot save without the list.

### Teaching camel-builder

The Pages guide keeps layout and display. A second guide, `pages-forms`, holds forms, field types, rows of fields,
switches, reordering, asking first and saying no; the Pages guide points to it. No characters were added to the
always-loaded prompts beyond the new guide's index line (the lean worker prompt is at 5,988 of 6,000). Refusals still
say what to write instead. A window's `confirm` that is a button's bare words ("Save", as kit 2 and 3 pages often wrote
it) still compiles: the renderer draws those words as the window's button, as `submit` would, not as the sentence under
the title. The guide teaches the sentence in `confirm` and the words in `submit`.

### Versions and rolling back

As in section 9: nothing is migrated, and rolling the web back is the old tab. An API rolled back to kit 3 after bots
saved kit 4 pages serves their stored trees as they are, and its checks don't know kit 4:
- Tab `count` and `reorder` aren't pruned as props (a method name reaches a viewer, not access), and a FieldList whose
  default a viewer can't read is pruned without its Form.
- A FieldList's cells, chips, colours, emojis and times aren't checked, and hidden fields aren't dropped: a picker
  inside a row reaches the method unchecked, so a kit 4 bot's method checks its rows itself.
- Live previews' args aren't checked like a call's, and their lookups aren't charged.
- Reorder's `ids` and one-kind-of-caller rules aren't enforced.
The older compiler refuses those page files at the next save. Rolling the API back is safe only before bots save kit 4
pages; after that, roll forward.

## Pages opened by others stay in their server

Status: built (2026-11-12). A page call carries `call.guild.id`, and its args are whatever the viewer's browser sent.
Before this, a handler written innocently (`getChannel(args.channel)`, `fetchMessages(row.channel)`, a live preview's
picked channel) read or acted in any server the bot's app is in when it was given that server's ids: a member of one
server could see another server's channels and messages, or have the bot post, ban or DM there. Kit 4's review found
it (Finding 1 of its round A2); P7b and P8 limit which pages strangers see, and per-server storage keeps rows apart,
but neither covers Discord.

**The rule.** A page call made with rights other than `owner` reaches Discord only in `call.guild.id`. `owner` is the
bot's owner or an editor in any server but one that added the bot through its public link (`pageRightsFor` in
`src/api/guild-access.ts`); everyone else is a manager or a member, the owner and editors included in a link-added
server. Anything outside throws a `HostError` the handler can catch: "A page call made with a server admin's or
member's rights (call.rights) reaches only its own server (call.guild.id), and that is outside it.", or for a channel
"…reaches only its own server's channels and threads (call.guild.id), and that channel isn't one of them." The words
are the same whether the id is another server's, one the bot can't see, or made up. The live host keeps the
rule (`#pageScoped` in `src/discord/host.ts`), so it holds for every handler, data and methods alike, whatever its code
does. The rights are read at each check: the call's authorization sets them after the host is made.

**How a call names its server.**
- A `guild` argument (or none: the call's own) must be the call's server. It is checked before the bot's servers are
  read, so the words are the same for a server the bot is in and one it isn't.
- A channel or thread id, before anything else is asked about it: the call's own (an Activity's channel), our
  database (bound and made channels, `channelGuild`), the call's server's listing of its channels and open threads, or
  a thread the gateway saw under one of them. An id in none of them (an archived thread, a channel made since the
  listing, another server's) is read once, as a page lookup, and refused unless Discord says it is in the call's
  server; a DM channel or an id Discord doesn't show the app is refused too. Messages, pins and reactions are named
  through their channel, so they
  follow it, and so do a category, a parent, a voice channel to move someone to, a channel to read permissions in, and
  an event's channel.
- An id that doesn't say its server (a role to edit or delete, an emoji, a sticker, a scheduled event) is looked for in
  the call's server only, not in the bot's others.
- Members and roles in a server are read and changed through that server, so the server argument decides.
- Voice (`ctx.voice`) goes through the same checks: `ctx.voice.list()` lists only the call's own server's call.
  Roblox ranks and ER:LC commands are refused for another server, but what they act on (the bot's Roblox group, its
  ER:LC server) is the bot's own, not a Discord server's, so a page that offers them offers them to everyone it lets
  in.

**DMs.** `dm` goes only to members of the call's server, the viewer included: the member read `dm` already made first
(the event's server) is the only one, and someone who isn't in it is told "A page call made with a server admin's or
member's rights (call.rights) DMs only members of its own server (call.guild.id)." In a server that added the bot
through its link, a page DMs only the person who opened it, as other events there do. `sharesServer` and
`ctx.roblox.linked` answer for that server alone. The moderation template's dashboard tells someone the answer to their appeal by DM:
once they are banned they aren't a member, so that DM fails, the done words say "Couldn't DM them. They'll see it when
they press Check my appeal.", and every appeal's reply says from the start that its answer is read there (template
version 22). Letting a page in one server DM the members of the bot's other servers would let a stranger's page
message the owner's community in the bot's name.

**Calls with no server**, such as `authorizeLink`, stay allowed: they neither read nor act in another server.

**Previews** never reach Discord (`RecordingDiscordHost`), whoever the owner looks at a preview as, so nothing changes
there.

**Cost.** The common case asks Discord nothing about an id: the event, our database or the listing answers. The
listing (`serverChannelIds` in `src/discord/channel-lookups.ts`: `GET /guilds/{g}/channels` and `/threads/active`) is
shared by every event on the node for that app and server, read at most once every 5 seconds whoever asks (a read under
way, or its failure, answers the others), and kept 30 seconds for ids it holds; the event whose read goes out pays one
of its 200 Discord actions. An id the listing lacks costs one read of it, shared with the call's own (`#rawChannel`), as
a page lookup does in §10: one of the event's actions, and room in the bot's action window only while it is under half
full (`PAGE_LOOKUP_SHARE`; past it, "slow down" and `limit_hit` `page_lookups`). A 403 or 404 is remembered for a minute
per bot and channel (`channel-lookups.ts`), so the same id asks once. That bounds what a page can make Discord answer
with a 403, which counts against the node's address (10,000 in 10 minutes, `src/discord/invalid-requests.ts`), below
what a bot's own commands can (whose lookups take room before they go out too, since 2026-11-12). Page viewers' refused
requests are counted apart from the bot's own, so they can't bring it to its ceiling of 1,000 in 10 minutes. Looking for a role, emoji or person in one server instead of several asks Discord less
than before. A listing or read that fails for another reason is "Couldn't check which server that channel is in. Try
again shortly.", never a pass.

**What it doesn't cover.** What a page method stores or starts runs later with the bot's normal reach: an id saved in
a row or a setting, an alarm, an agent turn (its tools' events aren't page events, and `stop` and `reset` act on the
bot's own agent keys). The guide still says to check `args`. Each server's own Settings are checked by the server as
before.

**Rolling back** needs no migration. A rolled-back API lets page handlers reach other servers again.

## 12. Kit 5

Status: built (2026-11-18). The fifth set: a second button on a form, windows opened from windows, live test answers,
times in a server's zone, a highlighted row, a Discord form preview, picture upload, and slash commands and Discord
forms a page sets. Section 9's rule for the tree holds unchanged: `v` is 1, every new thing is a new node type or a new
optional prop holding a value shape that exists, and a page that uses nothing new compiles to the same bytes as before.
`PAGE_KIT` is 5; the compiler writes `kit: 5` only when a page uses something below, and a kit 4 page still says
`kit: 4`. Fixtures are in `tests/fixtures/pages/kit5/`.

What led here: kit 4's probe (the same eight editing dashboards) scored 6.25 out of 10. Its critic ranked what was
missing: a second action on a form ("Save and post", "Send a test"), picture upload (Discord's copied links stop
working in about a day), a window opened from a window (a ticket panel, its categories, their questions), and commands
and forms the page defines (`/rules` made on the page; ticket questions as a Discord form). The founder asked for those
four (2026-11-12). The lead added six small parts and a renderer fault list.

### The new parts

| Part | Props | What it is, and what an old tab does |
| --- | --- | --- |
| `Submit` | `action`, `label` (fixed words, 1 to 40), `confirm?` (a sentence), `keep` (bare) | A Form's second button, directly in the Form, at most 2. Its method gets exactly what the Form's own action gets. After it works the form resets as after Save, unless `keep` (a test). The buttons sit at the form's end: Submits in grey in source order, the Form's own button last in blurple. One call at a time per Form; Enter and the unsaved bar's "Save changes" send the Form's own action. Old tab: nothing; the Form's own button works. |
| `Modal` | `of: V`, `live` (bare) | A `Modal` (the manifest's form shape) drawn as Discord draws a form: title, labelled fields, text in Discord markdown (mentions as pills with no names), Cancel and Submit that do nothing. Inside a Form with `live` it follows the typing, as `<Message live>`. Outside a Form its `of` reads a Window's row or a fetch another part already reads, so an old tab never fetches for it (`modal_source`, `modal_fetch`). Old tab: nothing. |

### The new props

| On | Prop | What it does, and what an old tab does |
| --- | --- | --- |
| List, Table inside a Window | `opens` | Opens another Window over this one. Written `opens`, stored as `opensOver` (an old tab honours `opens` in a Window and would replace the window, losing its edits; it ignores `opensOver`, so its rows don't open). The inner Window is still a Page child and counts in the 8. A Window opened from a Window can't open a third (`inner_window_opens`), which also rules out cycles. The inner Window's `row` is the inner list's row; the outer row is out of scope, so what it needs comes through the inner list's rows. Its window has a back arrow ("Back to Panel"); Escape, the cross, an outside press and a phone's back close only the top window, and the outer keeps its edits. |
| `Field` | `type="picture"` | A picture this server uploaded (see "Pictures"). The method gets `pic_…`. Refused on member methods (`picker_access`). Old tab: a text box; the server refuses what it sends. |
| `Field` | `zone` from data or the row | As kit 4's `zone`, from a fetch the Form already reads or a Window's row (`zone_fetch`). An unknown name falls back to the viewer's zone. |
| `Text`, `Stat`, Table column | `zone` | Shows a `date`, `datetime` or `relative` time in that zone; a column names the zone after its label. A column's zone is stored on the Table as `columnZones: {args: {<index>: V}}`, so column literals keep their old bytes. Old tab: the viewer's zone. |
| `Text`, `Tag` in a Form | `live` | Re-reads its own words with the form's values, as a live Message (a test answer: "This message matches Rule 2"). A Form's live parts read at most 2 fetches between them, with one live Message and one live Modal at most (`live_fetches`). Only a part's own words are live: a live Message's `time` and `when` are not. Old tab: nothing. |
| `Text` in a Form | | A Form may hold Text (fixed words or `config`). Old tab: not drawn. |
| `Text` and live parts in a Form | `showIf` | As a Field's: shows only while an earlier Field matches. Display only. |
| `Button`, `Switch` | `disabled={!row.x}` | Stored as `disabledUnless`. Old tab: not disabled; the method checks. |
| `List`, `Table` | `highlight="isMe"` | Names a field of the row; rows where it is true are tinted (the viewer's own row on a leaderboard). Old tab: no tint. |

### Rules the server keeps

- **A Form offers its fields to every action in it.** `methodFields` takes a Form's actions (its `action` and its
  Submits') and records every Field and FieldList cell under each, so a Submit's method gets the same picker, colour,
  emoji, picture, chip and row checks, hidden-field dropping and member refusals as the Form's own. The one-kind-of-
  caller rule passes a Submit in a Form that holds the list and still refuses a Button. A live fetch is checked with its
  Form's own action only, so a viewer who can't call a Submit still gets previews.
- **Name paths stay linear.** An opener inside a Window counts once, not once per opener of its Window: a List's `of`
  is always `bot.data(…)`, so the inner prefix doesn't depend on the outer row. The 64-field cap holds. preview_ui runs a
  third pass for windows opened from windows, with the first row of the inner list.
- **FieldList stays at 25 rows.** Kit 5 first allowed 50; an old tab keeps the first 25 and saves them, so the rest
  would be deleted without a word.

### Pictures

Approved by the founder ("Yes, as recommended", 2026-11-12), then simplified ("a little complicated": no PhotoDNA, no
block list, no daily cap, no node cache). The design and its reasons: the kit 5 notes, `upload-design.md`.

- **No public address.** A picture the bot posts goes to Discord as a file (`attachment://`), so Discord keeps its own
  copy and scans it as any attachment. On a dashboard it shows through a 10-minute presigned link on the bucket's own
  Amazon host, made for a viewer only where that viewer may read the fetch that names it: the owner, editors and that
  server's managers, and members on a member page that shows it (they see it in the server anyway). `pictureHost` is in
  the page view, and the renderer loads links from that host only. Our copies are private.
  Picture paths are cached with that view and deduplicated by data name, path and Image/Message use. Each page keeps
  at most 256 paths and spends at most 4,096 node visits finding them; repeated Window openers are walked once per
  binding and depth. Past either budget, pictures stay unsigned ("Image unavailable"). Use fewer distinct picture
  positions or split the page to show the rest. Hits log `page_picture_paths` or `page_picture_nodes` through `limitHit`.
- **Storage.** A private, unversioned bucket (`PAGES_PICTURE_BUCKET`, `camel-bots-pictures-<account>`, Terraform in
  `infra/terraform/s3.tf`, applied by the operator), so a removed picture is gone at once. Rows in `page_pictures`
  (bot, server, uploader, size, sha256, the moderation answer).
- **Redrawn, always.** The browser shrinks a picture to 2,048 px first. The server takes at most 10 MB and 2048 by
  2048 pixels, sniffs PNG, JPEG, WebP or GIF, and redraws it with sharp in the image's `parse` sandbox (its own user, no
  environment, seccomp; one at a time per node, a queue of 4, 10 s, restarted on a crash), from pixels only: a GIF's
  first frame, rotated by EXIF, every bit of metadata dropped, at most 2,048 px and 2 MB, always as JPEG. See-through
  parts are flattened onto Discord's dark embed colour first, so what is checked is exactly what is stored and shown.
  The decoder lowers its CPU priority to 19 when supported, so the node's event loop gets priority.
  An unconfirmed exit or socket error pauses new jobs for 30 seconds and logs why; a confirmed late exit can end its
  pause early, but a socket error always waits the full 30 seconds.
- **Checked.** camelRun's image moderation (qaml-ai/run#867) with a 5-second deadline. Refused when `sexual` is flagged
  or scores 0.2 or more (`PICTURE_SEXUAL_MAX`), well under OpenAI's own line: OpenAI's `sexual/minors` is a text-only
  category and isn't run on pictures, so it is never read as checked. This is content moderation, not matching against
  known abuse images. Any error, timeout, 404, 429 or unexpected answer refuses the upload ("Couldn't check this
  picture. Try again in a few minutes."). Until camelRun's endpoint is live, every upload is refused this way.
- **Who.** Managers of that server (including servers that added a public bot by link), the owner and editors who are
  in it, by the page rights (`pageRights`), so a server under the team's link block or a closed one can't; in a
  preview, the owner and editors into the test server. Never members.
- **Limits.** 50 pictures and 100 MB per bot per server (a list to reuse or remove them, "12 of 50"); 5 upload attempts
  a rolling minute and 30 a rolling hour per person, refused ones included, counted before the redraw. Refusals say
  "You've uploaded a lot of pictures. Try again in a minute." or "You've uploaded a lot of pictures. Try again in an hour."
  and log `pictures_person_minute` or `pictures_person_hour` through `limitHit`. At most 60 admitted redraws per
  minute per node (including failed decodes). Past that, 503: "Lots of uploads right now. Try again in a moment."
  (`pictures_node_rate` in `limitHit`). A bot's pictures in a server go 30 days after it leaves (a removed picture's
  row stays 90 days). Each limit logs `limitHit`; each signed-in caller's refusal is a log line with its reason and,
  for the check, the moderation id and score.
- **Posting.** A `pic_…` id where an image URL goes in `send`, `edit`, `reply` or `dm` is attached when it is this bot's
  and the message goes to the picture's own server (a DM: to a member of it, through it), read after the send's rate
  checks, at most 10 an event. Another server's, a removed or an unknown one is left out; the message still goes and the
  activity says why.
- **Off until ready.** With no bucket, the route answers 503 `pictures_off` and the field says "Picture upload isn't on
  yet." A Form holding it still saves its other fields.
- **Takedown.** `scripts/ops.ts pictures <bot|server|user>` lists rows; `scripts/ops.ts picture remove <id> [reason]`
  deletes the file. Uploads and removals are lines in the bot's change log.

### Commands and forms a page sets

A dashboard action (a `ui.methods` handler whose `call.rights` is owner or manager) can call
`ctx.discord.setServerCommands([{ name, description, form?, ephemeral? }])` and `ctx.discord.setServerForms({ name:
Modal })`, always for `call.guild.id`. They replace that server's set: at most 10 of each, no command options, names as
manifest commands' and never one of them. Elsewhere both throw with words. Miguel reviewed the design (2026-11-12) and
his five requirements are built in.

- **Stored** per bot and server in `bot_server_commands`, with a revision number from a sequence. Each change is a line
  in the bot's change log. The row goes when the bot leaves the server.
- **Registered** through a durable queue (`server_command_syncs`): on Camel's app as subcommands of the bot's own
  command in that server (`/mochi rules`, an edit, no new command slot), on an own app as that server's guild commands
  (`/rules`). Every guild-command write takes one Postgres advisory lock per app and server on a pinned connection,
  released in `finally`; the desired state is read after the lock; a job never overwrites a newer revision.
  `canonical()`'s comparison applies, so an unchanged set sends nothing.
- **Lifecycle operations never wait on it.** Release, rollback, move, token change, bind, unbind, delete, join and the
  own-app audit only queue a sync, and only for servers with page commands. A failure is kept on the row and retried;
  an app that isn't in the server any more counts as done. One server's page commands can't fail a publish.
- **The manifest always wins.** A page command with a manifest command's or group's name, or one past Discord's room
  (25 at the top, 100 in all, 8,000 characters, on the merged list per server), is left out in that server, last ones
  first, and the row says why. A sync Discord refuses is tried once more without that bot's page commands.
- **Limits.** 20 changes an hour per bot and server (an unchanged set costs nothing); on own apps 50 new names a day
  per server; on Camel's app at most 5 creations of `/<bot>` a day per server. Invisible characters are stripped before
  the checks, and control characters are refused.
- **Routing.** Forms are read stored-first (`stored[guild][name] ?? manifest.modals[name]`) through a 10-second
  per-node cache of commands and forms only; rights are never cached. A stored form's custom id carries the revision,
  so a form replaced while it was open is refused ("This form changed while it was open. Open it again."). A form a
  command opens can't be removed until the command changes.
- **Camel's app's rules (#819) apply unchanged.** A page command or form used by someone counts as using the bot
  (`bot_choosers`, written at dispatch); a stale-form refusal doesn't. A handler run from a page command gets the same
  DM, invite and kick refusals as any.

### Renderer fixes

No tree change, every kit's pages: a window's footer holds its single Form's buttons (right, primary last; other
Buttons on the left); the actions column stays pinned at 390 while it takes a third of the table or less; short tables
on phones wrap; FieldList cells are sized by their Fields' `max`, so short fields share a line; a closed filter shows
its choice; facts in a window line up as a label column and a value column.

### Teaching camel-builder

No new guide topic and no characters in the always-loaded prompts: the lean worker prompt was at 5,991 of 6,000. The
Pages guide gained Submit, Modal, windows over windows, `highlight`, `zone` and `disabled={!row.x}`; `pages-forms`
gained Submit, picture fields, live Text and Tag, and a line pointing to the `channels` topic, whose new section
"Commands and forms a page sets" holds the SDK calls and a ticket example. The `channels` index line names page
commands (13 characters).

### Versions and rolling back

As in section 9, nothing is migrated and rolling the web back is the old tab. An API rolled back to kit 4 after bots
saved kit 5 pages serves their trees, but:
- a Submit's method and a live Text or Tag fetch get no field checks, so a kit 5 bot's methods must check their own
  fields;
- page commands stay registered on Discord until the next sync of that server, which drops them from `/mochi`; an own
  app's guild page commands stay registered and are refused as foreign;
- a bot's `send` naming a `pic_…` id fails, since the old API only knows image URLs.

Rolling back is safe before bots save kit 5 pages or picture ids (none can be saved while camelRun's image check isn't
live); after that, roll forward.
