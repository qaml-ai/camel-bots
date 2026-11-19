// /mod setup: two minutes, one private message that edits itself step by step (Back and Next on each; Next never
// blocks, as every step has a good default). Run again, it opens on the last step with today's numbers on top.
import type { CommandEvent, Ctx, InteractionEvent, LayoutMessage, Row } from "camel-bots";
import { card, channelMention, COLORS, errorText, isBusy, joinList, privately, roleMention, userMention } from "../core/index.ts";
import { GENTLE } from "./config.ts";
import { INTRO, PINGS, STATUS } from "./copy.ts";
import { gentleUntil, pingList, readServer, rowOf, saveRow, type Server } from "./server.ts";
import { alertsChannel, button, pingRow, postIntro, serverFacts, slash } from "./cases.ts";
import { mayDo } from "./exempt.ts";
import { todayNumbers } from "./status.ts";
import { testMessage } from "./rules.ts";
import type { ModCore, ModSettings } from "./settings.ts";

const id = (...parts: Array<string | number>) => `moderation:setup:${parts.join(":")}`;
const nav = (step: number): Row => ({ type: "row", components: [
  ...(step > 1 ? [button(id("go", step - 1), "Back")] : []),
  ...(step < 5 ? [button(id("go", step + 1), "Next", "primary")] : [button(id("test"), "Test a message", "secondary", "moderation-test"), button(id("done"), "Done", "success")]),
] });

export async function setupCommand(event: CommandEvent, ctx: Ctx, core: ModCore): Promise<void> {
  const guild = event.guild!;
  const server = await readServer(ctx, guild);
  const settings = await core.settings(guild);
  const again = server.rows.has("setup_done");
  await ctx.reply({ ...(await step(ctx, core, server, settings, again ? 5 : 1, again)), ephemeral: true });
}

async function step(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, n: number, numbers = false): Promise<LayoutMessage> {
  const guild = server.guild;
  const title = `Step ${n} of 5. ${["Where should staff see what the bot does?", "Who are your staff?", "Your rules.", "Keep a log?", "Check."][n - 1]}`;
  const rows: Row[] = [];
  const text: string[] = [];
  if (n === 1) {
    text.push("The bot posts a card here each time it removes something, with buttons to undo it or act. Only staff should see this channel.");
    if (settings.alertChannel) text.push(`Now: ${channelMention(settings.alertChannel)}.`);
    rows.push({ type: "row", components: [button(id("make"), "Make a private #mod-alerts", "primary")] });
    rows.push({ type: "row", components: [{ type: "channelSelect", customId: id("alerts"), placeholder: "Or pick a channel", channelTypes: ["text"], ...(settings.alertChannel ? { defaults: [settings.alertChannel] } : {}) }] });
  } else if (n === 2) {
    const staff = await core.staffRoles(guild);
    const pings = pingList(server, (await serverFacts(ctx, server)).owner);
    text.push("Staff can undo, time out, kick and ban from the cards, and the rules skip them. The server's owner always can. Kick, Ban and Time out on a card also need that Discord permission.");
    text.push(pings.length ? PINGS.who(joinList(pings.map(userMention))) : PINGS.nobody);
    rows.push({ type: "row", components: [{ type: "roleSelect", customId: id("staff"), placeholder: "Pick your staff roles", min: 0, max: 10, defaults: staff }] });
    rows.push(pingRow());
  } else if (n === 3) {
    const lines = server.rules.filter(rule => rule.on).map(rule => `✅ **${rule.name}**`);
    text.push(lines.join("\n"));
    const gentle = gentleUntil(server);
    if (gentle) text.push(GENTLE.act !== null ? "The AI starts gentle. For 3 days it removes only what it's very sure of and asks you about the rest. Your answers tune it." : "For 3 days the AI's removals are warnings, not strikes. Your answers tune it.");
    rows.push({ type: "row", components: [button("moderation:rules:back", "Change the rules"), ...(gentle ? [button(id("full"), "Start full protection now")] : [])] });
  } else if (n === 4) {
    // The server log is the Logs module's: with it in the bot, this step picks its channel (`logs:use-channel`).
    const logs = core.module("logs");
    const now = logs ? await logs.channel(guild) : null;
    text.push(logs ? "A log shows deleted and edited messages, role changes, server changes and new accounts joining. To show deleted messages, the bot keeps each message's text for 24 hours, then deletes it."
      : "A server log (deleted and edited messages, role changes, new accounts joining) is its own feature. Ask the bot's builder to add Logs.");
    if (now) text.push(`Now: ${channelMention(now)}.`);
    if (logs) {
      rows.push({ type: "row", components: [button(id("makelog"), "Make a private #server-log", "primary"), button(id("go", 5), "Not now")] });
      rows.push({ type: "row", components: [{ type: "channelSelect", customId: id("log"), placeholder: "Or pick a channel", channelTypes: ["text"], ...(now ? { defaults: [now] } : {}) }] });
    }
  } else {
    if (numbers) {
      const today = await todayNumbers(ctx, core, guild);
      text.push(`${STATUS.today(today.removed, today.undone, today.unsure)} ${today.raids ? `${today.raids === 1 ? "1 raid" : `${today.raids} raids`}.` : "No raids."} ${STATUS.ai(settings.ai, 0)}`);
    }
    text.push((await checks(ctx, core, server, settings)).join("\n"));
    if (numbers) rows.push({ type: "row", components: [1, 2, 3, 4].map(at => button(id("go", at), ["Mod alerts", "Staff", "Rules", "Log"][at - 1]!)) });
  }
  rows.push(nav(n));
  return card({ title, text, rows, color: COLORS.brand });
}

