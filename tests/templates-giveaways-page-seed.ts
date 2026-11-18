// The giveaways dashboard's seeded server, for its tests (tests/templates-giveaways-page*.test.ts) and its pictures
// (tests/page-replay-seeds/giveaways.ts). A busy community of a few weeks, about a page and a half of each list:
//   #1 to #12: giveaways that ended over the last 45 days, written as the module writes them (rig.exec): winners,
//     claims, a prize nobody claimed in time and its redraw, a skip, a late draw, an early end, one nobody entered,
//     and the oldest with its entries cleared (30 days after its end).
//   #13 to #17: running now, started with the command and joined with the button: in #giveaways, #events and
//     #staff-room (which members can't see, HIDDEN below), one for a role only, a long prize, extra entries for Bo.
//   #18, #19: ended today with the command: Cy and Bo with a prize each to claim, and one Cy claimed.
// Bo has the Server Booster role (2 extra entries), mika to dax Level 10, wren Muted (can't enter).
// Careful after it: rig.alarm() fires the soonest core timer whatever its time, so firing alarms past the queue's drain
// ends #15 (6 hours) early and then the others.
//   #20: started with a typo and cancelled from the page.
// Cy (the rig's member) has entries, a win to claim, claims, a win that ran out; newbie has nothing yet.
//
// The test server names no channels, so a channel's view is answered here (seedServer, which seed() calls):
// memberPermissions(guild, user, channel) is the server's answer, without View Channel for whom HIDDEN names. The
// harness's `inServer` overrides it (a PAGE_PEOPLE person): give that person "view" to see the lists. listChannels
// lists the seed's channels too. Both go back to the test server's own when the rig closes.
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { IDS, type Run, type TemplateRig } from "./template-harness.ts";

export const MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
export const GUILD = IDS.guildA;
export const CHANNELS = { giveaways: "200000000000000051", events: "200000000000000052", staff: "200000000000000053", log: "200000000000000054" } as const;
export const CHANNEL_NAMES: Record<string, string> = {
  [CHANNELS.giveaways]: "giveaways", [CHANNELS.events]: "events", [CHANNELS.staff]: "staff-room", [CHANNELS.log]: "giveaway-log", [IDS.general]: "general",
};
/** The roles the seed gives: roleA a level role (#15's rule), roleB extra entries, roleC can't enter. */
export const ROLES = { level: IDS.roleA, booster: IDS.roleB, muted: IDS.roleC } as const;
export const ROLE_NAMES: Record<string, { name: string; color: number }> = {
  [ROLES.level]: { name: "Level 10", color: 0x3498db }, [ROLES.booster]: { name: "Server Booster", color: 0xf47fff }, [ROLES.muted]: { name: "Muted", color: 0x95a5a6 },
};

export type Person = { id: string; name: string };
export const ADA: Person = { id: IDS.ada, name: "Ada" }, BO: Person = { id: IDS.bo, name: "Bo" }, CY: Person = { id: IDS.cy, name: "Cy" };
const member = (n: number, name: string): Person => ({ id: `3000000000000002${String(n).padStart(2, "0")}`, name });
/** The server's members beside Ada, Bo and Cy: old accounts, one with a long name. */
export const P = {
  mika: member(1, "mika"), noor: member(2, "noor"), tov: member(3, "tov"), dax: member(4, "dax"), quill: member(5, "quill"), lumen: member(6, "lumen"),
  sable: member(7, "sable"), wren: member(8, "wren"), kato: member(9, "kato"), rook: member(10, "rook"), ash: member(11, "ash"), bea: member(12, "bea"),
  juno: member(13, "juno"), pixel: member(14, "pixel"), ivy: member(15, "ivy"), sir: member(16, "SirReginaldTheMagnificent of the Northern Realms"),
} as const;
export const PEOPLE: readonly Person[] = Object.values(P);
/** In the server, with nothing yet. */
export const NEWBIE = member(50, "newbie");
/** Staff who host the older giveaways. */
export const KAI: Person = { id: "300000000000000009", name: "kai" };

/** Who can't view each channel (memberPermissions answers without "view" for them there). */
export const HIDDEN = new Map<string, Set<string>>();

type Host = Record<"memberPermissions" | "listChannels", (...args: unknown[]) => Promise<unknown>>;
const host = RecordingDiscordHost.prototype as unknown as Host;
let open = 0;
let plain: Pick<Host, "memberPermissions" | "listChannels"> | undefined;
const using = new WeakSet<TemplateRig>();

