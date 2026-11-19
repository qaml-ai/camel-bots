// Discord entry points shared by the tickets dashboard tests and its picture seed.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import type { TestContext } from "node:test";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { ChannelInfo, GuildMember } from "../src/types.ts";
import { PAGE, TEXT, TICKET_TYPES } from "../templates/lib/tickets/config.ts";
import type { Ticket } from "../templates/lib/tickets/store.ts";
import { fillTemplate, formatNumber, plural } from "../templates/lib/core/text.ts";
import { span } from "../templates/lib/tickets/cards.ts";
import { IDS, PAGE_PEOPLE, TemplateRig, lastMessage, textOf, type PagePerson, type Person, type Run } from "./template-harness.ts";

export const options = { skip: !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built", timeout: 300_000 };
let workers: V8Exec | undefined;
export function closePool() {
  return workers?.close();
}
export function pool() {
  return (workers ??= new V8Exec({ prespawn: 1 }));
}
export const G = IDS.guildA,
  HOUR = 3_600_000,
  DAY = 24 * HOUR;
export const ADA = PAGE_PEOPLE.owner.user,
  BO = PAGE_PEOPLE.manager.user,
  CY = PAGE_PEOPLE.member.user;
export const STAFF = IDS.levels,
  LOG = IDS.spam,
  CATEGORY = "200000000000000031",
  FAQ = "200000000000000042";
export const TEAM = "100000000000000011",
  REPORT = "100000000000000012";
export const ZONE = "America/Chicago";
export type Args = Record<string, unknown>;
export type Stored = { [K in keyof Ticket]: Ticket[K] extends object ? string : Ticket[K] };
export const flags = "join claim take unclaim note priority move close reopen add".split(" ").map((key) => "can_" + key);
export const row = (rig: TemplateRig, number = 1, guild: string = G) =>
  rig.queryIn<Stored>(guild, "select * from tickets_tickets where guild_id = ? and number = ?", guild, number)[0]!;
export function ok(run: Run) {
  assert.equal(run.outcome.ok, true, [run.outcome.error, ...run.logs].join("\n"));
}
export function answer(run: Run) {
  ok(run);
  return run.outcome.result as Record<string, any>;
}
export function plain(words: string) {
  assert.equal(typeof words, "string");
  assert.ok(words.trim().length > 0);
  assert.doesNotMatch(words, /<[@#]|<t:|<\/|<a?:|\d{15,}|[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/u);
}
export function refused(run: Run, words: string) {
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "refused", words]);
  plain(words);
  assert.ok(words.length <= 200 && words.endsWith("."), words);
}
export const data = (rig: TemplateRig, name: string, args: Args, who: PagePerson = "owner") =>
  rig.pageAs(who, "data", "tickets_" + name, args);
export const act = (rig: TemplateRig, args: Args, who: PagePerson = "owner") => rig.pageAs(who, "method", "tickets_act", args);
export const setup = (rig: TemplateRig, args: Args, who: PagePerson = "owner") => rig.pageAs(who, "method", "tickets_setup", args);
export const read = async (rig: TemplateRig, name: string, args: Args, who: PagePerson = "owner") =>
  answer(await data(rig, name, args, who));
export const words = (value: unknown) => (typeof value === "string" ? value : textOf(value));
export const said = (run: Run) => words(lastMessage(run));
export const calls = (run: Run, method: string) => run.calls.filter((call) => call.method === method);
export const settings = (rig: TemplateRig, values: Args, guild: string = G, module = "tickets") =>
  rig.execIn(
    guild,
    "insert into core_settings (guild,module,value) values (?,?,?) on conflict(guild,module) do update set value=excluded.value",
    guild,
    module,
    JSON.stringify(values),
  );
export const base = { logChannel: STAFF, transcriptChannel: LOG, staffRoles: [TEAM], team_report: [REPORT], ai: "off" };

export function snapshot(rig: TemplateRig) {
  return [
    "tickets_tickets",
    "tickets_state",
    "tickets_pings",
    "tickets_panels",
    "tickets_faq",
    "core_settings",
    "core_problems",
    "core_timers",
    "core_queue",
  ].map((table) => rig.query("select * from " + table + " order by rowid"));
}

export async function filesFor(change?: {
  flag?: "MEMBERS_MAY_ADD" | "TRANSCRIPT_DM" | "ROLE_PINGS";
  pingUsers?: string[];
  ownerFallback?: "no-staff-channel";
  probe?: boolean;
  storage?: "server" | "bot";
}) {
  const { files, modules } = await assembleTemplate(["tickets"]);
  const replaceConfig = (before: string, after: string) => {
    const path = "lib/tickets/config.ts";
    assert.ok(files[path]!.includes(before), before);
    files[path] = files[path]!.replace(before, after);
  };
  if (change?.flag) {
    const before = "export const " + change.flag + " = false;";
    replaceConfig(before, before.replace("false", "true"));
  }
  if (change?.pingUsers) {
    const before = "export const PING_USERS: readonly string[] = [];";
    replaceConfig(before, before.replace("= []", "= " + JSON.stringify(change.pingUsers)));
  }
  if (change?.ownerFallback) {
    const before = 'export const OWNER_FALLBACK: "always" | "no-staff-channel" = "always";';
    replaceConfig(before, before.replace('= "always"', "= " + JSON.stringify(change.ownerFallback)));
  }
  if (change?.probe) {
    files["lib/concierge/index.ts"] = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "concierge", title: "Concierge",
  manifest: { commands: [{ name: "concierge", description: "Hand a delivery question to staff" }] },
  async command(event, ctx, core) {
    await core.emit("tickets:open", { guild: event.guild!, channel: event.channel, user: event.user, type: "support",
      from: "concierge", ref: "delivery:82", heading: "Delivery question", lines: ["Parcel 82 is waiting at reception."], answer: true });
  },
  on: { "tickets:closed": (event, ctx) => { console.log("Concierge closed " + event.ticket.number + " " + event.reason); } }
});`;
  }
  files["bot.ts"] = botTs(change?.probe ? [...modules, "concierge"] : modules, true, change?.storage ?? "server");
  return files;
}

export async function fresh(t: TestContext, source: string[] | Record<string, string> = ["tickets"]) {
  const rig = await TemplateRig.start(source, pool());
  t.after(() => rig.close());
  ok(await rig.command("help"));
  return rig;
}

/** Supply the real guild's picker inventory and only the member changes this test asks Discord for. */
export function server(t: TestContext) {
  const members = new Map<string, Partial<GuildMember>>();
  const channels: ChannelInfo[] = Object.entries({
    [IDS.general]: "help-counter",
    [STAFF]: "ticket-staff",
    [LOG]: "transcripts",
    [FAQ]: "field-guide",
    [CATEGORY]: "Tickets",
    [IDS.otherGeneral]: "b-help",
  }).map(([id, name]) => ({
    id,
    name,
    type: id === CATEGORY ? "category" : "text",
    guild: id === IDS.otherGeneral ? IDS.guildB : G,
    category: null,
    topic: null,
    nsfw: false,
    slowmode: 0,
    position: 0,
    overwrites: [],
  }));
  const host = RecordingDiscordHost.prototype;
  const get = host.getChannel,
    permissions = host.memberPermissions,
    member = host.fetchMember;
  // The harness makes a fresh recording host per event. Remember channels it actually created so the
  // next event's editChannel can use the host's normal ownership and argument checks.
  const created = new Set<string>(),
    create = host.createChannel,
    edit = host.editChannel;
  t.mock.method(host, "createChannel", async function (this: RecordingDiscordHost, ...args: Parameters<typeof create>) {
    const result = await create.apply(this, args);
    created.add(result.id);
    return result;
  });
  t.mock.method(host, "editChannel", function (this: RecordingDiscordHost, ...args: Parameters<typeof edit>) {
    if (created.has(args[0])) (this as unknown as { made: Set<string> }).made.add(args[0]);
    return edit.apply(this, args);
  });
  t.mock.method(host, "getChannel", async function (this: RecordingDiscordHost, id: string) {
    return channels.find((c) => c.id === id) ?? get.call(this, id);
  });
  t.mock.method(host, "listChannels", async (guild: string) => channels.filter((c) => c.guild === guild));
  t.mock.method(host, "fetchMember", async function (this: RecordingDiscordHost, guild: string, id: string) {
    const found = await member.call(this, guild, id);
    const named = Object.values(PAGE_PEOPLE).find((p) => p.user.id === id);
    return { ...found, name: named?.user.name ?? found.name, ...members.get(id) };
  });
  // A channel of this inventory is the live host's: a member holds there what they hold in the server (no overwrites
  // here), and another server's channel is refused. A test says what someone holds with rig.inServer.
  t.mock.method(host, "memberPermissions", async function (this: RecordingDiscordHost, guild: string, user: string, channel: string | null) {
    const found = channels.find((c) => c.id === channel);
    if (!found) return permissions.call(this, guild, user, channel);
    if (found.guild !== guild) throw new Error("ctx.discord.memberPermissions takes a channel of that server");
    return permissions.call(this, guild, user, null);
  });
  return { members, channels };
}

export async function panel(rig: TemplateRig, channel: string = IDS.general, user: Person = ADA, guild: string = G) {
  const run = await rig.command("ticket panel", {}, { guild, channel, user, permissions: ["manageServer"] });
  ok(run);
  const found = rig.queryIn<{ message_id: string }>(
    guild,
    "select message_id from tickets_panels where guild_id=? and channel_id=?",
    guild,
    channel,
  )[0];
  assert.ok(found, said(run));
  return { panelId: found.message_id, cardId: rig.lastMessageId(run), run };
}
const needs = [
  "My event badge disappeared after the role update.",
  "Where do I collect my delivery?",
  "Could you check the signup link for Friday?",
];
export async function open(rig: TemplateRig, panelId: string, user: Person = CY, type = "support", need = needs[0]!, guild: string = G) {
  const fields: Record<string, string> =
    type === "support"
      ? { need }
      : type === "report"
        ? { who: "River", what: "Repeated messages during the workshop." }
        : { what: "My workshop warning", why: "I had permission from the host." };
  const run = await rig.click("tickets:open:" + type, {
    messageId: panelId,
    modal: "tickets-" + type,
    user,
    fields,
    guild,
    channel: guild === G ? IDS.general : IDS.otherGeneral,
  });
  ok(run);
  assert.ok(
    run.calls.some((call) => ["createChannel", "createThread"].includes(call.method)),
    said(run),
  );
  const ticket = rig.queryIn<Stored>(guild, "select * from tickets_tickets where guild_id=? order by number desc limit 1", guild)[0]!;
  assert.equal(ticket.opener_id, user.id);
  assert.ok(ticket.message_id);
  return ticket;
}
type Click = Parameters<TemplateRig["click"]>[1];
export const card = (rig: TemplateRig, ticket: Stored, action: string, options: Click = {}) =>
  rig.click("tickets:" + action + ":" + ticket.number, {
    channel: ticket.staff_channel_id,
    messageId: ticket.staff_message_id,
    ...options,
  });
export async function one(rig: TemplateRig, values: Args = {}, user: Person = CY) {
  settings(rig, { ...base, ...values });
  const posted = await panel(rig);
  const ticket = await open(rig, posted.panelId, user);
  assert.ok(ticket.staff_message_id, "the staff card was posted");
  return { ...posted, ticket };
}

export async function minute(rig: TemplateRig) {
  rig.exec("delete from core_lanes");
  rig.exec("update core_queue set not_before=0");
  rig.exec("update core_timers set due=? where module='core'", Date.now() - 1000);
  rig.alarms.set("core:timer", Date.now());
  const run = (await rig.alarm())!;
  ok(run);
  return run;
}

const names = [
  "Mika",
  "Noor ✨",
  "Jun",
  "Amara",
  "Pavel",
  "Sasha",
  "Ellis",
  "Ren",
  "Jo",
  "Marisol",
  "Tess",
  "Ravi",
  "Orla",
  "Inez",
  "Max",
  "Nico",
  "Lea",
  "Lu\u202e\u0007na",
];
const people = names.map((name, i) => ({ id: String(510000000000000000n + BigInt(i)), name }));
/** Ticket #1's form answer: a long one, as a member writes it (the window shows answers whole). */
export const LONG_NEED =
  "My event badge disappeared after the role update on Tuesday. I had the Summer Quest badge and the Night Market badge, " +
  "and both showed on my profile card until the update. Now my profile says I have no badges, and the badge list is empty. " +
  "I didn't leave the server or change my name. I also lost #event-chat, which I think comes with the Summer Quest badge. " +
  "A friend who did the quest with me still has hers. I have screenshots from last week showing both badges if that helps. " +
  "Could someone check whether my roles were removed by mistake, and put them back if so? Thank you!";
/** How long each closed ticket of the busy server took, by its number: a few minutes to a few days. */
const tookFor = (n: number) => [25, 50, 95, 180, 410, 1500, 3200][n % 7]! * 60_000;
export const numbers = {
  urgent: 1,
  high: 2,
  normal: 3,
  low: 4,
  mine: 5,
  answered: 6,
  asked: 7,
  reopened: 8,
  moved: 9,
  five: 10,
  lowRating: 11,
  memberClosed: 12,
  quiet: 13,
  left: 14,
  gone: 15,
  deleted: 16,
  removed: 17,
  ai: 40,
  bus: 41,
} as const;

export async function seedBusyServer(rig: TemplateRig, options: { now?: number } = {}) {
  const anchor = options.now ?? Date.now();
  ok(await rig.command("help"));
  settings(rig, { ...base, maxOpen: 5 });
  settings(rig, { timezone: ZONE }, G, "core");
  rig.roles.set(BO.id, new Set([TEAM, REPORT]));
  const posted = await panel(rig);
  ok(await rig.click("tickets:pingme", { user: BO, channel: STAFF }));
  const channels: Record<string, string> = {
    [IDS.general]: "help-counter",
    [STAFF]: "ticket-staff",
    [LOG]: "transcripts",
    [FAQ]: "field-guide",
  };
  const concierge = { id: "510000000000000099", name: "Concierge", bot: true as const };
  const users = Object.fromEntries([...people, ADA, BO, CY, concierge].map((p) => [p.id, p.name.replace(/[\u202e\u0007]/g, "")]));
  for (let n = 1; n <= 40; n++) {
    const user = people[(n - 1) % people.length]!;
    // Each opening represents a different hour. Move only the opening cooldown and rolling burst out of its way.
    rig.exec("delete from core_cooldowns where guild=? and module='tickets' and name='open' and user_id=?", G, user.id);
    rig.exec("update tickets_state set burst='[]' where guild_id=?", G);
    if (n === 16 || n === 17) settings(rig, { ...base, maxOpen: 5, where: n === 16 ? "channel" : "thread" });
    if (n === 40) {
      settings(rig, { ...base, maxOpen: 5, ai: "answer" });
      ok(
        await rig.click("tickets:setup:faq", {
          messageId: posted.cardId,
          modal: "tickets-faq",
          fields: { faq: "Collect deliveries at the front desk." },
        }),
      );
    }
    const type = TICKET_TYPES[(n - 1) % 3]!.id;
    const ticket = await open(rig, posted.panelId, user, type, n === 1 ? LONG_NEED : needs[n % needs.length]);
    assert.equal(ticket.number, n);
    channels[ticket.channel_id] = type + "-" + n;
    if ([1, 2, 4].includes(n)) ok(await card(rig, ticket, "prio", { values: [String(n === 1 ? 3 : n === 2 ? 2 : 0)] }));
    // Notes by Bo and Ada, so the window's notes aren't all the viewer's.
    if (n === 1) {
      ok(await card(rig, ticket, "note", { user: BO, modal: "tickets-note", fields: { note:
        "Checked the role history. The cleanup bot took the badge roles from about 40 people on Tuesday, Mika included. Asked Jun to confirm before we put them back." } }));
      ok(await card(rig, ticket, "note", { modal: "tickets-note", fields: { note: "Jun confirmed. Putting the roles back by hand until the cleanup bot is fixed." } }));
    }
    if (n === 10) ok(await card(rig, ticket, "note", { user: BO, modal: "tickets-note", fields: { note: "Front desk confirmed pickup." } }));
    if (n === 5) ok(await card(rig, ticket, "claim"));
    if (n === 10) ok(await card(rig, ticket, "claim", { user: BO }));
    if (n === 6 || n === 10 || n === 13 || n === 11) {
      const staff = n === 6 || n === 11 ? BO : ADA;
      const line = "I checked with the front desk. Can you try again?";
      ok(await rig.message(line, { channel: ticket.channel_id, user: staff }));
      rig.addHistory(ticket.channel_id, line, { user: staff, at: anchor - HOUR });
    }
    if (n === 19) ok(await card(rig, ticket, "claim", { user: BO }));
    if (n === 1) ok(await rig.command("ticket add-member", { member: CY.id }, { channel: ticket.channel_id }));
    if (n === 9) ok(await card(rig, ticket, "move", { values: ["report"] }));
    if (n === 7 || n === 13) ok(await card(rig, ticket, "sclose", { modal: "tickets-staff-close", fields: { when: "ask" } }));
    if (n === 13 || n === 14) {
      const due = Date.now() - 1000;
      if (n === 13)
        rig.exec("update tickets_tickets set close_asked_at=?, last_at=? where guild_id=? and number=?", due - DAY, due - 2 * DAY, G, n);
      else {
        rig.inServer.set(G + ":" + user.id, null);
        rig.exec("update tickets_tickets set last_at=?, asked_at=? where guild_id=? and number=?", due - HOUR, due - HOUR, G, n);
      }
      rig.exec("update core_timers set due=? where guild=? and module='tickets' and kind='check' and key=?", due, G, String(n));
      rig.alarms.set("core:timer", Date.now());
      ok((await rig.alarm())!);
      rig.inServer.delete(G + ":" + user.id);
      assert.equal(row(rig, n).status, "closed");
    } else if (n === 12) {
      ok(await rig.command("ticket close", { reason: "Found my badge." }, { user, channel: ticket.channel_id }));
    } else if (n === 8 || n === 10 || n === 11 || n === 16 || (n >= 23 && n <= 33)) {
      // Closed by Bo or Ada, so "Closed by" isn't always the viewer.
      ok(
        await card(rig, ticket, "sclose", {
          ...(n % 2 === 0 ? { user: BO } : {}),
          modal: "tickets-staff-close",
          fields: { when: "now", reason: "Confirmed with the front desk." },
        }),
      );
      const closed = row(rig, n);
      if (n === 8) ok(await card(rig, closed, "reopen"));
      if (n === 10 || n === 11) {
        const at = { user, channel: closed.channel_id, messageId: closed.closed_message_id };
        ok(await rig.click("tickets:rate:" + n + ":" + (n === 10 ? 5 : 1), at));
        if (n === 10) {
          ok(await rig.click("tickets:rnote:10", { ...at, modal: "tickets-rating", fields: { comment: "Picked it up. Thank you!" } }));
          // The AI's summary, as a server with the AI on gets one when a ticket closes.
          rig.exec(
            "update tickets_tickets set summary=? where guild_id=? and number=?",
            "The parcel was waiting at the front desk. Staff confirmed the pickup and closed the ticket.",
            G,
            n,
          );
        }
        await minute(rig);
        assert.ok(row(rig, n).transcript_message_id);
      }
    }
    // Its thread deleted by hand while open, as markGone records it: closed by nobody, with the deleted reason.
    if (n === 15)
      rig.exec(
        "update tickets_tickets set status='closed', closed_at=?, close_reason=?, extra=json_set(extra,'$.gone',json('true')) where guild_id=? and number=?",
        Date.now(),
        TEXT.deletedReason,
        G,
        n,
      );

    if (n === 17) rig.exec("update tickets_tickets set type='partner',type_name='Partnership' where guild_id=? and number=?", G, n);
  }
  // Install a second module for its one bus event, then restore the exact bot the recording will call.
  const original = rig.version;
  try {
    await rig.update(await filesFor({ probe: true, storage: original.manifest.storage === "server" ? "server" : "bot" }));
    ok(await rig.command("concierge", {}, { user: CY }));
  } finally {
    rig.version = { ...original, version: rig.version.version + 1 };
  }
  const bus = row(rig, numbers.bus);
  assert.equal(bus.from_module, "concierge");
  channels[bus.channel_id] = "delivery-help";
  // Age the event-created rows so the lists, waiting labels and calendar have reproducible relative times.
  for (const t of rig.query<Stored>("select * from tickets_tickets where guild_id=?", G)) {
    // #10, rated and with its transcript, closed last, so it's the Closed tab's first row (the window pictured). A
    // closed ticket took a few minutes to a few days (tookFor); an open one opened 12 minutes before the next.
    const closedAgo = t.number >= 16 ? (t.number - 14) * 2 * DAY : t.number === 10 ? 20 * 60_000 : (42 - t.number) * 12 * 60_000;
    const age = t.status === "closed" ? closedAgo + tookFor(t.number) : (42 - t.number) * 12 * 60_000;
    // 01:00 UTC belongs to the previous Chicago date, regardless of when the remote run starts.
    const at = t.number === 30 ? Math.floor(anchor / DAY) * DAY - 2 * DAY + HOUR : anchor - age;
    rig.exec(
      `update tickets_tickets set opened_at=?, asked_at=case when asked_at>0 then ? else 0 end,
      first_reply_at=case when first_reply_at>0 then ? else 0 end, last_at=?, close_asked_at=case when close_asked_at>0 then ? else 0 end,
      closed_at=case when closed_at>0 then ? else 0 end where guild_id=? and number=?`,
      at,
      at,
      at + 3 * 60_000,
      at + 5 * 60_000,
      at + 5 * 60_000,
      at + (t.number === 30 ? 8 * 60_000 : tookFor(t.number)),
      G,
      t.number,
    );
  }
  const history = row(rig, 1);
  rig.addHistory(
    history.channel_id,
    `Thanks <@${history.opener_id}>. See <#${STAFF}> <t:1730611800:t> </queue:123456789012345678> <:parcel:123456789012345679>\u202e\u0007`,
    { user: ADA, at: anchor - 3000 },
  );
  rig.addHistory(history.channel_id, "", { user: concierge, at: anchor - 2000 });
  const receipt = `Pick\u061c\u200b\u200c\u200d\u2060\u2061\u2062\u2063\u2064\ufeffup in <#${STAFF}> <t:1700000000:F> for ${BO.id}. `;
  const attachment = rig.addHistory(history.channel_id, receipt + "Delivery receipt ".repeat(40), { user: people[0], at: anchor - 1000 });
  attachment.attachments = [
    { id: "710000000000000010", name: "receipt.txt", contentType: "text/plain", size: 64, url: "https://example.org/receipt.txt" },
  ];
  await panel(rig, FAQ);
  rig.exec("update tickets_panels set version='old' where guild_id=? and channel_id=?", G, FAQ);
  // The panels went up days ago: the help counter's 12 days, the old one in #field-guide a month ago.
  rig.exec("update tickets_panels set posted_at=? where guild_id=? and channel_id=?", anchor - 12 * DAY, G, IDS.general);
  rig.exec("update tickets_panels set posted_at=? where guild_id=? and channel_id=?", anchor - 31 * DAY, G, FAQ);
  return {
    people,
    numbers,
    panelId: posted.panelId,
    setupCard: posted.cardId,
    names: {
      users,
      channels,
      roles: { [TEAM]: { name: "Ticket staff", color: 0x466996 }, [REPORT]: { name: "Report team", color: 0x2f9e8f } },
    },
    anchor,
  };
}

