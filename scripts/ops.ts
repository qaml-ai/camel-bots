#!/usr/bin/env -S node --experimental-strip-types --disable-warning=ExperimentalWarning
// The operator's view of production (docs/operations/observability.md): reads bots.camelai.com's /ops/ API with the
// operator token and prints compact tables. Writes: reply, budget, referral void, reward block/unblock and code new/disable,
// ban, unban, repair migrations, dms pause, dms resume, picture remove and image remove.
// The token is read from ~/.config/camel-bots/ops-token (mode 0600; `login` writes it from CAMEL_BOTS_OPS_TOKEN or the local secrets file) and never printed.
//
//   scripts/ops.ts login                       save the operator token from CAMEL_BOTS_OPS_TOKEN or ~/.config/camel-bots/secrets.env
//   scripts/ops.ts oauth-login                 your own ops sign-in (Discord, team only) for write commands: the operator
//                                              token only reads. Kept in ~/.config/camel-bots/ops-oauth.json (0600), refreshed
//   scripts/ops.ts gateway reconnect <shard> [--resume] <reason...>   reconnect a shared gateway shard (fresh unless --resume; a write)
//   scripts/ops.ts users                       every user: signup, ref, last seen, builder turns, bots, events, failures, apps
//   scripts/ops.ts bot <id|name>               one bot: manifest, bindings, app and gateway, recent events, versions and changes
//   scripts/ops.ts public [<bot>]             public links, servers and reports; public off <bot> [--remove] [reason...] writes
//   scripts/ops.ts changes <id|name> [--by <user>] [--limit 50] [--before <id>]   who changed what on a bot, newest first;
//                                              --by alone: what that person changed across bots (kept 90 days)
//   scripts/ops.ts code <id|name> [--version N|--saved] [path]   a bot's code, for debugging and safety: its live version's
//                                              files with sizes, or one file; every read is recorded with who (--as, else git user.name)
//   scripts/ops.ts errors [--since 1h]         failures by bot and kind, builder tool errors and failed turns, 5xx, gateway
//   scripts/ops.ts apps                        own Discord apps: status, gateway state, last gateway event
//   scripts/ops.ts signups [--since 24h]       the funnel: ideas by ref, signups, builder, publish, install
//   scripts/ops.ts prompts [--days 30] [--samples 10 --reason "<why>"]   the category graph of the ideas `/new?prompt=`
//                                              links carried: each node's prompts by day, how many the model was unsure fit, and
//                                              the ideas not read yet. --samples: their words (a reason is required; recorded)
//   scripts/ops.ts builder <user> [--content --reason "<why>"] [--turns 15] [--messages 60]   recent camel-builder turns (messages only
//                                              with --content, which is recorded); --turns shows more (latest first), --messages reads
//                                              more history (10-300 entries) for them to come from
//   scripts/ops.ts budget <user> [<usd>|default] [--as <name>]   their free AI and today's bot spend, balance and ledger.
//                                              On monthly free AI, camel-builder and their bots share it each month.
//                                              Otherwise their bots share it each day. Set their own ($50 at most)
//                                              from their next AI call, or use default to restore everyone's.
//   scripts/ops.ts rewards [--days 30] [--user <id|name>]     earned credits, budget and waiting rewards
//   scripts/ops.ts reward block <user> [reason...]            stop earning and paying (a write)
//   scripts/ops.ts reward unblock <user>                      resume earning and paying (a write)
//   scripts/ops.ts referrals [--days 30] [--user <id|name>]   referral grants, budget and review flags
//   scripts/ops.ts announcements [--team]                announcement results and dashboards made within seven days
//   scripts/ops.ts creators                                creator applications, growth and AI cost
//   scripts/ops.ts creator approve|decline|extend|remove|approve-video|reject-video  operator decisions (--note TEXT on application and video decisions) (writes)
//   scripts/ops.ts reward code new <CODE> [--credits 25] [--uses 1000] [--days 14] [--note ...]
//   scripts/ops.ts reward code list                         uses, expiry and disabled codes
//   scripts/ops.ts reward code disable <CODE>                stop redemptions (a write)
//   scripts/ops.ts referral void <friend> [reason...]   remove referral credits, at most the available balance
//   scripts/ops.ts ban user <id> [reason...]            ban an account and every bot it owns (a write; docs/operations/bans.md).
//                                              A Discord id with no account yet is banned too. Again: retries failed steps
//   scripts/ops.ts ban bot <id|name> [reason...]        ban one bot: paused, public link off, out of every server (a write)
//   scripts/ops.ts unban user <id> [reason...]          lift an account's ban, and its bots' banned with it (a write)
//   scripts/ops.ts unban bot <id|name> [reason...]      lift a bot's ban; it stays paused until its owner resumes it (a write)
//   scripts/ops.ts pictures <bot|server|user>       picture rows only (no links or bytes)
//   scripts/ops.ts picture remove <id> [reason...] [--as <name>]   remove a picture (a write)
//   scripts/ops.ts images <bot>                     a bot's saved card pictures (rows only)
//   scripts/ops.ts image remove <bot> <name> [reason...] [--as <name>]   remove a saved card picture (a write)
//   scripts/ops.ts bans [--limit 50]                    what is banned now, and the latest bans and unbans
//   scripts/ops.ts repair migrations <bot> [reason...]  put back the database steps a bot's live version dropped, which its
//                                              servers already ran, as a new version through the normal checks (a write)
//   scripts/ops.ts repair migrations <bot> --dry-run    what it would put back, with the checks run on the edited code
//   scripts/ops.ts repair migrations --dry-run          bots failing on their steps in 24 hours: what it would fix, and can't (reads only)
//   scripts/ops.ts repair alarms --dry-run [--since <ISO>] [--bot <id>]   the alarms dropped since 2026-11-24 it would put back
//   scripts/ops.ts repair alarms [--since <ISO>] [--bot <id>] [reason...]  put them back, once each (a write)
//   scripts/ops.ts repair migrations <bot> --steps <file.json> [--dry-run] [reason...]   for a step a version edited after
//                                              it ran: set the exact lists in the file ({"migrations": [...], "sharedMigrations":
//                                              [...]}, either or both) in place of the live version's, the same way (a write)
//   scripts/ops.ts inbox                       event inbox backlog, retries, oldest pending
//   scripts/ops.ts health                      nodes, releases, gateway, drains, deploys
//   scripts/ops.ts voice [--since 24h]         bots in voice calls: calls, failures, minutes, answers said aloud, latency p50/p95
//   scripts/ops.ts dms pause <app> <reason...> [--as <name>]   pause every DM from this app until resumed
//   scripts/ops.ts dms resume <app> [note...] [--as <name>]    clear its DM stop
//   scripts/ops.ts dms [--days 30]             active stops and DMs with camelBot by UTC day: to camel-builder or to bots (and how), what
//                                              became of those sent to bots, and what bots sent there
//   scripts/ops.ts test-servers [--days 30] [--team]  test channels that copy a real server, by UTC day: test runs on
//                                              a copy or the made-up server, what they caught, camel-builder's question
//                                              and the web picker (outside the team unless --team)
//   scripts/ops.ts findings [--waiting]        the watcher's open and recent findings
//   scripts/ops.ts notices                     owners who'd be told now that their bot is offline, or that Discord refuses its
//                                              sends for Missing Permissions, by which channel (sends nothing)
//   scripts/ops.ts template-updates [--bot <id>]   what automatic template fixes would do if turned on (reads only)
//   scripts/ops.ts templates                      who holds template copies, and whether those bots do better (reads only)
//   scripts/ops.ts heal --dry [--since 3d]     self-healing candidates: failed events by bot and error kind, whether code could
//                                              fix them, payloads captured, owner idle, and why each would not be attempted
//   scripts/ops.ts heal --attempts [--since 7d]   self-healing attempts (HEAL_MODE=shadow): how each ended, cost, fix size
//   scripts/ops.ts heal --show <id>            one attempt: its prompt, the worker's answer, check, replay and the diff
//   scripts/ops.ts triage [--since 24h]        the alert-triage agent: its problems and their issues, draft replies, and what it wrote or would have
//   scripts/ops.ts reports [--since 7d]        issue reports from camel-builder (report_issue): id, user, summary, and our replies
//   scripts/ops.ts reply <report id|user> "<text>" [--as <name>]   reply to the user, in their camel-builder chat: shown
//                                              there as the camel team's, and given to camel-builder with their next message
//                                              (no turn now, no AI). --as: who's writing (default: git user.name)
//   scripts/ops.ts reply <report id> --draft [--as <name>]   the same, with camel-triage's draft for that report as it
//                                              is (scripts/ops.ts triage shows it first); once
// Add --json for the API's JSON. OPS_URL changes the server (default https://bots.camelai.com).
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { healAttemptReport, healAttemptsReport, healReport } from "../src/ops/heal-report.ts";
import { compactCreatorsReport } from "../src/ops/creators-report.ts";
import { templateUpdatesReport } from "../src/ops/template-updates-report.ts";
import { DECLINE_REASONS, VIDEO_REASONS } from "../src/shared/creators.ts";
import { creditsOfCostUsd } from "../src/shared/paywall.ts";
import { TIER_LIMITS, type PaidTier } from "../src/shared/tiers.ts";

const TOKEN_FILE = join(homedir(), ".config", "camel-bots", "ops-token");
const OAUTH_FILE = join(homedir(), ".config", "camel-bots", "ops-oauth.json");
const DEFAULT_SECRETS_FILE = join(homedir(), ".config", "camel-bots", "secrets.env");
const base = process.env.OPS_URL ?? "https://bots.camelai.com";