/**
 * The seed's server, on every test host while `rig` is open: each channel's view (HIDDEN), and the seed's channels
 * listed. The test host's own answers come back when the last rig that asked for it closes, so a later rig in the same
 * process (replay:record records every seed in one) gets the plain test server.
 */
export function seedServer(rig: TemplateRig): void {
  if (using.has(rig)) return;
  using.add(rig);
  if (open++ === 0) {
    const { memberPermissions, listChannels } = host;
    plain = { memberPermissions, listChannels };
    host.memberPermissions = async function (this: unknown, ...args: unknown[]) {
      const [guild, user, channel] = args as [string, string, string | null | undefined];
      // The host's own checks (the page caller, the manifest), and its answer for the server.
      const held = (await memberPermissions.call(this, guild, user, null)) as string[];
      return channel && HIDDEN.get(channel)?.has(user) ? held.filter(permission => permission !== "view") : held;
    };
    // The seed's channels are the server's text channels too (as listChannels lists them), so a page's settings save
    // can check a channel is this server's (core.checkSettingIn).
    host.listChannels = async function (this: unknown, ...args: unknown[]) {
      const listed = (await listChannels.apply(this, args)) as Array<{ id: string }>;
      const ours = Object.entries(CHANNEL_NAMES).filter(([id]) => !listed.some(channel => channel.id === id)).map(([id, name], at) => ({
        id, guild: String(args[0]), name, type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position: 100 + at, overwrites: [],
      }));
      return [...listed, ...ours];
    };
  }
  const close = rig.close.bind(rig);
  rig.close = () => {
    rig.close = close;
    if (--open === 0 && plain) {
      Object.assign(host, plain);
      plain = undefined;
      HIDDEN.clear();
    }
    return close();
  };
}

/** The staff room, hidden from everyone but Ada (the owner) and Dee (PAGE_PEOPLE's staff). */
export function hideStaffRoom(): void {
  HIDDEN.set(CHANNELS.staff, new Set([BO.id, CY.id, NEWBIE.id, ...PEOPLE.map(person => person.id)]));
}

/** What the seed made: each giveaway's post, by number. */
export interface Seeded { posts: Map<number, string>; seededAt: number }

async function ok(run: Promise<Run | undefined>, what: string): Promise<Run> {
  const done = await run;
  if (!done?.outcome.ok) throw new Error(`giveaways' seed: ${what}: ${done?.outcome.error ?? "nothing ran"}`);
  return done;
}

let serial = 0;
/** A message id made `ago` ms ago. */
const snowflake = (ago = 0) => (((BigInt(Date.now() - ago) - 1_420_070_400_000n) << 22n) + BigInt(++serial % 4_000_000)).toString();

