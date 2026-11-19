// /settings: a private panel with a page for each module that has settings. Channel and role settings are pickers that
// start on their current values; choices a select; toggles buttons that flip; numbers, times and text a button that
// opens a form (a form can't start filled in, so the panel's text says each current value). A module's problems
// (post.ts) show at the top of its page with a Recheck button, and how often it failed today (guard.ts). An allowed
// click edits the panel in place; a change runs the modules' settingsChanged hooks, and from then on a panel that
// can't be drawn again never fails the event (that would undo the save, while Discord keeps what the hooks did).
import type { InteractionEvent, LayoutComponent, LayoutContainer, LayoutMessage, Modal, Row } from "camel-bots";
import type { Scope } from "./scope.ts";
import { STOP_AFTER, clearProblem, listProblems } from "./post.ts";
import { describeKind, parseTyped, readSettings, showValue, writeSetting } from "./settings.ts";
import type { AnyModule, GeneralKey, Setting } from "./module.ts";
import { COLORS, privately } from "./ui.ts";
import { errorText, fitText, plural, timestamp } from "./text.ts";
import { coreFor } from "./core.ts";
import { BUSY, FAILED, failuresToday, isBusy, isolated } from "./guard.ts";

/** The forms the panel's buttons open: a short value (numbers, times) and a longer text. */
export const SETTINGS_MODALS: Record<string, Modal> = {
  "core-value": { title: "Change a setting", fields: [{ id: "value", label: "New value", style: "short", required: false, max: 100, placeholder: "Leave empty for the default" }] },
  "core-text": { title: "Change a setting", fields: [{ id: "value", label: "New text", style: "paragraph", required: false, max: 1000, placeholder: "Leave empty for the default" }] },
};

type InContainer = Exclude<LayoutComponent, LayoutContainer>;
/** Part of a page: what it shows, and what it costs of the layout's 40 components. */
type Block = { keys: string[]; components: InContainer[]; cost: number };

const PICKERS = { channel: "channelSelect", channels: "channelSelect", role: "roleSelect", roles: "roleSelect" } as const;

/** The modules /settings shows, in the bot's order: General (core) only when a module uses it (staff, time zone). */
export function settingsModules(scope: Scope): AnyModule[] {
  return scope.modules.filter(module => Object.keys(module.settings ?? {}).length > 0);
}

