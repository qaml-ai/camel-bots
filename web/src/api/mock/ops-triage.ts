import type { OpsBot, OpsFinding, OpsReport, OpsTriage, OpsTriageError, OpsTriageIssue, OpsTriageOccurrence, OpsTriageOther, OpsTriageProblem, OpsTriageRow } from "../types";

/**
 * The alert-triage agent's record in mock mode (`triage`, `triage_problem`), shaped as the tools answer it: problems
 * from the mock's bots (Sable's failing ones, the two own apps that need a new token), one with an issue a person
 * labelled by-design, one a person closed, some below the line for an issue, and three themes from the mock's issue
 * reports. `dry`: the dry run's (no numbers, no links). The texts are made up, as the agent might write them.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const REPO = "qaml-ai/camel-bots";
const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());

interface Fixture {
  key: string;
  class: string;
  check: string | null;
  severity: string | null;
  next: string;
  /** Its issue: null for none. */
  issue: { number: number; state: string; labels: string[]; title: string; body: string; openedHours: number; closedHours?: number; closedBy?: "person" | "agent"; held?: string; status?: string; statusPr?: number; statusPaths?: string[]; statusNote?: string } | null;
  /** Occurrences: [finding key, bot id or null, summary, opened hours ago, last seen hours ago, resolved hours ago or null, times, drafted]. */
  occurrences?: Array<[finding: string, bot: string | null, summary: string, opened: number, seen: number, resolved: number | null, times: number, drafted: boolean]>;
  errors?: Array<Omit<OpsTriageError, "last_at"> & { hours: number }>;
  /** A theme's requesters: the mock's people by name. */
  requesters?: string[];
}

const HANDLER_BODY = [
  "## What is wrong",
  "Bots' handlers throw `TypeError: Cannot read properties of undefined (reading 'id')` when a slash command runs in a DM: `interaction.guild` is null there.",
  "",
  "## How to see it",
  "- `scripts/ops.ts errors --hours 24`: source handler, reason threw",
  "- The bots below fail on about one event in seven",
  "",
  "## First thing to do",
  "Check `ctx.guild` before reading from it in the starter template, and say so in [the bot guide](https://github.com/qaml-ai/camel-bots/blob/main/docs/bot-authoring.md).",
  "One bot's error quoted <img src=x onerror=alert(1)> from its reply.",
].join("\n");

