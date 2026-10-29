// `/ticket queue` (staff, private): the open tickets of the types the viewer handles, urgent and longest waiting
// first, with Ping me and Stats (opened, closed, first-answer and close times, ratings, the AI's share, each staff
// member's count). Add columns to the stats here.
import type { Ctx, LayoutMessage } from "camel-bots";
import { card, channelMention, escapeMarkdown, pager, plural, timestamp, userMention } from "../core/index.ts";
import { PRIORITIES, TEXT } from "./config.ts";
import type { TicketsCore } from "./settings.ts";
import { pingRows, ticketsSince, type Ticket } from "./store.ts";
import { closesAt, fill, pingMeButton, span, typeName, waitsOnStaff } from "./cards.ts";
import { typesHandled } from "./staff.ts";

const PAGE = 10;
const DAY = 86_400_000;

/** The viewer's queue card, page `page` (from 0); `notice` above it (Ping me's answer). Null: they aren't staff. */
export async function queueCard(ctx: Ctx, core: TicketsCore, guild: string, user: string, page: number, notice = ""): Promise<LayoutMessage | null> {
  const types = await typesHandled(ctx, core, guild, user);
  if (!types.length) return null;
  const s = await core.settings(guild);
  const now = Date.now();
  const open = (await ticketsSince(ctx, guild, now)).filter(t => t.status === "open" && types.includes(t.type));
  const since = (t: Ticket) => (waitsOnStaff(t) ? Math.max(t.last_at, t.asked_at) : Infinity);
  open.sort((a, b) => b.priority - a.priority || since(a) - since(b) || a.number - b.number);
  const pages = Math.max(1, Math.ceil(open.length / PAGE)), at = Math.min(page, pages - 1);
  const lines = open.slice(at * PAGE, at * PAGE + PAGE).map(t => {
    const state = t.close_asked_at ? fill(TEXT.stateCloses, { when: timestamp(closesAt(t, s)) })
      : waitsOnStaff(t) ? fill(TEXT.stateWaiting, { wait: span(now - since(t)) }) : fill(TEXT.stateAnswered, { name: escapeMarkdown(t.opener_name) });
    const claimed = t.claimed_by ? ` · ${fill(TEXT.stateHasIt, { staff: userMention(t.claimed_by) })}` : "";
    return fill(TEXT.queueLine, { dot: PRIORITIES[t.priority]!.split(" ")[0]!, number: t.number, type: typeName(t), name: escapeMarkdown(t.opener_name), state: state + claimed, channel: channelMention(t.channel_id) });
  });
  const pinged = (await pingRows(ctx, guild, user)).some(row => row.on === 1 && types.includes(row.type));
  return card({
    title: fill(TEXT.queueTitle, { n: open.length }), ephemeral: true,
    text: [notice, lines.join("\n") || TEXT.queueNone],
    rows: [pager("tickets:q", at, pages), {
      type: "row", components: [
        pinged ? { type: "button", customId: "tickets:pingme:q", label: TEXT.stopPings, emoji: "🔕", style: "secondary" } : { ...pingMeButton(), customId: "tickets:pingme:q" },
        { type: "button", customId: "tickets:q:stats:7", label: TEXT.stats, emoji: "📊", style: "secondary" },
      ],
    }],
  });
}

/** The median (`share` 0.5) or another share's value of sorted numbers: nearest rank. */
const rank = (sorted: number[], share: number) => sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] ?? 0;

/** Stats for the last `days` days (0: all time), for the viewer's types. */
export async function statsCard(ctx: Ctx, core: TicketsCore, guild: string, user: string, days: number): Promise<LayoutMessage | null> {
  const types = await typesHandled(ctx, core, guild, user);
  if (!types.length) return null;
  const from = days ? Date.now() - days * DAY : 0;
  const all = (await ticketsSince(ctx, guild, from)).filter(t => types.includes(t.type));
  const opened = all.filter(t => t.opened_at >= from), closed = all.filter(t => t.status === "closed" && t.closed_at >= from);
  const firsts = opened.filter(t => t.first_reply_at).map(t => t.first_reply_at - (t.asked_at || t.opened_at)).sort((a, b) => a - b);
  const closeTimes = closed.map(t => t.closed_at - t.opened_at).sort((a, b) => a - b);
  const rated = closed.filter(t => t.rating > 0);
  const average = (list: Ticket[]) => (list.reduce((sum, t) => sum + t.rating, 0) / list.length).toFixed(1);
  // Ratings go to the claimer, else the first staff member to answer.
  const staff = new Map<string, { helped: number; closed: number; ratings: Ticket[] }>();
  const of = (id: string) => staff.get(id) ?? staff.set(id, { helped: 0, closed: 0, ratings: [] }).get(id)!;
  for (const t of all) {
    for (const id of t.helpers) of(id).helped++;
    if (t.status === "closed" && t.closed_by && t.closed_by !== t.opener_id && t.closed_at >= from) of(t.closed_by).closed++;
    const credited = t.claimed_by || t.first_reply_by;
    if (t.rating > 0 && credited) of(credited).ratings.push(t);
  }
  const top = [...staff].sort((a, b) => b[1].helped - a[1].helped || b[1].closed - a[1].closed).slice(0, 10)
    .map(([id, row]) => fill(TEXT.staffLine, { staff: userMention(id), helped: row.helped, closed: row.closed, stars: row.ratings.length ? ` · ★ ${average(row.ratings)}` : "" }));
  const s = await core.settings(guild);
  const button = (label: string, value: number) => ({ type: "button" as const, customId: `tickets:q:stats:${value}`, label, style: "secondary" as const, disabled: value === days });
  return card({
    title: days ? fill(TEXT.statsTitle, { days }) : TEXT.statsAll, ephemeral: true,
    text: [
      fill(TEXT.statsCounts, { opened: opened.length, closed: closed.length, open: all.filter(t => t.status === "open").length }),
      firsts.length ? fill(TEXT.statsFirst, { half: span(rank(firsts, 0.5)), most: span(rank(firsts, 0.9)) }) : TEXT.statsNoFirst,
      closeTimes.length ? fill(TEXT.statsClose, { half: span(rank(closeTimes, 0.5)) }) : "",
      rated.length ? fill(TEXT.statsRating, { avg: average(rated), n: plural(rated.length, "rating") }) : TEXT.statsNoRating,
      s.ai === "answer" ? fill(TEXT.statsAi, { n: opened.filter(t => t.solved_by_ai).length, all: opened.length }) : "",
      top.length ? [TEXT.statsStaff, ...top].join("\n") : "",
    ],
    rows: [{ type: "row", components: [button(TEXT.days7, 7), button(TEXT.days30, 30), button(TEXT.allTime, 0), { type: "button", customId: "tickets:q:0", label: TEXT.back, style: "secondary" }] }],
  });
}
