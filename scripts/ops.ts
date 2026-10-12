#!/usr/bin/env -S node --experimental-strip-types --disable-warning=ExperimentalWarning
// The operator's view of production (docs/operations/observability.md): reads bots.camelai.com's /ops/ API with the
// operator token and prints compact tables. Read-only, but for `reply`. The token is read from
// ~/.config/camel-bots/ops-token (mode 0600; `login` writes it from Secrets Manager) and never printed.
//
//   scripts/ops.ts login                       fetch the token from Secrets Manager (camel-bots/OPS_TOKEN; AWS credentials)
//   scripts/ops.ts users                       every user: signup, ref, last seen, builder turns, bots, events, failures, apps
//   scripts/ops.ts bot <id|name>               one bot: manifest, bindings, app and gateway, recent events and versions
//   scripts/ops.ts errors [--since 1h]         failures by bot and kind, builder tool errors and failed turns, 5xx, gateway
//   scripts/ops.ts apps                        own Discord apps: status, gateway state, last gateway event
//   scripts/ops.ts signups [--since 24h]       the funnel: ideas by ref, signups, builder, publish, install
//   scripts/ops.ts builder <user> [--content --reason "<why>"]   recent camel-builder turns (messages only with --content, which is recorded)
//   scripts/ops.ts inbox                       event inbox backlog, retries, oldest pending
//   scripts/ops.ts health                      nodes, releases, gateway, drains, deploys
//   scripts/ops.ts findings                    the watcher's open and recent findings
//   scripts/ops.ts models                      model profiles in camelRun (chains, health), the seed, and which models served bots' AI
//   scripts/ops.ts models apply [--yes]        put the checked-in chains (src/ops/model-profiles.json) in camelRun: shows the change; writes only with --yes
//   scripts/ops.ts notices                     owners who'd be told now that their bot is offline, by which channel (sends nothing)
//   scripts/ops.ts reports [--since 7d]        issue reports from camel-builder (report_issue): id, user, summary, and our replies
//   scripts/ops.ts reply <report id|user> "<text>" [--as <name>]   reply to the user, in their camel-builder chat: shown
//                                              there as the camel team's, and given to camel-builder with their next message
//                                              (no turn now, no AI). --as: who's writing (default: git user.name)
// Add --json for the API's JSON. OPS_URL changes the server (default https://bots.camelai.com).
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";

const TOKEN_FILE = join(homedir(), ".config", "camel-bots", "ops-token");
const SECRET_ID = "camel-bots/OPS_TOKEN";
const REGION = "us-west-2";
const base = process.env.OPS_URL ?? "https://bots.camelai.com";

const args = process.argv.slice(2);
const flag = (name: string) => { const at = args.indexOf(`--${name}`); if (at < 0) return undefined; const value = args[at + 1]; args.splice(at, value && !value.startsWith("--") ? 2 : 1); return value && !value.startsWith("--") ? value : ""; };
const asJson = flag("json") !== undefined;
const since = flag("since");
const content = flag("content") !== undefined;
const reason = flag("reason");
const as = flag("as");
const yes = flag("yes") !== undefined;
const [command, ...rest] = args;

function die(message: string): never { console.error(message); process.exit(1); }