/** Step 5's lines, ✅ or ⚠️. */
async function checks(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings): Promise<string[]> {
  const guild = server.guild;
  const staff = await core.staffRoles(guild);
  const ai = server.rules.filter(rule => rule.on && rule.kind === "ai").length;
  const [seen] = await ctx.sql.query<{ n: number }>("select count(distinct channel_id) as n from moderation_messages where guild_id = ? and at > ?", guild, Date.now() - 86_400_000);
  const lines = [
    settings.alertChannel ? `✅ Cards go to ${channelMention(settings.alertChannel)}.` : "⚠️ No Mod alerts channel yet. The bot makes a private #mod-alerts on its first card.",
    staff.length ? `✅ Staff are ${joinList(staff.map(roleMention))}.` : "⚠️ No staff roles yet. Only the owner and those with Discord's moderator permissions can press the buttons on cards.",
    `✅ ${server.rules.filter(rule => rule.on).length} rules on, ${ai} of them checked by the AI.`,
    `✅ The bot has seen messages in ${seen?.n ?? 0} channels in the last day. To see every message, the bot must be in all channels. Pick All channels on its page at bots.camelai.com.`,
    rowOf<number>(server.rows, "timeout_refused", 0) ? "⚠️ The bot couldn't time someone out. Drag its role above your members' roles (Server Settings > Roles)." : "Tip. Keep the bot's role above your members' roles (Server Settings > Roles), or it can't time them out.",
  ];
  // Joins: whether Discord lets the bot see them, checked at most once a day.
  let joins = rowOf<{ ok: boolean; at: number } | null>(server.rows, "joins_check", null);
  if (!joins || joins.at < Date.now() - 86_400_000) {
    joins = { ok: await ctx.discord.listMembers(guild, { limit: 1 }).then(() => true, () => false), at: Date.now() };
    await saveRow(ctx, guild, "joins_check", joins);
  }
  if (!joins.ok) lines.push("⚠️ The bot can't see joins (Discord hasn't allowed it for this app yet). Raid protection watches messages instead.");
  lines.push("Tip. Turn on Discord's AutoMod too (Server Settings > Safety Setup > AutoMod). It blocks spam before anyone sees it, and this bot handles the rest.");
  return lines;
}

