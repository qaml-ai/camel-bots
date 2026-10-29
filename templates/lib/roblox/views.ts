// What members see: the verify panel, the link card, and the card a check answers with (verified, up to date, held,
// waiting for verification). Change the panel's words in config.ts (TEXT), its look here.
import type { CommandEvent, Ctx, InteractionEvent, LayoutMessage, Row } from "camel-bots";
import { COLORS, card, escapeMarkdown, joinList, privately, roleMention } from "../core/index.ts";
import { TEXT } from "./config.ts";
import type { RobloxCore } from "./settings.ts";
import type { Checked } from "./sync.ts";
import { heldText } from "./requirements.ts";
import { parseRanks, type Person } from "./store.ts";
import { groupName } from "./reads.ts";

/** Every Update and Verify button, the panel's and /… verify's: `roblox:me`. Done on the link card: `roblox:me:done`. */
export const ME = "roblox:me";
export const DONE = "roblox:me:done";

export const groupUrl = (id: number) => `https://www.roblox.com/communities/${id}`;
export const profileUrl = (id: number) => `https://www.roblox.com/users/${id}/profile`;
const link = (label: string, url: string) => ({ type: "button" as const, label: `${label} ↗`, style: "link" as const, url });

/** A private card shown in place: the pressed message edited (an edit keeps it private), or a new private reply. */
export async function show(event: CommandEvent | InteractionEvent, ctx: Ctx, message: LayoutMessage): Promise<void> {
  const { ephemeral: _, ...edit } = message;
  if (event.kind === "interaction" && event.message) await ctx.discord.edit(event.message.id, edit);
  else await ctx.reply({ ...message, ephemeral: true });
}

/** The panel setup posts (without verification in the bot): the server's icon, the words, one button. */
export function panelMessage(icon: string | null): LayoutMessage {
  return card({
    title: TEXT.panelTitle, text: [TEXT.panelText, TEXT.panelSmall], ...(icon ? { thumbnail: icon } : {}),
    rows: [{ type: "row", components: [{ type: "button", customId: ME, label: TEXT.panelButton, emoji: "✅", style: "success" }] }],
  });
}

/** How to link on camel's page, with its link and Done. */
export async function linkCard(ctx: Ctx): Promise<LayoutMessage> {
  return card({
    title: TEXT.linkTitle, text: [TEXT.linkSteps, TEXT.linkSmall], ephemeral: true,
    rows: [{ type: "row", components: [link(TEXT.linkButton, await ctx.roblox.linkUrl()), { type: "button", customId: DONE, label: TEXT.done, style: "primary" }] }],
  });
}

/** Their headshot for a card, or nothing when Roblox is busy. */
export async function headshot(ctx: Ctx, roblox: number): Promise<string | undefined> {
  return (await ctx.roblox.avatar(roblox, { type: "headshot", size: 150 }).catch(() => null)) ?? undefined;
}

/** "**Builder Man** (@builderman)." */
export const accountLine = (person: Pick<Person, "display_name" | "roblox_name">) => TEXT.accountLine(escapeMarkdown(person.display_name || person.roblox_name), escapeMarkdown(person.roblox_name));

/** "You got @Staff Sergeant. @Sergeant was taken." or "" when nothing changed. */
export function changesText(checked: Pick<Checked, "given" | "taken">, they = false): string {
  const parts: string[] = [];
  if (checked.given.length) parts.push((they ? TEXT.theyGot : TEXT.youGot)(joinList(checked.given.map(roleMention))));
  if (checked.taken.length) parts.push(TEXT.wasTaken(joinList(checked.taken.map(roleMention)), checked.taken.length > 1));
  return parts.join(" ");
}

/** The answer to a member's own press (Verify, Update, Done, /… verify, Test it on me). */
export async function memberCard(ctx: Ctx, core: RobloxCore, guild: string, checked: Checked): Promise<LayoutMessage | ReturnType<typeof privately>> {
  const settings = await core.settings(guild);
  const person = checked.person;
  if (checked.kind === "busy") return privately(TEXT.busy);
  if (checked.kind === "gated") return privately(TEXT.waitForVerification);
  if (!person || checked.kind === "none" || checked.kind === "unlinked" || checked.kind === "left") return linkCard(ctx);
  const group = await groupName(ctx, guild, settings.group);
  const rows: Row[] = [];
  if (checked.kind === "held") {
    const text = heldText(person.flag!, person, settings, group, await core.timezone(guild), Date.now());
    if (person.flag === "group") rows.push({ type: "row", components: [link(TEXT.openGroup, groupUrl(settings.group))] });
    return card({ title: TEXT.beforeSetupTitle, text: [accountLine(person), text, TEXT.mistake], color: COLORS.warn, rows, ephemeral: true });
  }
  const main = parseRanks(person)[String(settings.group)];
  const lines = [`${accountLine(person)}${main && main[0] >= 1 ? ` ${TEXT.rankLine(escapeMarkdown(main[1]), escapeMarkdown(group))}` : ""}`];
  const changes = changesText(checked);
  lines.push([changes || (checked.first ? "" : TEXT.nothingChanged), checked.nick ? TEXT.nickNow(escapeMarkdown(checked.nick)) : ""].filter(Boolean).join(" ") || TEXT.nothingChanged);
  if (checked.notInGroup) lines.push(TEXT.notInGroup(escapeMarkdown(group)));
  for (const role of checked.refused) lines.push(TEXT.roleRefused(roleMention(role)));
  if (checked.nickFailed) lines.push(checked.nickFailed === "owner" ? TEXT.nickOwner : TEXT.nickAbove);
  lines.push(TEXT.wrongAccount);
  rows.push({ type: "row", components: [
    { type: "button", customId: ME, label: TEXT.update, emoji: "🔄", style: "secondary" }, link(TEXT.changeAccount, await ctx.roblox.linkUrl()),
    ...(checked.notInGroup ? [link(TEXT.openGroup, groupUrl(settings.group))] : []),
  ] });
  const thumbnail = await headshot(ctx, person.roblox_id);
  return card({ title: checked.first ? TEXT.verifiedTitle : TEXT.upToDateTitle, text: lines, color: COLORS.good, rows, ephemeral: true, ...(thumbnail ? { thumbnail } : {}) });
}

/** Before setup: their own account, and that roles come later. */
export function beforeSetupCard(person: Pick<Person, "display_name" | "roblox_name">): LayoutMessage {
  return card({ title: TEXT.beforeSetupTitle, text: [accountLine(person), TEXT.beforeSetup], ephemeral: true });
}