/** The panel at a module's page (the first module's by default), or the page holding `key`. */
export async function settingsPanel(scope: Scope, guild: string, options: { module?: string; page?: number; key?: string; notice?: string } = {}): Promise<LayoutMessage> {
  const modules = settingsModules(scope);
  const module = modules.find(found => found.id === options.module) ?? modules[0];
  if (!module) return { layout: [{ type: "text", content: "This bot has no settings." }] };
  const values = await readSettings(scope, module, guild);
  const top: InContainer[] = [];
  for (const problem of (await listProblems(scope, guild, module.id)).slice(0, 2)) {
    const stopped = problem.failures >= STOP_AFTER ? `stopped after ${problem.failures} tries` : `failed ${timestamp(problem.at)}`;
    top.push({
      type: "section", text: fitText(`⚠️ **${problem.purpose}** (${stopped}): ${problem.detail}`, 300),
      accessory: { type: "button", customId: `core:s:recheck:${module.id}:${problem.purpose}`, label: "Recheck", style: "secondary" },
    });
  }
  // How often it (or, on the first page, a module with no page of its own) failed today: the logs say what.
  const failed = (await failuresToday(scope, guild)).filter(row => row.module === module.id || (module === modules[0] && !modules.some(other => other.id === row.module)));
  for (const row of failed.slice(0, 2)) {
    const title = scope.modules.find(found => found.id === row.module)?.title ?? row.module;
    top.push({ type: "text", content: fitText(`⚠️ **${title} failed ${row.count === 1 ? "once" : plural(row.count, "time")} today** (last ${timestamp(row.at)}, in its ${row.what}): ${row.detail}\n-# The bot's logs have the details. Its other parts go on working.`, 400) });
  }
  const note = module.panelText ? await module.panelText(guild, scope.ctx, coreFor(scope, module)) : "";
  if (note.trim()) top.push({ type: "text", content: fitText(note, 600) });
  // What is left of the layout's 40 components and 4,000 characters once the heading, the problems, the note and the
  // rows below the card are in: pages need their own row of buttons.
  const used = 2 + top.reduce((sum, part) => sum + (part.type === "section" ? 3 : 1), 0) + (modules.length > 1 ? 2 : 0);
  const chars = 3_400 - top.reduce((sum, part) => sum + textOf(part).length, 0);
  // What the module leaves out in this server (a setting another module makes unused).
  const hiding = module.hidden ? await isolated(scope, module, "hidden", guild, () => module.hidden!(guild, scope.ctx, coreFor(scope, module))) : [];
  const blocks = blocksFor(module, values as Record<string, unknown>, new Set(Array.isArray(hiding) ? hiding : []));
  let pages = paginate(blocks, 40 - used, chars);
  if (pages.length > 1) pages = paginate(blocks, 40 - used - 3, chars);
  const keyPage = options.key === undefined ? -1 : pages.findIndex(page => page.some(block => block.keys.includes(options.key!)));
  const page = Math.min(Math.max(keyPage >= 0 ? keyPage : options.page ?? 0, 0), pages.length - 1);
  const components: InContainer[] = [{ type: "text", content: heading(module, page, pages.length, options.notice) }, ...top];
  for (const block of pages[page] ?? []) components.push(...block.components);
  const layout: LayoutComponent[] = [{ type: "container", accentColor: COLORS.brand, components }];
  if (modules.length > 1) {
    layout.push({ type: "row", components: [{
      type: "select", customId: "core:s:go", placeholder: "Other settings",
      options: modules.slice(0, 25).map(other => ({ label: fitText(other.title, 100), value: other.id, ...(other.description ? { description: fitText(other.description, 100) } : {}) })),
    }] });
  }
  if (pages.length > 1) {
    layout.push({ type: "row", components: [
      { type: "button", customId: `core:s:go:${module.id}:${page - 1}`, label: "◀ Back", style: "secondary", disabled: page === 0 },
      { type: "button", customId: `core:s:go:${module.id}:${page + 1}`, label: "More ▶", style: "secondary", disabled: page === pages.length - 1 },
    ] });
  }
  return { layout };
}

function textOf(part: InContainer): string {
  if (part.type === "text") return part.content;
  if (part.type === "section") return typeof part.text === "string" ? part.text : part.text.join("");
  return "";
}

function heading(module: AnyModule, page: number, pages: number, notice?: string): string {
  return [
    `## ⚙️ ${module.title}`,
    module.description ? `-# ${module.description}` : "",
    pages > 1 ? `-# Page ${page + 1} of ${pages}` : "",
    notice ? `> ${fitText(notice, 300)}` : "",
  ].filter(Boolean).join("\n");
}

/** A block per picker or choice, and the rest (toggles, numbers, times, text) as buttons, five to a row. */
function blocksFor(module: AnyModule, values: Record<string, unknown>, hidden: ReadonlySet<string>): Block[] {
  const blocks: Block[] = [];
  let buttons: Array<[string, Setting]> = [];
  const flush = () => {
    if (buttons.length) blocks.push(buttonBlock(module, buttons, values));
    buttons = [];
  };
  for (const [key, setting] of Object.entries(module.settings ?? {}) as Array<[string, Setting]>) {
    if (hidden.has(key)) continue;
    if (setting.kind === "timezone") {
      flush();
      blocks.push(zoneBlock(module, key, setting, String(values[key] ?? "UTC")));
      continue;
    }
    if (setting.kind === "toggle" || setting.kind === "number" || setting.kind === "duration" || setting.kind === "text") {
      buttons.push([key, setting]);
      if (buttons.length === 5) flush();
      continue;
    }
    flush();
    blocks.push(pickerBlock(module, key, setting, values[key]));
  }
  flush();
  return blocks;
}

