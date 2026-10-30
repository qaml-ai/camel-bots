// Staff's role menu builder (`welcome menu`, Manage Roles, or setup's 🎭 Role menus): the list, "New menu from…"
// presets (they make the roles a server lacks), and a menu's panel with a live preview, where every change saves at
// once and redraws the panel in place (a posted menu's message is edited to match). These are private replies to a
// command with `requires`, so only that staff member can press them; what they pick is checked (roles.ts).
import type { Ctx, InteractionEvent, LayoutMessage, Row } from "camel-bots";
import { channelMention, escapeMarkdown, fitText, formatNumber, isBusy, joinList, plural, roleMention } from "../core/index.ts";
import { MAX_MENUS, MAX_MENU_ROLES, PRESETS, type MenuMode } from "./config.ts";
import type { WelcomeCore } from "./settings.ts";
import { getMenu, getState, listMenus, saveMenu, setState, type Menu, type MenuRole } from "./store.ts";
import { box, button, defaults, row, text } from "./cards.ts";
import { checkPicks, colorAbove, staffSounding } from "./roles.ts";
import { postedMenu, refreshPosted, ruleLine } from "./picker.ts";
import { refreshStart } from "./start.ts";
import { couldntPost, takeDown } from "./later.ts";

/** "How many", as the mode select offers it: value → [mode, the number for "upto", label, short label]. */
const MODES: Record<string, [MenuMode, number, string, string]> = {
  any: ["any", 0, "Any number", "any number"],
  one: ["one", 0, "Just one (picking another swaps it)", "just one"],
  forever: ["forever", 0, "Just one, for good", "just one, for good"],
  up2: ["upto", 2, "Up to 2", "up to 2"],
  up3: ["upto", 3, "Up to 3", "up to 3"],
  up5: ["upto", 5, "Up to 5", "up to 5"],
};
const LOOKS = { buttons: "A button per role", open: "One Choose roles button" } as const;
/** One emoji: Unicode (with its skin tone or joins), or a server's own (<:name:id>). */
const EMOJI = /^(<a?:\w{2,32}:\d{17,20}>|(\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)(\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic}\uFE0F?)*)$/u;

const mode = (menu: Menu) => MODES[menu.mode === "upto" ? `up${menu.max}` : menu.mode] ?? MODES.any!;
const posted = (menu: Menu) => !!(menu.channel && menu.message && !menu.stale);
const where = (menu: Menu) => (menu.stale ? "⚠️ Its message was deleted. Post it again." : posted(menu) ? `Posted in ${channelMention(menu.channel!)}.` : "Not posted. It's in Pick your roles.");

/** The list of menus, and "New menu from…". */
export async function menuList(ctx: Ctx, guild: string, notice = ""): Promise<LayoutMessage> {
  const menus = await listMenus(ctx, guild);
  return box([
    text(`## 🎭 Role menus\n-# Members pick roles from these. ${MAX_MENUS} menus at most, ${MAX_MENU_ROLES} roles each.${notice ? `\n> ${notice}` : ""}`),
    ...menus.map(menu => ({
      type: "section" as const, text: `**${escapeMarkdown(menu.title)}** · ${plural(menu.roles.length, "role")} · ${mode(menu)[3]}\n-# ${where(menu)}`,
      accessory: button(`welcome:mb:${menu.id}:open`, "Change", { emoji: "✏️" }),
    })),
    !menus.length && text("No role menus yet."),
    { type: "row", components: [{ type: "select", customId: "welcome:mn:new", placeholder: "New menu from…", options: PRESETS.map(preset => ({ label: preset.label, value: preset.id })) }] },
  ], true);
}