const FIXTURES: Fixture[] = [
  {
    key: "bot_failures:handler", class: "user_fault", check: "bot_failures", severity: "warn", next: "nothing: its list keeps itself up to date",
    issue: { number: 41, state: "open", labels: ["triage", "user-code"], title: "Bots fail in their handlers: reading the guild in a DM", body: HANDLER_BODY, openedHours: 30 },
    occurrences: [
      ["bot_failures:bot_sable_0", "bot_sable_0", "31 of 210 events failed in the last hour", 30, 0.1, null, 2, true],
      ["bot_failures:bot_sable_1", "bot_sable_1", "12 of 80 events failed in the last hour", 6, 0.2, null, 1, false],
      ["bot_failures:bot_mira_0", "bot_mira_0", "6 of 40 events failed in the last hour", 50, 44, 43, 1, true],
    ],
    errors: [
      { source: "handler", subject: "bot_sable_0", name: null, kind: "interaction", reason: "threw", count: 31, users: null, error: "TypeError: Cannot read properties of undefined (reading 'id')", hours: 0.2 },
      { source: "handler", subject: "bot_sable_1", name: null, kind: "interaction", reason: "threw", count: 12, users: null, error: "TypeError: Cannot read properties of undefined (reading 'id')", hours: 0.3 },
    ],
  },
  {
    key: "http_5xx:api_bots", class: "platform_fault", check: "http_5xx", severity: "critical", next: "comment_issue: it materially changed",
    issue: { number: 45, state: "open", labels: ["triage", "platform-fault", "severity-critical"], title: "API answers 5xx on /api/bots/:id", body: "## What is wrong\n**12 5xx responses** in 10 minutes, all on `GET /api/bots/:id`.\n\n## First thing to do\nRead the node's logs around the first one.", openedHours: 3 },
    occurrences: [["http_5xx:/api/bots/:id", null, "API: 12 5xx responses in 10 min (top: /api/bots/:id)", 3, 0.1, null, 1, false]],
    errors: [{ source: "http_5xx", subject: "/api/bots/:id", name: null, kind: "GET", reason: "502", count: 12, users: null, error: null, hours: 0.1 }],
  },
  {
    key: "app_status:needs_token", class: "user_fault", check: "app_status", severity: "warn",
    next: "nothing: a person labelled its issue by-design on 2026-10-12: it is by design, and nothing is filed or reopened for it until the label is removed",
    issue: { number: 44, state: "open", labels: ["triage", "user-code", "by-design"], title: "Own apps need a new token", body: "Discord refused the token of these own apps. Their owners see it on the token card.", openedHours: 70, held: "by-design" },
    occurrences: [
      ["app_status:app_tamsin", "bot_tamsin_0", "Tamsin's Helper needs a new token", 26, 0.1, null, 1, true],
      ["app_status:app_nico", "bot_nico_1", "Nico Mod needs a new token", 70, 0.1, null, 1, true],
    ],
  },
  {
    key: "builder_tool:deploy_project", class: "platform_fault", check: "builder_tool", severity: "warn", next: "nothing: resolved",
    issue: { number: 39, state: "closed", labels: ["triage", "platform-fault"], title: "camel-builder's deploy_project fails", body: "deploy_project failed for 4 people in an hour.", openedHours: 120, closedHours: 100, closedBy: "person" },
    occurrences: [["builder_tool:deploy_project", null, "deploy_project failed 9 times for 4 people", 120, 101, 100, 1, false]],
  },
  {
    key: "app_gateway:disallowed_intents", class: "user_fault", check: "app_gateway", severity: "warn", next: "draft_reply for each occurrence without one: below the line for an issue", issue: null,
    occurrences: [["app_gateway:app_pixel", "bot_pixelfox_0", "Pixel Bot can't connect: Message Content isn't turned on", 5, 0.1, null, 1, false]],
  },
  {
    key: "silent_bot:stopped", class: "quiet", check: "silent_bot", severity: "warn", next: "nothing: below the line for an issue, drafts written", issue: null,
    occurrences: [["silent_bot:bot_wren_0", "bot_wren_0", "Went quiet after 40 events a day", 20, 1, null, 1, true]],
  },
  {
    key: "alarm:bots-5xx", class: "platform_fault", check: "alarm", severity: "warn", next: "nothing: a brief alarm, over by itself (2 in 24 hours); recorded", issue: null,
    occurrences: [["alarm:us-east-1:bots-5xx", null, "bots-5xx went to ALARM", 9, 8.8, 8.8, 2, false]],
  },
  {
    key: "funnel_drop:no_bot", class: "product_signal", check: "funnel_drop", severity: "warn", next: "nothing: a product signal below the line (2 of 3 people in 24 hours); recorded", issue: null,
    occurrences: [["funnel_drop:u_tove", null, "Signed up 2 days ago and hasn't made a bot", 30, 0.1, null, 1, false], ["funnel_drop:u_sol", null, "Signed up 3 days ago and hasn't made a bot", 50, 0.1, null, 1, false]],
  },
  {
    key: "feature:copy-bot-to-server", class: "feature", check: null, severity: null, next: "draft_requester_note, then close_issue: it shipped", requesters: ["mira", "kit"],
    issue: {
      number: 42, state: "open", labels: ["triage", "feature-request"], title: "Copy a bot into a second server with its settings", openedHours: 240,
      body: "People ask to run the same bot, with its settings, in another server.\n\n- mira asked for it in feedback\n- kit's report mentions it", status: "shipped in #180", statusPr: 180,
      statusPaths: ["web/src/pages/bot/servers.tsx", "src/api/bots.ts"], statusNote: "A bot's Servers page adds it to another server, settings kept",
    },
  },
  {
    key: "report:token-refused", class: "feature", check: null, severity: null, next: "upsert_issue with new requesters when another report is the same theme", requesters: ["tamsin"],
    issue: {
      number: 43, state: "open", labels: ["triage"], title: "Discord refuses a freshly pasted token", openedHours: 18, body: "A token pasted before the app's bot exists is refused by Discord.",
      status: "by-design", statusPaths: ["web/src/components/discord/token-field.tsx"], statusNote: "Discord only issues a working token once the bot is created; the token card says so",
    },
  },
  {
    key: "feature:dark-mode", class: "feature", check: null, severity: null, requesters: ["juno", "ozzie", "lark"],
    next: "set_status: it has no status yet: read the code, then record by-design, shipped (with the pull request), bug or unknown",
    issue: { number: 46, state: "open", labels: ["triage", "feature-request"], title: "A light theme for the web app", body: "Three people asked for a light theme.", openedHours: 40 },
  },
];

