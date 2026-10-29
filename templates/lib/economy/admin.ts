// Staff's changes: `/coins change` (give, take, set, reset, freeze, unfreeze) with a one-use Undo, resetting everyone
// (from the staff card or Reset with nobody picked), and the export. Discord keeps the commands to Manage Server
// (`requires` in index.ts); their buttons are on private replies only that staff member sees.
import type { CommandEvent, Ctx, InteractionEvent, LayoutMessage, Message } from "camel-bots";
import { fitText, plural, privately } from "../core/index.ts";
import { book, MAX_AMOUNT, resetEveryone, resetMember, setFrozen, staffChange } from "./ledger.ts";
import { box, button, buttons, DAY, log, money, safe } from "./format.ts";
import type { EconomyCore } from "./settings.ts";
import { addPending, takePending, wallet } from "./store.ts";

type Undo = { user: string; name: string; change: number };

export async function changeCommand(event: CommandEvent, ctx: Ctx, core: EconomyCore, guild: string): Promise<Message> {
  const action = String(event.options.action ?? "");
  const user = typeof event.options.member === "string" ? event.options.member : null;
  const amount = typeof event.options.amount === "number" ? event.options.amount : null;
  const reason = typeof event.options.reason === "string" ? fitText(event.options.reason.trim(), 200) : "";
  if (action === "reset" && !user) return resetConfirm();
  const ask = action === "give" || action === "take" || action === "set";
  if (!user || (ask && amount === null)) return privately("Pick a member and an amount.");
  const target = event.resolved?.users?.[user];
  if (target?.bot) return privately("Bots don't have coins.");
  if (ask && !(Number.isInteger(amount) && amount! >= (action === "set" ? 0 : 1) && amount! <= MAX_AMOUNT)) return privately(`The amount is a whole number from ${action === "set" ? 0 : 1} to 1,000,000,000.`);
  const s = await core.settings(guild);
  if (user === event.user.id && !s.staffSelfEdit && (await ctx.discord.getServer(guild)).owner !== user) {
    return privately("You can't change your own coins. The server owner can, or a setting in /settings allows it.");
  }
  const name = target?.name ?? "That member", who = safe(name), staff = safe(event.user.name), said = reason ? ` They said "${safe(reason)}".` : "";
  const b = await book(ctx, core, guild);
  let text: string, logged: string, undo = 0;
  if (action === "give" || action === "take" || action === "set") {
    const delta = action === "give" ? amount! : action === "take" ? -amount! : amount! - (await wallet(ctx, guild, user)).balance;
    const done = await staffChange(b, user, name, `staff_${action}`, delta, event.user.id, reason);
    undo = done.change;
    text = action === "give" ? `${who} now has ${money(s, done.balance)}. That's ${money(s, done.change)} more.`
      : action === "take" ? `${who} now has ${money(s, done.balance)}. That's ${money(s, -done.change)} less.${-done.change < amount! ? ` They only had ${money(s, done.had)}.` : ""}`
      : `${who} now has ${money(s, done.balance)}. They had ${money(s, done.had)}.`;
    logged = action === "give" ? `🧾 ${staff} gave ${who} ${money(s, done.change)}.` : action === "take" ? `🧾 ${staff} took ${money(s, -done.change)} from ${who}.` : `🧾 ${staff} set ${who}'s coins to ${money(s, done.balance)}. They had ${money(s, done.had)}.`;
  } else if (action === "reset") {
    const had = await resetMember(b, user, event.user.id);
    text = `${who}'s coins, items, streak and history are reset. Roles from the shop stay.`;
    logged = `🧾 ${staff} reset ${who}'s coins. They had ${money(s, had)}.`;
  } else {
    const frozen = action === "freeze";
    await setFrozen(b, user, name, frozen, event.user.id, reason);
    text = frozen ? `Staff froze ${who}'s coins. They still earn, but can't send, bet or buy.` : `${who}'s coins work again.`;
    logged = `🧾 ${staff} ${frozen ? "froze" : "unfroze"} ${who}'s coins.`;
  }
  await log(core, s, guild, logged + said);
  if (!undo) return privately(text);
  const id = await addPending(ctx, guild, event.user.id, "undo", { user, name, change: undo } satisfies Undo);
  return { content: text, ephemeral: true, components: [{ type: "row", components: [button(`undo:${id}`, "Undo")] }] };
}

/** Undo: once, for 15 minutes, exactly that change (a take-back takes what's there, and says so). */
export async function undoClick(event: InteractionEvent, ctx: Ctx, core: EconomyCore, guild: string, id: number): Promise<string> {
  const pending = await takePending<Undo>(ctx, guild, id, event.user.id);
  if (!pending || pending.kind !== "undo") return "That change was undone already, or it's too old to undo.";
  const s = await core.settings(guild);
  const { user, name, change } = pending.data;
  const done = await staffChange(await book(ctx, core, guild), user, name, "undo", -change, event.user.id, "");
  await log(core, s, guild, `🧾 ${safe(event.user.name)} undid a change to ${safe(name)}'s coins.`);
  return done.change === -change ? `Undone. ${safe(name)} has ${money(s, done.balance)} again.` : `Undone as far as it goes. ${safe(name)} had only ${money(s, done.had)}, so I took that.`;
}

