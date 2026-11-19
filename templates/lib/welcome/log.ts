// The join log (off until staff pick a Join log channel): lines are kept as they happen and posted together at most
// once a minute (a `log` timer, set by the first unposted line and never moved), 10 a post and one line for the rest,
// so a raid of 300 is a few messages. The most useful lines go first (raids and waves, hidden names, roles it couldn't
// give). With the logs module's server log showing every join and leave (its joinLog is "all"), the plain joined and left
// lines are left out here and welcome's own notes stay. To log something new, call logLine with a kind of your own.
import type { Ctx, InteractionEvent } from "camel-bots";
import { formatNumber, plural, privately } from "../core/index.ts";
import { COPY } from "./config.ts";
import type { WelcomeCore, WelcomeSettings } from "./settings.ts";
import { LOG_READ, addLogLine, dropLogLines, getJoin, getState, setState, waitingLogLines, writeState, type LogLine } from "./store.ts";
import { box, button, kept, text, type Part } from "./cards.ts";
import { welcome } from "./batch.ts";

const MINUTE = 60_000;
/** Lines a post shows; the rest are one summary line. */
const SHOWN = 10;
/** Kinds in the order a post shows them. "new" is the joined line of an account under a week old. */
const ORDER = ["raid", "wave", "hidden", "role", "back", "new", "joined", "left"];
/** The plain lines the logs module's server log takes over when it shows every join and leave. */
const PLAIN = ["joined", "new", "left"];

/** "2 hours", "3 days", "4 years": how long, in its largest unit. */
export function howLong(ms: number): string {
  const units: Array<[string, number]> = [["year", 365 * 86_400_000], ["month", 30 * 86_400_000], ["day", 86_400_000], ["hour", 3_600_000], ["minute", MINUTE]];
  const [unit, size] = units.find(([, length]) => ms >= length) ?? ["second", 1_000];
  return plural(Math.max(1, Math.floor(ms / size)), unit);
}

/** The joined line: how old their account is (from its id; ⚠️ under a week), and their member number when known. */
export function joinedLine(user: string, number: number | null): { kind: string; line: string } {
  const age = Date.now() - (Number(BigInt(user) >> 22n) + 1_420_070_400_000);
  const line = `📥 <@${user}> joined. Their account is ${howLong(age)} old.${number ? ` Member #${formatNumber(number)}.` : ""}`;
  return age < 7 * 86_400_000 ? { kind: "new", line: `⚠️ ${line}` } : { kind: "joined", line };
}

/** Keep a line for the log's next post (nothing without a Join log channel). `user` "" for a line about many. */
export async function logLine(ctx: Ctx, core: WelcomeCore, guild: string, settings: WelcomeSettings, kind: string, user: string, line: string): Promise<void> {
  if (!settings.logChannel) return;
  if (PLAIN.includes(kind) && (await core.module("logs")?.joinLog(guild)) === "all") return;
  const now = Date.now();
  await addLogLine(ctx, guild, { at: now, user_id: user, kind, line });
  const state = await getState(ctx, guild);
  if (state.logDue !== null) return;
  const due = Math.max(now + 1_000, state.lastLog + MINUTE);
  await writeState(ctx, guild, state, { logDue: due });
  await core.timers.set({ guild, kind: "log", key: guild, when: new Date(due) });
}

/**
 * The `log` timer: one post of what waits, most useful first. The lines it posted are dropped once it has gone out, so
 * Discord saying wait leaves them for the next try (a minute on), and lines past what one post reads wait for the next.
 */
export async function postLog(ctx: Ctx, core: WelcomeCore, guild: string): Promise<void> {
  const settings = await core.settings(guild);
  const lines = await waitingLogLines(ctx, guild);
  const last = lines[lines.length - 1];
  const now = Date.now();
  await setState(ctx, guild, { logDue: null, lastLog: now });
  if (!last) return;
  let again = lines.length >= LOG_READ;
  if (settings.logChannel) {
    const rank = (kind: string) => (ORDER.includes(kind) ? ORDER.indexOf(kind) : ORDER.length);
    const sorted = [...lines].sort((a, b) => rank(a.kind) - rank(b.kind) || a.at - b.at);
    const posted = await core.post({ guild, channel: settings.logChannel, purpose: "join-log" }, box(logParts(sorted)));
    if (!posted.ok && posted.problem === "busy") again = true;
    else await dropLogLines(ctx, guild, last);
  } else await dropLogLines(ctx, guild, last);
  if (!again) return;
  await setState(ctx, guild, { logDue: now + MINUTE });
  await core.timers.set({ guild, kind: "log", key: guild, when: MINUTE });
}

/** 10 lines (each hidden name with its Welcome them by name button), then the rest in one line. */
function logParts(lines: readonly LogLine[]): Part[] {
  const parts: Part[] = [];
  let plain: string[] = [];
  const flush = () => { if (plain.length) parts.push(text(plain.join("\n"))); plain = []; };
  for (const line of lines.slice(0, SHOWN)) {
    if (line.kind !== "hidden") { plain.push(line.line); continue; }
    flush();
    parts.push({ type: "section", text: line.line, accessory: button(`welcome:log:name:${line.user_id}`, "Welcome them by name") });
  }
  const rest = lines.slice(SHOWN);
  const young = rest.filter(line => line.kind === "new").length;
  if (rest.length) plain.push(`🌊 And ${formatNumber(rest.length)} more.${!young ? "" : young === 1 ? " 1 of their accounts is under a week old." : ` ${formatNumber(young)} of their accounts are under a week old.`}`);
  flush();
  return parts;
}

/** Staff (the General page's roles, the owner), or anyone with Manage Server. */
async function mayName(ctx: Ctx, core: WelcomeCore, guild: string, user: string, roles: readonly string[]): Promise<boolean> {
  return (await core.isStaff(guild, user, roles)) || ((await ctx.discord.memberPermissions(guild, user)) ?? []).includes("manageServer");
}

/** "Welcome them by name" on a hidden name's line: staff only; posts their normal card (pinging them once). */
export async function welcomeByName(event: InteractionEvent, ctx: Ctx, core: WelcomeCore, user: string): Promise<void> {
  const { text } = await nameThem(ctx, core, event.guild!, event.user.id, user);
  await kept(() => ctx.reply(privately(text)));
}

/** Staff's check and welcome, shared by callers that already know the server and acting user. */
export async function nameThem(ctx: Ctx, core: WelcomeCore, guild: string, presser: string, user: string): Promise<{ ok: boolean; text: string }> {
  const member = await core.member(guild, presser);
  const join = await getJoin(ctx, guild, user);
  const refused = !(await mayName(ctx, core, guild, presser, member?.roles ?? [])) ? COPY.staffOnly
    : !join ? "That was too long ago to change now."
    : join.left_at !== null ? "They left, so there's nobody to welcome now."
    : join.state !== "hidden" ? "They've been welcomed by name already." : "";
  if (!refused && join) await welcome(ctx, core, guild, { id: user, name: join.name, avatar: join.avatar }, join.joined_at, { named: true });
  return { ok: !refused, text: refused || "Done. I welcomed them by name." };
}