/**
 * Common time zones for the picker (a select takes 25), labelled with the places people know: the rest are typed.
 * Modules that ask for a zone themselves (announce's composer, events' preview) show this same list.
 */
export const ZONES: ReadonlyArray<[string, string]> = [
  ["UTC", "UTC"], ["Pacific/Honolulu", "Honolulu"], ["America/Anchorage", "Anchorage"], ["America/Los_Angeles", "Los Angeles"], ["America/Denver", "Denver"],
  ["America/Chicago", "Chicago"], ["America/New_York", "New York"], ["America/Mexico_City", "Mexico City"], ["America/Bogota", "Bogotá and Lima"],
  ["America/Sao_Paulo", "São Paulo and Brasília"], ["America/Argentina/Buenos_Aires", "Buenos Aires"], ["Europe/London", "London and Lisbon"],
  ["Europe/Paris", "Paris, Berlin and Madrid"], ["Europe/Athens", "Athens, Helsinki and Kyiv"], ["Europe/Istanbul", "Istanbul"], ["Europe/Moscow", "Moscow"],
  ["Asia/Riyadh", "Riyadh"], ["Asia/Dubai", "Dubai"], ["Asia/Karachi", "Karachi"], ["Asia/Kolkata", "India"], ["Asia/Bangkok", "Bangkok and Jakarta"],
  ["Asia/Shanghai", "China, Singapore and Manila"], ["Asia/Tokyo", "Tokyo and Seoul"], ["Australia/Sydney", "Sydney"], ["Pacific/Auckland", "Auckland"],
];