/** Settings as /settings stores them. */
export function setSettings(rig: TemplateRig, values: Record<string, unknown>, guild: string = GUILD): void {
  rig.execIn(guild, "create table if not exists core_settings (guild text not null, module text not null, value text not null, primary key (guild, module))");
  rig.execIn(guild, "insert into core_settings (guild, module, value) values (?, 'giveaways', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
}

/** Fire core's timer alarm until `done` holds (20 runs at most). */
export async function fireUntil(rig: TemplateRig, done: () => boolean): Promise<void> {
  for (let i = 0; i < 20 && !done(); i++) {
    const run = await rig.alarm();
    if (!run) break;
    if (!run.outcome.ok) throw new Error(`giveaways' seed: an alarm failed: ${run.outcome.error}`);
  }
}

type Drawn = { who: Person; status: "won" | "claimed" | "expired" | "replaced" | "skipped"; reason?: string; round?: number; replaces?: Person; out?: number; claimBy?: number; claimedAt?: number };
interface Old { prize: string; days: number; hostBy?: Person; channel?: string; winners?: number; entrants: Array<[Person, number]>; drawn: Drawn[]; about?: string; late?: number; endedBy?: string; redraws?: number }

/** An ended giveaway, as the module leaves one: its row, its entries (within 30 days of its end) and everyone drawn. */
function writeEnded(rig: TemplateRig, guild: string, number: number, o: Old, now: number): void {
  const ends = now - o.days * DAY - (number % 5) * 41 * MINUTE, starts = ends - 3 * DAY, by = o.hostBy ?? KAI;
  const tickets = o.entrants.reduce((sum, [, n]) => sum + n, 0), round = Math.max(1, ...o.drawn.map(d => d.round ?? 1));
  rig.execIn(guild, `insert into giveaways_giveaways (guild_id, number, channel_id, message_id, host_id, host_name, prize, about, winners, role_id, level, ping_role, status, starts_at,
    ends_at, ended_at, ended_by, late_ms, entries, tickets, shown_entries, shown_at, seed, round, step, tries, redraws, round_by, busy_since)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, null, 0, null, 'ended', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, ?, '', 0)`,
  guild, number, o.channel ?? CHANNELS.giveaways, snowflake(o.days * DAY), by.id, by.name, o.prize, o.about ?? "", o.winners ?? 1, starts, ends,
  ends + (o.late ?? 0) + 2_000, o.endedBy ?? "", o.late ?? 0, o.entrants.length, tickets, o.entrants.length, ends, "0123456789abcdef0123456789abcdef", round, o.redraws ?? 0);
  if (now - ends <= 30 * DAY) {
    o.entrants.forEach(([person, n], at) => rig.execIn(guild, "insert into giveaways_entries (guild_id, number, user_id, name, tickets, entered_at) values (?, ?, ?, ?, ?, ?)",
      guild, number, person.id, person.name, n, starts + (at + 1) * 17 * MINUTE));
  }
  o.drawn.forEach((d, at) => rig.execIn(guild, `insert into giveaways_winners (guild_id, number, user_id, name, round, status, reason, replaces, out_round, joined_at, drawn_at, claim_by, claimed_at)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, guild, number, d.who.id, d.who.name, d.round ?? 1, d.status, d.reason ?? "", d.replaces?.id ?? null, d.out ?? null,
  d.status === "skipped" && d.reason === "left" ? null : now - 200 * DAY, ends + (d.round ?? 1) * HOUR + at * 1_000, d.claimBy ?? null, d.claimedAt ?? null));
}

/**
 * The seeded server in `guild` (guild A unless said), with the module's tables made by a first command. Returns each
 * giveaway's post. Hides the staff room from members (hideStaffRoom), on the seed's server (seedServer) while the rig is open.
 */
export async function seed(rig: TemplateRig, guild: string = GUILD): Promise<Seeded> {
  seedServer(rig);
  hideStaffRoom();
  const now = Date.now();
  await ok(rig.command("giveaway list", {}, { guild }), "/list");
  setSettings(rig, { channel: CHANNELS.giveaways, logChannel: CHANNELS.log, claimTime: 2 * DAY, bonusRoles: [ROLES.booster], bonusEntries: 2, blockedRoles: [ROLES.muted] }, guild);
  const { mika, noor, tov, dax, quill, lumen, sable, wren, kato, rook, ash, bea, juno, pixel, ivy, sir } = P;
  rig.roles.set(BO.id, new Set([ROLES.booster]));
  for (const person of [mika, noor, tov, dax]) rig.roles.set(person.id, new Set([ROLES.level]));
  // Muted: can't enter (the Roles that can't enter setting).
  rig.roles.set(wren.id, new Set([ROLES.muted]));
  const some = (...people: Person[]): Array<[Person, number]> => people.map(person => [person, person === BO ? 3 : 1]);
  const old: Old[] = [
    { prize: "Founders' badge", days: 45, entrants: some(mika, noor, tov, dax, quill), drawn: [{ who: mika, status: "won" }] },
    { prize: "Minecraft Java account", days: 26, entrants: some(BO, mika, noor, tov, dax, quill, lumen, sable), drawn: [{ who: BO, status: "won" }] },
    { prize: "Spotify Premium, 3 months", days: 24, winners: 2, entrants: some(mika, noor, tov, wren, kato, rook, CY), drawn: [{ who: mika, status: "won" }, { who: noor, status: "won" }] },
    { prize: "A custom art commission", days: 21, about: "A full-colour drawing of your character by **lumen**.", entrants: some(CY, tov, dax, ash, bea), redraws: 1,
      drawn: [{ who: CY, status: "expired", out: 2, claimBy: now - 19 * DAY }, { who: tov, status: "won", round: 2, replaces: CY, claimBy: now - 17 * DAY }] },
    { prize: "Server banner design", days: 19, channel: CHANNELS.events, entrants: some(dax, rook, juno, pixel), drawn: [{ who: rook, status: "skipped", reason: "left" }, { who: dax, status: "won" }] },
    { prize: "Valorant skin bundle", days: 17, entrants: some(quill, ivy, sir, CY), late: 12 * MINUTE, drawn: [{ who: quill, status: "won" }] },
    { prize: "$10 Discord gift card", days: 15, channel: CHANNELS.events, entrants: [], drawn: [] },
    { prize: "Twitch sub for a month", days: 13, hostBy: ADA, entrants: some(ash, bea, juno, BO), endedBy: "Ada", drawn: [{ who: ash, status: "won" }] },
    { prize: "Steam Deck sticker pack", days: 11, winners: 3, entrants: some(bea, juno, pixel, ivy, wren, sable),
      drawn: [{ who: bea, status: "claimed", claimBy: now - 9 * DAY, claimedAt: now - 10 * DAY }, { who: juno, status: "won", claimBy: now - 9 * DAY }, { who: pixel, status: "won", claimBy: now - 9 * DAY }] },
    { prize: "Movie night pick", days: 9, channel: CHANNELS.events, entrants: some(CY, sable, wren), drawn: [{ who: CY, status: "claimed", claimBy: now - 7 * DAY, claimedAt: now - 8 * DAY }] },
    { prize: "Merch hoodie (any size)", days: 7, winners: 2, entrants: some(ivy, sir, kato, noor, mika),
      drawn: [{ who: ivy, status: "claimed", claimBy: now - 5 * DAY, claimedAt: now - 6 * DAY }, { who: sir, status: "won", claimBy: now - 5 * DAY }] },
    { prize: "Lucky role for a month", days: 5, entrants: some(BO, lumen, kato, tov), drawn: [{ who: BO, status: "won", claimBy: now - 3 * DAY }] },
  ];
  old.forEach((o, at) => writeEnded(rig, guild, at + 1, o, now));

  // ── Running now, as staff start them and members join ──
  const posts = new Map<number, string>();
  const start = async (options: Record<string, string | number>): Promise<number> => {
    const run = await ok(rig.command("giveaway start", options, { guild }), `/start ${options.prize}`);
    const sent = run.actions.find(action => action.type === "send");
    const number = rig.queryIn<{ n: number }>(guild, "select max(number) as n from giveaways_giveaways where guild_id = ?", guild)[0]!.n;
    posts.set(number, sent && "id" in sent ? sent.id : "");
    return number;
  };
  const join = async (number: number, people: Person[]) => {
    for (const person of people) await ok(rig.click(`giveaways:join:${number}`, { messageId: posts.get(number), user: person, guild }), `${person.name} joining #${number}`);
  };
  const nitro = await start({ prize: "Discord Nitro, 1 month", duration: "3d", winners: 2, about: "**Nitro** for a month, gifted by the staff team. Good luck!" });
  await join(nitro, [mika, noor, tov, dax, quill, lumen, sable, kato, rook, ash, BO, CY]);
  const steam = await start({ prize: "$20 Steam gift card", duration: "1d", channel: CHANNELS.events });
  await join(steam, [CY, juno, pixel, ivy]);
  const colour = await start({ prize: "Custom role colour for a week", duration: "6h", role: ROLES.level });
  await join(colour, [mika, noor, tov]);
  const voucher = await start({ prize: "Staff appreciation voucher", duration: "2d", channel: CHANNELS.staff });
  await join(voucher, [{ id: "300000000000000004", name: "Dee" }]);
  const print = await start({ prize: "A signed print of the server's art contest winner, framed and shipped to wherever you live", duration: "5d", winners: 3, channel: CHANNELS.events });
  await join(print, [sir, bea]);

  // ── Ended today: Cy and Bo each have a prize to claim; Cy claimed the pizza ──
  const key = await start({ prize: "Mystery game key", duration: "2d", winners: 2 });
  await join(key, [CY, BO]);
  await ok(rig.command("giveaway end", { giveaway: key }, { guild }), "/end the game key");
  const pizza = await start({ prize: "Pizza night voucher", duration: "1d", channel: CHANNELS.events });
  await join(pizza, [CY]);
  await ok(rig.command("giveaway end", { giveaway: pizza }, { guild }), "/end the pizza");
  const settled = () => rig.queryIn<{ n: number }>(guild, "select count(*) as n from giveaways_giveaways where guild_id = ? and status = 'running' and number in (?, ?)", guild, key, pizza)[0]!.n === 0
    && rig.queryIn<{ n: number }>(guild, "select count(*) as n from giveaways_giveaways where guild_id = ? and step != ''", guild)[0]!.n === 0;
  await fireUntil(rig, settled);
  await ok(rig.click(`giveaways:claim:${pizza}`, { user: CY, guild, messageId: snowflake() }), "Cy claiming the pizza");

  // ── A typo, cancelled from the page ──
  const typo = await start({ prize: "Discrod Nitor", duration: "1d" });
  await ok(rig.pageAs("owner", "method", "giveaways_run", { action: "cancel", giveaway: typo }, { guild }), "the page's cancel");

  // The claim notices and the cancel's log, through the queue.
  await fireUntil(rig, () => rig.queryIn<{ n: number }>(guild, "select count(*) as n from core_queue where module = 'giveaways'")[0]!.n === 0);
  return { posts, seededAt: now };
}
