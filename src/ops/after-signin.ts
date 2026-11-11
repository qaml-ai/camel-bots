import type { Db } from "../db.ts";
import { APP_ERROR_REASONS, APP_ERROR_STAGES } from "../shared/app-start.ts";
import { CREATE_FLOW_STEPS } from "../shared/create-flow-steps.ts";
import { OAUTH_STEPS } from "../api/oauth-counts.ts";
import { flowStepSql, SIGNUP_SOURCE_SQL, TEAM_SQL } from "./queries.ts";

/**
 * Where a new account went after signing up (docs/operations/observability.md, "After a sign-up"): where it came from
 * (its source, SIGNUP_SOURCE_SQL: the one definition every sign-up count reads), how its sign-in went (its first
 * signin_completed event: where it went, where it started, whether it came back to the same browser, which kinds of
 * browser), whether the web app then started (users.app_booted_at, the app_booted event) or failed (app_error events),
 * the MCP consent page's Allow or Deny and a finished connection for the ChatGPT app (mcp_grants, or its messages to
 * camel-builder once a grant is gone), and the furthest create-flow step. The watcher's funnel_drop says it in its
 * summary (`stoppedAt`), and the ops connector's after_signin tool counts it. Read from ops_events, kept 14 days.
 */

/** Why a new account that built nothing stopped, as a code (`stoppedAt`); `built` for one that built. */
export const STOPPED = [
  "built", "create_flow", "discord_dm", "mcp_left", "mcp_denied", "mcp_unfinished", "mcp_unused", "install", "dashboard",
  "app_no_step", "app_failed", "other_browser", "app_never", "unknown",
] as const;
export type Stopped = (typeof STOPPED)[number];

/** Sources (SIGNUP_SOURCE_SQL) of accounts made through an MCP client's sign-in, and of those made in Discord. */
const MCP_SOURCES = ["chatgpt", "codex", "mcp"];
const DISCORD_SOURCES = ["discord-dm", "camel-create"];

type SigninDetail = { to?: string; started?: string | null; sameBrowser?: boolean; confirmed?: boolean; device?: string; inApp?: string | null; startDevice?: string | null; startInApp?: string | null };
type BootDetail = { page?: string; device?: string; inApp?: string | null };
type ErrorDetail = { stage?: string; reason?: string; page?: string; device?: string; inApp?: string | null; error?: string };

/** One account's facts after signing up, as AFTER_SIGNUP_COLUMNS reads them. */
export interface AfterSignup {
  source: string; signin: SigninDetail | null; webSignin: boolean; appBootedAt: Date | null; boot: BootDetail | null;
  appErrors: number; appError: ErrorDetail | null; mcpConsent: boolean | null; mcpConnected: boolean;
  termsVia: string | null; flowStep: string | null; built: boolean;
}

/**
 * The columns of AfterSignup for user `u` (users u): `steps` is the parameter holding CREATE_FLOW_STEPS (flowStepSql).
 * `signin`: the sign-in that made the account, if one did; `web_signin`: any sign-in with Discord on the website since
 * it was made (a DM-made account's later one). `built`: they messaged camel-builder (anywhere, any day), or have a bot.
 * Each event lookup is one person's, of one kind, since the account was made (the index ops_events_after_signin,
 * migrations/115).
 */