const args = process.argv.slice(2);
const flag = (name: string) => { const at = args.indexOf(`--${name}`); if (at < 0) return undefined; const value = args[at + 1]; args.splice(at, value && !value.startsWith("--") ? 2 : 1); return value && !value.startsWith("--") ? value : ""; };
const asJson = flag("json") !== undefined;
const since = flag("since");
const botFlag = flag("bot");
const content = flag("content") !== undefined;
const reason = flag("reason");
const as = flag("as");
const dry = flag("dry") !== undefined;
const turns = flag("turns");
const messages = flag("messages");
const samples = flag("samples");
const fromDraft = flag("draft") !== undefined;
const apply = flag("apply") !== undefined;
const days = flag("days");
const user = flag("user");
const creatorCode = flag("code"), creatorReason = reason;
const codeCredits = flag("credits"), codeUses = flag("uses"), codeNote = flag("note");
const attempts = flag("attempts") !== undefined;
const show = flag("show");
const bot = flag("bot");
const version = flag("version");
const saved = flag("saved") !== undefined;
const by = flag("by");
const limit = flag("limit");
const before = flag("before");
const stepsFile = flag("steps");
const removeAt = args.indexOf("--remove");
const publicRemove = removeAt >= 0;
if (publicRemove) args.splice(removeAt, 1);
// Taken as --remove is, not with flag(), so `--dry-run <bot>` leaves the bot where it is. (--dry is heal's.)
const dryRunAt = args.indexOf("--dry-run");
const dryRun = dryRunAt >= 0;
if (dryRun) args.splice(dryRunAt, 1);
// Taken as --remove is: `--resume 3` keeps the shard where it is.
const resumeAt = args.indexOf("--resume");
const resume = resumeAt >= 0;
if (resume) args.splice(resumeAt, 1);
const [command, ...rest] = args;

function die(message: string): never { console.error(message); process.exit(1); }

function readEnvValue(file: string, key: string): string | undefined {
  let mode: number;
  try { mode = statSync(file).mode & 0o777; } catch { return undefined; }
  if (mode & 0o077) die(`${file} is readable by others (mode ${mode.toString(8)}): chmod 600 it`);
  const text = readFileSync(file, "utf8");
  let i = 0;
  const n = text.length;
  while (i < n) {
    while (i < n && (text[i] === " " || text[i] === "\t" || text[i] === "\r" || text[i] === "\n")) i++;
    if (i >= n) break;
    if (text[i] === "#") { while (i < n && text[i] !== "\n") i++; continue; }
    if (text.startsWith("export ", i) || text.startsWith("export\t", i)) {
      i += 6;
      while (i < n && (text[i] === " " || text[i] === "\t")) i++;
    }
    const start = i;
    while (i < n && /[A-Za-z0-9_]/.test(text[i]!)) i++;
    const name = text.slice(start, i);
    if (!name || text[i] !== "=") { while (i < n && text[i] !== "\n") i++; continue; }
    i++;
    let val = "";
    if (text[i] === "'") {
      i++;
      while (i < n) {
        if (text[i] === "'") {
          if (text.slice(i, i + 4) === "'\\''") { val += "'"; i += 4; continue; }
          i++; break;
        }
        val += text[i++];
      }
      while (i < n && text[i] !== "\n") i++;
    } else if (text[i] === "\"") {
      i++;
      while (i < n && text[i] !== "\"") {
        if (text[i] === "\\" && i + 1 < n) {
          const next = text[++i]!;
          val += next === "n" ? "\n" : next === "r" ? "\r" : next === "t" ? "\t" : next;
          i++;
        } else { val += text[i++]; }
      }
      if (text[i] === "\"") i++;
      while (i < n && text[i] !== "\n") i++;
    } else {
      const valStart = i;
      while (i < n && text[i] !== "\n" && text[i] !== "\r") i++;
      val = text.slice(valStart, i).trim();
    }
    if (name === key) return val.trim();
  }
  return undefined;
}

function login() {
  const secretsFile = process.env.CAMEL_BOTS_SECRETS_FILE || DEFAULT_SECRETS_FILE;
  const token = process.env.CAMEL_BOTS_OPS_TOKEN?.trim() || readEnvValue(secretsFile, "OPS_TOKEN");
  if (!token) die(`Set CAMEL_BOTS_OPS_TOKEN or put OPS_TOKEN in ${secretsFile} (chmod 600).`);
  if (token.length < 32) die("OPS_TOKEN has no usable value yet");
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

type OAuthLogin = { base: string; clientId: string; accessToken: string; refreshToken: string; expiresAt: number };

async function oauthToken(form: Record<string, string>): Promise<{ access_token: string; refresh_token: string; expires_in: number }> {
  const response = await fetch(new URL("/oauth/token", base), { method: "POST", body: new URLSearchParams({ ...form, resource: new URL("/ops/mcp", base).href }), signal: AbortSignal.timeout(30_000) });
  const body = await response.json().catch(() => null) as any;
  if (!response.ok || typeof body?.access_token !== "string") die(`Sign-in failed (${response.status}): ${body?.error_description ?? body?.error ?? response.statusText}`);
  return body;
}

function saveOAuth(login: OAuthLogin) {
  mkdirSync(dirname(OAUTH_FILE), { recursive: true, mode: 0o700 });
  writeFileSync(OAUTH_FILE, JSON.stringify(login), { mode: 0o600 });
  chmodSync(OAUTH_FILE, 0o600);
}

/**
 * `oauth-login`: your own ops sign-in, for write commands. A loopback OAuth authorization (PKCE, public client) against
 * the same server and `ops` resource the camelBots ops MCP uses: it prints a link, you sign in with Discord in the
 * browser (team only), and the access and refresh tokens are kept in ~/.config/camel-bots/ops-oauth.json (0600).
 */
async function oauthLogin() {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
  try {
    const registered = await fetch(new URL("/oauth/register", base), { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "camel-bots ops CLI", redirect_uris: [redirectUri], token_endpoint_auth_method: "none", scope: "ops" }) });
    const client = await registered.json().catch(() => null) as any;
    if (!registered.ok || typeof client?.client_id !== "string") die(`Could not register the CLI (${registered.status}): ${client?.error_description ?? registered.statusText}`);
    const verifier = randomBytes(32).toString("base64url"), state = randomBytes(16).toString("base64url");
    const authorize = new URL("/oauth/authorize", base);
    for (const [key, value] of Object.entries({ response_type: "code", client_id: client.client_id, redirect_uri: redirectUri, state, scope: "ops",
      resource: new URL("/ops/mcp", base).href, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" })) {
      authorize.searchParams.set(key, value);
    }
    console.log(`Open this link and sign in with Discord (camelBots team only):\n\n  ${authorize.href}\n\nWaiting for the sign-in (5 minutes)...`);
    const code = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No sign-in within 5 minutes")), 300_000);
      server.on("request", (request, response) => {
        const url = new URL(request.url ?? "/", redirectUri);
        if (url.pathname !== "/callback") { response.writeHead(404).end(); return; }
        const given = url.searchParams.get("code");
        const ok = Boolean(given) && url.searchParams.get("state") === state;
        response.writeHead(ok ? 200 : 400, { "content-type": "text/plain" }).end(ok ? "Signed in: you can close this tab." : `Sign-in failed: ${url.searchParams.get("error_description") ?? url.searchParams.get("error") ?? "state mismatch"}`);
        clearTimeout(timer);
        if (ok) resolve(given!); else reject(new Error(url.searchParams.get("error_description") ?? url.searchParams.get("error") ?? "The sign-in came back with the wrong state"));
      });
    }).catch((error: Error) => die(error.message));
    const tokens = await oauthToken({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier, client_id: client.client_id });
    saveOAuth({ base, clientId: client.client_id, accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresAt: Date.now() + tokens.expires_in * 1000 });
    console.log(`Signed in. Saved to ${OAUTH_FILE} (0600); write commands use it and refresh it.`);
  } finally {
    server.close();
  }
}

/**
 * Writes are not served to the operator token (it only reads): they need a team operator's own ops OAuth access token
 * (the sign-in the camelBots ops MCP uses): CAMEL_BOTS_OPS_OAUTH_TOKEN for one command, else `oauth-login`'s, refreshed
 * when it is about to expire.
 */
async function writeToken(): Promise<string> {
  const given = process.env.CAMEL_BOTS_OPS_OAUTH_TOKEN?.trim();
  if (given) return given;
  let saved: OAuthLogin;
  try {
    if (statSync(OAUTH_FILE).mode & 0o077) die(`${OAUTH_FILE} is readable by others: chmod 600 it`);
    saved = JSON.parse(readFileSync(OAUTH_FILE, "utf8"));
  } catch {
    return die("Changes need your own ops sign-in: run scripts/ops.ts oauth-login (or use the camelBots ops MCP's tool for this change). The operator token only reads.");
  }
  if (saved.base !== base) die(`Your ops sign-in is for ${saved.base}, not ${base}: run scripts/ops.ts oauth-login`);
  if (saved.expiresAt - 60_000 > Date.now()) return saved.accessToken;
  const tokens = await oauthToken({ grant_type: "refresh_token", refresh_token: saved.refreshToken, client_id: saved.clientId });
  saveOAuth({ ...saved, accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresAt: Date.now() + tokens.expires_in * 1000 });
  return tokens.access_token;
}