const isTheme = (key: string) => /^(?:feature|report):/.test(key);

function issueOf(fixture: Fixture, dry: boolean, now: number): OpsTriageIssue | null {
  const issue = fixture.issue;
  if (!issue) return null;
  const number = dry ? null : issue.number;
  return {
    state: issue.state, number, url: number === null ? null : `https://github.com/${REPO}/issues/${number}`, title: issue.title, labels: issue.labels, recurrences: 0,
    opened_at: iso(now - issue.openedHours * HOUR), commented_at: null, closed_at: issue.closedHours === undefined ? null : iso(now - issue.closedHours * HOUR),
    ...(issue.closedBy === "person" ? { closed_by: "a person", close_reason: "completed" } : {}), ...(issue.held ? { held_label: issue.held } : {}),
    ...(issue.status ? { status: issue.status, status_paths: issue.statusPaths ?? [], status_note: issue.statusNote ?? null } : {}),
  };
}

function occurrencesOf(fixture: Fixture, bots: OpsBot[], now: number): OpsTriageOccurrence[] {
  const at = (hours: number | null) => (hours === null ? null : iso(now - hours * HOUR));
  return (fixture.occurrences ?? []).map(([finding, bot, summary, opened, seen, resolved, times, drafted]) => {
    const known = bots.find((entry) => entry.id === bot);
    return {
      finding, check: fixture.check ?? "", class: fixture.class, severity: fixture.severity ?? "warn", source: finding.startsWith("alarm:") ? "alarm" : "watcher",
      bot, bot_name: known?.name ?? null, owner: known?.owner_id ?? null, summary, first_seen: at(opened), opened_at: at(opened), last_seen: at(seen), resolved_at: at(resolved), count: times, drafted,
    };
  }).sort((a, b) => Number(a.resolved_at !== null) - Number(b.resolved_at !== null) || (b.opened_at ?? "").localeCompare(a.opened_at ?? ""));
}

/** `triage` as the tool answers it: live (`on`), or the dry run's. */
export function triageOf(bots: OpsBot[], dry: boolean, now: number): OpsTriage {
  const rows: OpsTriageRow[] = [];
  const others: OpsTriageOther[] = [];
  for (const fixture of FIXTURES) {
    const issue = issueOf(fixture, dry, now);
    if (isTheme(fixture.key)) {
      others.push({ key: fixture.key, class: fixture.class, requesters: fixture.requesters?.length ?? 0, requester_note: false, issue, next: fixture.next });
      continue;
    }
    const occurrences = occurrencesOf(fixture, bots, now);
    const open = occurrences.filter((entry) => !entry.resolved_at);
    const oldest = open.map((entry) => entry.opened_at!).sort()[0] ?? null;
    rows.push({
      key: fixture.key, class: fixture.class, check: fixture.check ?? "", severity: fixture.severity ?? "warn", open: open.length, affected: new Set(open.map((entry) => entry.bot ?? entry.finding)).size,
      occurrences: occurrences.length, oldest_open: oldest, last_seen: occurrences.map((entry) => entry.last_seen!).sort().at(-1) ?? null,
      undrafted: fixture.class === "user_fault" ? open.filter((entry) => !entry.drafted).length : 0, issue, next: fixture.next,
    });
  }
  const issues = FIXTURES.filter((fixture) => fixture.issue);
  return {
    summary: {
      mode: dry ? "dry-run" : "on", repo: REPO, digest: "email", ticked_at: iso(now - 6 * 60_000), spend_day: new Date(now).toISOString().slice(0, 10), breaker: "closed",
      open_issues: issues.filter((fixture) => fixture.issue!.state === "open").length, issues: issues.length, pending: 0, dry_run_open: dry ? null : 0, labels_missing: [],
    },
    rows: rows.sort((a, b) => a.key.localeCompare(b.key)), others,
  };
}

