// Staff's changes: `/coins change` (give, take, set, reset, freeze, unfreeze) with a one-use Undo, resetting everyone
// (from the staff card or Reset with nobody picked), and the export. Discord keeps the commands to Manage Server
// (`requires` in index.ts); their buttons are on private replies only that staff member sees.
import type { CommandEvent, InteractionEvent, LayoutMessage, Message } from "camel-bots";
import { fitText, plural, privately } from "../core/index.ts";
import { MAX_AMOUNT, resetEveryone, resetMember, setFrozen, staffChange } from "./ledger.ts";
import { box, button, buttons, DAY, log, money, safe, type Here } from "./format.ts";
import { addPending, takePending, wallet } from "./store.ts";

type Undo = { user: string; name: string; change: number };

export async function changeCommand(h: Here, event: CommandEvent): Promise<Message> {
  const { action = "", member: user, amount, reason: typedReason } = event.options as Record<string, string | number | undefined>;
  const reason = typeof typedReason === "string" ? fitText(typedReason.trim(), 200) : "";
  if (action === "reset" && typeof user !== "string") return resetConfirm();
  const moves = action === "give" || action === "take" || action === "set";
  if (typeof user !== "string" || (moves && typeof amount !== "number")) return privately("Pick a member and an amount.");
  const target = event.resolved?.users?.[user];
  if (target?.bot) return privately("Bots don't have coins.");
  // Coins are a staff action on a member, so it follows the same rule as moderation's: never the owner, and only
  // members whose highest role is below the actor's (core.mayActOn, which reads the roles for the manifest's `roles`).
  if (user !== event.user.id) {
    const cannot = await h.core.mayActOn(h.guild, event.user.id, user, "change");
    if (cannot) return privately(cannot);
  }
  const least = action === "set" ? 0 : 1;
  if (moves && !(Number.isInteger(amount) && (amount as number) >= least && (amount as number) <= MAX_AMOUNT)) return privately(`The amount is a whole number from ${least} to 1,000,000,000.`);
  if (user === event.user.id && !h.s.staffSelfEdit && (await h.ctx.discord.getServer(h.guild)).owner !== user) {
    return privately("You can't change your own coins. The server owner can, or a setting in /settings allows it.");
  }
  const name = target?.name ?? "That member", who = safe(name), staff = safe(event.user.name);
  let text: string, logged: string, undo = 0;
  if (moves) {
    const n = amount as number;
    const delta = action === "give" ? n : action === "take" ? -n : n - (await wallet(h.ctx, h.guild, user)).balance;
    const done = await staffChange(h, user, name, `staff_${action}`, delta, event.user.id, reason);
    undo = done.change;
    const now = `${who} now has ${money(h, done.balance)}.`;
    if (action === "give") [text, logged] = [`${now} That's ${money(h, done.change)} more.`, `🧾 ${staff} gave ${who} ${money(h, done.change)}.`];
    else if (action === "take") [text, logged] = [`${now} That's ${money(h, -done.change)} less.${-done.change < n ? ` They only had ${money(h, done.had)}.` : ""}`, `🧾 ${staff} took ${money(h, -done.change)} from ${who}.`];
    else [text, logged] = [`${now} They had ${money(h, done.had)}.`, `🧾 ${staff} set ${who}'s coins to ${money(h, done.balance)}. They had ${money(h, done.had)}.`];
  } else if (action === "reset") {
    const had = await resetMember(h, user, event.user.id);
    [text, logged] = [`${who}'s coins, items, streak and history are reset. Roles from the shop stay.`, `🧾 ${staff} reset ${who}'s coins. They had ${money(h, had)}.`];
  } else {
    const frozen = action === "freeze";
    await setFrozen(h, user, name, frozen, event.user.id, reason);
    text = frozen ? `Staff froze ${who}'s coins. They still earn, but can't send, bet or buy.` : `${who}'s coins work again.`;
    logged = `🧾 ${staff} ${frozen ? "froze" : "unfroze"} ${who}'s coins.`;
  }
  await log(h, `${logged}${reason ? ` They said "${safe(reason)}".` : ""}`);
  if (!undo) return privately(text);
  const id = await addPending(h.ctx, h.guild, event.user.id, "undo", { user, name, change: undo } satisfies Undo);
  return { content: text, ephemeral: true, components: [buttons(button(`undo:${id}`, "Undo"))] };
}

/** Undo: once, for 15 minutes, exactly that change (a take-back takes what's there, and says so). */
export async function undoClick(h: Here, event: InteractionEvent, id: number): Promise<string> {
  const pending = await takePending<Undo>(h.ctx, h.guild, id, event.user.id);
  if (pending?.kind !== "undo") return "That change was undone already, or it's too old to undo.";
  const { user, name, change } = pending.data;
  const done = await staffChange(h, user, name, "undo", -change, event.user.id);
  await log(h, `🧾 ${safe(event.user.name)} undid a change to ${safe(name)}'s coins.`);
  return done.change === -change ? `Undone. ${safe(name)} has ${money(h, done.balance)} again.` : `Undone as far as it goes. ${safe(name)} had only ${money(h, done.had)}, so I took that.`;
}

