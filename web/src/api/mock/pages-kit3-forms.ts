import { PAGE_KIT, type PageAccess, type PageNode, type PageTree, type PageValue, type PageViewer } from "@shared/pages";
import { ApiError, type ConfigChannel, type ConfigRole, type ServerMember } from "../types";
import type { PageScope } from "../pages";

/**
 * Kit 3's picker fields and progress bars, imitated (`?mockPages=kit3`, on bot_mochi beside its own pages): a
 * "Giveaways" page with two progress bars, a "Start a giveaway" window (a prize, an end time, a channel, roles and a
 * select of several), a page form (members, a day, a length of time, a role), a list of goals with a bar in each row,
 * and a leveling table with a progress column and a role picker in each row. Its server has more channels, roles and
 * people than the other mock pages need, so the lists search; the call route checks a pick the way the server does
 * (400 `field_invalid`, naming the field).
 */

/** Access for the mock's pruning and for direct calls. */
export const KIT3_ACCESS: { data: Record<string, PageAccess>; methods: Record<string, PageAccess> } = {
  data: { giveaway_now: "guildAdmin", giveaway_goals: "guildAdmin", giveaway_levels: "guildAdmin" },
  methods: { giveaway_start: "guildAdmin", giveaway_end: "guildAdmin", giveaway_hosts_save: "guildAdmin", giveaway_give_role: "guildAdmin" },
};
export const isKit3Data = (name: string): boolean => Object.hasOwn(KIT3_ACCESS.data, name);
export const isKit3Method = (name: string): boolean => Object.hasOwn(KIT3_ACCESS.methods, name);

/** Whether this page load asked for kit 3's pages (pages.ts keeps the choice for the tab). */
const kit3Asked = () => {
  const asked = new URLSearchParams(globalThis.window?.location?.search ?? "").get("mockPages");
  try { return (asked ?? globalThis.sessionStorage?.getItem("mockPages")) === "kit3"; } catch { return asked === "kit3"; }
};

const avatarOf = (id: string) => `https://cdn.discordapp.com/embed/avatars/${Number(BigInt(id) % 6n)}.png`;
/** A server's people (Dice Goblins in the full-size dashboard, the test server in the preview): a name, a username. */
const PEOPLE: ReadonlyArray<[string, string]> = [
  ["Mika", "mika.rolls"], ["Rowan", "rowan_dm"], ["Ada Lin", "ada.lin"], ["Noor", "noor"], ["Kai", "kaiwave"], ["Jun Park", "jun_k"],
  ["Priya", "priya.plays"], ["Theo", "theo.gm"], ["Lena", "lenafox"], ["Sam", "sam_rolls_20"], ["Yuki", "yuki.snow"], ["Ezra", "ezra"],
  ["Mateo", "mateo_crit"], ["Inès", "ines.b"], ["Oskar", "oskar_bard"], ["Hana", "hana.m"], ["Felix", "felixthegm"], ["Zoë", "zoe.d20"],
  ["Ravi", "ravi_r"], ["Nia", "nia.wild"], ["Ola", "ola"], ["Bea", "bea.bard"], ["Leo", "leo_lion"], ["Iris", "iris.g"],
  ["Tomás", "tomas.dice"], ["Amara", "amara"], ["Finn", "finn_rogue"], ["Sora", "sora.sky"], ["Dax", "dax"], ["Elif", "elif.k"],
];
const person = (index: number): ServerMember => {
  const id = String(218340561972840000n + BigInt(index * 7919));
  return { id, name: PEOPLE[index]![0], username: PEOPLE[index]![1], avatar: index % 9 === 4 ? null : avatarOf(id) };
};
export const KIT3_PEOPLE: readonly ServerMember[] = PEOPLE.map((_, index) => person(index));

/** The member search (`GET …/members?q=`): names and usernames that start with what was typed, then those that have it. */
export function searchKit3People(q: string): ServerMember[] {
  // An id finds that one person, or nobody: how a field names someone already chosen.
  if (/^\d{17,20}$/.test(q.trim())) return KIT3_PEOPLE.filter(one => one.id === q.trim()).map(one => ({ ...one }));
  const typed = q.trim().toLowerCase().replace(/^@/, "");
  if (!typed) return [];
  const starts = KIT3_PEOPLE.filter(one => one.name.toLowerCase().startsWith(typed) || one.username.startsWith(typed));
  const has = KIT3_PEOPLE.filter(one => !starts.includes(one) && (one.name.toLowerCase().includes(typed) || one.username.includes(typed)));
  return [...starts, ...has].slice(0, 25).map(one => ({ ...one }));
}