export const AFTER_SIGNUP_COLUMNS = (steps: string) => `
  ${SIGNUP_SOURCE_SQL("u")} as source,
  (select e.detail from ops_events e where e.subject = u.id and e.kind = 'signin_completed' and e.at >= u.created_at and (e.detail->>'isNew')::boolean order by e.id limit 1) as signin,
  exists (select 1 from ops_events e where e.subject = u.id and e.kind = 'signin_completed' and e.at >= u.created_at) as web_signin,
  u.app_booted_at,
  (select e.detail from ops_events e where e.subject = u.id and e.kind = 'app_booted' and e.at >= u.created_at order by e.id limit 1) as boot,
  (select count(*)::int from ops_events e where e.subject = u.id and e.kind = 'app_error' and e.at >= u.created_at) as app_errors,
  (select e.detail from ops_events e where e.subject = u.id and e.kind = 'app_error' and e.at >= u.created_at order by e.id desc limit 1) as app_error,
  (select (e.detail->>'allowed')::boolean from ops_events e where e.subject = u.id and e.kind = 'mcp_consent' and e.at >= u.created_at and e.detail->>'resource' = 'bots' order by e.id desc limit 1) as mcp_consent,
  (exists (select 1 from mcp_grants g where g.owner = u.id and g.resource = 'bots')
    or exists (select 1 from builder_daily d where d.owner = u.id and d.source = 'mcp')) as mcp_connected,
  (select t.via from terms_agreements t where t.user_id = u.id order by t.agreed_at limit 1) as terms_via,
  ${flowStepSql(steps)} as flow_step,
  (exists (select 1 from builder_daily d where d.owner = u.id) or exists (select 1 from builder_sends s where s.source <> 'heal' and s.owner = u.id)
    or exists (select 1 from builder_dm_turns t where t.owner = u.id) or exists (select 1 from app_bots b where b.owner = u.id)) as built`;

/** A row with AFTER_SIGNUP_COLUMNS as AfterSignup. */
export const afterSignupOf = (row: Record<string, unknown>): AfterSignup => ({
  source: (row.source as string | null) ?? "direct", signin: (row.signin as SigninDetail | null) ?? null,
  webSignin: !!row.web_signin, appBootedAt: (row.app_booted_at as Date | null) ?? null, boot: (row.boot as BootDetail | null) ?? null,
  appErrors: (row.app_errors as number) ?? 0, appError: (row.app_error as ErrorDetail | null) ?? null,
  mcpConsent: (row.mcp_consent as boolean | null) ?? null, mcpConnected: !!row.mcp_connected,
  termsVia: (row.terms_via as string | null) ?? null, flowStep: (row.flow_step as string | null) ?? null, built: !!row.built,
});

/**
 * Only words of ours reach the summary (it is emailed, and the triage agent writes it to GitHub): a value is kept when
 * it is one of `known`, else "?". The browser's own text (an error's message) stays in the detail.
 */
const ours = <T extends string>(value: unknown, known: readonly T[]): T | "?" => known.includes(value as T) ? value as T : "?";
const DEVICES = ["phone", "tablet", "desktop", "unknown"] as const;
const IN_APPS = ["discord", "instagram", "facebook", "tiktok", "snapchat", "twitter", "reddit", "line", "wechat", "webview"] as const;
const MCP_NAMES: Record<string, string> = { chatgpt: "the ChatGPT app", codex: "Codex", mcp: "an MCP client" };

/** A browser's kind in words: "phone", "phone, instagram's browser". */
export const browserWords = (device: unknown, inApp: unknown) => {
  const app = inApp ? ours(inApp, IN_APPS) : null;
  return `${device ? ours(device, DEVICES) : "unknown device"}${app ? `, ${app === "webview" ? "an app's built-in" : `${app}'s`} browser` : ""}`;
};

/**
 * Where an account stopped after signing up: a code, and the words for the funnel_drop summary (ours only: never an
 * error's message, which stays in the detail). In order: it built; made in camelBot's DMs (by its source, or a first
 * sign-in on the website that didn't make it), and whether they came to the website later; made for an MCP client
 * (left on its Connect page, pressed Deny, allowed but the connection never finished, or connected and not used yet):
 * never worded as a web sign-up's; signed in from a dashboard link; the create flow's furthest step; signed in from
 * an install link; the web app started but the create flow never said so; it failed to start; the sign-in came back
 * in another browser and the app never started; it never started; unknown (an account from before this was recorded).
 */