/** Reset everyone's coins? */
export const resetConfirm = (): LayoutMessage => box([
  "**Reset everyone's coins?** Every member's coins, items, streaks and history go. The shop, jobs, role pay and settings stay. This can't be undone.",
  buttons(button("export:1", "Export first"), button("reset:all", "Reset coins and items", "danger"), button("reset:roles", "Reset and take back shop roles", "danger")),
]);

/** Reset everyone; with `roles`, the shop roles the bot gave are taken back through the queue (25 a minute). */
export async function resetAll(event: InteractionEvent, ctx: Ctx, core: EconomyCore, guild: string, roles: boolean): Promise<string> {
  const s = await core.settings(guild);
  const given = roles ? await ctx.sql.query<{ user_id: string; role_id: string }>("select user_id, role_id from economy_roles where guild_id = ? limit 10000", guild) : [];
  const count = await resetEveryone(await book(ctx, core, guild), event.user.id);
  if (given.length) {
    await core.queue.add(guild, "role", given.map(row => ({ user: row.user_id, role: row.role_id, add: false })), "moderation");
    await ctx.sql.exec("delete from economy_roles where guild_id = ?", guild);
  }
  await log(core, s, guild, `🧾 ${safe(event.user.name)} reset everyone's coins (${plural(count, "member")}).`);
  return `Reset ${plural(count, "member")}.${given.length ? ` Taking back ${plural(given.length, "shop role")} over the next minutes.` : ""}`;
}

/** Rows in a part of the export: a ctx call's arguments are 128 KB, so a big server's comes in parts. */
export const PART_ROWS = 1_500;

/** Part `part` (from 1): members, most coins first; then the last 30 days' log lines (with the last part, when few). */
export async function exportPart(ctx: Ctx, guild: string, part: number): Promise<Message> {
  const since = Date.now() - 30 * DAY;
  const [counts] = await ctx.sql.query<{ members: number; lines: number }>(
    "select (select count(*) from economy_members where guild_id = ?) as members, (select count(*) from economy_log where guild_id = ? and at > ?) as lines", guild, guild, since);
  const memberParts = Math.max(1, Math.ceil(counts!.members / PART_ROWS)), logParts = counts!.lines > PART_ROWS ? Math.ceil(counts!.lines / PART_ROWS) : 0;
  const total = memberParts + logParts, at = Math.min(Math.max(1, part), total);
  const date = new Date().toISOString().slice(0, 10);
  const files: Array<{ name: string; data: Uint8Array; contentType: string }> = [];
  if (at <= memberParts) {
    const rows = await ctx.sql.query<Record<string, string | number | null>>(
      "select user_id, name, balance, earned, spent, streak, frozen, (select group_concat(i.name || ' x' || v.qty, '; ') from economy_inventory v join economy_items i on i.guild_id = v.guild_id and i.id = v.item_id where v.guild_id = m.guild_id and v.user_id = m.user_id and v.qty > 0) as items from economy_members m where guild_id = ? order by balance desc, user_id limit ? offset ?",
      guild, PART_ROWS, (at - 1) * PART_ROWS);
    files.push({ name: `coins-${guild}-${date}${total > 1 ? `-part${at}` : ""}.csv`, data: utf8(csv(["user_id", "name", "balance", "earned", "spent", "streak", "frozen", "items"], rows)), contentType: "text/csv" });
  }
  if (at > memberParts || (at === memberParts && !logParts && counts!.lines)) {
    const rows = await ctx.sql.query<Record<string, string | number | null>>(
      "select at, user_id, kind, delta, other_id as other, item_id as item, staff_id as staff, note from economy_log where guild_id = ? and at > ? order by id limit ? offset ?",
      guild, since, PART_ROWS, logParts ? (at - memberParts - 1) * PART_ROWS : 0);
    files.push({ name: `coins-log-${guild}-${date}${logParts > 1 ? `-part${at - memberParts}` : ""}.csv`, data: utf8(csv(["at", "user_id", "kind", "delta", "other", "item", "staff", "note"], rows)), contentType: "text/csv" });
  }
  return {
    content: total > 1 ? `Part ${at} of ${total}.` : "Here's the export.", files, ephemeral: true,
    ...(at < total ? { components: [{ type: "row" as const, components: [button(`export:${at + 1}`, "Next part", "primary")] }] } : {}),
  };
}

/** CSV with a header; text that a spreadsheet would run as a formula starts with '. */
function csv(header: readonly string[], rows: ReadonlyArray<Record<string, string | number | null>>): string {
  const cell = (value: string | number | null) => {
    if (typeof value === "number") return String(value);
    const text = /^[=+\-@]/.test(value ?? "") ? `'${value}` : value ?? "";
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [header.join(","), ...rows.map(row => header.map(key => cell(row[key] ?? null)).join(","))].join("\n");
}

/** Text as UTF-8 bytes (a file's data). */
function utf8(text: string): Uint8Array {
  const bytes: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return new Uint8Array(bytes);
}