/** A menu's panel: its preview as members see it, what it is, and every change. `here`: the panel's channel. */
export async function menuPanel(ctx: Ctx, guild: string, menu: Menu, here: string, notice = "", confirming = false): Promise<LayoutMessage> {
  // Its warnings need the server's roles: Discord or camel saying wait leaves them out this time, never fails the change.
  const roles = await ctx.discord.listRoles(guild).catch(error => { if (isBusy(error)) return []; throw error; });
  const ids = menu.roles.map(role => role.id);
  const above = colorAbove(roles, ids);
  const list = menu.roles.length ? menu.roles.map(role => `${role.emoji ? `${role.emoji} ` : ""}${escapeMarkdown(role.name)}`).join(", ") : "None yet. Pick some below.";
  const lines = [
    `## Role menu${notice ? `\n> ${notice}` : ""}`, `**Roles** ${list}`, `**How many** ${mode(menu)[2]}`, `**Looks** ${LOOKS[menu.look]}`,
    `**Only for** ${menu.only ? roleMention(menu.only) : "Everyone"}`,
    posted(menu) ? `**Posted in** ${channelMention(menu.channel!)}` : menu.stale ? where(menu) : "Not posted. It's still in Pick your roles.",
    ...staffSounding(roles, ids).map(id => `⚠️ ${roleMention(id)} sounds like a staff role. Anyone who picks it from this menu gets it.`),
    above ? `⚠️ A name shows the color of its highest colored role. ${roleMention(above.id)} is colored and sits above these, so members who have it won't see their pick. Drag these above it in Server Settings > Roles.` : "",
  ];
  const id = `welcome:mb:${menu.id}`;
  const select = (customId: string, placeholder: string, options: Array<{ label: string; value: string; description?: string }>, modal?: string): Row =>
    ({ type: "row", components: [{ type: "select", customId, placeholder, options, ...(modal ? { modal } : {}) }] });
  const preview = box([text(`-# Preview\n## ${menu.title}\n${[menu.text, menu.roles.length ? list : "", `-# ${ruleLine(menu)}`].filter(Boolean).join("\n")}`)]);
  const panel = box([
    text(lines.filter(Boolean).join("\n")),
    { type: "row", components: [{ type: "roleSelect", customId: `${id}:roles`, placeholder: "Roles in this menu", min: 1, max: MAX_MENU_ROLES, ...defaults(ids) }] },
    select(`${id}:mode`, `${mode(menu)[2]} (change how many)`, Object.entries(MODES).map(([value, [, , label]]) => ({ label, value }))),
    select(`${id}:look`, `${LOOKS[menu.look]} (change the look)`, Object.entries(LOOKS).map(([value, label]) => ({ label, value }))),
    { type: "row", components: [{ type: "roleSelect", customId: `${id}:only`, placeholder: "Only for members with… (optional)", min: 0, max: 1, ...defaults(menu.only ? [menu.only] : []) }] },
    menu.roles.length > 0 && select(`${id}:role`, "Give a role an emoji or a note…", menu.roles.map(role => ({
      label: fitText(`${role.emoji ? `${role.emoji} ` : ""}${role.name}`, 100), value: role.id, ...(role.note ? { description: fitText(role.note, 100) } : {}),
    })), "welcome-menu-role"),
    confirming
      ? row(button(`${id}:confirm`, "🗑️ Delete it", { style: "danger" }), button(`${id}:open`, "Keep it"))
      : row(button(`${id}:words`, "✏️ Words", { modal: "welcome-menu" }), button(`${id}:post`, menu.channel === here && posted(menu) ? "Update" : "📌 Post here", { style: "primary" }),
        button(`${id}:delete`, "🗑️ Delete", { style: "danger" }), button("welcome:mn:list", "◀ Menus")),
  ]);
  return { ephemeral: true, layout: [...preview.layout, ...panel.layout] };
}

/** "New menu from…": a preset's menu (its missing roles made), opened in place. */
export async function newMenu(event: InteractionEvent, ctx: Ctx, core: WelcomeCore): Promise<LayoutMessage> {
  const guild = event.guild!;
  const menus = await listMenus(ctx, guild);
  if (menus.length >= MAX_MENUS) return menuList(ctx, guild, `That's ${MAX_MENUS} menus, the most a server can have. Change or delete one first.`);
  const preset = PRESETS.find(found => found.id === event.values?.[0]) ?? PRESETS[0]!;
  const existing = preset.roles.length ? await ctx.discord.listRoles(guild) : [];
  const roles: MenuRole[] = [], made: string[] = [], failed: string[] = [];
  for (const want of preset.roles) {
    // The server's role of that name first (any case); else one made with the preset's color and no permissions.
    const found = existing.find(role => role.id !== guild && !role.managed && role.name.toLowerCase() === want.name.toLowerCase());
    let id = found?.id;
    if (!id) {
      try {
        id = (await ctx.discord.createRole({ guild, name: want.name, mentionable: preset.mentionable === true, ...(want.color !== undefined ? { color: want.color } : {}) })).id;
        made.push(id);
      } catch (error) {
        // Discord saying wait is no "can't": no half menu is saved, and the roles made so far are found by name next time.
        if (isBusy(error)) return menuList(ctx, guild, "Discord asked me to wait, so I stopped before making the menu. Try again in a minute. The roles I made are kept.");
        console.warn(`[welcome] couldn't make the role ${want.name}: ${String(error)}`);
        failed.push(`@${want.name}`);
        continue;
      }
    }
    roles.push({ id, name: found?.name ?? want.name, ...(want.emoji ? { emoji: want.emoji } : {}) });
  }
  // Roles the bot just made have no permissions, so a moderator may use them even though they sit above their own.
  const { kept, said } = await checkPicks(ctx, core, guild, event.user.id, roles.map(role => role.id), "menu", new Set(made));
  const menu: Menu = {
    id: Math.max((await getState(ctx, guild)).menuSeq, ...menus.map(other => other.id)) + 1, title: preset.title, text: preset.text, mode: preset.mode, max: preset.max ?? 0, look: "buttons",
    only: null, onlyName: "", roles: roles.filter(role => kept.includes(role.id)), channel: null, message: null, stale: false,
  };
  await saveMenu(ctx, guild, menu.id, menu);
  await setState(ctx, guild, { menuSeq: menu.id });
  if (menu.roles.length) await refreshStart(ctx, core, guild);
  const names = made.map(roleMention);
  const madeLine = !names.length ? "" : `Made ${names.length > 3 ? `${names.slice(0, 2).join(", ")} and ${formatNumber(names.length - 2)} more` : joinList(names)}. Rename or recolor them in Server Settings > Roles.`;
  const notice = [madeLine, failed.length ? `I couldn't make ${joinList(failed)}.` : "", made.length ? preset.note ?? "" : "", ...said].filter(Boolean).join(" ");
  return menuPanel(ctx, guild, menu, event.channel, notice);
}

/** A change on a menu's panel (`welcome:mb:<menu>:<action>`): saved, then the panel (or the list) to show. */
export async function menuClick(event: InteractionEvent, ctx: Ctx, core: WelcomeCore, menuId: number, action: string): Promise<LayoutMessage> {
  const guild = event.guild!;
  const menu = await getMenu(ctx, guild, menuId);
  if (!menu) return menuList(ctx, guild, "That menu was deleted.");
  if (action === "open") return menuPanel(ctx, guild, menu, event.channel);
  if (action === "delete") return menuPanel(ctx, guild, menu, event.channel, "Delete this menu? Members keep the roles they picked.", true);
  if (action === "confirm") {
    await saveMenu(ctx, guild, menuId, null);
    if (menu.message && menu.channel) await takeDown(ctx, core, guild, menu.message, menu.channel);
    await refreshStart(ctx, core, guild);
    return menuList(ctx, guild, "Deleted. Members keep the roles they picked.");
  }
  if (action === "post") {
    const said = await postMenu(ctx, core, guild, menu, event.channel);
    return menuPanel(ctx, guild, (await getMenu(ctx, guild, menuId)) ?? menu, event.channel, said);
  }
  const { next, notice } = await changed(event, ctx, core, menu, action);
  await saveMenu(ctx, guild, menuId, next);
  await refreshPosted(ctx, core, guild, menuId);
  if (action === "roles") await refreshStart(ctx, core, guild);
  const shown = (await getMenu(ctx, guild, menuId)) ?? next;
  const saved = posted(shown) ? `Saved. The menu in ${channelMention(shown.channel!)} shows it now.` : "Saved.";
  return menuPanel(ctx, guild, shown, event.channel, [saved, notice].filter(Boolean).join(" "));
}

/** The menu after one change from its panel, and anything to add after "Saved.". */
async function changed(event: InteractionEvent, ctx: Ctx, core: WelcomeCore, menu: Menu, action: string): Promise<{ next: Menu; notice: string }> {
  const value = event.values?.[0];
  const typed = (key: string) => (event.fields?.[key] ?? "").trim();
  const same = { next: menu, notice: "" };
  if (action === "mode") return value && MODES[value] ? { next: { ...menu, mode: MODES[value][0], max: MODES[value][1] }, notice: "" } : same;
  if (action === "look") return value === "buttons" || value === "open" ? { next: { ...menu, look: value }, notice: "" } : same;
  if (action === "only") {
    const name = value ? event.resolved?.roles?.[value]?.name ?? (await ctx.discord.listRoles(event.guild!)).find(role => role.id === value)?.name ?? "" : "";
    return { next: { ...menu, only: value ?? null, onlyName: name }, notice: "" };
  }
  if (action === "words") return { next: { ...menu, title: fitText(typed("title") || menu.title, 80), text: fitText(typed("text") || menu.text, 400) }, notice: "" };
  if (action === "role" && value) return roleLook(menu, value, typed("emoji"), typed("note"));
  if (action === "roles") return pickRoles(event, ctx, core, menu);
  return same;
}

/** A role's emoji and note: empty keeps it, "-" removes it; an emoji Discord won't take is left off. */
function roleLook(menu: Menu, id: string, emoji: string, note: string): { next: Menu; notice: string } {
  const bad = emoji !== "" && emoji !== "-" && !EMOJI.test(emoji);
  const roles = menu.roles.map(role => {
    if (role.id !== id) return role;
    const next = { ...role };
    if (emoji === "-") delete next.emoji;
    else if (emoji && !bad) next.emoji = emoji;
    if (note === "-") delete next.note;
    else if (note) next.note = fitText(note, 100);
    return next;
  });
  return { next: { ...menu, roles }, notice: bad ? "I couldn't use that emoji. Paste a single emoji, like 🎮." : "" };
}

/** The roles picker: new roles checked and put at the end (in the server's order), removed ones dropped. */
async function pickRoles(event: InteractionEvent, ctx: Ctx, core: WelcomeCore, menu: Menu): Promise<{ next: Menu; notice: string }> {
  const picked = (event.values ?? []).slice(0, MAX_MENU_ROLES);
  const current = menu.roles.map(role => role.id);
  const added = picked.filter(id => !current.includes(id));
  const { kept, said, roles } = added.length ? await checkPicks(ctx, core, event.guild!, event.user.id, added, "menu") : { kept: [], said: [], roles: [] };
  const fresh = roles.filter(role => kept.includes(role.id)).map(role => ({ id: role.id, name: role.name }));
  const removed = current.some(id => !picked.includes(id));
  const notice = [removed ? "Members who already have a role keep it when you take it out of the menu." : "", ...said].filter(Boolean).join(" ");
  return { next: { ...menu, roles: [...menu.roles.filter(role => picked.includes(role.id)), ...fresh] }, notice };
}

/** 📌 Post here / Update: the menu's message here (one elsewhere is deleted), or edited when it's here already. */
async function postMenu(ctx: Ctx, core: WelcomeCore, guild: string, menu: Menu, here: string): Promise<string> {
  if (!menu.roles.length) return "Pick its roles first.";
  if (menu.channel === here && posted(menu)) {
    await refreshPosted(ctx, core, guild, menu.id);
    return "Updated.";
  }
  const sent = await core.post({ guild, channel: here, purpose: "role-menu" }, postedMenu(menu));
  if (!sent.ok) return couldntPost("I couldn't post it here.", sent);
  await saveMenu(ctx, guild, menu.id, { ...menu, channel: here, message: sent.id, stale: false });
  if (!menu.message || !menu.channel) return "Posted.";
  await takeDown(ctx, core, guild, menu.message, menu.channel);
  return menu.channel === here ? "Posted." : `Posted. I removed the old one from ${channelMention(menu.channel)}.`;
}