/** More of a server for kit 3's lists to search: in kit 3's mock only, so other pages' lists stay as they were. */
export function kit3Channels(prefix: string): ConfigChannel[] {
  if (!kit3Asked()) return [];
  const made = (n: number, name: string, kind: ConfigChannel["kind"], category: string | null): ConfigChannel => ({ id: `${prefix}${String(50 + n).padStart(2, "0")}`, name, kind, category });
  return [made(1, "giveaways", "text", "Events"), made(2, "announcements", "announcement", "Info"), made(3, "rules", "text", "Info"),
    made(4, "level-ups", "text", "Events"), made(5, "clips", "forum", "Chat"), made(6, "Game night", "voice", "Voice"), made(7, "Town hall", "stage", "Voice"),
    made(8, "Events", "category", null)];
}
export function kit3Roles(prefix: string): ConfigRole[] {
  if (!kit3Asked()) return [];
  const made = (n: number, name: string, color: number): ConfigRole => ({ id: `${prefix}${String(50 + n).padStart(2, "0")}`, name, color });
  return [made(1, "Server Booster", 0xf47fff), made(2, "Giveaway Host", 0xf1c40f), made(3, "Level 10", 0x1abc9c), made(4, "Level 25", 0x3498db),
    made(5, "Level 50", 0x9b59b6), made(6, "VIP", 0xe67e22), made(7, "Verified", 0x2ecc71), made(8, "Muted", 0x95a5a6)];
}

/** The lists a call is checked against: index.ts gives its own (the server's channels and roles, or the test server's). */
export interface Kit3Lists { channels: ConfigChannel[]; roles: ConfigRole[]; members: readonly ServerMember[] }
let listsOf: (scope: PageScope) => Kit3Lists = () => ({ channels: [], roles: [], members: KIT3_PEOPLE });
export function setKit3Lists(lists: (scope: PageScope) => Kit3Lists) { listsOf = lists; }

const DAY = 86_400_000, HOUR = 3_600_000;
export interface Kit3Book {
  giveaway: { prize: string; endsAt: number; winners: number; entries: number; goal: number; boosters: number; boostersTotal: number; ended: boolean };
  hosts: string[];
  levels: Array<{ user_id: string; name: string; avatar: string | null; level: number; xp: number; next: number; coins: number }>;
}
export function kit3Book(now = Date.now()): Kit3Book {
  return {
    giveaway: { prize: "Nitro for a year", endsAt: now + 2 * DAY + 5 * HOUR, winners: 3, entries: 1240, goal: 2000, boosters: 18, boostersTotal: 20, ended: false },
    hosts: [KIT3_PEOPLE[1]!.id, KIT3_PEOPLE[7]!.id],
    levels: [[0, 52, 340, 500, 12_480], [1, 47, 910, 1200, 9_350], [6, 41, 120, 800, 7_210], [2, 38, 600, 650, 6_045], [9, 30, 45, 400, 4_980], [13, 22, 280, 300, 2_500], [17, 9, 12, 150, 640], [24, 3, 88, 100, 75]]
      .map(([index, level, xp, next, coins]) => {
        const who = KIT3_PEOPLE[index!]!;
        return { user_id: who.id, name: who.name, avatar: who.avatar, level: level!, xp: xp!, next: next!, coins: coins! };
      }),
  };
}