async function get(path: string, init: { method: string; body: unknown } | null = null, timeoutMs = 60_000): Promise<any> {
  const bearer = init && init.method !== "GET" ? await writeToken() : token();
  const response = await fetch(new URL(`/ops/${path}`, base), {
    headers: { authorization: `Bearer ${bearer}`, ...(init ? { "content-type": "application/json" } : {}) }, signal: AbortSignal.timeout(timeoutMs),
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
/** Who is writing: --as, else git's user.name, else the login. */
function author() {
  if (as) return as;
  let name = "";
  try { name = execFileSync("git", ["config", "user.name"], { encoding: "utf8" }).trim(); } catch {}
  return name || userInfo().username;
}
const kv = (pairs: Record<string, unknown>) => { for (const [key, value] of Object.entries(pairs)) console.log(`${key.padEnd(14)} ${value === null || value === undefined ? "-" : value}`); };
/** A bot's change as a row: when (UTC, and how long ago), who made it, how, what. */
const changeRow = (change: any) => ({
  at: `${String(change.at).slice(0, 16).replace("T", " ")} (${ago(change.at)})`, who: change.person ? `${change.personName ?? "?"} (${change.person})` : "(nobody: automatic)",
  via: change.via, change: change.kind, detail: change.summary,
});
/** The steps of a ban that failed: the ban holds, and banning again retries them. */
function banProblems(problems: Array<{ step: string; target: string; error: string }>) {
  if (!problems.length) return console.log("Problems: none.");
  table(`${problems.length} steps FAILED (the ban holds; ban again to retry them)`, problems, 100);
}
const publicLinkText = (state: string) => state === "off" ? "off and blocked" : state === "failed" ? "FAILED to turn off" : "not changed (public links are off on this node)";

const commands: Record<string, () => Promise<void> | void> = {
  login,
  "oauth-login": oauthLogin,
  async gateway() {
    const [action, shard, ...words] = rest;
    if (action !== "reconnect" || !shard || !/^\d+$/.test(shard) || !words.length) die("usage: scripts/ops.ts gateway reconnect <shard> [--resume] <reason...>");
    const result = await get("gateways/shared/reconnect", { method: "POST", body: { shardId: Number(shard), fresh: !resume, reason: words.join(" ") } });
    if (asJson) return void console.log(JSON.stringify(result, null, 2));
    console.log(`Shared shard ${shard} (${result.name ?? "?"}): ${result.ok === false ? "NOT reconnected" : resume ? "resuming" : "reconnecting with a fresh session"}${result.status?.state ? `, now ${result.status.state}` : ""}.`);
  },
  async users() {
    const { users } = await get("users");
    if (asJson) return void console.log(JSON.stringify(users, null, 2));
    table(`${users.length} users (latest seen first)`, users.map((user: any) => ({
      user: user.bannedAt ? `${user.name} (BANNED)` : user.name, id: user.id, signup: ago(user.signedUpAt), source: user.source ?? user.ref, seen: ago(user.lastSeenAt), "builder msgs": user.builderMessages,
      "live/draft": `${user.live}/${user.drafts}`, "used 24h": user.used24h, quietly: user.quiet24h, failed: user.failed24h, "heard 24h": user.heard24h,
      apps: user.apps.map((app: any) => `${app.name}:${app.status}${app.gateway && app.gateway !== "connected" ? `/${app.gateway}` : ""}`).join(", "),
    })), 40);
  },
  async code() {
    const [bot, path] = rest;
    if (!bot || version === "" || rest.length > 2) die("usage: scripts/ops.ts code <id|name> [--version N|--saved] [path]");
    const query = new URLSearchParams({ by: author(), ...(version ? { version } : {}), ...(saved ? { saved: "1" } : {}), ...(path ? { path } : {}) });
    const body = await get(`code/${encodeURIComponent(bot)}?${query}`);
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    const which = body.saved ? "saved code" : `v${body.version}`;
    if (path) {
      // Told apart from the file, so it can be piped.
      if (body.truncated) console.error(`Cut: ${path} is ${body.size} bytes.`);
      if (body.hidden.length) console.error(`Hidden in ${path}: ${body.hidden.join(", ")}.`);
      return void process.stdout.write(body.content);
    }
    table(`${body.name} (${body.bot}), ${which}: ${body.files.length} files`, body.files, 120);
  },
  async public() {
    if (rest[0] === "unblock") {
      if (!rest[1]) die("usage: scripts/ops.ts public unblock <bot>");
      const result = await get(`public-links/${encodeURIComponent(rest[1])}/unblock`, { method: "POST", body: {} });
      if (asJson) return void console.log(JSON.stringify(result, null, 2));
      kv({ public: "unblocked (link stays off)", servers: result.servers });
      return;
    }
    if (rest[0] === "off") {
      if (!rest[1]) die("usage: scripts/ops.ts public off <bot> [--remove] [reason...]");
      const result = await get(`public-links/${encodeURIComponent(rest[1])}/off`, { method: "POST", body: { remove: publicRemove, reason: rest.slice(2).join(" ") } });
      if (asJson) return void console.log(JSON.stringify(result, null, 2));
      kv({ public: "off", servers: result.servers });
      return;
    }
    const body = await get(`public-links${rest[0] ? `?bot=${encodeURIComponent(rest[0])}` : ""}`);
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    table("public links", body.links);
    table("other servers", body.servers);
    table("reports", body.reports);
  },
  async bot() {
    if (!rest[0]) die("usage: scripts/ops.ts bot <id|name>");
    const { bot } = await get(`bots/${encodeURIComponent(rest[0])}`);
    if (asJson) return void console.log(JSON.stringify(bot, null, 2));
    kv({
      bot: `@${bot.name} (${bot.id})`, owner: bot.owner ? `${bot.owner.name} (${bot.owner.id})${bot.owner.bannedAt ? ", BANNED" : ""}` : null, paused: bot.paused,
      ...(bot.bannedAt ? { banned: `${ago(bot.bannedAt)}${bot.banReason ? `: ${bot.banReason}` : ""} (scripts/ops.ts bans)` } : {}),
      released: bot.released ? `v${bot.released}, ${ago(bot.releasedAt)}` : "never", "served by": bot.servedBy, "last event": ago(bot.lastEventAt),
      public: bot.public ? `${bot.public.on ? "on" : "off"}, ${bot.public.servers} servers, ${bot.public.reports} reports` : null,
      "24h": `used ${bot.last24h.used} (quietly ${bot.last24h.quiet ?? "-"}), failed ${bot.last24h.failed}, heard ${bot.last24h.heard}`,
      commands: bot.manifest?.commands.join(", "), schedules: bot.manifest?.schedules.join(", "), agents: bot.manifest?.agents.join(", "), tools: bot.manifest?.tools.join(", "),
      app: bot.app ? `${bot.app.name} (${bot.app.id}): ${bot.app.status}${bot.app.statusDetail ? ` (${bot.app.statusDetail})` : ""}; gateway ${bot.app.gateway ?? "-"}${bot.app.gatewayDetail ? ` (${bot.app.gatewayDetail})` : ""} since ${ago(bot.app.gatewaySince)}` : "camel app",
    });
    table("bindings", bot.bindings.map((binding: any) => ({ server: binding.guildName, channels: binding.allChannels ? "(every channel)" : binding.channels.join(", ") })), 80);
    if (bot.app?.recentGateway.length) table("app gateway (latest first)", bot.app.recentGateway.map((event: any) => ({ at: ago(event.at), state: event.state, detail: event.detail })), 80);
    table("events (latest first)", bot.events.map((event: any) => ({ at: ago(event.at), v: event.version, kind: event.kind, name: event.name, ok: event.ok ? "ok" : "FAIL", ms: event.wallMs, reason: event.reason, error: event.error })), 90);
    table("versions", bot.versions.map((version: any) => ({ version: version.version, made: ago(version.createdAt), "from draft": version.fromDraft })));
    // An older node's answer has none.
    if (bot.changes) table(`changes (latest first; all: scripts/ops.ts changes ${bot.id})`, bot.changes.map(changeRow), 90);
  },
  async changes() {
    if (!rest[0] && !by) die("usage: scripts/ops.ts changes <id|name> [--by <user>] [--limit 50] [--before <id>], or changes --by <user>");
    const query = new URLSearchParams({ ...(by ? { by } : {}), ...(limit ? { limit } : {}), ...(before ? { before } : {}) });
    const body = await get(`changes${rest[0] ? `/${encodeURIComponent(rest[0])}` : ""}?${query}`);
    if (asJson) return void console.log(JSON.stringify(body.changes, null, 2));
    const rows = body.changes.map((change: any) => ({ ...(rest[0] ? {} : { bot: change.botName ? `@${change.botName} (${change.bot})` : change.bot }), ...changeRow(change) }));
    // A full page may have more behind it.
    const more = rows.length && rows.length >= Number(limit || 50) ? `; older: --before ${body.changes.at(-1).id}` : "";
    table(`${rows.length} changes, latest first${more}`, rows, 100);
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
      user: user.name, id: user.id, signup: ago(user.signedUpAt), source: user.source ?? user.ref, builder: user.firstBuilderAt ? ago(user.firstBuilderAt) : user.firstBuilderDay ?? (user.builder ? "yes" : "-"),
      published: ago(user.firstPublishAt), installed: user.firstInstallAt ? ago(user.firstInstallAt) : user.installed ? "yes" : "-",
      // Without the builder: the furthest create-flow step they reached (an older node's answer has none).
      "flow step": user.builder ? "" : user.flowStep ?? "-",
    })));
  },
  async prompts() {
    const body = await get(`prompt_categories?days=${encodeURIComponent(days || "30")}`);
    // A reason goes with a sample read, and the read is recorded: ask for it before spending one.
    if (samples !== undefined) {
      if (!/^[1-9]\d*$/.test(samples) || Number(samples) > 100) die(`--samples takes a whole number from 1 to 100: not "${samples}"`);
      if (!reason) die('--samples needs a reason for the read: --reason "reading what people ask for"');
    }
    const sampleRows = samples !== undefined
      ? (await get(`prompt_samples?limit=${samples}&reason=${encodeURIComponent(reason!)}`)).ideas as any[]
      : [];
    if (asJson) return void console.log(JSON.stringify({ ...body, ...(samples !== undefined ? { samples: sampleRows } : {}) }, null, 2));
    kv({ days: body.days, prompts: body.prompts, "unsure (no node fits)": body.unsure, "not read yet": body.uncategorized,
      spend: `$${body.spend.spent_usd} this month of $${body.spend.cap_usd}` });
    // Depth-first, a node's own counts first: a parent's are what was put in it, not its children's.
    const rows: Array<Record<string, unknown>> = [];
    const walk = (nodes: any[], depth: number) => {
      for (const node of nodes) {
        rows.push({ node: `${"  ".repeat(depth)}${depth ? "└ " : ""}${node.label}`, slug: node.slug, prompts: node.prompts, unsure: node.unsure, "avg confidence": node.confidence ?? "-" });
        walk(node.children, depth + 1);
      }
    };
    walk(body.nodes ?? [], 0);
    table("what people ask for, by node", rows.filter(row => row.prompts || !String(row.node).startsWith(" ")));
    if (samples === undefined) return;
    console.log(`\nlatest ${sampleRows.length} ideas (their words; this read is recorded)`);
    for (const entry of sampleRows) console.log(`\n--- ${entry.day} · ${entry.slug ?? "(not categorized yet)"}${entry.confidence ? ` ${Number(entry.confidence).toFixed(2)}` : ""}\n${entry.prompt}`);
  },
  async builder() {
    if (!rest[0]) die("usage: scripts/ops.ts builder <user id|name> [--content --reason \"<why>\"] [--turns <n>] [--messages <10-300>]");
    for (const [name, value] of [["turns", turns], ["messages", messages]] as const) {
      if (value !== undefined && !/^[1-9]\d*$/.test(value)) die(`--${name} takes a whole number: not "${value}"`);
    }
    const query = new URLSearchParams({
      ...content ? { content: "1", ...(reason ? { reason } : {}) } : {},
      ...turns ? { turns } : {}, ...messages ? { messages } : {},
    });
    const body = await get(`builder/${encodeURIComponent(rest[0])}${query.size ? `?${query}` : ""}`);
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    kv({ user: `${body.user.name} (${body.user.id})`, agent: body.agent, "open bot": body.openBot, sends: `${body.sends.last24h} in 24h, ${body.sends.total} in all, last ${body.sends.lastAt ? ago(body.sends.lastAt) : body.sends.lastDay ?? "-"}`, "budget hits": body.budgetHits.length ? body.budgetHits.map(ago).join(", ") : "none this week" });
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
  async creators() {
    const result = await get("creators");
    if (asJson) return void console.log(JSON.stringify(result, null, 2));
    const compact = compactCreatorsReport(result);
    kv(compact.summary); table("pending creator applications", compact.pending); table("declined creator applications", compact.declined);
    table("waiting creator videos", compact.waiting_videos); table("creators", compact.creators); table("recent creator videos", compact.recent_videos);
  },
  async creator() {
    const [action, user, ...extra] = rest;
    if (!["approve", "decline", "remove", "extend", "approve-video", "reject-video"].includes(action) || !user
      || (action === "extend" || action === "approve-video" || action === "reject-video" ? extra.length !== 1 : action !== "remove" && extra.length > 0))
      die(`usage: scripts/ops.ts creator approve <user> [--code CODE] [--note TEXT] | decline <user> [--reason ${DECLINE_REASONS.join("|")}] [--note TEXT] | extend <user> <days> | remove <user> [reason...] | approve-video <user> <videoId> [--note TEXT] | reject-video <user> <videoId> [--reason ${VIDEO_REASONS.join("|")}] [--note TEXT]`);
    if (creatorReason !== undefined && (action === "decline" || action === "reject-video")) {
      const reasons = action === "decline" ? DECLINE_REASONS : VIDEO_REASONS;
      if (!reasons.some(reason => reason === creatorReason)) die(`--reason must be one of: ${reasons.join(", ")}`);
    }
    const result = await get("creators", { method: "POST", body: { action: action.replace("-", "_"), user, author: author(),
      ...(creatorCode !== undefined ? { code: creatorCode } : {}),
      ...(action === "extend" ? { days: Number(extra[0]) } : {}),
      ...(action === "reject-video" || action === "approve-video" ? { video: extra[0] } : {}),
      ...(codeNote !== undefined ? { note: codeNote } : {}),
      ...(action === "remove" ? { reason: extra.join(" ") } : creatorReason !== undefined ? { reason: creatorReason } : {}) } });
    return asJson ? console.log(JSON.stringify(result, null, 2)) : kv(result);
  },
  async announcements() {
    const body = await get(`announcements?team=${args.includes("--team")}`);
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    table("announcements", body.rows);
  },
  async rewards() {
    const query = new URLSearchParams({ days: days ?? "30", ...(user ? { user } : {}) });
    const body = await get(`rewards?${query}`);
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    kv({ month: body.month.month, mode: body.month.mode, reserved: `${body.month.reserved_credits}/${body.month.budget_credits} credits`, touches: body.touches });
    const daily = (team: boolean) => body.rows.flatMap((row: any) => Object.entries(team ? row.team : row.kinds)
      .map(([kind, counts]) => ({ day: row.day, kind, ...(counts as object) })));
    table("earned and paid by UTC day (outside the team)", daily(false));
    table("team by UTC day", daily(true));
    table("new makers by signup day", body.rows.map(({ day, new_makers, touched_makers, team_new_makers, team_touched_makers }: any) =>
      ({ day, new_makers, touched_makers, team_new_makers, team_touched_makers })));
    const { team: teamWaiting, ...waiting } = body.waiting;
    table("waiting", [{ group: "outside", ...waiting }, { group: "team", ...teamWaiting }]);
    table("top earners this month", body.top_earners);
    table("team earners this month", body.team_top_earners);
    if (body.user) table(`${body.user.id} rewards`, body.user.rewards);
    console.log("Earned and paid credits, not sales. Blocked owners keep their unpaid rows.");
  },
  async reward() {
    if (rest[0] === "code") {
      const [, action, code, ...extra] = rest;
      if (action === "list" && !code) {
        const result = await get("reward/code/list");
        if (asJson) return void console.log(JSON.stringify(result, null, 2));
        return table("reward codes", result.codes.map((row: any) => ({ code: row.code, credits: row.credits,
          uses: `${row.uses}/${row.max_uses}`, expires_at: row.expires_at, disabled_at: row.disabled_at, note: row.note })));
      }
      if ((action !== "new" && action !== "disable") || !code || extra.length) die("usage: scripts/ops.ts reward code new <CODE> [--credits 25] [--uses 1000] [--days 14] [--note ...] | list | disable <CODE>");
      const result = await get(`reward/code/${action}`, { method: "POST", body: { code,
        ...(codeCredits !== undefined ? { credits: Number(codeCredits) } : {}), ...(codeUses !== undefined ? { uses: Number(codeUses) } : {}),
        ...(days !== undefined ? { days: Number(days) } : {}), ...(codeNote !== undefined ? { note: codeNote } : {}) } });
      return asJson ? console.log(JSON.stringify(result, null, 2)) : kv(result);
    }
    const [action, user, ...reason] = rest;
    if ((action !== "block" && action !== "unblock") || !user || (action === "unblock" && reason.length)) die("usage: scripts/ops.ts reward block <user> [reason...] | reward unblock <user>");
    kv(await get(`reward/${action}`, { method: "POST", body: { user, reason: reason.join(" ") } }));
  },
  async referrals() {
    const query = new URLSearchParams({ days: days ?? "30", ...(user ? { user } : {}) });
    const body = await get(`referrals?${query}`);
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    kv({ month: body.month.month, mode: body.month.mode, reserved: `${body.month.reserved_credits}/${body.month.budget_credits} credits`, waiting: body.month.waiting_for_budget,
      referred: body.referred.accounts, never_messaged_builder: `${body.referred.never_messaged} (${body.referred.never_messaged_pct ?? "-"}%)`,
      never_published: `${body.referred.never_published} (${body.referred.never_published_pct ?? "-"}%)` });
    const counts = (row: any) => ({ day: row.day, codes: row.codes, claims: row.claims, refused: row.refused,
      friend: row.friend_grants, referrer: row.referrer_grants, capped: row.capped, void: row.void, granted: row.credits_granted, refunded: row.credits_refunded });
    table("referrals by UTC day (outside the team)", body.rows.map(counts));
    table("team by UTC day", body.rows.filter((row: any) => Object.values(row.team).some(value => typeof value === "number" && value > 0)).map((row: any) => counts({ ...row.team, day: row.day })));
    table("window totals", [counts({ ...body.summary, day: "outside" }), counts({ ...body.summary.team, day: "team" })]);
    table("refused by reason (kept 14 days)", ["outside", "team"].flatMap(group => Object.entries((group === "team" ? body.summary.team : body.summary).refused_by_reason).map(([reason, n]) => ({ group, reason, n }))));
    table("top referrers this month", body.top_referrers.map((row: any) => ({ ...row, flags: row.flags.join(", ") || "-" })));
    if (body.user) for (const role of ["as_referrer", "as_friend"]) table(`${body.user.id} ${role}`, body.user[role].map((row: any) => ({
      friend: row.friend, name: row.friend_name, referrer: row.referrer, state: row.state, claimed: ago(row.claimed_at),
      friend_paid: ago(row.friend_granted_at), referrer_paid: ago(row.referrer_granted_at), voided: ago(row.voided_at),
      friend_refund: row.friend_refund_credits, referrer_refund: row.referrer_refund_credits,
    })));
    console.log("Credits granted and refunded, not what was spent. idle_friends: 5+ friends, most never messaged camel-builder.");
  },
  async ban() {
    const [kind, id, ...words] = rest;
    if ((kind !== "user" && kind !== "bot") || !id) die("usage: scripts/ops.ts ban user <id> [reason...] | ban bot <id|name> [reason...]");
    const result = await get("ban", { method: "POST", body: { kind, id, reason: words.join(" ") } }, 300_000);
    if (asJson) return void console.log(JSON.stringify(result, null, 2));
    if (kind === "bot") {
      console.log(`${result.already ? "Was banned already; its later steps were tried again" : "Banned"}: bot ${result.bot} (owner ${result.owner}). It is paused.`);
      kv({ "public link": publicLinkText(result.publicLink), "servers left": result.servers.length ? `${result.servers.length}: ${result.servers.join(", ")}` : "none" });
      return banProblems(result.problems);
    }
    console.log(`${result.already ? "Was banned already; every step was tried again" : "Banned"}: account ${result.user}${result.exists ? "" : " (no account yet: it can never be made)"}.`);
    const creator: Record<string, string> = { removed: "membership ended", none: "not a creator", failed: "FAILED to end the membership" };
    kv({
      sessions: `${result.sessions} removed`, "MCP grants": `${result.grants} revoked (their tokens with them)`, bots: `${result.bots.length} banned`,
      "editor places": result.editorOf.length ? `${result.editorOf.length} removed: ${result.editorOf.join(", ")}` : "none", creator: creator[result.creator] ?? result.creator,
      "paid credits": "not touched",
    });
    if (result.bots.length) table("bots banned with the account", result.bots.map((bot: any) => ({
      bot: bot.bot, "banned before": bot.already ? "yes" : "", "public link": publicLinkText(bot.publicLink), "servers left": bot.servers.join(", ") || "none",
    })), 100);
    banProblems(result.problems);
  },
  async unban() {
    const [kind, id, ...words] = rest;
    if ((kind !== "user" && kind !== "bot") || !id) die("usage: scripts/ops.ts unban user <id> [reason...] | unban bot <id|name> [reason...]");
    const result = await get("unban", { method: "POST", body: { kind, id, reason: words.join(" ") } });
    if (asJson) return void console.log(JSON.stringify(result, null, 2));
    if (kind === "bot") {
      return void console.log(result.unbanned ? `Unbanned bot ${result.bot}. It stays paused, out of its servers and with its public link off: its owner resumes it.`
        : `Bot ${result.bot} was not banned: nothing changed.`);
    }
    if (!result.unbanned) return void console.log(`Account ${result.user} was not banned: nothing changed.`);
    console.log(`Unbanned account ${result.user}: it can sign in and build again.`);
    console.log(result.bots.length ? `Bots unbanned with it (still paused: its owner resumes them): ${result.bots.join(", ")}.` : "No bots were unbanned with it.");
    console.log("Its referral code and earned credits are back on if the ban turned them off. Its creator membership and editor places don't come back.");
  },
  async pictures() {
    if (rest.length !== 1) die("usage: scripts/ops.ts pictures <bot|server|user>");
    const body = await get(`pictures?target=${encodeURIComponent(rest[0]!)}`);
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    table("pictures", body.pictures);
  },
  async picture() {
    const [action, id, ...words] = rest;
    if (action !== "remove" || !id) die("usage: scripts/ops.ts picture remove <id> [reason...]");
    const body = await get("picture/remove", { method: "POST", body: { id, reason: words.join(" "), author: author() } });
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    console.log(`Removed picture ${body.id}.`);
  },
  async images() {
    if (rest.length !== 1) die("usage: scripts/ops.ts images <bot>");
    const body = await get(`images?bot=${encodeURIComponent(rest[0]!)}`);
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    table(`Saved images for ${body.bot}`, body.images);
  },
  async image() {
    const [action, bot, name, ...words] = rest;
    if (action !== "remove" || !bot || !name) die("usage: scripts/ops.ts image remove <bot> <name> [reason...] [--as <name>]");
    const body = await get("image/remove", { method: "POST", body: { bot, name, reason: words.join(" "), author: author() } });
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    console.log(`Removed ${body.name} from ${body.bot}.`);
  },
  async bans() {
    const body = await get(`bans${limit ? `?limit=${encodeURIComponent(limit)}` : ""}`);
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    table(`${body.users.length} banned accounts`, body.users.map((row: any) => ({
      user: row.exists ? row.name : "(no account yet)", id: row.id, banned: ago(row.banned_at), by: row.banned_by, reason: row.ban_reason,
    })), 80);
    table(`${body.bots.length} banned bots`, body.bots.map((row: any) => ({
      bot: row.name ? `@${row.name}` : "-", id: row.bot, owner: row.owner, paused: row.paused ? "yes" : "no", banned: ago(row.banned_at), by: row.banned_by, reason: row.ban_reason,
    })), 80);
    table(`latest ${body.history.length} bans and unbans (newest first; kept for good)`, body.history.map((row: any) => ({
      at: ago(row.at), kind: row.kind, target: row.target, action: row.action, by: row.by, via: row.via, "with account": row.account ?? "",
      reason: row.reason, did: row.detail ? JSON.stringify(row.detail) : "",
    })), 80);
  },
  async repair() {
    const [what, bot, ...words] = rest;
    // `--dry` (heal's spelling) is a dry run too; any other flag left over is a typo, never a reason or a real repair.
    const dryRunAsked = dryRun || dry;
    if (what === "alarms") {
      const alarmWords = [bot, ...words].filter((word): word is string => word !== undefined);
      if (alarmWords.some(word => word.startsWith("--"))) die("usage: scripts/ops.ts repair alarms [--dry-run] [--since <ISO>] [--bot <id>] [reason...]");
      const why = alarmWords.join(" ") || reason || "";
      // One page (200 alarms, 20 s) per call: loop until `more` is false, adding each page's counts. Idempotent per drop, so a re-run resumes.
      const result: any = { dryRun: dryRunAsked, since: "", candidates: 0, armed: 0, skipped: { notLive: 0, rearmed: 0, repaired: 0 }, refused: [], perBot: [], sample: [] };
      const perBot = new Map<string, any>();
      let after: string | undefined;
      for (let pages = 1; ; pages++) {
        const page = await get("repair/alarms", { method: "POST", body: { dryRun: dryRunAsked, ...(since ? { since } : {}), ...(botFlag ? { bot: botFlag } : {}), ...(why ? { reason: why } : {}), ...(after ? { after } : {}) } }, 300_000);
        result.since = page.since;
        result.candidates += page.candidates; result.armed += page.armed;
        for (const key of ["notLive", "rearmed", "repaired"] as const) result.skipped[key] += page.skipped[key];
        result.refused.push(...page.refused);
        for (const row of page.perBot) {
          const entry = perBot.get(row.bot) ?? { bot: row.bot, botName: row.botName, alarms: 0, drops: 0 };
          entry.alarms += row.alarms; entry.drops += row.drops;
          perBot.set(row.bot, entry);
        }
        if (result.sample.length < 20) result.sample.push(...page.sample.slice(0, 20 - result.sample.length));
        if (!asJson) console.error(`page ${pages}: ${page.candidates} alarms, ${page.armed} ${page.dryRun ? "would be put back" : "put back"}${page.more ? "" : " (last)"}`);
        if (!page.more) break;
        if (!page.next || page.next === after) die("the repair made no progress; run it again");
        after = page.next;
      }
      result.perBot = [...perBot.values()].sort((a, b) => b.drops - a.drops || a.bot.localeCompare(b.bot)).slice(0, 100);
      if (asJson) return void console.log(JSON.stringify(result, null, 2));
      console.log(`${result.dryRun ? "A dry run: nothing changed." : "Done."} Alarms dropped since ${result.since}: ${result.candidates}; ${result.dryRun ? "would put back" : "put back"} ${result.armed}; skipped ${result.skipped.notLive} (bot not live), ${result.skipped.rearmed} (set again since), ${result.skipped.repaired} (put back already); refused ${result.refused.length}.`);
      table("per bot (most drops first)", result.perBot, 50);
      table("sample", result.sample.map((row: any) => ({ bot: row.bot, name: row.botName, alarm: row.name, guild: row.guild ?? "", dropped: row.droppedAt, reason: row.reason, drops: row.drops, data: row.hasData ? "yes" : "no" })), 20);
      if (result.refused.length) table("refused", result.refused, 20);
      return;
    }
    if (what !== "migrations" || (!bot && !dryRunAsked) || (stepsFile !== undefined && (!stepsFile || !bot)) || [bot, ...words].some(word => word?.startsWith("--"))) {
      die("usage: scripts/ops.ts repair migrations <bot> [--steps <file.json>] [--dry-run] [reason...], or repair migrations --dry-run (every failing bot)");
    }
    let steps: unknown;
    if (stepsFile) {
      try { steps = JSON.parse(readFileSync(stepsFile, "utf8")); }
      catch (error) { die(`${stepsFile}: ${(error as Error).message}`); }
      if (!steps || typeof steps !== "object" || Array.isArray(steps)) die(`${stepsFile}: a JSON object, {"migrations": [...], "sharedMigrations": [...]} (either or both)`);
    }
    const why = words.join(" ") || reason || "";
    const result = await get("repair/migrations", { method: "POST", body: { ...(bot ? { bot } : {}), dryRun: dryRunAsked, ...(why ? { reason: why } : {}), ...(steps ? { steps } : {}) } }, 300_000);
    if (asJson) return void console.log(JSON.stringify(result, null, 2));
    const restores = (row: any) => [
      ...(row.restores ?? []).map((entry: any) => `${entry.field} ${entry.live} -> ${entry.restored} (from v${entry.from})`),
      ...(row.sets ?? []).map((entry: any) => `${entry.field} ${entry.live} -> ${entry.set} (given)`),
    ].join("; ");
    const servers = (row: any) => (row.failingServers ?? []).join(", ");
    const live = (row: any) => row.live === null ? "never" : `v${row.live}`;
    if (!bot) {
      const fixable = result.bots.filter((row: any) => row.status === "restorable"), conflicts = result.bots.filter((row: any) => row.status === "conflict");
      console.log(`A dry run: nothing changed. ${result.scanned} bots failed on their database steps in the last 24 hours: ${fixable.length} it would fix, ${conflicts.length} conflicts, ${result.unfixed.length} failing that it can't fix.`);
      table("would fix (most failures first)", fixable.map((row: any) => ({ bot: row.bot, name: row.name, owner: row.owner, live: live(row), restores: restores(row), failures24h: row.failures24h, servers: servers(row) })), 80);
      table("conflicts (a person decides)", conflicts.map((row: any) => ({ bot: row.bot, name: row.name, owner: row.owner, live: live(row), failures24h: row.failures24h, reason: row.reason })), 100);
      table("failing with migration errors it can't fix", result.unfixed.map((row: any) => ({ bot: row.bot, name: row.name, owner: row.owner, live: live(row), failures24h: row.failures24h, servers: servers(row), reason: row.reason })), 80);
      return;
    }
    kv({
      bot: result.name ? `@${result.name} (${result.bot})` : result.bot, owner: result.owner, live: live(result),
      status: result.status === "restorable" ? "restorable (a dry run: nothing changed)" : result.status, restores: restores(result) || null,
      "failures 24h": `${result.failures24h}${servers(result) ? ` in ${servers(result)}` : ""}`, reason: result.reason,
      ...(result.version ? { "new version": `v${result.version}` } : {}), ...(result.publishWarning ? { warning: result.publishWarning } : {}),
    });
    if (result.problems?.length) table("problems", result.problems.map((problem: string) => ({ problem })), 120);
  },
  async referral() {
    const [action, friend, ...reason] = rest;
    if (action !== "void" || !friend) die("usage: scripts/ops.ts referral void <friend> [reason...]");
    const result = await get("referral/void", { method: "POST", body: { friend, reason: reason.join(" ") || "Voided by operator" } });
    kv(result);
  },
  async budget() {
    const [user, amount] = rest;
    if (!user) die("usage: scripts/ops.ts budget <user id|name> [<usd>|default] [--as <name>]  (<usd>: their own free AI in dollars, a month on monthly free AI, else a day)");
    let usd: number | null | undefined;
    if (amount === "default") usd = null;
    else if (amount !== undefined) {
      usd = Number(amount.replace(/^\$/, ""));
      if (!Number.isFinite(usd) || usd <= 0) die(`${amount}: dollars, like 2 or 2.50, or default`);
    }
    const body = usd === undefined
      ? await get(`budget/${encodeURIComponent(user)}`)
      : await get("budget", { method: "POST", body: { user, usd, author: author() } });
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    const monthly = body.period === "month";
    const allowance = body.allowanceUsd ?? body.dailyUsd;
    const dollars = (value: number | null) => value === null ? "-" : `$${Number(value.toFixed(2))}`;
    const sharedBy = monthly ? "camel-builder and their bots" : "their bots";
    const source = body.ownUsd !== null && allowance === body.ownUsd ? `their own; everyone's is ${dollars(body.defaultUsd)}`
      : allowance === body.defaultUsd ? "everyone's" : `a creator's; everyone's is ${dollars(body.defaultUsd)}`;
    const plan = body.plan as PaidTier | null | undefined;
    kv({
      user: `${body.user.name} (${body.user.id})`,
      [monthly ? "AI a month" : "AI a day"]: monthly && plan ? `$0: their ${TIER_LIMITS[plan].name} credits replace it`
        : `${dollars(allowance)}${monthly ? ` (${Math.round(creditsOfCostUsd(allowance))} credits)` : ""} shared by ${sharedBy} (${source})`,
    });
    // The day is camelRun's (its end-user credits); this app's records when camelRun could not be read.
    if (body.credit) kv({ "camelRun credit": `balance $${body.credit.balanceUsd}, own allowance ${dollars(body.credit.ownUsd)} shared by ${sharedBy}, day ${body.credit.day}` });
    if (body.creditError) kv({ "camelRun credit": `not read: ${body.creditError}` });
    table(`bots: AI spent today (UTC${body.source === "camelRun" ? ", camelRun's count" : ""})`, body.bots.map((bot: any) => ({ bot: bot.name ?? bot.id, id: bot.id, spent: `$${bot.spentTodayUsd}` })));
    if (body.ledger?.length) table("camelRun ledger (latest)", body.ledger.map((entry: any) => ({ at: entry.at, kind: entry.kind, call: entry.call ?? "", bucket: entry.bucket ?? "", raw: `$${entry.rawUsd}`, allowance: `$${entry.allowanceUsd}`, paid: `$${entry.amountUsd}` })));
    if (usd !== undefined) console.log(`\nSet. It applies from their next AI call. See it with: scripts/ops.ts budget ${body.user.id}`);
  },
  async inbox() {
    const body = await get("inbox");
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    kv({ pending: body.pending, "over 2 min": body.stale, retrying: body.retrying, "max attempts": body.maxAttempts, oldest: ago(body.oldestAt), "done 1h": body.done1h, "dropped 24h": body.dropped24h });
    table("oldest pending", body.oldest.map((row: any) => ({ key: row.key, attempts: row.attempts, node: row.node, events: row.events, due: ago(row.dueAt), created: ago(row.createdAt) })), 70);
  },
  async voice() {
    const body = await get(`voice?since=${encodeURIComponent(since || "24h")}`);
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    const ms = (value: number | null) => value === null ? "-" : `${value} ms`;
    console.log(`Voice in the last ${since || "24h"}`);
    kv({ bots: body.total.bots, "in calls now": body.total.live, calls: body.total.calls, failed: body.total.failed, minutes: body.total.minutes, "speech minutes": body.total.speech_minutes, "speech events": body.total.speech_events, answers: body.total.answers, "latency p50": ms(body.total.latency_p50_ms), "latency p95": ms(body.total.latency_p95_ms) });
    table("bots", body.bots.map((row: any) => ({
      bot: row.name ?? row.bot, live: row.live, calls: row.calls, failed: row.failed, min: row.minutes, speech: row.speech_minutes, heard: row.speech_events,
      answers: row.answers, unplayed: row.unplayed, p50: ms(row.latency_p50_ms), p95: ms(row.latency_p95_ms), usd: row.cost_usd,
    })));
    table(`released bots that listen (${body.listening?.length ?? 0})`, (body.listening ?? []).map((row: any) => ({
      bot: row.name ?? row.bot, speak: row.speak, speech: row.speech, say: row.say, converse: row.converse, stop: row.stop, removed: row.removedKeys.join(" "),
    })));
  },
  async dms() {
    if (rest.length) {
      const [action, app, ...words] = rest;
      const text = words.join(" ").trim();
      if (!app || (action !== "resume" && action !== "pause") || (action === "pause" && !text))
        die("usage: scripts/ops.ts dms pause <app> <reason...> | dms resume <app> [note...]");
      const result = await get(`dms/${action}`, { method: "POST", body: { app, author: author(), ...(action === "pause" ? { reason: text } : { note: text }) } });
      return asJson ? console.log(JSON.stringify(result, null, 2)) : kv(result);
    }
    const body = await get(`dms${days ? `?days=${encodeURIComponent(days)}` : ""}`);
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    table("Apps with DMs stopped", body.stops.map((stop: any) => ({
      app: stop.app, since: stop.stopped_at, by: stop.stopped_by ?? "Discord", code: stop.code,
      until: stop.until ?? "until resumed", reason: stop.reason, trigger: stop.trigger && JSON.stringify(stop.trigger),
    })), Infinity);
    // A column per kind, in DM_KINDS' order, then any this script doesn't know yet.
    const kinds = [...Object.keys(body.kinds), ...Object.keys(body.totals).filter(kind => !(kind in body.kinds))];
    const byDay = new Map<string, Record<string, unknown>>();
    for (const row of body.rows) {
      const day = byDay.get(row.day) ?? Object.fromEntries([["day", row.day], ...kinds.map(kind => [kind, 0])]);
      day[row.kind] = row.count;
      byDay.set(row.day, day);
    }
    table(`DMs with camelBot, the last ${body.days} UTC days (days with none left out)`, [...byDay.values(), ...byDay.size ? [{ day: "total", ...Object.fromEntries(kinds.map(kind => [kind, body.totals[kind] ?? 0])) }] : []]);
    console.log("");
    for (const kind of kinds) console.log(`  ${kind.padEnd(14)} ${body.kinds[kind] ?? ""}`);
  },
  async "test-servers"() {
    const query = new URLSearchParams({ ...(days ? { days } : {}), ...(args.includes("--team") ? { team: "true" } : {}) });
    const body = await get(`test-servers?${query}`);
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    const kinds = [...Object.keys(body.kinds), ...Object.keys(body.totals).filter(kind => !(kind in body.kinds))]
      .filter(kind => body.totals[kind]?.n > 0);
    const byDay = new Map<string, Record<string, unknown>>();
    for (const row of body.rows) {
      const day = byDay.get(row.day) ?? Object.fromEntries([["day", row.day], ...kinds.map(kind => [kind, 0])]);
      day[row.kind] = row.n;
      byDay.set(row.day, day);
    }
    table(`Test channels, the last ${body.days} UTC days (days with none left out${body.team ? "; team included" : "; outside the team"})`,
      [...byDay.values(), { day: "total", ...Object.fromEntries(kinds.map(kind => [kind, body.totals[kind].n])) }]);
    table("Each kind over the window", kinds.map(kind => ({ kind, ...body.totals[kind] })));
    const people = (row: any) => ({ day: row.day, "on a copy": row.on_copy, "made-up": row.on_made_up, ran: row.ran });
    // Different people over the window: not the days added up.
    table("Different people who ran tests themselves", [...body.people.rows.map(people), people({ day: `all ${body.days} days`, ...body.people.totals })]);
    console.log("");
    for (const [kind, what] of Object.entries(body.kinds)) console.log(`  ${kind}  ${what}`);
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
    const { findings } = await get(`findings${process.argv.includes("--waiting") ? "?include_waiting=true" : ""}`);
    if (asJson) return void console.log(JSON.stringify(findings, null, 2));
    table(`${findings.filter((finding: any) => !finding.resolvedAt && finding.state !== "waiting_on_owner").length} open, ${findings.filter((finding: any) => finding.resolvedAt).length} resolved in 7 days`, findings.map((finding: any) => ({
      state: finding.state ?? (finding.resolvedAt ? "resolved" : "open"), class: finding.class, severity: finding.severity, check: finding.check, summary: finding.summary,
      opened: ago(finding.openedAt), seen: ago(finding.lastSeenAt), resolved: ago(finding.resolvedAt), emailed: finding.emailed, hits: finding.hits ?? "",
    })), 90);
  },
  async "template-updates"() {
    const result = await templateUpdatesReport(get, bot);
    if (asJson) return void console.log(JSON.stringify(result, null, 2));
    console.log(`Automatic template updates: ${result.enabled ? "ON" : "off"}. Templates version ${result.templatesVersion}. Showing what turning them on would do.`);
    const { apply = 0, notice = 0, nothing = 0 } = result.totals.byWouldDo;
    console.log(`Would apply: ${apply}; get a notice: ${notice}; nothing: ${nothing}.`);
    for (const [reason, count] of Object.entries(result.totals.byReason)) console.log(`  ${reason}: ${count}`);
    const pages = Object.entries(result.totals.byPages);
    if (pages.length) console.log(`Module pages an owner's request would add (bots): ${pages.map(([key, count]) => `${key} ${count}`).join(", ")}.`);
    for (const row of result.bots) {
      if (row.state === "current") continue;
      console.log(`@${row.name} ${row.bot}: ${row.wouldDo}; ${row.reasonCode}; fixes ${row.pending.map((fix: any) => fix.version).join(", ") || "none"}`);
    }
  },
  async templates() {
    const { adoption, versions, template, others, updates, bots } = await get("templates");
    if (asJson) return void console.log(JSON.stringify({ adoption, versions, template, others, updates, bots }, null, 2));
    const per = (cohort: any) => `${cohort.bots} bots, ${cohort.running} running, ${cohort.installed} in a server, ${cohort.guilds} servers, ${cohort.members} members, ${cohort.events} events and ${cohort.failed} failures in 7 days`;
    console.log(`Template bots: ${per(template)}\nEvery other app: ${per(others)}`);
    const each = (cohort: any) => cohort.bots ? (cohort.members / cohort.bots).toFixed(1) : "0";
    console.log(`Mean members a bot: template ${each(template)}, others ${each(others)}.`);
    table(`${adoption.length} days of copies`, adoption.map((row: any) => ({ day: row.day, bots: row.bots, versions: `${row.fromVersion}-${row.toVersion}` })), 40);
    console.log(`Versions: ${versions.map((row: any) => `v${row.version}: ${row.bots} bots`).join(", ")}`);
    console.log(updates.length ? `Owner-requested and automatic updates: ${updates.map((row: any) => `${row.mode}/${row.status}: ${row.n}`).join(", ")}` : "No update has been decided.");
    table(`${bots.length} bots holding copies`, bots.map((row: any) => ({
      bot: `@${row.name ?? "?"} (${row.bot})`, owner: row.owner ?? "", version: `v${row.version}`, files: row.files, copied: ago(row.copiedAt),
      gateway: row.gateway ?? row.status ?? "", servers: row.guilds, members: row.members, events: row.events, failed: row.failed,
    })), 100);
  },
  async notices() {
    const { sending, sendingTips = sending, sendingWinBack = false, notices, permissions = [], hidden = [], placement = [], schedulePauses = [], notAdded = [], freeAi, tips = [] } = await get("notices");
    if (asJson) return void console.log(JSON.stringify({ sending, sendingTips, sendingWinBack, notices, permissions, hidden, placement, schedulePauses, notAdded, ...(freeAi ? { freeAi } : {}), tips }, null, 2));
    console.log(`Owner notices: sending is ${sending ? "ON" : "off (OWNER_NOTICES=off)"}. Nothing is sent by this command.`);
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
    table(`${permissions.length} bots whose sends Discord refuses for Missing Permissions, due a notice now`, permissions.map((notice: any) => ({
      user: `${notice.user.name ?? "?"} (${notice.user.id})${notice.user.optedOut ? " opted out" : ""}`, bot: `@${notice.bot.name}`, refused: notice.refused, since: ago(notice.since),
      channels: notice.channels.join(", "), permission: notice.permission,
      dm: notice.dm.state === "would_send" ? `would send; ${notice.dm.reach.likely ? "likely reachable" : "likely NOT reachable"}: ${notice.dm.reach.why}` : `${notice.dm.state}${notice.dm.result ? `: ${notice.dm.result}` : ""}`,
      email: notice.email.state === "no_email" ? "no email" : `${notice.email.state} ${notice.email.address}${notice.email.result ? `: ${notice.email.result}` : ""}`,
    })), 90);
    if (permissions[0]) console.log(`\n--- message (missing permissions, for @${permissions[0].bot.name}) ---\nSubject (email): ${permissions[0].message.subject}\n\n${permissions[0].message.text}`);
    table(`${hidden.length} bots added to channels their app can't view, due a notice now`, hidden.map((notice: any) => ({
      user: `${notice.user.name ?? "?"} (${notice.user.id})${notice.user.optedOut ? " opted out" : ""}`, bot: `@${notice.bot.name}`, since: ago(notice.since),
      channels: notice.channels.join(", "),
      dm: notice.dm.state === "would_send" ? `would send; ${notice.dm.reach.likely ? "likely reachable" : "likely NOT reachable"}: ${notice.dm.reach.why}` : `${notice.dm.state}${notice.dm.result ? `: ${notice.dm.result}` : ""}`,
      email: notice.email.state === "no_email" ? "no email" : `${notice.email.state} ${notice.email.address}${notice.email.result ? `: ${notice.email.result}` : ""}`,
    })), 90);
    if (hidden[0]) console.log(`\n--- message (channels it can't view, for @${hidden[0].bot.name}) ---\nSubject (email): ${hidden[0].message.subject}\n\n${hidden[0].message.text}`);
    table(`${placement.length} published bots with nowhere to answer, due a notice now (once per bot)`, placement.map((notice: any) => ({
      user: `${notice.user.name ?? "?"} (${notice.user.id})${notice.user.optedOut ? " opted out" : ""}`, bot: `@${notice.bot.name}`, why: notice.kind, live: ago(notice.since),
      dm: notice.dm.state === "would_send" ? `would send; ${notice.dm.reach.likely ? "likely reachable" : "likely NOT reachable"}: ${notice.dm.reach.why}` : `${notice.dm.state}${notice.dm.result ? `: ${notice.dm.result}` : ""}`,
      email: notice.email.state === "no_email" ? "no email" : `${notice.email.state} ${notice.email.address}${notice.email.result ? `: ${notice.email.result}` : ""}`,
    })), 90);
    if (placement[0]) console.log(`\n--- message (${placement[0].kind}, for @${placement[0].bot.name}) ---\nSubject (email): ${placement[0].message.subject}\n\n${placement[0].message.text}`);
    for (const [label, entries] of [["Paused schedules", schedulePauses], ["Add to channel", notAdded]] as const) {
      table(`${label}: ${entries.length} notices due`, entries.map((notice: any) => ({
        user: notice.user.id, bot: `@${notice.bot.name}`, since: ago(notice.since), dm: notice.dm.state, email: notice.email.state,
      })), 90);
      if (entries[0]) console.log(`\n${label} — ${entries[0].message.subject}\n${entries[0].message.text}`);
    }
    // Paid credits on (docs/paid-credits.md): bots that used their free AI today. Absent while they are off.
    if (freeAi) {
      table(`Free AI used today: ${freeAi.length} notices due (once a bot a day; owners holding credits skipped)`, freeAi.map((notice: any) => ({
        user: notice.user.id, bot: `@${notice.bot.name}`, credits: notice.credits ?? "unread", dm: `${notice.dm.state}${notice.dm.result ? `: ${notice.dm.result}` : ""}`, email: notice.email.state,
      })), 90);
      if (freeAi[0]) console.log(`\nFree AI used — ${freeAi[0].message.subject}\n${freeAi[0].message.text}`);
    }
    if (sending && !sendingTips) console.log("\nFirst-real-users tips: off (OWNER_TIPS=off).");
    table(`${tips.length} first-real-users tips due in the next day (the day-3 follow-up at the owner's usual hour; the first user besides the owner, held in their quiet hours; one a day per owner)`, tips.map((tip: any) => ({
      kind: tip.kind, user: `${tip.user.name ?? "?"} (${tip.user.id})${tip.user.optedOut ? " tips off" : ""}`, bot: `@${tip.bot.name}`, due: tip.due, quiet: tip.quiet ? "yes" : "", email: tip.email ?? "no email",
    })), 90);
    if (tips.some((tip: any) => tip.kind === "win_back") && !sendingWinBack) console.log("\nWin-backs (win_back): listed only, not sent (MCP_WIN_BACK is not on).");
    for (const kind of ["follow_up", "first_user", "win_back"]) {
      const tip = tips.find((entry: any) => entry.kind === kind);
      if (tip) console.log(`\n--- message (${kind}, for @${tip.bot.name}; the email's, the DM says the same with buttons) ---\nSubject (email): ${tip.message.subject}\n\n${tip.message.text}`);
    }
  },
  async heal() {
    if (attempts) {
      const body = await get(`heal/attempts?since=${encodeURIComponent(since || "7d")}`);
      if (asJson) return void console.log(JSON.stringify(body, null, 2));
      return void console.log(healAttemptsReport(body));
    }
    if (show) {
      const { attempt } = await get(`heal/attempts/${encodeURIComponent(show)}`);
      if (asJson) return void console.log(JSON.stringify(attempt, null, 2));
      return void console.log(healAttemptReport(attempt));
    }
    if (!dry) die("usage: scripts/ops.ts heal --dry [--since 3d] | --attempts [--since 7d] | --show <id> (docs/operations/self-heal.md)");
    const body = await get(`heal?since=${encodeURIComponent(since || "3d")}`);
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    console.log(healReport(body));
  },
  async triage() {
    const body = await get(`triage?since=${encodeURIComponent(since || "24h")}`);
    if (asJson) return void console.log(JSON.stringify(body, null, 2));
    kv({
      mode: body.mode === "on" ? "ON (writes to GitHub)" : body.mode, repo: body.repo, digest: body.digest, "last tick": `${ago(body.state.tickedAt)}${body.state.tickFailure ? `: ${body.state.tickFailure} (since ${ago(body.state.tickFailedAt)})` : ""}`, "spend day": body.state.spendDay?.slice(0, 10),
      breaker: body.state.breakerUntil ? `OPEN until ${body.state.breakerUntil} (${body.state.githubFailures} GitHub failures)` : "closed", issues: `${body.state.openIssues} open of ${body.state.issues}`,
      ...(body.state.pending ? { "waiting for an issue": `${body.state.pending} (filed as the caps allow: a few a run, by later ticks)` } : {}),
      ...(body.state.dryRunOpen ? { "dry run's open": `${body.state.dryRunOpen} would-be issues with no real one (the dry run's record; any still warranted is among those waiting)` } : {}),
      ...(body.state.labelsMissing?.length ? { "labels missing": `${body.state.labelsMissing.join(", ")} (GitHub refused to make them; issues are filed without them)` } : {}),
      "issue line": `a user's fault: ${body.thresholds.userFaultBots} bots, or one for ${body.thresholds.userFaultHours} h; reopens within ${body.thresholds.recurDays} d`,
      ...(body.thresholds.signalPeople ? { "signal line": `a product signal: ${body.thresholds.signalPeople} people or bots in 24 h, or one lasting ${body.thresholds.signalHours} h; closes after ${body.thresholds.signalQuietHours} h quiet` } : {}),
    });
    const issueOf = (issue: any) => issue ? `${issue.state}${issue.number ? ` #${issue.number}` : body.mode === "on" ? "" : " (dry)"}: ${issue.title}${issue.recurrences ? ` (recurred ${issue.recurrences}x)` : ""}` : "-";
    table(`${body.problems.length} problems (issues are problems; findings are occurrences)`, body.problems.map((problem: any) => ({
      problem: problem.key, class: problem.class, open: problem.open, bots: problem.affected, all: problem.occurrences, oldest: ago(problem.oldest_open), issue: issueOf(problem.issue), next: problem.next,
    })), 70);
    if (body.others.length) table("feature themes, reports and other issues", body.others.map((other: any) => ({ key: other.key, requesters: other.requesters, issue: issueOf(other.issue), next: other.next })), 90);
    for (const entry of [...body.problems, ...body.others].filter((entry: any) => entry.issue?.status)) {
      console.log(`\nstatus of ${entry.key}: ${entry.issue.status}${entry.issue.status_paths?.length ? ` (${entry.issue.status_paths.join(", ")})` : ""}${entry.issue.status_note ? `: ${entry.issue.status_note}` : ""}`);
    }
    for (const note of body.notes ?? []) {
      console.log(`\n--- note for the ${note.requesters.length} who asked for ${note.key} (${note.requesters.join(", ")}); kept here only, nothing is sent ---\n${note.note}`);
    }
    table(`${body.occurrences.length} open occurrences of users' faults (a draft is kept here only: nothing is sent)`, body.occurrences.map((occurrence: any) => ({
      problem: occurrence.problem, bot: occurrence.bot_name ? `@${occurrence.bot_name}` : occurrence.bot ?? occurrence.finding, owner: occurrence.owner, since: ago(occurrence.opened_at), times: occurrence.count,
      draft: occurrence.draft ? `yes, ${ago(occurrence.drafted_at)}` : "none",
    })), 60);
    for (const occurrence of body.occurrences.filter((entry: any) => entry.draft)) {
      console.log(`\n--- draft reply for ${occurrence.bot_name ? `@${occurrence.bot_name}` : occurrence.finding}'s owner (${occurrence.owner ?? "?"}; ${occurrence.problem}) ---\n${occurrence.draft}`);
    }
    if (body.replies) {
      table(`${body.replies.length} reports with no reply from the team after an hour (the last 7 days, oldest first); a draft is sent only by: scripts/ops.ts reply <id> --draft`, body.replies.map((entry: any) => ({
        id: entry.report, at: ago(entry.at), kind: entry.kind, user: entry.user ? `${entry.user.name} (${entry.user.id})` : "(gone)", summary: entry.summary, draft: entry.draft ? `yes, ${ago(entry.draftedAt)}` : "none",
      })), 80);
      for (const entry of body.replies.filter((reply: any) => reply.draft)) console.log(`\n--- draft reply to ${entry.report} (${entry.kind}: ${entry.summary}) ---\n${entry.draft}`);
    }
    if (body.safety) {
      const { breakers, refusals, flagged, flaggedTotal, raised = [] } = body.safety;
      console.log(`\nabuse and safety (ops only, never on GitHub): ${breakers.length} moderation breakers and ${refusals.length} provider refusals in 24 h, ${flaggedTotal} bots flagged for a look, ${raised.length} bots with raised safety limits`);
      for (const row of breakers) console.log(`  breaker   ${row.bot_name ? `@${row.bot_name}` : row.finding} (${row.bot ?? "-"}) ${row.problem} ${row.resolved_at ? `lifted ${ago(row.resolved_at)}` : `tripped ${ago(row.opened_at)}`}, ${row.count}x`);
      for (const row of refusals) console.log(`  refusal   ${row.summary}`);
      for (const row of flagged) console.log(`  flagged   ${row.bot_name ? `@${row.bot_name}` : row.bot} (${row.bot}, owner ${row.owner}): ${(row.reasons ?? []).join(", ") || row.status}`);
      for (const row of raised) console.log(`  raised    ${row.bot_name ? `@${row.bot_name}` : row.bot} (${row.bot}, owner ${row.owner}, set by ${row.set_by} ${ago(row.set_at)}): ${row.raised}`);
    }
    table(`${body.writes.length} writes in the last ${since || "24h"} (newest first)`, body.writes.map((write: any) => ({
      at: ago(write.at), action: write.action, outcome: write.outcome, key: write.key, issue: write.issue ? `#${write.issue}` : "-",
      what: write.reason ?? write.detail?.title ?? write.detail?.subject ?? write.detail?.comment ?? write.detail?.draft ?? write.detail?.note ?? (write.detail?.status ? `${write.detail.status}${write.detail.pr ? ` in #${write.detail.pr}` : ""} ${(write.detail.paths ?? []).join(", ")}` : undefined) ?? (write.detail?.labels ? write.detail.labels.join(", ") : ""),
    })), 90);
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
    if (!to || (fromDraft ? text : !text)) die("usage: scripts/ops.ts reply <report id|user id|user name> \"<text>\" [--as <name>], or scripts/ops.ts reply <report id> --draft [--as <name>]");
    const { message } = await get("reply", { method: "POST", body: fromDraft ? { to, draft: true, author: author() } : { to, text, author: author() } });
    if (asJson) return void console.log(JSON.stringify(message, null, 2));
    console.log(`Saved ${message.id} for ${message.user.name} (${message.user.id})${message.report ? `, about report ${message.report.id}: ${message.report.summary}` : ""}.`);
    if (fromDraft) console.log(`The draft, as it was saved:\n${message.text}\n`);
    console.log("Nothing was sent and no AI ran. They see it as the camel team's the next time they open camel-builder (web: when the chat loads; DM: before camel-builder's next reply), and camel-builder gets it with their next message. Track it with: scripts/ops.ts reports");
  },
};

const run = commands[command ?? ""];
if (!run) die(`usage: scripts/ops.ts <${Object.keys(commands).join("|")}> [--json]\nSee docs/operations/observability.md.`);
await run();