/** `triage_problem` for one key as the tool answers it, or null (the tool's 404). */
export function triageProblemOf(key: string, from: { bots: OpsBot[]; reports: OpsReport[] }, dry: boolean, now: number): OpsTriageProblem | null {
  const number = /^#?(\d+)$/.exec(key)?.[1];
  const fixture = FIXTURES.find((entry) => (number ? !dry && entry.issue?.number === Number(number) : entry.key === key));
  if (!fixture) return null;
  const triage = triageOf(from.bots, dry, now);
  const row = triage.rows.find((entry) => entry.key === fixture.key);
  const other = triage.others.find((entry) => entry.key === fixture.key);
  const shown = row?.issue ?? other?.issue ?? null;
  const occurrences = occurrencesOf(fixture, from.bots, now);
  const findings: OpsFinding[] = occurrences.filter((entry) => entry.source === "watcher").map((entry, index) => ({
    id: 900 + FIXTURES.indexOf(fixture) * 10 + index, check: entry.check, severity: entry.severity, class: entry.class, summary: entry.summary, state: entry.resolved_at ? "resolved" : "open",
    opened_at: entry.opened_at, last_seen_at: entry.last_seen, resolved_at: entry.resolved_at, emailed: entry.class === "platform_fault",
  }));
  const requesters = new Set((fixture.requesters ?? []).map((name) => `u_${name}`));
  const issue = fixture.issue;
  return {
    key: fixture.key, mode: triage.summary.mode, class: fixture.class, check: fixture.check, open: row?.open ?? null, affected: row?.affected ?? null, occurrence_count: row?.occurrences ?? null,
    oldest_open: row?.oldest_open ?? null, requesters: other?.requesters ?? null, next: fixture.next,
    issue: issue && shown ? {
      number: shown.number, url: shown.url, state: issue.state, labels: issue.labels, severity: fixture.severity, recurrences: 0, opened_at: shown.opened_at, updated_at: shown.opened_at,
      commented_at: null, closed_at: shown.closed_at ?? null, requesters: requesters.size, status: issue.status ? issue.status.split(" ")[0] : null, status_pr: issue.statusPr ?? null,
      status_paths: issue.statusPaths ?? [], status_note: issue.statusNote ?? null, closed_by: issue.closedBy ?? null, close_reason: issue.closedBy ? "completed" : null, held_label: issue.held ?? null,
      title: issue.title, body: issue.body,
    } : null,
    occurrences, findings,
    // The record keeps who asked, not which report: everything they sent from a week before the issue opened.
    reports: isTheme(fixture.key) && issue ? from.reports.filter((report) => report.user_id && requesters.has(report.user_id) && Date.parse(report.at!) > now - (issue.openedHours * HOUR + 7 * DAY)) : [],
    // A handler's error names its bot as the errors tool does.
    errors: (fixture.errors ?? []).map(({ hours, ...entry }) => ({
      ...entry, name: entry.source === "handler" ? (from.bots.find((bot) => bot.id === entry.subject)?.name ?? null) : entry.name, last_at: iso(now - hours * HOUR),
    })),
    error_hours: fixture.errors ? 48 : null,
  };
}