export function stoppedAt(after: AfterSignup): { code: Stopped; text: string } {
  const { signin, boot } = after;
  const booted = after.appBootedAt !== null;
  const opened = booted ? `; opened the web app later (${browserWords(boot?.device, boot?.inApp)})` : "; never opened the web app";
  const step = after.flowStep ? ours(after.flowStep, CREATE_FLOW_STEPS) : null;
  if (after.built) return { code: "built", text: "built something" };
  if (DISCORD_SOURCES.includes(after.source) || (!signin && after.webSignin)) {
    const later = step ? `; signed in on the website later and stopped at the create flow's ${step} step` : booted ? opened
      : after.webSignin ? "; signed in on the website later, but the web app never started" : " and never signed in on the website";
    return { code: "discord_dm", text: `made in camelBot's DMs${later}` };
  }
  if (MCP_SOURCES.includes(after.source) || signin?.to === "mcp") {
    const client = MCP_NAMES[after.source] ?? MCP_NAMES.mcp;
    const then = step ? `; stopped at the create flow's ${step} step on the website later` : opened;
    if (after.mcpConsent === null && !after.mcpConnected) return { code: "mcp_left", text: `signed in for ${client} and left its Connect page${then}` };
    if (after.mcpConsent === false) return { code: "mcp_denied", text: `signed in for ${client} and pressed Deny${then}` };
    if (!after.mcpConnected) return { code: "mcp_unfinished", text: `allowed ${client}, but it never finished connecting${then}` };
    return { code: "mcp_unused", text: `connected ${client} and hasn't asked it for anything yet${then}` };
  }
  if (signin?.to === "dashboard") return { code: "dashboard", text: "signed in from a bot's dashboard link and has not built anything" };
  if (step) return { code: "create_flow", text: `stopped at the create flow's ${step} step` };
  if (signin?.to === "install" && !booted) return { code: "install", text: "signed in from a bot's install link and never opened the web app" };
  const failed = after.appError ? `${ours(after.appError.stage, APP_ERROR_STAGES)} ${ours(after.appError.reason, APP_ERROR_REASONS)}` : null;
  if (booted) {
    return { code: "app_no_step", text: `the web app started (${browserWords(boot?.device, boot?.inApp)}) but the create flow never reported a step${failed ? `; a page failed (${failed})` : ""}` };
  }
  if (after.appErrors > 0) return { code: "app_failed", text: `the web app didn't start (${failed}; ${browserWords(after.appError?.device, after.appError?.inApp)})` };
  if (!signin?.to) return { code: "unknown", text: "no create-flow step recorded" };
  const moved = signin.startDevice && (signin.startDevice !== signin.device || (signin.startInApp ?? null) !== (signin.inApp ?? null));
  const where = `${browserWords(signin.device, signin.inApp)}${moved ? `; started on ${browserWords(signin.startDevice, signin.startInApp)}` : ""}`;
  if (!signin.sameBrowser) return { code: "other_browser", text: `the sign-in came back in another browser than it started in, and the web app never started (${where})` };
  return { code: "app_never", text: `the web app never started after sign-in (${where})` };
}

/** The detail funnel_drop and after_signin give for an account: AfterSignup as plain JSON, and its `stopped` code. */
export const afterSignupDetail = (after: AfterSignup) => ({
  source: after.source, signin: after.signin, webSignin: after.webSignin,
  appStarted: after.appBootedAt?.toISOString() ?? null, appStartedOn: after.boot,
  appErrors: after.appErrors, appError: after.appError, mcpConsent: after.mcpConsent === null ? null : after.mcpConsent ? "allowed" : "denied",
  mcpConnected: after.mcpConnected, termsVia: after.termsVia, stopped: stoppedAt(after).code,
});