/** A click on the setup message (Manage Server, as the command). */
export async function setupClick(event: InteractionEvent, ctx: Ctx, core: ModCore, parts: string[]): Promise<void> {
  const guild = event.guild!;
  const [, what = "", arg = ""] = parts;
  const server = await readServer(ctx, guild);
  if (!(await mayDo(ctx, server, event.user.id, "manageServer"))) return void (await ctx.reply(privately("Setting up moderation needs Manage Server.")));
  const settings = await core.settings(guild);
  const show = async (n: number, notice?: string) => {
    const message = await step(ctx, core, server, await core.settings(guild), n);
    if (notice) message.layout.unshift({ type: "text", content: notice });
    return event.message ? ctx.discord.edit(event.message.id, message) : ctx.reply({ ...message, ephemeral: true });
  };
  // After a change (a setting saved, a channel made, staff roles every module's settingsChanged heard), a card that
  // can't be drawn again (Discord busy, or anything) never fails the event: that would undo the save while Discord
  // keeps what was done, such as a channel made or another module's overwrites (as /settings does). `done` says what
  // was done, for the line the person gets instead.
  const shown = async (n: number, notice: string | undefined, done: string = INTRO.saved) => {
    try {
      await show(n, notice);
    } catch (error) {
      core.log(`setup: done, but the card couldn't be shown again: ${errorText(error)}`);
      await ctx.reply(privately(`${done} ${INTRO.cardNextTime}`)).catch(() => undefined);
    }
  };
  if (what === "go") return void (await show(Number(arg) || 1));
  if (what === "test") {
    return void (await ctx.reply(privately(await testMessage(ctx, server, settings, event.fields?.text ?? ""))));
  }
  if (what === "done") {
    await saveRow(ctx, guild, "setup_done", Date.now());
    return void (await (event.message ? ctx.discord.edit(event.message.id, card({ title: "All set", text: `Run ${slash(core, "setup")} again any time to see today's numbers or change these.` })) : ctx.reply(privately("All set."))));
  }
  if (what === "make") {
    if (!settings.alertChannel) {
      const made = await alertsChannel(ctx, core, server, settings);
      const said = made ? `✅ Made ${channelMention(made)}.` : `⚠️ ${INTRO.noChannel(slash(core, "setup"))}`;
      return void (await shown(2, said, said));
    }
    return void (await show(2));
  }
  if (what === "alerts") {
    const channel = event.values?.[0] ?? null;
    await core.setSetting(guild, "alertChannel", channel);
    if (channel && channel !== settings.alertChannel) await postIntro(ctx, core, server, channel);
    return void (await shown(2, undefined));
  }
  if (what === "staff") {
    const picked = event.values ?? [];
    try { await core.setGeneral(guild, "staffRoles", picked); } catch (error) { return void (await show(2, `⚠️ ${(error as Error).message}`)); }
    // The private #mod-alerts the bot made was made for the staff roles of that day; these others can't see it yet.
    const made = rowOf<{ channel: string; roles?: string[] } | null>(server.rows, "alerts_made", null);
    const blind = made && made.channel === settings.alertChannel ? picked.filter(role => !(made.roles ?? []).includes(role)) : [];
    const warning = blind.length ? ` ⚠️ ${INTRO.staffCantSee(channelMention(made!.channel), joinList(blind.map(roleMention)))}` : "";
    return void (await shown(2, `Saved.${warning}`, `${INTRO.saved}${warning}`));
  }
  if (what === "full") {
    await saveRow(ctx, guild, "ended_gentle", Date.now());
    server.rows.set("ended_gentle", Date.now());
    return void (await show(3, "Full protection is on."));
  }
  if (what === "makelog") {
    let channel: string;
    try {
      ({ id: channel } = await ctx.discord.createChannel({ guild, name: "server-log", private: true, roles: (await core.staffRoles(guild)).slice(0, 20), topic: "The server log from this bot. Only staff can see this channel." }));
    } catch (error) {
      if (isBusy(error)) throw error;
      return void (await show(4, "⚠️ The bot couldn't make #server-log. It needs Manage Channels. Or pick a channel."));
    }
    await core.emit("logs:use-channel", { guild, channel });
    const said = `✅ Made ${channelMention(channel)}.`;
    return void (await shown(5, said, said));
  }
  if (what === "log") {
    if (event.values?.[0]) await core.emit("logs:use-channel", { guild, channel: event.values[0] });
    return void (await shown(5, undefined));
  }
  await show(1);
}