/** Reset everyone's coins? */
export const resetConfirm = (): LayoutMessage => box([
  "**Reset everyone's coins?** Every member's coins, items, streaks and history go. The shop, jobs, role pay and settings stay. This can't be undone.",
  buttons(button("export:1", "Export first"), button("reset:all", "Reset coins and items", "danger"), button("reset:roles", "Reset and take back shop roles", "danger")),
]);

/** Reset everyone; with `roles`, the shop roles the bot gave are taken back through the queue (the moderation lane's 100 a minute). */
export async function resetAll(h: Here, event: InteractionEvent, roles: boolean): Promise<string> {
  const given = roles ? await h.ctx.sql.query<{ user_id: string; role_id: string }>("select user_id, role_id from economy_roles where guild_id = ? limit 10000", h.guild) : [];
  const count = await resetEveryone(h, event.user.id);
  if (given.length) {
    await h.core.queue.add(h.guild, "role", given.map(row => ({ user: row.user_id, role: row.role_id, add: false })), "moderation");
    await h.ctx.sql.exec("delete from economy_roles where guild_id = ?", h.guild);
  }
  await log(h, `🧾 ${safe(event.user.name)} reset everyone's coins (${plural(count, "member")}).`);
  return `Reset ${plural(count, "member")}.${given.length ? ` Taking back ${plural(given.length, "shop role")} over the next minutes.` : ""}`;
}

/** Rows in a part of the export: a big server's comes in parts, each a message of its own. */
export const PART_ROWS = 1_500;
const MEMBER_COLUMNS = ["user_id", "name", "balance", "earned", "spent", "streak", "frozen", "items"];
const LOG_COLUMNS = ["at", "user_id", "kind", "delta", "other", "item", "staff", "note"];
type Row = Record<string, string | number | null>;

/**
 * Part `part` (from 1) of the export: members, most coins first; then the last 30 days' log lines, in the last part
 * when they fit one, else in parts of their own after the members'.
 */
export async function exportPart(h: Here, part: number): Promise<Message> {
  const since = h.now - 30 * DAY;
  const [{ members, entries } = { members: 0, entries: 0 }] = await h.ctx.sql.query<{ members: number; entries: number }>(
    "select (select count(*) from economy_members where guild_id = ?) as members, (select count(*) from economy_log where guild_id = ? and at > ?) as entries", h.guild, h.guild, since);
  const memberParts = Math.max(1, Math.ceil(members / PART_ROWS)), logParts = entries > PART_ROWS ? Math.ceil(entries / PART_ROWS) : 0;
  const total = memberParts + logParts, at = Math.min(Math.max(1, part), total), date = new Date(h.now).toISOString().slice(0, 10);
  const files: Array<ReturnType<typeof csvFile>> = [];
  if (at <= memberParts) {
    const rows = await h.ctx.sql.query<Row>(
      "select user_id, name, balance, earned, spent, streak, frozen, (select group_concat(i.name || ' x' || v.qty, '; ') from economy_inventory v join economy_items i on i.guild_id = v.guild_id and i.id = v.item_id where v.guild_id = m.guild_id and v.user_id = m.user_id and v.qty > 0) as items from economy_members m where guild_id = ? order by balance desc, user_id limit ? offset ?",
      h.guild, PART_ROWS, (at - 1) * PART_ROWS);
    files.push(csvFile(`coins-${h.guild}-${date}${total > 1 ? `-part${at}` : ""}.csv`, MEMBER_COLUMNS, rows));
  }
  if (at > memberParts || (at === memberParts && !logParts && entries)) {
    const rows = await h.ctx.sql.query<Row>(
      "select at, user_id, kind, delta, other_id as other, item_id as item, staff_id as staff, note from economy_log where guild_id = ? and at > ? order by id limit ? offset ?",
      h.guild, since, PART_ROWS, Math.max(0, at - memberParts - 1) * PART_ROWS);
    files.push(csvFile(`coins-log-${h.guild}-${date}${logParts > 1 ? `-part${at - memberParts}` : ""}.csv`, LOG_COLUMNS, rows));
  }
  return {
    content: total > 1 ? `Part ${at} of ${total}.` : "Here's the export.", files, ephemeral: true,
    ...(at < total ? { components: [buttons(button(`export:${at + 1}`, "Next part", "primary"))] } : {}),
  };
}

/** A CSV file with a header; text a spreadsheet would run as a formula starts with '. */
function csvFile(name: string, columns: readonly string[], rows: readonly Row[]): { name: string; data: Uint8Array; contentType: string } {
  const cell = (value: string | number | null) => {
    if (typeof value === "number") return String(value);
    const text = /^[=+\-@]/.test(value ?? "") ? `'${value}` : value ?? "";
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const csv = [columns.join(","), ...rows.map(row => columns.map(key => cell(row[key] ?? null)).join(","))].join("\n");
  // Its UTF-8 bytes (bots have no TextEncoder).
  const bytes: number[] = [];
  for (const char of csv) {
    const code = char.codePointAt(0)!;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return { name, data: new Uint8Array(bytes), contentType: "text/csv" };
}
