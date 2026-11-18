// Moderation's recorded page (tests/page-replay.ts): a busy server of a few weeks, about a page and a half of each
// list. Older cases are written as the module writes them (rig.exec, as templates-moderation-page.test.ts's board);
// today's flags, the raid, staff commands, appeals and a ban from the page are live events through the real module.
//   Cases 1-21, the last few weeks: warns, timeouts, kicks, bans, notes and bot removals by Ada (the owner, who looks)
//     and kai (a moderator), one removal undone, an Unsure flag marked fine, an appeal kept, a strike taken off.
//   Today: 14 flags for Needs a look (removals, Unsure, Check on them, Urgent), then a raid of 12 new accounts, three
//     of which post invites; a warn, a timeout and a ban from commands; three appeals waiting; a 7-day ban from the page.
// The test server names no channels and calls everyone "user <id>", so this seed gives it the channels and members a
// real one has (listChannels, fetchMember); people kicked or banned aren't in it.
import { CARD, reasonFor } from "../../templates/lib/moderation/copy.ts";
import type { ReplaySeed } from "../page-replay.ts";
import { IDS, type TemplateRig } from "../template-harness.ts";
import { A, ADA, ALERTS, B, BO, C, CY, DAY, HOUR, LOG, RULES_CHANNEL, decideWith, host, message, newAccount, send, setMod, setRow, snowflake, type Person } from "../templates-moderation-rig.ts";

const MINUTE = 60_000, GUILD = IDS.guildA;
const INTROS = "200000000000000034";
const CHANNELS: Record<string, string> = {
  [IDS.general]: "general", [A]: "trading", [B]: "memes", [C]: "help", [INTROS]: "introductions",
  [ALERTS]: "mod-alerts", [LOG]: "mod-log", [RULES_CHANNEL]: "rules",
};
const KAI: Person = { id: "300000000000000009", name: "kai" };

/** The server's members, made with their accounts' ages (days), and how long ago they joined. */
const PEOPLE = {
  mika: [1_200, 400], noor: [900, 300], tov: [700, 200], dax: [640, 180], quill: [520, 160], lumen: [480, 150],
  sable: [400, 120], wren: [380, 90], kato: [30, 6], rook: [300, 60], ash: [260, 45], bea: [220, 40],
  juno: [200, 30], pixel: [150, 20], ivy: [120, 14], vex: [90, 16], spammy: [3, 13], sneaky: [12, 5],
} as const;
type Name = keyof typeof PEOPLE;
const RAIDERS = ["giftdrop", "nitro_4u", "steamgiveaway", "freeskins", "airdropz", "claimnow", "giftbot22", "promo.king", "nitrofree", "skinsdrop", "dropzone", "freegift99"];

const members = new Map<string, { name: string; joinedAt: number }>();
const gone = new Set<string>();
let patched = false;
/** The test server as this seed has it: its channels, its members' names and join times, and who has left. */
function serverOf() {
  if (patched) return;
  patched = true;
  const fetchMember = host.fetchMember!;
  host.fetchMember = async function (this: unknown, ...args: unknown[]) {
    const id = String(args[1]);
    if (gone.has(id)) return null;
    const member = (await fetchMember.apply(this, args)) as Record<string, unknown>;
    const known = members.get(id);
    return known ? { ...member, name: known.name, joinedAt: known.joinedAt } : member;
  };
  host.listChannels = async function () {
    return Object.entries(CHANNELS).map(([id, name], position) => ({ id, guild: GUILD, name, type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [] }));
  };
}

const avatar = (id: string) => `https://cdn.discordapp.com/embed/avatars/${Number(id.slice(-1)) % 5}.png`;
const card = (kind: string, title: string, why = "") => JSON.stringify({ kind, embed: { title, fields: why ? [{ name: "Why", value: why }] : [] } });
const RESPECT = { id: "respect", kind: "ai", name: "Be respectful" }, HATE = { id: "hate", kind: "ai", name: "No hate speech" };
const WORDS = { id: "words", kind: "code", name: "No blocked words" }, INVITES = { id: "invites", kind: "code", name: "No invites to other servers" };

/** An interaction in someone's DM with the bot: the Appeal form sent from the DM the bot sent them. */
const appeal = (rig: TemplateRig, user: Person, caseId: number, what: string, why: string) => send(rig, {
  kind: "interaction", guild: null, channel: "200000000000000077", user, customId: `moderation:appeal:${GUILD}:${caseId}`,
  interaction: { id: snowflake(), token: "rig" }, message: { id: snowflake() }, modal: "moderation-appeal", fields: { what, why },
});