/**
 * The after_signin tool: accounts made in the last `days` days outside the team, counted by where they came from and
 * where they stopped (rows: source, to, started, same_browser, device, in_app, stopped, accounts), most first; up to
 * `limit` of those that built nothing, newest first (stalled), each with its facts and the words for where it stopped;
 * and every sign-in of those days outside the team, new account or not (signins), by the kinds of browser it started
 * and finished in: how many signed in (completed), how many of those came back to another browser (other_browser),
 * how many of those the person finished on "Finish signing in here?" (confirmed), and how many were held there
 * (held; held minus confirmed never finished, or not yet). And the MCP OAuth server's steps (connects: mcp_oauth, each
 * node's hourly counts, src/api/oauth-counts.ts) by the UTC day of the hour counted, client, step and outcome, over the
 * last `days` whole UTC days (today's so far included): everyone's, the team's too, but its operations connector where
 * that is known.
 */
export async function afterSignin(db: Db, team: string[], days: number, limit = 40) {
  const { rows } = await db.query(`
    select u.id, u.name, u.created_at, u.signup_ref, ${AFTER_SIGNUP_COLUMNS("$3")}
    from users u
    where u.created_at > now() - make_interval(days => $2) and not ${TEAM_SQL("u.id")}
    order by u.created_at desc`, [team, days, [...CREATE_FLOW_STEPS]]);
  type Group = { source: string; to: string | null; started: string | null; same_browser: boolean | null; device: string | null; in_app: string | null; stopped: Stopped; accounts: number };
  const groups = new Map<string, Group>();
  const stalled: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    const after = afterSignupOf(row), stopped = stoppedAt(after), signin = after.signin;
    const group = {
      source: after.source, to: signin?.to ?? null, started: signin?.started ?? null, same_browser: signin?.sameBrowser ?? null,
      device: signin?.device ?? null, in_app: signin?.inApp ?? null, stopped: stopped.code,
    };
    const key = JSON.stringify(group);
    groups.set(key, { ...group, accounts: (groups.get(key)?.accounts ?? 0) + 1 });
    if (!after.built && stalled.length < limit) {
      stalled.push({ id: row.id, name: row.name, joined: (row.created_at as Date).toISOString(), ref: row.signup_ref ?? null, ...afterSignupDetail(after), flow_step: after.flowStep, where: stopped.text });
    }
  }
  const { rows: signins } = await db.query(`
    select e.detail->>'startDevice' as start_device, e.detail->>'startInApp' as start_in_app, e.detail->>'device' as device, e.detail->>'inApp' as in_app,
      (count(*) filter (where e.kind = 'signin_completed'))::int as completed,
      (count(*) filter (where e.kind = 'signin_completed' and not (e.detail->>'sameBrowser')::boolean))::int as other_browser,
      (count(*) filter (where e.kind = 'signin_completed' and coalesce((e.detail->>'confirmed')::boolean, false)))::int as confirmed,
      (count(*) filter (where e.kind = 'signin_held'))::int as held
    from ops_events e
    where e.kind in ('signin_completed', 'signin_held') and e.at > now() - make_interval(days => $2) and e.detail ? 'to' and not ${TEAM_SQL("e.subject")}
    group by 1, 2, 3, 4
    order by count(*) desc, 1, 2, 3, 4`, [team, days]);
  // Whole UTC days (today's so far and the `days` - 1 before), so the oldest isn't cut part way and read as a drop. An
  // hour's event is written once it is over (or at a drain, during it): never before the hour it counts.
  const { rows: connects } = await db.query(`
    select left(e.detail->>'hour', 10) as day, c->>'client' as client, c->>'step' as step, c->>'outcome' as outcome, sum((c->>'count')::int)::int as count
    from ops_events e cross join lateral jsonb_array_elements(e.detail->'counts') c
    where e.kind = 'mcp_oauth' and e.at >= date_trunc('day', now(), 'UTC') - make_interval(days => $1 - 1)
      and (e.detail->>'hour')::timestamptz >= date_trunc('day', now(), 'UTC') - make_interval(days => $1 - 1)
    group by 1, 2, 3, 4
    order by 1 desc, 2, array_position($2::text[], c->>'step'), 5 desc, 4`, [days, [...OAUTH_STEPS]]);
  return { rows: [...groups.values()].sort((a, b) => b.accounts - a.accounts), stalled, signins, connects };
}