/** What the bot would write: "Friday at 6:00 PM". */
const when = (ms: number) => `${new Intl.DateTimeFormat("en-US", { weekday: "long" }).format(ms)} at ${new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(ms)}`;
export function kit3Data(book: Kit3Book, name: string): unknown {
  const g = book.giveaway;
  switch (name) {
    case "giveaway_now": return {
      prize: g.prize, entries: g.entries, goal: g.goal, boosters: g.boosters, boosters_total: g.boostersTotal, hosts: [...book.hosts],
      ends_line: g.ended ? "Ended. The winners were told by DM." : `Ends ${when(g.endsAt)}.`,
      prize_line: `${g.winners} winners, picked when it ends.`,
    };
    case "giveaway_goals": return [
      { id: "members", goal: "Reach 500 members", done: 412, target: 500, tone: "default", note: "88 to go" },
      { id: "pool", goal: "Fill the prize pool", done: 3, target: 3, tone: "success", note: "Every prize is in" },
      { id: "budget", goal: "Giveaway budget this month", done: 92, target: 100, tone: "danger", note: "8 coins left" },
    ];
    case "giveaway_levels": return book.levels.map(row => ({ ...row }));
    default: throw new ApiError(404, "not_found", `No data named "${name}"`);
  }
}

/** As the server's check at the call route (kit 3 §1): a pick that isn't this server's, the method never runs. */
function invalid(field: string, words: string): never { throw new ApiError(400, "field_invalid", words, undefined, undefined, field); }
function refuse(words: string): never { throw new ApiError(400, "refused", words); }
const idsOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : typeof value === "string" ? [value] : []);

export function kit3Call(book: Kit3Book, method: string, args: Record<string, unknown>, viewer: PageViewer, scope: PageScope): unknown {
  if (viewer === "member") throw new ApiError(403, "page_forbidden", "You no longer have access");
  const lists = listsOf(scope);
  const channelOk = (id: string, kinds: string[]) => lists.channels.some(channel => channel.id === id && kinds.includes(channel.kind));
  const roleOk = (id: string) => lists.roles.some(role => role.id === id);
  switch (method) {
    case "giveaway_start": {
      const prize = typeof args.prize === "string" ? args.prize.trim() : "";
      if (!prize) refuse("Give the giveaway a prize.");
      const ends = typeof args.ends === "string" && args.ends.endsWith("Z") ? Date.parse(args.ends) : NaN;
      if (!Number.isFinite(ends)) invalid("ends", "That isn't a time. Pick another.");
      if (ends <= Date.now()) refuse("Pick an end time in the future.");
      for (const id of idsOf(args.channel)) if (!channelOk(id, ["text", "announcement"])) invalid("channel", "That channel isn't in this server. Pick another.");
      for (const id of idsOf(args.roles)) if (!roleOk(id)) invalid("roles", "That role isn't in this server. Pick another.");
      book.giveaway = { ...book.giveaway, prize, endsAt: ends, entries: 0, ended: false };
      return { ok: true, done: `Started. ${prize} is up for grabs.` };
    }
    case "giveaway_end":
      book.giveaway = { ...book.giveaway, ended: true, endsAt: Date.now() };
      return { ok: true, done: "Ended early. The winners were told by DM." };
    case "giveaway_hosts_save": {
      const hosts = idsOf(args.hosts);
      if (hosts.some(id => !lists.members.some(one => one.id === id))) invalid("hosts", "Someone in that list isn't in this server. Take them off.");
      if (typeof args.winner_role === "string" && !roleOk(args.winner_role)) invalid("winner_role", "That role isn't in this server. Pick another.");
      book.hosts = hosts;
      return { ok: true, done: `Saved. ${hosts.length === 1 ? "1 host" : `${hosts.length} hosts`} can run giveaways.` };
    }
    case "giveaway_give_role": {
      if (typeof args.role !== "string" || !roleOk(args.role)) invalid("role", "That role isn't in this server. Pick another.");
      return { ok: true, done: "Gave them the role." };
    }
    default: throw new ApiError(404, "not_found", `No method named "${method}"`);
  }
}

const lit = (value: unknown): PageValue => ({ lit: value as never });
const data = (index: number, ...path: Array<string | number>): PageValue => ({ data: index, path });
const row = (...path: string[]): PageValue => ({ row: path });
/** A node, by its name as written: a kit 3 one (Progress) is read as a plain name until the tree's types have it. */
const node = (t: string, p: PageNode["p"] = {}, c?: PageNode["c"], extra: Partial<PageNode> = {}): PageNode => ({ t: t as PageNode["t"], p, ...(c ? { c } : {}), ...extra });
const field = (p: Record<string, unknown>): PageNode => node("Field", Object.fromEntries(Object.entries(p).map(([key, value]) => [key, key === "default" && value && typeof value === "object" && "data" in value ? value as PageValue : lit(value)])));