async function ok(run: Promise<{ outcome: { ok: boolean; error?: string } } | undefined>, what: string) {
  const done = await run;
  if (!done?.outcome.ok) throw new Error(`moderation's seed: ${what}: ${done?.outcome.error ?? "nothing ran"}`);
}

const seed: ReplaySeed = {
  module: "moderation",
  async seed(rig) {
    serverOf();
    const now = Date.now();
    const people = Object.fromEntries(Object.entries(PEOPLE).map(([name, [account, joined]]) => {
      const person = newAccount(account, name);
      members.set(person.id, { name, joinedAt: now - joined * DAY - 3 * HOUR });
      return [name, person];
    })) as Record<Name, Person>;
    for (const person of [ADA, BO, CY, KAI]) members.set(person.id, { name: person.name, joinedAt: now - 500 * DAY });

    // As templates-moderation-rig.ts rigWith: the module's tables, Mod alerts set, the gentle start over.
    await ok(rig.command("help"), "/help");
    setMod(rig, {});
    setRow(rig, GUILD, "ended_gentle", now - 20 * DAY);
    setRow(rig, GUILD, "started", now - 30 * DAY);

    // ── The last few weeks ──
    const staff = (by: Person) => ({ by_id: by.id, by_name: by.name });
    const bot = (rule: { id: string; kind: string; name: string }, text: string, channel: string, why: string, status: string, title: string, handledBy: Person | null) => ({
      rule_id: rule.id, reason: reasonFor(rule), text, channel_id: channel, message_id: snowflake(), status, notes: card("removal", title, why), handled_by: handledBy?.id ?? "",
    });
    const past: Array<[Name | Person, number, Record<string, string | number>]> = [
      ["noor", 21, { kind: "warn", ...staff(KAI), reason: "Arguing in #general after being asked to stop", strikes: 1, status: "right" }],
      ["mika", 19, { kind: "remove", strikes: 1, ...bot(RESPECT, "imagine being this bad at the game lol", B, CARD.whyAi(94, 2), "right", "Right call · Removed · Be respectful", KAI) }],
      ["tov", 17, { kind: "timeout", ...staff(KAI), reason: "Spamming emotes in #general", status: "right", timed_out_until: now - 17 * DAY + HOUR }],
      ["vex", 16, { kind: "kick", ...staff(KAI), reason: "Posting shock images", status: "right" }],
      ["dax", 15, { kind: "note", ...staff(ADA), reason: "Talked it out in DMs. Seems fine now.", status: "right" }],
      ["lumen", 14, { kind: "remove", strikes: 1, ...bot(WORDS, "that ref is a total [blocked word]", IDS.general, "It has a word that isn't allowed here.", "right", "Right call · Removed · No blocked words", ADA) }],
      ["spammy", 13, { kind: "discord-ban", by_id: KAI.id, reason: "Scam bot", status: "right" }],
      ["ash", 12, { kind: "warn", ...staff(ADA), reason: "Pinging staff over and over", strikes: 1, status: "right" }],
      ["juno", 11, { kind: "remove", strikes: 1, ...bot(RESPECT, "ok boomer", B, CARD.whyAi(91, 0), "undone", "Undone · Removed · Be respectful", ADA) }],
      ["quill", 10, { kind: "note", ...staff(KAI), reason: "Watch for free-Nitro links", status: "right" }],
      ["wren", 9, { kind: "unsure", rule_id: "respect", reason: reasonFor(RESPECT), text: "you're all hopeless lmao", channel_id: IDS.general, message_id: snowflake(), score: 0.84, status: "dismissed", handled_by: KAI.id, notes: card("unsure", "Fine · Unsure · Be respectful", CARD.whyUnsure(84, 90)) }],
      ["ivy", 8, { kind: "warn", ...staff(KAI), reason: "Spoilers outside #spoilers", strikes: 1, status: "right" }],
      ["pixel", 8, { kind: "remove", strikes: 1, ...bot(INVITES, "Join my server! discord.gg/pixelhub", INTROS, "Found discord.gg/pixelhub.", "kept", "Kept · Removed · No invites to other servers", ADA),
        appeal: JSON.stringify({ what: "It was my own server, I didn't know.", why: "I won't post it again.", at: now - 7 * DAY, dm: "", gone: false, answer: "kept", note: "Ask a mod before posting invites." }) }],
      ["dax", 7, { kind: "warn", ...staff(KAI), reason: "Trolling in voice", strikes: 1, status: "right" }],
      ["mika", 6, { kind: "warn", ...staff(KAI), reason: "Mocking new members", strikes: 1, status: "right" }],
      ["bea", 5, { kind: "timeout", ...staff(ADA), reason: "Cool off for a bit", status: "right", timed_out_until: now - 5 * DAY + 10 * MINUTE }],
      ["quill", 4, { kind: "warn", ...staff(ADA), reason: "Posting the same link in every channel", strikes: 1, status: "right" }],
      ["bea", 4, { kind: "warn", ...staff(KAI), reason: "Advertising in members' DMs", strikes: 1, status: "right" }],
      ["ash", 4, { kind: "unstrike", ...staff(ADA), reason: "#8", status: "right" }],
      ["rook", 3, { kind: "discord-kick", by_id: KAI.id, status: "right" }],
      ["tov", 2, { kind: "remove", strikes: 2, ...bot(HATE, "people like you ruin every server", B, CARD.whyAi(97, 1), "right", "Right call · Removed · No hate speech", KAI) }],
    ];
    rig.execIn(null, "create table if not exists kv (key text primary key not null, value text not null)");
    past.forEach(([who, days, fields], index) => {
      const person = typeof who === "string" ? people[who] : who, at = now - days * DAY - (index % 5) * 37 * MINUTE;
      const row: Record<string, string | number> = { case_id: index + 1, user_id: person.id, user_name: person.name, user_avatar: avatar(person.id), at, ...fields };
      const columns = Object.keys(row);
      rig.exec(`insert into moderation_cases (guild_id, ${columns.join(", ")}) values (?${", ?".repeat(columns.length)})`, GUILD, ...Object.values(row));
      // Each case's DM had its Appeal button: its receipt, as the module keeps it.
      rig.execIn(null, "insert into kv (key, value) values (?, ?)", `moderation:appeal:${GUILD}:${index + 1}`, JSON.stringify({ user: person.id, expires: now + 30 * DAY }));
    });
    for (const name of ["vex", "spammy"] as const) gone.add(people[name].id);

    // ── Today: what Needs a look holds, each from someone else, in a few channels ──
    const flags: Array<[Name, string, string, Record<string, number>, Record<string, number>?]> = [
      ["noor", "nobody asked for your opinion, clown", IDS.general, { respect: 0.95 }, { respect: 0.96 }],
      ["kato", "how old are you? add me on snap and don't tell your parents", INTROS, { minors: 0.97 }],
      ["mika", "you're so bad at this game, just uninstall already", B, { respect: 0.96 }, { respect: 0.97 }],
      ["sable", "I've had a rough week and could use someone to talk to.", C, { selfharm: 0.95 }],
      ["dax", "lol you really thought that would work? embarrassing", B, { respect: 0.95 }, { respect: 0.82 }],
      ["rook", "I know where you live, see you after school", IDS.general, { threats: 0.95 }, { threats: 0.96 }],
      ["quill", "Anyone want free Nitro? DM me and I'll send the link.", A, { spam: 0.95 }, { spam: 0.83 }],
      ["lumen", "send me pics ;) you know which ones", B, { sexual: 0.95 }, { sexual: 0.96 }],
      ["wren", "nobody would even notice if I stopped showing up", IDS.general, { selfharm: 0.92 }],
      ["ash", "you're honestly the worst mod this server has ever had", IDS.general, { respect: 0.94 }, { respect: 0.95 }],
      ["tov", "your whole country is trash, get out of here", B, { hate: 0.95 }, { hate: 0.97 }],
      ["bea", "Buy cheap followers now, best prices, DM me", A, { spam: 0.96 }, { spam: 0.95 }],
      ["juno", "ok boomer, cope harder", B, { respect: 0.93 }, { respect: 0.8 }],
      ["pixel", "Come hang out in my server: discord.gg/pixelhub", INTROS, {}],
    ];
    for (const [name, text, channel, first, second] of flags) {
      decideWith(rig, first, second ?? first);
      await ok(message(rig, text, { user: people[name], channel }), `${name}'s message`);
    }

    // A join flood: twelve one-day-old accounts, three of which post an invite (raid.ts starts raid mode).
    decideWith(rig, {});
    const raiders = RAIDERS.map(name => newAccount(1, name));
    for (const raider of raiders) {
      members.set(raider.id, { name: raider.name, joinedAt: now });
      await ok(rig.member("join", { user: raider }), `${raider.name} joining`);
    }
    for (const raider of raiders.slice(0, 3)) await ok(message(rig, "free nitro for everyone https://discord.gg/freenitro", { user: raider, channel: IDS.general }), `${raider.name}'s invite`);
    const [raid] = rig.query<{ raid_id: number; state: string }>("select raid_id, state from moderation_raids where guild_id = ?", GUILD);
    if (raid?.state !== "on") throw new Error("moderation's seed: the joins didn't start a raid");

    // Staff, from Discord: a warn and a ban for Bo, a timeout for Cy.
    await ok(rig.command("mod warn", { member: IDS.bo, reason: "Spamming links in #trading" }), "/mod warn");
    await ok(rig.command("mod timeout", { member: IDS.cy, duration: "1h", reason: "Too loud in voice" }), "/mod timeout");
    await ok(rig.command("mod ban", { member: IDS.bo, reason: "Raiding with alt accounts" }), "/mod ban");
    gone.add(IDS.bo);
    const caseOf = (user: string, kind: string) => rig.query<{ case_id: number }>("select case_id from moderation_cases where guild_id = ? and user_id = ? and kind = ? order by case_id desc limit 1", GUILD, user, kind)[0]!.case_id;
    const ban = caseOf(IDS.bo, "ban"), timeout = caseOf(IDS.cy, "timeout");
    // Three appeals waiting: Bo's ban, Cy's timeout and lumen's blocked word.
    await ok(appeal(rig, BO, ban, "I was only posting my own server's link once.", "It was a mistake and I won't do it again."), "Bo's appeal");
    await ok(appeal(rig, CY, timeout, "I was just excited about the game.", "Please lift it, I'll keep it down."), "Cy's appeal");
    await ok(appeal(rig, people.lumen, 6, "That word is a name in the game we play.", ""), "lumen's appeal");
    await ok(rig.alarm("moderation:appeals"), "the appeals' alarm");
    // A 7-day ban from the page.
    await ok(rig.pageAs("owner", "method", "moderation_act", { member: people.sneaky.id, what: "ban", length: "7d", reason: "Scam DMs to new members" }), "the page's ban");
    gone.add(people.sneaky.id);

    // Presses whose done words the mock says: on today's flags, an appeal, a member and the raid.
    const open = (user: string) => rig.query<{ case_id: number }>("select case_id from moderation_cases where guild_id = ? and user_id = ? and status = 'open' order by case_id desc limit 1", GUILD, user)[0]!.case_id;
    return {
      // The server's own lists for the pickers: its channels, and the people still in it (not those banned or gone).
      names: { channels: CHANNELS, members: Object.fromEntries([...members].filter(([id]) => !gone.has(id)).map(([id, one]) => [id, one.name])) },
      extra: [
        { name: "moderation_cases", args: { view: "all", what: "all", by: "all", when: "all", page: 1, limit: 10, q: "mika" } },
        { name: "moderation_people", args: { who: "strikes", page: 1, limit: 10, q: "mika" } },
      ],
      press: [
        { method: "moderation_answer", args: { case: open(people.noor.id), answer: "right" } },
        { method: "moderation_answer", args: { case: open(people.dax.id), answer: "fine" } },
        { method: "moderation_answer", args: { case: open(people.sable.id), answer: "onit" } },
        { method: "moderation_undo", args: { case: open(people.ash.id), cases: 1 } },
        { method: "moderation_appeal", args: { case: timeout, answer: "keep" } },
        { method: "moderation_act", args: { member: people.ivy.id, what: "note", note: "Keeps spoiling the new episode" } },
        { method: "moderation_act", args: { member: people.quill.id, what: "warn", reason: "Free-Nitro links again" } },
        { method: "moderation_raid", args: { raid: String(raid.raid_id), what: "end" } },
      ],
    };
  },
};
export default seed;

/**
 * A new server's page (`moderation-empty`): the module set up and nothing yet written, as the owner finds it right after
 * adding the bot. Its lists are empty, and the search words get "no match" pictures.
 */
export const empty: ReplaySeed = {
  module: "moderation",
  search: ["mika", "zzzz"],
  async seed(rig) {
    serverOf();
    const now = Date.now();
    await ok(rig.command("help"), "/help");
    setMod(rig, {});
    setRow(rig, GUILD, "started", now - HOUR);
    return { names: { channels: CHANNELS, members: Object.fromEntries([ADA, BO, CY, KAI].map(person => [person.id, person.name])) } };
  },
};