function login() {
  let token: string;
  try {
    token = execFileSync("aws", ["secretsmanager", "get-secret-value", "--region", REGION, "--secret-id", SECRET_ID, "--query", "SecretString", "--output", "text"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    die(`Couldn't read ${SECRET_ID} from Secrets Manager: ${String((error as { stderr?: string }).stderr ?? (error as Error).message).trim().split("\n")[0]}`);
  }
  if (token.length < 32) die(`${SECRET_ID} has no usable value yet`);
  mkdirSync(dirname(TOKEN_FILE), { recursive: true, mode: 0o700 });
  writeFileSync(TOKEN_FILE, `${token}\n`, { mode: 0o600 });
  chmodSync(TOKEN_FILE, 0o600);
  console.log(`Saved the operator token to ${TOKEN_FILE} (0600).`);
}

function token(): string {
  let mode: number;
  try { mode = statSync(TOKEN_FILE).mode & 0o777; } catch { die(`No ${TOKEN_FILE}: run scripts/ops.ts login`); }
  if (mode & 0o077) die(`${TOKEN_FILE} is readable by others (mode ${mode.toString(8)}): chmod 600 it`);
  return readFileSync(TOKEN_FILE, "utf8").trim();
}

async function get(path: string, init: { method: string; body: unknown } | null = null): Promise<any> {
  const response = await fetch(new URL(`/ops/${path}`, base), {
    headers: { authorization: `Bearer ${token()}`, ...(init ? { "content-type": "application/json" } : {}) }, signal: AbortSignal.timeout(60_000),
    ...(init ? { method: init.method, body: JSON.stringify(init.body) } : {}),
  });
  const body = await response.json().catch(() => null) as any;
  // A node without OPS_TOKEN (say, one still on an older revision mid-deploy) answers the web app's page instead.
  if (response.ok && body === null) die(`${base} answered a page, not the ops API: that node has no OPS_TOKEN (mid-deploy? try again in a minute)`);
  if (!response.ok) die(`${response.status}: ${body?.error ?? response.statusText}${body?.matches ? ` (${JSON.stringify(body.matches)})` : ""}`);
  return body;
}

// Tables.
const ago = (value: string | null | undefined) => {
  if (!value) return "-";
  const seconds = Math.round((Date.now() - Date.parse(value)) / 1000);
  if (seconds < 0) return "soon";
  if (seconds < 90) return `${seconds}s ago`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 172800) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
};
const cell = (value: unknown, width = 48) => {
  const text = value === null || value === undefined || value === "" ? "-" : String(value).replace(/\s+/g, " ");
  return text.length > width ? `${text.slice(0, width - 1)}…` : text;
};
function table(title: string, rows: Array<Record<string, unknown>>, width?: number) {
  if (title) console.log(`\n${title}`);
  if (!rows.length) { console.log("  (none)"); return; }
  const columns = Object.keys(rows[0]);
  const cells = rows.map(row => columns.map(column => cell(row[column], width)));
  const widths = columns.map((column, index) => Math.max(column.length, ...cells.map(row => row[index].length)));
  const line = (values: string[]) => `  ${values.map((value, index) => value.padEnd(widths[index])).join("  ")}`.trimEnd();
  console.log(line(columns));
  for (const row of cells) console.log(line(row));
}
const kv = (pairs: Record<string, unknown>) => { for (const [key, value] of Object.entries(pairs)) console.log(`${key.padEnd(14)} ${value === null || value === undefined ? "-" : value}`); };

const commands: Record<string, () => Promise<void> | void> = {
  login,
  async users() {
    const { users } = await get("users");
    if (asJson) return void console.log(JSON.stringify(users, null, 2));
    table(`${users.length} users (latest seen first)`, users.map((user: any) => ({
      user: user.name, id: user.id, signup: ago(user.signedUpAt), ref: user.ref, seen: ago(user.lastSeenAt), turns: user.builderTurns,
      "live/draft": `${user.live}/${user.drafts}`, "events 24h": user.events24h, failed: user.failed24h,
      apps: user.apps.map((app: any) => `${app.name}:${app.status}${app.gateway && app.gateway !== "connected" ? `/${app.gateway}` : ""}`).join(", "),
    })), 40);
  },
  async bot() {
    if (!rest[0]) die("usage: scripts/ops.ts bot <id|name>");
    const { bot } = await get(`bots/${encodeURIComponent(rest[0])}`);
    if (asJson) return void console.log(JSON.stringify(bot, null, 2));
    kv({
      bot: `@${bot.name} (${bot.id})`, owner: bot.owner ? `${bot.owner.name} (${bot.owner.id})` : null, paused: bot.paused,
      released: bot.released ? `v${bot.released}, ${ago(bot.releasedAt)}` : "never", "served by": bot.servedBy, "last event": ago(bot.lastEventAt),
      "24h": `${bot.last24h.events} events, ${bot.last24h.failed} failed`,
      commands: bot.manifest?.commands.join(", "), schedules: bot.manifest?.schedules.join(", "), agents: bot.manifest?.agents.join(", "), tools: bot.manifest?.tools.join(", "),
      app: bot.app ? `${bot.app.name} (${bot.app.id}): ${bot.app.status}${bot.app.statusDetail ? ` (${bot.app.statusDetail})` : ""}; gateway ${bot.app.gateway ?? "-"}${bot.app.gatewayDetail ? ` (${bot.app.gatewayDetail})` : ""} since ${ago(bot.app.gatewaySince)}` : "camel app",
    });
    table("bindings", bot.bindings.map((binding: any) => ({ server: binding.guildName, channels: binding.channels.join(", ") })), 80);
    if (bot.app?.recentGateway.length) table("app gateway (latest first)", bot.app.recentGateway.map((event: any) => ({ at: ago(event.at), state: event.state, detail: event.detail })), 80);
    table("events (latest first)", bot.events.map((event: any) => ({ at: ago(event.at), v: event.version, kind: event.kind, name: event.name, ok: event.ok ? "ok" : "FAIL", ms: event.wallMs, reason: event.reason, error: event.error })), 90);
    table("versions", bot.versions.map((version: any) => ({ version: version.version, made: ago(version.createdAt), "from draft": version.fromDraft })));
  },
  async errors() {
    const body = await get(`errors?since=${encodeURIComponent(since || "1h")}`);
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    console.log(`Errors in the last ${since || "1h"}`);
    table("handler failures", body.handlers.map((row: any) => ({ n: row.count, bot: row.name ?? row.bot, kind: row.kind, reason: row.reason, error: row.errorKind, last: ago(row.lastAt) })), 70);
    table("camel-builder tool errors", body.builderTools.map((row: any) => ({ n: row.count, users: row.users, tool: row.tool, error: row.errorKind, last: ago(row.lastAt) })), 70);
    table("camel-builder failed turns", body.builderTurns.map((row: any) => ({ at: ago(row.at), user: row.owner, error: row.refused ? "blocked by provider" : row.error })), 80);
    table("API 5xx", body.http5xx.map((row: any) => ({ n: row.count, status: row.status, method: row.method, route: row.route, last: ago(row.lastAt) })), 70);
    table("shared gateway", body.gateway.map((row: any) => ({ n: row.count, kind: row.kind, node: row.node, shard: row.shard, code: row.code, last: ago(row.lastAt) })));
    table("own apps' gateways", body.appGateways.map((row: any) => ({ n: row.count, app: row.name ?? row.app, state: row.state, detail: row.detail, last: ago(row.lastAt) })), 60);
    table("inbox: given up", body.inboxDropped.map((row: any) => ({ n: row.count, reason: row.reason, last: ago(row.lastAt) })));
  },
  async apps() {
    const { apps } = await get("apps");
    if (asJson) return void console.log(JSON.stringify(apps, null, 2));
    table(`${apps.length} own apps`, apps.map((app: any) => ({
      app: app.name, id: app.id, owner: app.owner.name, bot: app.bot ? `@${app.bot.name}` : null, status: app.status, gateway: app.gateway,
      since: ago(app.gatewaySince), detail: app.statusDetail ?? app.gatewayDetail, "last event": app.lastEvent ? `${app.lastEvent.state} ${ago(app.lastEvent.at)}` : null,
    })), 50);
  },
  async signups() {
    const body = await get(`signups?since=${encodeURIComponent(since || "24h")}`);
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    const { funnel } = body;
    console.log(`Last ${since || "24h"}: ${funnel.signups} signed up -> ${funnel.builder} used the builder -> ${funnel.published} published -> ${funnel.installed} installed`);
    table("ideas from links, by ref", body.ideas.map((row: any) => ({ ref: row.ref, ideas: row.ideas, "bots made": row.made })));
    table("new users", body.users.map((user: any) => ({
      user: user.name, id: user.id, signup: ago(user.signedUpAt), ref: user.ref, builder: user.firstBuilderAt ? ago(user.firstBuilderAt) : user.builder ? "yes" : "-",
      published: ago(user.firstPublishAt), installed: user.firstInstallAt ? ago(user.firstInstallAt) : user.installed ? "yes" : "-",
    })));
  },
  async builder() {
    if (!rest[0]) die("usage: scripts/ops.ts builder <user id|name> [--content --reason \"<why>\"]");
    const query = new URLSearchParams(content ? { content: "1", ...(reason ? { reason } : {}) } : {});
    const body = await get(`builder/${encodeURIComponent(rest[0])}${query.size ? `?${query}` : ""}`);
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    kv({ user: `${body.user.name} (${body.user.id})`, agent: body.agent, "open bot": body.openBot, sends: `${body.sends.last24h} in 24h, ${body.sends.total} in all, last ${ago(body.sends.lastAt)}`, "budget hits": body.budgetHits.length ? body.budgetHits.map(ago).join(", ") : "none this week" });
    if (body.turnsError) console.log(`turns: couldn't read them: ${body.turnsError}`);
    if (!body.turns) return;
    table("turns (latest first)", body.turns.map((turn: any) => ({
      at: ago(turn.at), s: turn.seconds, usd: turn.costUsd, stop: turn.stop, tools: turn.tools.map((tool: any) => tool.error ? `${tool.name}!` : tool.name).join(" "), error: turn.error,
    })), 80);
    const failed = body.turns.flatMap((turn: any) => turn.tools.filter((tool: any) => tool.error).map((tool: any) => ({ at: ago(turn.at), tool: tool.name, error: tool.error })));
    if (failed.length) table("tool errors", failed, 100);
    if (content) {
      for (const turn of body.turns) console.log(`\n--- ${turn.at}\n> ${turn.prompt ?? ""}\n${turn.reply ?? ""}`);
    }
  },
  async inbox() {
    const body = await get("inbox");
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    kv({ pending: body.pending, "over 2 min": body.stale, retrying: body.retrying, "max attempts": body.maxAttempts, oldest: ago(body.oldestAt), "done 1h": body.done1h, "dropped 24h": body.dropped24h });
    table("oldest pending", body.oldest.map((row: any) => ({ key: row.key, attempts: row.attempts, node: row.node, events: row.events, due: ago(row.dueAt), created: ago(row.createdAt) })), 70);
  },
  async health() {
    const body = await get("health");
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    table("nodes", body.nodes.map((node: any) => ({ node: node.node, live: node.live, bots: node.bots, sha: node.started?.sha, gateway: node.started?.gateway, started: ago(node.started?.at), heartbeat: node.heartbeatUntil ? "ok" : "-" })), 60);
    table("deploys (by first node started)", body.deploys.map((deploy: any) => ({ sha: deploy.sha, at: ago(deploy.firstAt), nodes: deploy.nodes })));
    table("shared gateway, 24h", body.gateway24h.map((row: any) => ({ kind: row.kind, n: row.count, last: ago(row.lastAt) })));
    table("saved gateway sessions", body.savedSessions.map((row: any) => ({ key: row.key, shard: `${row.shard}/${row.total}`, saved: ago(row.savedAt) })));
    table("drains", body.drains.map((row: any) => ({ node: row.node, seconds: row.ms !== undefined ? Math.round(row.ms / 100) / 10 : null, at: ago(row.at) })));
    const spend = body.camelRunSpend;
    console.log(`\ncamelRun spend ${spend ? `${spend.month}: $${spend.spentUsd.toFixed(2)} of $${spend.capUsd} (${Math.round((100 * spend.spentUsd) / spend.capUsd)}%), read ${ago(spend.at)}` : "not read yet"}`);
    console.log(`camel app servers: ${body.guilds ? `${body.guilds.count}, read ${ago(body.guilds.at)}` : "not read yet"}`);
    console.log(`open findings: ${body.openFindings}`);
  },
  async findings() {
    const { findings } = await get("findings");
    if (asJson) return void console.log(JSON.stringify(findings, null, 2));
    table(`${findings.filter((finding: any) => !finding.resolvedAt).length} open, ${findings.filter((finding: any) => finding.resolvedAt).length} resolved in 7 days`, findings.map((finding: any) => ({
      state: finding.resolvedAt ? "resolved" : "OPEN", severity: finding.severity, check: finding.check, summary: finding.summary,
      opened: ago(finding.openedAt), seen: ago(finding.lastSeenAt), resolved: ago(finding.resolvedAt), emailed: finding.emailed,
    })), 90);
  },
  async models() {
    const body = await get("models");
    if (rest[0] === "apply") {
      if (body.supported === false) die("camelRun has no model profiles yet (GET /v1/model-profiles is a 404): nothing to apply.");
      const current = new Map<string, string[]>(body.profiles.map((profile: any) => [profile.name, profile.models]));
      const changes = Object.entries(body.seed as Record<string, { models: string[] }>).map(([name, seed]) => ({
        profile: name, now: current.get(name)?.join(" > ") ?? "(none)", seed: seed.models.join(" > "),
        change: JSON.stringify(current.get(name) ?? null) === JSON.stringify(seed.models) ? "same" : current.has(name) ? "UPDATE" : "CREATE",
      }));
      if (asJson && !yes) return void console.log(JSON.stringify(changes, null, 2));
      table(`Applying the seed to camelRun at ${base} (the server's src/ops/model-profiles.json)`, changes, 120);
      if (!changes.some(change => change.change !== "same")) return void console.log("\nNothing to change.");
      if (!yes) return void console.log("\nDry run: nothing was written. Run again with --yes to put these chains in camelRun.");
      const { applied } = await get("models/apply", { method: "POST", body: {} });
      table("applied", applied.map((entry: any) => ({ profile: entry.name, ok: entry.ok ? "ok" : "FAIL", models: entry.models.join(" > "), error: entry.error })), 120);
      return;
    }
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    console.log(body.supported === null ? `camelRun couldn't be asked: ${body.error}` : body.supported ? "camelRun model profiles:" : "camelRun has no model profiles yet (GET /v1/model-profiles is a 404): bots' AI uses camelRun's default model.");
    for (const profile of body.profiles) {
      const seed = body.seed[profile.name]?.models;
      const health = new Map<string, any>((profile.health ?? []).map((entry: any) => [entry.model, entry]));
      table(`${profile.name}${profile.description ? `: ${profile.description}` : ""} (updated ${ago(profile.updatedAt ? new Date(profile.updatedAt).toISOString() : null)})`, profile.models.map((model: string, index: number) => {
        const entry = health.get(model);
        return {
          "#": index + 1, model, health: entry ? entry.state === "cooling" ? `cooling until ${entry.until ? `${new Date(entry.until).toISOString().slice(11, 16)} UTC` : "?"}` : "ok" : "-",
          failures: entry?.failures ?? "-", "last failed": ago(entry?.lastFailedAt ? new Date(entry.lastFailedAt).toISOString() : null), reason: entry?.reason,
        };
      }), 70);
      if (seed && JSON.stringify(seed) !== JSON.stringify(profile.models)) console.log(`  differs from the seed: ${seed.join(" > ")} (models apply)`);
    }
    const missing = Object.keys(body.seed).filter(name => !body.profiles.some((profile: any) => profile.name === name));
    if (body.supported && missing.length) console.log(`\nNot in camelRun yet: ${missing.join(", ")} (their calls use camelRun's default): scripts/ops.ts models apply`);
    table("served bots' AI, last 24 h (kind: ai = ctx.ai, agent = agents' turns)", body.served.map((row: any) => ({
      kind: row.kind, profile: row.profile, model: row.model, primary: row.model === row.primary ? "yes" : "no", "1h": row.calls1h, "24h": row.calls24h, "fell back": row.fallback24h, last: ago(row.lastAt),
    })), 70);
  },
  async notices() {
    const { sending, notices } = await get("notices");
    if (asJson) return void console.log(JSON.stringify({ sending, notices }, null, 2));
    console.log(`Owner notices: sending is ${sending ? "ON" : "off (OWNER_NOTICES is not \"send\")"}. Nothing is sent by this command.`);
    table(`${notices.length} own apps down now`, notices.map((notice: any) => ({
      user: `${notice.user.name ?? "?"} (${notice.user.id})${notice.user.optedOut ? " opted out" : ""}`, bot: `@${notice.bot.name}`, app: `${notice.app.name} (${notice.app.id})`,
      why: notice.reason, since: ago(notice.since), due: notice.due ? "yes" : "not yet",
      dm: notice.dm.state === "would_send" ? `would send; ${notice.dm.reach.likely ? "likely reachable" : "likely NOT reachable"}: ${notice.dm.reach.why}` : `${notice.dm.state}${notice.dm.result ? `: ${notice.dm.result}` : ""}`,
      email: notice.email.state === "no_email" ? "no email" : `${notice.email.state} ${notice.email.address}${notice.email.result ? `: ${notice.email.result}` : ""}`,
    })), 90);
    const shown = new Set<string>();
    for (const notice of notices) {
      if (shown.has(notice.reason)) continue;
      shown.add(notice.reason);
      console.log(`\n--- message (${notice.reason}, for @${notice.bot.name}) ---\nSubject (email): ${notice.message.subject}\n\n${notice.message.text}`);
    }
  },
  async reports() {
    const { reports } = await get(`reports?since=${encodeURIComponent(since || "7d")}`);
    if (asJson) return void console.log(JSON.stringify(reports, null, 2));
    const replyState = (reply: any) => reply.deliveredAt ? `delivered ${ago(reply.deliveredAt)}` : reply.seenAt ? `seen ${ago(reply.seenAt)}, pending` : "pending";
    table(`${reports.length} reports in the last ${since || "7d"} (newest first); reply with: scripts/ops.ts reply <id> "<text>"`, reports.map((report: any) => ({
      id: report.id, at: ago(report.at), kind: report.kind, user: report.user ? `${report.user.name} (${report.user.id})` : "(gone)", summary: report.summary,
      reply: report.replies.length ? report.replies.map(replyState).join("; ") : "-",
    })), 80);
  },
  async reply() {
    const [to, ...words] = rest;
    const text = words.join(" ").trim();
    if (!to || !text) die("usage: scripts/ops.ts reply <report id|user id|user name> \"<text>\" [--as <name>]");
    let author = as;
    if (!author) { try { author = execFileSync("git", ["config", "user.name"], { encoding: "utf8" }).trim(); } catch { author = ""; } }
    author ||= userInfo().username;
    const { message } = await get("reply", { method: "POST", body: { to, text, author } });
    if (asJson) return void console.log(JSON.stringify(message, null, 2));
    console.log(`Saved ${message.id} for ${message.user.name} (${message.user.id})${message.report ? `, about report ${message.report.id}: ${message.report.summary}` : ""}.`);
    console.log("Nothing was sent and no AI ran. They see it as the camel team's the next time they open camel-builder (web: when the chat loads; DM: before camel-builder's next reply), and camel-builder gets it with their next message. Track it with: scripts/ops.ts reports");
  },
};

const run = commands[command ?? ""];
if (!run) die(`usage: scripts/ops.ts <${Object.keys(commands).join("|")}> [--json]\nSee docs/operations/observability.md.`);
await run();