/** A time zone: a select of common ones, each with its time now, and a button to type any other (or a city). */
function zoneBlock(module: AnyModule, key: string, setting: Setting, zone: string): Block {
  const now = (timeZone: string) => new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(Date.now());
  const options = (ZONES.some(([id]) => id === zone) ? ZONES : [[zone, zone] as [string, string], ...ZONES.slice(0, 24)])
    .map(([id, label]) => ({ label: fitText(`${label} · ${now(id)} now`, 100), value: id }));
  const text = fitText(`**${setting.label}**: ${zone} (${now(zone)} there now)${setting.help ? `\n-# ${setting.help}` : ""}`, 500);
  return {
    keys: [key],
    components: [
      { type: "section", text, accessory: { type: "button", customId: `core:s:ask:${module.id}:${key}`, label: "Type another", style: "secondary", modal: "core-value" } },
      { type: "row", components: [{ type: "select", customId: `core:s:set:${module.id}:${key}`, placeholder: fitText(`${setting.label}: ${zone}`, 150), options }] },
    ],
    cost: 5,
  };
}

function pickerBlock(module: AnyModule, key: string, setting: Setting, value: unknown): Block {
  const customId = `core:s:set:${module.id}:${key}`;
  const text = fitText(`**${setting.label}**: ${showValue(setting, value)}${setting.help ? `\n-# ${setting.help}` : ""}`, 500);
  let row: Row;
  if (setting.kind === "choice") {
    const options = Object.entries(setting.choices).slice(0, 25).map(([choice, label]) => ({ label: fitText(label, 100), value: choice }));
    row = { type: "row", components: [{ type: "select", customId, placeholder: fitText(setting.label, 150), options }] };
  } else if (setting.kind === "channel" || setting.kind === "channels" || setting.kind === "role" || setting.kind === "roles") {
    const many = setting.kind === "channels" || setting.kind === "roles";
    const chosen = (Array.isArray(value) ? value : value ? [value] : []).map(String);
    const types = setting.kind === "channel" || setting.kind === "channels" ? setting.channelTypes : undefined;
    row = { type: "row", components: [{
      type: PICKERS[setting.kind], customId, placeholder: fitText(setting.label, 150), min: 0, max: many ? Math.min(setting.max ?? 25, 25) : 1,
      ...(chosen.length ? { defaults: chosen } : {}), ...(types ? { channelTypes: [...types] } : {}),
    }] };
  } else {
    throw new Error(`${setting.kind} isn't a picker`);
  }
  return { keys: [key], components: [{ type: "text", content: text }, row], cost: 3 };
}

function buttonBlock(module: AnyModule, settings: Array<[string, Setting]>, values: Record<string, unknown>): Block {
  const lines = settings.map(([key, setting]) => {
    const how = setting.kind === "toggle" ? "" : `Type ${describeKind(setting)}.`;
    const help = [setting.help, how].filter(Boolean).join(" ");
    return `**${setting.label}**: ${showValue(setting, values[key])}${help ? `\n-# ${help}` : ""}`;
  });
  const row: Row = { type: "row", components: settings.map(([key, setting]) => {
    // A text's value is in the lines above; its button just opens the form.
    const label = fitText(setting.kind === "text" ? `✏️ ${setting.label}` : `${setting.label}: ${showValue(setting, values[key])}`, 80);
    if (setting.kind === "toggle") {
      return { type: "button" as const, customId: `core:s:flip:${module.id}:${key}`, label, style: values[key] ? "success" as const : "secondary" as const };
    }
    return { type: "button" as const, customId: `core:s:ask:${module.id}:${key}`, label, style: "secondary" as const, modal: setting.kind === "text" ? "core-text" : "core-value" };
  }) };
  return { keys: settings.map(([key]) => key), components: [{ type: "text", content: fitText(lines.join("\n"), 1200) }, row], cost: 2 + settings.length };
}

/** Blocks onto pages of `room` components and `chars` characters of text each. */
function paginate(blocks: Block[], room: number, chars: number): Block[][] {
  const pages: Block[][] = [[]];
  let cost = 0, size = 0;
  for (const block of blocks) {
    const text = block.components.reduce((sum, component) => sum + textOf(component).length, 0);
    if (pages[pages.length - 1]!.length && (cost + block.cost > room || size + text > chars)) {
      pages.push([]);
      cost = 0;
      size = 0;
    }
    pages[pages.length - 1]!.push(block);
    cost += block.cost;
    size += text;
  }
  return pages;
}

/** /settings: the panel, privately. */
export async function settingsCommand(scope: Scope, guild: string | null): Promise<void> {
  if (!guild) {
    await scope.ctx.reply(privately("Settings are per server: use /settings in one."));
    return;
  }
  await scope.ctx.reply({ ...(await settingsPanel(scope, guild)), ephemeral: true });
}

/** A click on the panel (customId `core:s:<action>:<module>:<key or page>`): change what it says, then show the panel again. */
export async function settingsClick(scope: Scope, event: InteractionEvent): Promise<void> {
  const guild = event.guild;
  if (!guild) return;
  if (!event.permissions?.some(found => found === "manageServer" || found === "administrator")) {
    await scope.ctx.reply(privately("Only people with Manage Server can change these settings."));
    return;
  }
  const [, , action, moduleId = "", ...rest] = event.customId.split(":");
  const module = settingsModules(scope).find(found => found.id === (action === "go" ? event.values?.[0] ?? moduleId : moduleId));
  const key = rest.join(":");
  const setting = module && action !== "go" && action !== "recheck" ? (module.settings as Record<string, Setting> | undefined)?.[key] : undefined;
  let notice: string | undefined;
  let page: number | undefined;
  // Set once a module's hook has run (settingsChanged after a save, or recheck), which may have changed Discord: what to
  // tell the person if the panel can't be shown again. A Recheck's own words already say what happens next.
  let done: string | undefined;
  if (!module) notice = "That part of the settings is gone: here are the others.";
  else if (action === "go") page = Number(rest[0] ?? 0) || 0;
  else if (action === "recheck") done = notice = await recheck(scope, module, guild, key);
  else if (!setting) notice = "That setting is gone: here are the others.";
  else {
    const changing = await change(scope, module, guild, key, setting, action ?? "", event);
    notice = changing.notice;
    if (changing.saved) done = `Your change to **${setting.label}** is saved. The page shows it next time.`;
  }
  const redraw = async () => {
    const panel = await settingsPanel(scope, guild, { ...(module ? { module: module.id } : {}), ...(page !== undefined ? { page } : {}), ...(setting ? { key } : {}), ...(notice ? { notice } : {}) });
    if (event.message) await scope.ctx.discord.edit(event.message.id, panel);
    else await scope.ctx.reply({ ...panel, ephemeral: true });
  };
  if (done === undefined) return redraw();
  // After a hook ran, a redraw that throws (Discord busy, or anything) must not fail the event: that would undo the save
  // while Discord keeps what the hook did there (a staff channel left open to a role the setting no longer names).
  try {
    await redraw();
  } catch (error) {
    console[isBusy(error) ? "warn" : "error"](`[core] /settings: done, but the panel couldn't be shown again: ${errorText(error)}`);
    await scope.ctx.reply(privately(done)).catch(() => undefined);
  }
}

/** Apply one click or form to a setting: what to tell them, and whether it was saved (its hooks then ran). */
async function change(scope: Scope, module: AnyModule, guild: string, key: string, setting: Setting, action: string, event: InteractionEvent): Promise<{ notice: string; saved: boolean }> {
  let value: unknown;
  if (action === "flip") value = !(await readSettings(scope, module, guild) as Record<string, unknown>)[key];
  else if (action === "ask") {
    const typed = parseTyped(setting, event.fields?.value ?? "");
    if ("error" in typed) return { notice: typed.error, saved: false };
    value = typed.value;
  } else if (action === "set") {
    const chosen = event.values ?? [];
    value = setting.kind === "channels" || setting.kind === "roles" ? chosen : chosen[0] ?? null;
  } else return { notice: "That button is no longer used.", saved: false };
  try {
    await writeSetting(scope, module, guild, key, value);
  } catch (error) {
    return { notice: (error as Error).message, saved: false };
  }
  await changed(scope, module, guild, key);
  return { notice: `Saved: ${setting.label}.`, saved: true };
}

/**
 * Tell the modules a setting changed: its own module, or every module for General's (core's). Each hook runs alone
 * (guard.ts): one that throws is logged and counted, and the setting stays saved.
 */
async function changed(scope: Scope, module: AnyModule, guild: string, key: string, except?: AnyModule): Promise<void> {
  const keys = module.id === "core" ? [`core.${key}` as GeneralKey] : [key];
  for (const listener of module.id === "core" ? scope.modules : [module]) {
    if (!listener.settingsChanged || listener === except || scope.broken.has(listener.id)) continue;
    await isolated(scope, listener, "settingsChanged", guild, () => listener.settingsChanged!(guild, keys, scope.ctx, coreFor(scope, listener)));
  }
}

/**
 * A module's own setup sets a General setting (core.setGeneral): checked as /settings checks it, and every other
 * module's settingsChanged hears it (the caller made the change).
 */
export async function setGeneral(scope: Scope, caller: AnyModule, guild: string, key: "timezone" | "staffRoles", value: unknown): Promise<void> {
  const core = scope.modules.find(found => found.id === "core");
  if (!core || !(core.settings as Record<string, Setting> | undefined)?.[key]) {
    throw new Error(`[${caller.id}] setGeneral: no module uses the server's ${key === "timezone" ? "time zone (set timezone: true on the module)" : "staff roles (set staff: true on the module)"}`);
  }
  await writeSetting(scope, core, guild, key, value);
  await changed(scope, core, guild, key, caller);
}

/** Recheck: post()'s stop on that purpose is cleared, then the module's own `recheck` resumes what it paused. */
async function recheck(scope: Scope, module: AnyModule, guild: string, purpose: string): Promise<string> {
  await clearProblem(scope, guild, module.id, purpose);
  if (!module.recheck || scope.broken.has(module.id)) return "Cleared. The bot tries again next time.";
  const said = await isolated(scope, module, "recheck", guild, () => module.recheck!(guild, purpose, scope.ctx, coreFor(scope, module)));
  if (said === FAILED || said === BUSY) return "Cleared, but resuming it went wrong. The bot tries again next time.";
  return typeof said === "string" && said.trim() ? said : "Cleared. The bot tries again now.";
}