/** The Giveaways page, as the compiler would write it (kit 3's shapes). */
export const GIVEAWAYS_TREE: PageTree = {
  // TODO(kit 3): 3, once the compiler's PAGE_KIT is 3 (until then a 3 here would ask this tab to reload).
  v: 1, kit: PAGE_KIT, id: "giveaways", title: lit("Giveaways") as PageTree["title"], access: "guildAdmin", refresh: "live",
  data: [{ name: "giveaway_now", args: {} }, { name: "giveaway_goals", args: {} }, { name: "giveaway_levels", args: {} }],
  methods: ["giveaway_start", "giveaway_end", "giveaway_hosts_save", "giveaway_give_role"], configKeys: [], sourceHash: "mock-giveaways",
  root: node("Page", { title: lit("Giveaways"), access: lit("guildAdmin") }, [
    node("Progress", { label: lit("Entries"), value: data(0, "entries"), max: data(0, "goal"), hint: data(0, "ends_line") }),
    node("Progress", { label: lit("Boosters who entered"), value: data(0, "boosters"), max: data(0, "boosters_total"), tone: lit("success") }),
    node("Section", { title: data(0, "prize"), description: data(0, "prize_line") }, [
      node("Text", { tone: lit("muted") }, [lit("mochi posts the giveaway, takes entries, and picks the winners when it ends.")]),
      node("Button", { action: lit("giveaway_start"), label: lit("Start a giveaway") }, [
        node("Text", { title: lit(true) }, [lit("Start a giveaway")]),
        node("Text", {}, [lit("mochi posts it in the channel you pick and draws the winners at the end.")]),
        field({ name: "prize", label: "Prize", type: "text", required: true, max: 80 }),
        field({ name: "ends", label: "Ends", type: "datetime", required: true }),
        field({ name: "channel", label: "Post it in", type: "channel", channelTypes: ["text", "announcement"], required: true }),
        field({ name: "roles", label: "Who can enter", type: "role", multiple: true, max: 3 }),
        field({ name: "rules", label: "Entry rules", type: "select", multiple: true, choices: [
          { label: "In the server for a week", value: "week" }, { label: "Has a verified email", value: "email" },
          { label: "Level 10 or more", value: "level10" }, { label: "One entry a person", value: "once" }, { label: "Boosters get two entries", value: "boost" },
        ], default: ["once"] }),
      ]),
      node("Button", { action: lit("giveaway_end"), label: lit("End early"), tone: lit("danger"), confirm: lit("Winners are picked from the entries so far.") }),
    ]),
    node("Section", { title: lit("Hosts"), description: lit("Hosts can start and end giveaways.") }, [
      node("Form", { action: lit("giveaway_hosts_save"), submit: lit("Save") }, [
        field({ name: "hosts", label: "Who hosts", type: "member", multiple: true, max: 5, default: data(0, "hosts") }),
        field({ name: "draw_day", label: "Next draw", type: "date" }),
        field({ name: "cooldown", label: "Time between giveaways", type: "duration", default: 3 * DAY, min: HOUR }),
        field({ name: "winner_role", label: "Winners get", type: "role" }),
      ]),
    ]),
    node("Section", { title: lit("Server goals") }, [
      node("List", { of: data(1) }, undefined, { row: node("Section", {}, [
        node("Progress", { label: row("goal"), value: row("done"), max: row("target"), tone: row("tone"), hint: row("note") }),
      ]) }),
    ]),
    node("Section", { title: lit("Leveling") }, [
      node("Table", { of: data(2), numbered: lit(true), columns: lit([
        { key: "name", label: "Member", avatar: "avatar" },
        { key: "level", label: "Level", align: "end", format: "number" },
        { key: "xp", label: "To the next level", progress: "next", unit: "XP" },
        { key: "coins", label: "Coins", align: "end", format: "number", unit: "coins" },
      ]) }, undefined, { row: node("Form", { action: lit("giveaway_give_role"), args: { args: { user: row("user_id") } }, submit: lit("Give") }, [
        field({ name: "role", label: "Role", type: "role", required: true }),
      ]) }),
    ]),
  ]),
};