/** Compare the visible Stats card, including formatting, with the page's numeric periods. */
export async function checkStatsCards(rig: TemplateRig, stats: Record<string, any>, openCount: number) {
  const queue = await rig.command("ticket queue");
  ok(queue);
  const missing: string[] = [];
  for (const [i, days] of [7, 30, 0].entries()) {
    const p = stats.periods[i];
    const run = await rig.click("tickets:q:stats:" + days, { messageId: rig.lastMessageId(queue) });
    ok(run);
    const shown = said(run);
    const includes = (line: string) => {
      if (!shown.includes(line)) missing.push(p.label + " — " + line);
    };
    includes(
      fillTemplate(TEXT.statsCounts, { opened: formatNumber(p.opened), closed: formatNumber(p.closed), open: formatNumber(openCount) }),
    );
    includes(
      p.first_half === undefined
        ? TEXT.statsNoFirst
        : fillTemplate(TEXT.statsFirst, { half: span(p.first_half), most: span(p.first_most) }),
    );
    if (p.close_half !== undefined) includes(fillTemplate(TEXT.statsClose, { half: span(p.close_half) }));
    if (p.rating === PAGE.noRating) includes(TEXT.statsNoRating);
    else {
      const rating = /^(\d+\.\d) ★ \((\d+)\)$/.exec(p.rating);
      assert.ok(rating, p.rating);
      includes(fillTemplate(TEXT.statsRating, { avg: rating[1]!, n: plural(Number(rating[2]), "rating") }));
    }
    if (days === 30)
      for (const s of stats.staff) {
        const stars = s.rating === PAGE.noRating ? "" : " · ★ " + s.rating.split(" ")[0];
        includes(fillTemplate(TEXT.staffLine, { staff: "<@" + s.user_id + ">", helped: s.helped, closed: s.closed, stars }));
      }
  }
  assert.deepEqual(missing, [], "Lines missing from the Discord Stats cards");
}
