/**
 * What a bot sends is untrusted: validate an `OutgoingMessage` against Discord's limits and build the Discord payload
 * from known fields only. Component custom ids are namespaced to the sending bot (`b:<bot>:<id>`; a form's `f:`, a
 * Chat in DMs button's `dm:c:`, an Activity button's `act:`), so a button only names the bot that sent it.
 */

import type { OutgoingFile, OutgoingMessage } from "../types.ts";
import { ACTIVITY_BUTTON_PREFIX } from "../shared/activity.ts";
import { ButtonStyle, CHANNEL_KINDS, ComponentType, Limits, MessageFlags, isSnowflake } from "./api.ts";
import { checkFiles } from "./files.ts";

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

const CUSTOM_ID_PREFIX = "b:";
/** Bot ids that may appear in a namespace: no `:` so the namespace parses unambiguously. */
export const BOT_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function namespaceCustomId(bot: string, id: string): string {
  if (!BOT_ID.test(bot)) throw new ValidationError(`invalid bot id`);
  if (typeof id !== "string" || id.length === 0) throw new ValidationError("customId must be a non-empty string");
  const namespaced = `${CUSTOM_ID_PREFIX}${bot}:${id}`;
  if (namespaced.length > Limits.customId) {
    throw new ValidationError(`customId is too long: at most ${Limits.customId - CUSTOM_ID_PREFIX.length - bot.length - 1} characters for this bot`);
  }
  return namespaced;
}

/**
 * A button that opens one of the manifest's modals (`modal: "<name>"`): `f:<bot>:<modal>:<id>`, so the edge can open
 * it straight from the click (a modal must be the first answer, before the bot could run). The modal it opens has the
 * same custom id, so its submit names the modal and the button.
 */
const FORM_PREFIX = "f:";
/**
 * A select that opens a form: the form's custom id is the select's, then each value chosen after this separator, so
 * its submit says what was chosen (`withChoices`, `formChoices`).
 */
const FORM_VALUE = "\u001f";

/** A select's form custom id with the values chosen, or null when they don't fit in Discord's 100 characters. */
export function withChoices(customId: string, values: string[]): string | null {
  const id = customId + values.map((value) => FORM_VALUE + value).join("");
  return id.length <= Limits.customId ? id : null;
}

/** A form's own id and the select's values chosen, from the id `parseFormCustomId` read. */
export function formChoices(id: string): { id: string; values?: string[] } {
  const [own, ...values] = id.split(FORM_VALUE);
  return values.length ? { id: own!, values } : { id: own! };
}
/** A manifest modal's name: lowercase letters, digits, - and _. */
export const MODAL_NAME = /^[-_\p{Ll}\p{N}]{1,32}$/u;

/**
 * Discord's rule for a chat-input command's, group's and option's name: 1-32 of letters in any script (Arabic, CJK,
 * Cyrillic...), digits, -, _ and ', and Devanagari and Thai with their vowel signs; lowercase wherever the letter has a
 * lowercase form (Discord's own regex, and its "must be lowercase" check).
 */
export const COMMAND_NAME_CHARS = "-_'\\p{L}\\p{N}\\p{sc=Deva}\\p{sc=Thai}";
const COMMAND_NAME = new RegExp(`^[${COMMAND_NAME_CHARS}]{1,32}$`, "u");
export const isCommandName = (name: unknown): name is string => typeof name === "string" && COMMAND_NAME.test(name) && name === name.toLowerCase();
/** What `isCommandName` takes, in a problem's words. */
export const COMMAND_NAME_RULE = "1-32 letters (lowercase; any script), digits, -, _ or '";

export function formCustomId(bot: string, modal: string, id: string): string {
  if (!BOT_ID.test(bot)) throw new ValidationError(`invalid bot id`);
  if (typeof id !== "string" || id.length === 0) throw new ValidationError("customId must be a non-empty string");
  if (id.includes(FORM_VALUE)) throw new ValidationError("customId must not hold control characters");
  const namespaced = `${FORM_PREFIX}${bot}:${modal}:${id}`;
  if (namespaced.length > Limits.customId) {
    throw new ValidationError(`customId is too long: a button that opens "${modal}" takes at most ${Limits.customId - FORM_PREFIX.length - bot.length - modal.length - 2} characters`);
  }
  return namespaced;
}

/** Only the opened form carries a revision. Buttons keep their name so they can open the latest form. */
export function revisionFormCustomId(bot: string, modal: string, revision: number, id: string): string {
  return formCustomId(bot, modal, `${revision}:${id}`);
}

/**
 * A bot's **Chat in DMs** button (`dm: true`, the shared app's bots only): `dm:c:<bot>:<id>`, in camelBot's own `dm:`
 * namespace, so the node answers its click (dm-chat.ts: it opens the DM talking to the bot) before the bot gets it as
 * its event, with its own id. Made here only, from the bot sending it: no bot can make another's.
 */
const DM_BUTTON_PREFIX = "dm:c:";
/** What a Chat in DMs button says, and its own id, when the bot leaves them out. */
export const DM_BUTTON_LABEL = "Chat in DMs";
export const DM_BUTTON_ID = "dm";

export function dmButtonCustomId(bot: string, id: string): string {
  if (!BOT_ID.test(bot)) throw new ValidationError(`invalid bot id`);
  if (typeof id !== "string" || id.length === 0) throw new ValidationError("customId must be a non-empty string");
  const namespaced = `${DM_BUTTON_PREFIX}${bot}:${id}`;
  if (namespaced.length > Limits.customId) {
    throw new ValidationError(`customId is too long: a Chat in DMs button takes at most ${Limits.customId - DM_BUTTON_PREFIX.length - bot.length - 1} characters for this bot`);
  }
  return namespaced;
}

/** The bot and its own id from a Chat in DMs button's custom id, or null when it isn't one. */
export function parseDmButtonCustomId(customId: string): { bot: string; id: string } | null {
  const m = /^dm:c:([A-Za-z0-9_-]{1,64}):(.+)$/s.exec(customId);
  return m ? { bot: m[1]!, id: m[2]! } : null;
}

/** A page file's id, mirroring PAGE_ID in shared/pages/compile.ts. */
const ACTIVITY_PAGE = /^[a-z][a-z0-9-]{0,31}$/;

export function activityButtonCustomId(bot: string, page: string | null = null): string {
  if (!BOT_ID.test(bot)) throw new ValidationError("invalid bot id");
  const id = `${ACTIVITY_BUTTON_PREFIX}${bot}:${page ?? ""}`;
  if (id.length > Limits.customId) throw new ValidationError(`customId is too long: an Open in Discord button takes at most ${Limits.customId - ACTIVITY_BUTTON_PREFIX.length - bot.length - 1} characters for this bot's page`);
  return id;
}

export function parseActivityButtonCustomId(customId: string): { bot: string; page: string | null } | null {
  const m = /^act:([A-Za-z0-9_-]{1,64}):([a-z][a-z0-9-]{0,31})?$/.exec(customId);
  return m ? { bot: m[1]!, page: m[2] ?? null } : null;
}

/** The bot, the modal and the button's own id from a form's custom id, or null when it isn't one. */
export function parseFormCustomId(customId: string, submitted = false): { bot: string; modal: string; id: string; revision?: number } | null {
  const m = /^f:([A-Za-z0-9_-]{1,64}):([-_\p{Ll}\p{N}]{1,32}):(.+)$/su.exec(customId);
  if (!m) return null;
  const revision = submitted && /^(0|[1-9][0-9]*):(.+)$/s.exec(m[3]!);
  // Zero escapes a manifest button id that itself starts with a number and colon; stored revisions start at one.
  return { bot: m[1]!, modal: m[2]!, id: revision ? revision[2]! : m[3]!, ...(revision && revision[1] !== "0" ? { revision: Number(revision[1]) } : {}) };
}

/** The bot and its own id from a namespaced custom id, or null when it isn't one of ours. */
export function parseCustomId(customId: string): { bot: string; id: string } | null {
  if (!customId.startsWith(CUSTOM_ID_PREFIX)) return null;
  const rest = customId.slice(CUSTOM_ID_PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon <= 0) return null;
  const bot = rest.slice(0, colon);
  const id = rest.slice(colon + 1);
  if (!BOT_ID.test(bot) || id.length === 0) return null;
  return { bot, id };
}

export interface DiscordMessagePayload {
  /** null only in an edit's body: a message becoming a layout clears its content. */
  content?: string | null;
  embeds?: unknown[];
  components?: unknown[];
  flags?: number;
  allowed_mentions: { parse: string[]; replied_user?: boolean; roles?: string[] };
  message_reference?: { message_id: string; fail_if_not_exists: false };
  /** The files' metadata, `id` their index in `files` (an edit's replace the message's attachments). */
  attachments?: Array<{ id: number; filename: string }>;
  /** Uploaded with the payload as multipart `files[n]`; never part of its JSON. */
  files?: Array<Required<Omit<OutgoingFile, "guild">>>;
}

/** By default bot output may ping users it names, never roles, @everyone or @here. */
export const ALLOWED_MENTIONS = { parse: ["users"], replied_user: true };

/**
 * `modals`: the names of the manifest's modals, which a button may open (unknown: not checked here). `warn`: where a
 * part left out is said (a button's or select option's emoji Discord wouldn't take); without it, that part fails the message. `line`: the
 * name line the message will start with, in a DM with the shared app (dm-line.ts): content past what is left is
 * shortened (and `warn` says so), a layout past it refused. `ownApp`: the bot is on its own app, where a Chat in DMs
 * button (`dm: true`) is a plain one, and `warn` says so.
 */
type Context = { bot: string; allowEphemeral: boolean; modals?: ReadonlySet<string>; serverModals?: ReadonlySet<string>; warn?: (message: string) => void; line?: string; edit?: boolean; ownApp?: boolean };

/** Why a DM message's limit is lower than Discord's, said where one is over it. */
const lineRoom = (line: string) => `in a DM, as the bot's messages there start with a line with its name ("${line}")`;

/** Text cut to `max` characters, its last one "…" (never half of a character a surrogate pair makes). */
function shortened(text: string, max: number): string {
  let end = max - 1;
  if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) end--;
  return `${text.slice(0, end)}…`;
}
/** The message's file names, which an embed's image or thumbnail may show as `attachment://<name>`. */
type Attached = ReadonlySet<string>;

export function str(value: unknown, field: string, max: number, { min = 1 } = {}): string {
  if (typeof value !== "string") throw new ValidationError(`${field} must be a string`);
  if (value.length < min) throw new ValidationError(`${field} must not be empty`);
  if (value.length > max) throw new ValidationError(`${field} is ${value.length} characters; the limit is ${max}`);
  return value;
}

export function optStr(value: unknown, field: string, max: number): string | undefined {
  return value === undefined ? undefined : str(value, field, max);
}

function httpsUrl(value: unknown, field: string, max: number = Limits.url): string {
  const raw = str(value, field, max);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError(`${field} is not a valid URL`);
  }
  if (url.protocol !== "https:") throw new ValidationError(`${field} must be an https:// URL`);
  return raw;
}

export function bool(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new ValidationError(`${field} must be a boolean`);
  return value;
}

export function array(value: unknown, field: string, max: number): unknown[] {
  if (!Array.isArray(value)) throw new ValidationError(`${field} must be an array`);
  if (value.length > max) throw new ValidationError(`${field} has ${value.length} items; the limit is ${max}`);
  return value;
}

export function object(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ValidationError(`${field} must be an object`);
  return value as Record<string, unknown>;
}

/** A unicode emoji, or a custom one as `<:name:id>`, `<a:name:id>` or `name:id`. */
export function parseEmoji(value: unknown, field = "emoji"): { name: string; id?: string; animated?: boolean } {
  const raw = str(value, field, 100);
  const custom = /^<?(a)?:?([A-Za-z0-9_]{2,32}):(\d{15,21})>?$/.exec(raw);
  if (custom) return { name: custom[2]!, id: custom[3]!, ...(custom[1] ? { animated: true } : {}) };
  // Emoji code points only (keycaps, flags, skin tones and ZWJ sequences included), never plain ASCII like "..".
  if (raw.length > 32 || !/^[\p{Extended_Pictographic}\p{Emoji_Component}‍️⃣]+$/u.test(raw) || !/[^\x00-\x7f]/.test(raw)) {
    throw new ValidationError(`${field} must be a unicode emoji or <:name:id>`);
  }
  return { name: raw };
}

/** An embed's image URL: https, or one of the message's files. */
function imageUrl(value: unknown, field: string, attached: Attached): string {
  if (typeof value === "string" && value.startsWith("attachment://")) {
    if (!attached.has(value.slice("attachment://".length))) throw new ValidationError(`${field} names no file of this message`);
    return value;
  }
  return httpsUrl(value, field);
}

/** What an embed may set; anything else is left out, and `warn` says so. */
const EMBED_FIELDS = new Set(["title", "description", "url", "color", "fields", "footer", "image", "thumbnail"]);

function embed(value: unknown, i: number, total: { chars: number }, attached: Attached, warn?: (message: string) => void): Record<string, unknown> {
  const e = object(value, `embeds[${i}]`);
  const at = `embeds[${i}]`;
  const unknown = Object.keys(e).filter(key => !EMBED_FIELDS.has(key));
  if (unknown.length) warn?.(`${at}.${unknown.join(`, ${at}.`)} left out: an embed sets ${[...EMBED_FIELDS].join(", ")}`);
  const out: Record<string, unknown> = {};
  const count = (s: string | undefined) => {
    total.chars += s?.length ?? 0;
    return s;
  };
  if (e.title !== undefined) out.title = count(str(e.title, `${at}.title`, Limits.embedTitle));
  if (e.description !== undefined) out.description = count(str(e.description, `${at}.description`, Limits.embedDescription));
  if (e.url !== undefined) out.url = httpsUrl(e.url, `${at}.url`);
  if (e.color !== undefined) {
    if (!Number.isInteger(e.color) || (e.color as number) < 0 || (e.color as number) > 0xffffff) throw new ValidationError(`${at}.color must be an integer from 0 to 0xFFFFFF`);
    out.color = e.color;
  }
  if (e.fields !== undefined) {
    out.fields = array(e.fields, `${at}.fields`, Limits.embedFields).map((f, j) => {
      const field = object(f, `${at}.fields[${j}]`);
      return {
        name: count(str(field.name, `${at}.fields[${j}].name`, Limits.embedFieldName)),
        value: count(str(field.value, `${at}.fields[${j}].value`, Limits.embedFieldValue)),
        ...(bool(field.inline, `${at}.fields[${j}].inline`) !== undefined ? { inline: field.inline } : {}),
      };
    });
  }
  if (e.footer !== undefined) out.footer = { text: count(str(object(e.footer, `${at}.footer`).text, `${at}.footer.text`, Limits.embedFooter)) };
  if (e.image !== undefined) out.image = { url: imageUrl(object(e.image, `${at}.image`).url, `${at}.image.url`, attached) };
  if (e.thumbnail !== undefined) out.thumbnail = { url: imageUrl(object(e.thumbnail, `${at}.thumbnail`).url, `${at}.thumbnail.url`, attached) };
  if (Object.keys(out).length === 0) throw new ValidationError(`${at} is empty`);
  return out;
}

/**
 * A component's custom id as Discord gets it: namespaced to the bot (`dm`: as a Chat in DMs button's), and used once in
 * its message.
 */
type CustomIds = ReturnType<typeof customIds>;

function customIds(ctx: Context) {
  const seen = new Set<string>();
  function use(id: string, field: string, raw = id): string {
    if (seen.has(id)) throw new ValidationError(`${field} "${raw}" is used twice in this message`);
    seen.add(id);
    return id;
  }
  function build(raw: unknown, field: string, modal?: string, dm?: boolean): string {
    const own = str(raw, field, Limits.customId);
    if (own.startsWith("/")) throw new ValidationError(`${field} can't start with /. Commands use that. Choose another id.`);
    const id = dm ? dmButtonCustomId(ctx.bot, own) : modal === undefined ? namespaceCustomId(ctx.bot, own) : formCustomId(ctx.bot, modal, own);
    return use(id, field, own);
  }
  return { use, build };
}

/** A button's `modal`: the name of one of the manifest's modals (undefined: it opens none). */
function modalName(value: unknown, at: string, ctx: Context): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !MODAL_NAME.test(value)) throw new ValidationError(`${at} must name one of the manifest's modals (lowercase letters, digits, - or _)`);
  if (ctx.modals && !ctx.modals.has(value) && !ctx.serverModals?.has(value)) {
    throw new ValidationError(`${at}: the manifest has no modal "${value}" (${ctx.modals.size ? `its modals: ${[...ctx.modals].join(", ")}` : "add it to manifest.modals"})`);
  }
  return value;
}

/**
 * A button. `dm: true` makes it **Chat in DMs** (dm-chat.ts): its label and own id may be left out ("Chat in DMs",
 * "dm"); never a link or a form. On an own app, where people DM the bot's app directly, it is a plain button, said.
 */
function button(item: Record<string, unknown>, at: string, customId: CustomIds, ctx: Context): Record<string, unknown> {
  const dm = bool(item.dm, `${at}.dm`) === true;
  const activity = bool(item.activity, `${at}.activity`) === true;
  let launchId: string | undefined;
  if (activity) {
    if (dm) throw new ValidationError(`${at}: a button can't both open the bot's screen in Discord (activity: true) and chat in DMs (dm: true). Use two buttons.`);
    if (item.url !== undefined || item.style === "link") throw new ValidationError(`${at}: an Open in Discord button (activity: true) opens the bot's screen, so it has no url`);
    if (item.customId !== undefined) throw new ValidationError(`${at}: an Open in Discord button (activity: true) is answered by Discord and camelBots, not your code, so it has no customId`);
    if (item.modal !== undefined) throw new ValidationError(`${at}: an Open in Discord button (activity: true) opens the bot's screen, not a modal`);
    const page = item.page;
    if (page !== undefined && (typeof page !== "string" || !ACTIVITY_PAGE.test(page))) {
      throw new ValidationError(`${at}.page is the name of one of the bot's page files: lowercase letters, digits and -, up to 32 (for ui/bracket.tsx, write "bracket")`);
    }
    launchId = activityButtonCustomId(ctx.bot, page);
  } else if (item.page !== undefined) throw new ValidationError(`${at}.page goes with activity: true`);
  if (dm && (item.url !== undefined || item.style === "link")) throw new ValidationError(`${at}: a Chat in DMs button (dm: true) opens the DM, so it has no url`);
  if (dm && item.modal !== undefined) throw new ValidationError(`${at}: a Chat in DMs button (dm: true) opens the DM, not a modal`);
  if (dm && ctx.ownApp) ctx.warn?.(`${at}.dm: Chat in DMs works on the camel app only. On the bot's own app people DM its app directly, so this is a plain button: DM them from its handler (ctx.discord.dm)`);
  const style = item.style ?? (item.url !== undefined ? "link" : "primary");
  if (typeof style !== "string" || !(style in ButtonStyle)) throw new ValidationError(`${at}.style must be one of ${Object.keys(ButtonStyle).join(", ")}`);
  const out: Record<string, unknown> = {
    type: ComponentType.BUTTON,
    style: ButtonStyle[style as keyof typeof ButtonStyle],
    label: str(dm ? item.label ?? DM_BUTTON_LABEL : item.label, `${at}.label`, Limits.buttonLabel),
  };
  if (launchId) out.custom_id = customId.use(launchId, at);
  else if (dm) out.custom_id = customId.build(item.customId ?? DM_BUTTON_ID, `${at}.customId`, undefined, !ctx.ownApp);
  else if (style === "link") {
    if (item.customId !== undefined) throw new ValidationError(`${at}: a link button has a url, not a customId`);
    if (item.modal !== undefined) throw new ValidationError(`${at}: a link button opens its url, not a modal`);
    out.url = httpsUrl(item.url, `${at}.url`, Limits.buttonUrl);
  } else {
    if (item.url !== undefined) throw new ValidationError(`${at}: only link buttons have a url`);
    out.custom_id = customId.build(item.customId, `${at}.customId`, modalName(item.modal, `${at}.modal`, ctx));
  }
  if (item.emoji !== undefined) {
    // A button is whole without its emoji: one Discord wouldn't take (":fire:", a word) is left out, not the message.
    try { out.emoji = parseEmoji(item.emoji, `${at}.emoji`); }
    catch (error) {
      if (!(error instanceof ValidationError) || !ctx.warn) throw error;
      ctx.warn(`${at}.emoji ${JSON.stringify(String(item.emoji).slice(0, 40))} isn't an emoji Discord takes (a unicode emoji or <:name:id>): the button was sent without it`);
    }
  }
  if (bool(item.disabled, `${at}.disabled`)) out.disabled = true;
  return out;
}

/**
 * A select's `modal`: a form opened by choosing (one of the manifest's). Its custom id carries the choices to the form's
 * submit, so with the longest `max` of them (`longest`) it must fit Discord's 100 characters.
 */
function selectForm(item: Record<string, unknown>, at: string, customId: CustomIds, ctx: Context, longest: (max: number) => number): string {
  const modal = modalName(item.modal, `${at}.modal`, ctx);
  const id = customId.build(item.customId, `${at}.customId`, modal);
  if (modal !== undefined) {
    const max = typeof item.max === "number" ? item.max : 1;
    const room = Limits.customId - id.length - max;
    if (longest(max) > room) {
      throw new ValidationError(`${at}: a select that opens a form carries what was chosen to it, in 100 characters with its customId and the form's name: shorten its customId or values, or lower max`);
    }
  }
  return id;
}

function select(item: Record<string, unknown>, at: string, customId: CustomIds, ctx: Context): Record<string, unknown> {
  const options = array(item.options, `${at}.options`, Limits.selectOptions);
  if (options.length === 0) throw new ValidationError(`${at}.options must not be empty`);
  const values = new Set<string>();
  const lengths = options.map((o) => String((o as { value?: unknown })?.value ?? "").length).sort((a, b) => b - a);
  const out: Record<string, unknown> = {
    type: ComponentType.STRING_SELECT,
    custom_id: selectForm(item, at, customId, ctx, (max) => lengths.slice(0, max).reduce((sum, n) => sum + n, 0)),
    options: options.map((o, k) => {
      const where = `${at}.options[${k}]`;
      const option = object(o, where);
      const value = str(option.value, `${where}.value`, Limits.selectOptionText);
      if (values.has(value)) throw new ValidationError(`${at}.options: the value "${value}" is used twice`);
      values.add(value);
      const description = optStr(option.description, `${where}.description`, Limits.selectOptionText);
      const built: Record<string, unknown> = {
        label: str(option.label, `${where}.label`, Limits.selectOptionText),
        value,
        ...(description ? { description } : {}),
      };
      if (option.emoji !== undefined) {
        // An option is whole without its emoji: one Discord wouldn't take (":fire:", a word) is left out, not the message.
        try { built.emoji = parseEmoji(option.emoji, `${where}.emoji`); }
        catch (error) {
          if (!(error instanceof ValidationError) || !ctx.warn) throw error;
          ctx.warn(`${where}.emoji ${JSON.stringify(String(option.emoji).slice(0, 40))} isn't an emoji Discord takes (a unicode emoji or <:name:id>): the option was sent without it`);
        }
      }
      if (bool(option.default, `${where}.default`)) built.default = true;
      return built;
    }),
  };
  const placeholder = optStr(item.placeholder, `${at}.placeholder`, Limits.selectPlaceholder);
  if (placeholder) out.placeholder = placeholder;
  const min = item.min ?? 1;
  const max = item.max ?? 1;
  if (!Number.isInteger(min) || (min as number) < 0 || (min as number) > options.length) throw new ValidationError(`${at}.min must be an integer from 0 to the number of options`);
  if (!Number.isInteger(max) || (max as number) < 1 || (max as number) > options.length || (max as number) < (min as number)) {
    throw new ValidationError(`${at}.max must be an integer from max(1, min) to the number of options`);
  }
  out.min_values = min;
  out.max_values = max;
  if (bool(item.disabled, `${at}.disabled`)) out.disabled = true;
  return out;
}

/** The selects Discord fills itself (the server's members, roles, both, or channels): what a row may hold besides "select". */
export const PICKER_SELECTS = { userSelect: ComponentType.USER_SELECT, roleSelect: ComponentType.ROLE_SELECT, mentionableSelect: ComponentType.MENTIONABLE_SELECT, channelSelect: ComponentType.CHANNEL_SELECT } as const;
const SELECTS = ["select", ...Object.keys(PICKER_SELECTS)];
const SNOWFLAKE_ID = /^\d{15,21}$/;

/**
 * A member, role, mentionable or channel select: Discord lists the server's, and its `values` are their ids. `defaults`
 * are picked to start with (a mentionable's as `{ user }` or `{ role }`), within min and max; `channelTypes` narrow a
 * channel select.
 */
export function pickerSelect(item: Record<string, unknown>, at: string, customId: string, { modal = false } = {}): Record<string, unknown> {
  const kind = item.type as keyof typeof PICKER_SELECTS;
  const out: Record<string, unknown> = { type: PICKER_SELECTS[kind], custom_id: customId };
  const placeholder = optStr(item.placeholder, `${at}.placeholder`, Limits.selectPlaceholder);
  if (placeholder) out.placeholder = placeholder;
  const { min, max } = range(item, at, Limits.selectValues, modal);
  out.min_values = min;
  out.max_values = max;
  if (item.defaults !== undefined) {
    const defaults = array(item.defaults, `${at}.defaults`, Limits.selectValues).map((value, i) => {
      const where = `${at}.defaults[${i}]`;
      if (kind === "mentionableSelect") {
        const entry = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
        const [type, id] = "user" in entry ? ["user", entry.user] : "role" in entry ? ["role", entry.role] : [null, null];
        if (!type || typeof id !== "string" || !SNOWFLAKE_ID.test(id)) throw new ValidationError(`${where} must be { user: id } or { role: id }`);
        return { id, type };
      }
      if (typeof value !== "string" || !SNOWFLAKE_ID.test(value)) throw new ValidationError(`${where} must be a Discord id`);
      return { id: value, type: kind === "userSelect" ? "user" : kind === "roleSelect" ? "role" : "channel" };
    });
    if (defaults.length < min || defaults.length > max) throw new ValidationError(`${at}.defaults has ${defaults.length}; it takes ${min === max ? min : `${min} to ${max}`} (min and max)`);
    if (new Set(defaults.map((entry) => entry.id)).size !== defaults.length) throw new ValidationError(`${at}.defaults names one twice`);
    out.default_values = defaults;
  }
  if (item.channelTypes !== undefined) {
    if (kind !== "channelSelect") throw new ValidationError(`${at}: only a channelSelect has channelTypes`);
    const kinds = array(item.channelTypes, `${at}.channelTypes`, Object.keys(CHANNEL_KINDS).length);
    if (!kinds.length || kinds.some((k) => typeof k !== "string" || !(k in CHANNEL_KINDS))) throw new ValidationError(`${at}.channelTypes must list some of ${Object.keys(CHANNEL_KINDS).join(", ")}`);
    out.channel_types = [...new Set(kinds.flatMap((k) => CHANNEL_KINDS[k as keyof typeof CHANNEL_KINDS]))];
  }
  if (!modal && bool(item.disabled, `${at}.disabled`)) out.disabled = true;
  return out;
}

/** A select's min and max (1 and 1 by default): 0 only where a value may be left out (a message's, or a modal's not required). */
export function range(item: Record<string, unknown>, at: string, most: number, modal: boolean, defaults = { min: 1, max: 1 }): { min: number; max: number } {
  const min = item.min ?? defaults.min;
  const max = item.max ?? defaults.max;
  const floor = modal && item.required !== false ? 1 : 0;
  if (!Number.isInteger(min) || (min as number) < floor || (min as number) > most) {
    throw new ValidationError(`${at}.min must be an integer from ${floor} to ${most}${floor ? " (0 only when it isn't required)" : ""}`);
  }
  if (!Number.isInteger(max) || (max as number) < 1 || (max as number) > most || (max as number) < (min as number)) {
    throw new ValidationError(`${at}.max must be an integer from max(1, min) to ${most}`);
  }
  return { min: min as number, max: max as number };
}

/** An action row: up to 5 buttons, or one select. */
function row(value: unknown, at: string, customId: CustomIds, ctx: Context): { type: number; components: Array<Record<string, unknown>> } {
  const r = object(value, at);
  if (r.type !== "row") throw new ValidationError(`${at}.type must be "row"`);
  const items = array(r.components, `${at}.components`, Limits.buttonsPerRow);
  if (items.length === 0) throw new ValidationError(`${at} is empty`);
  const hasSelect = items.some((c) => SELECTS.includes((c as { type?: string })?.type ?? ""));
  if (hasSelect && items.length > 1) throw new ValidationError(`${at}: a select must be alone in its row`);
  return {
    type: ComponentType.ACTION_ROW,
    components: items.map((c, j) => {
      const item = object(c, `${at}.components[${j}]`);
      if (item.type === "button") return button(item, `${at}.components[${j}]`, customId, ctx);
      if (item.type === "select") return select(item, `${at}.components[${j}]`, customId, ctx);
      // A picker's values are ids: 21 characters at most each.
      if (typeof item.type === "string" && item.type in PICKER_SELECTS) return pickerSelect(item, `${at}.components[${j}]`, selectForm(item, `${at}.components[${j}]`, customId, ctx, (max) => max * 21));
      throw new ValidationError(`${at}.components[${j}].type must be "button", or a select: ${SELECTS.map((type) => `"${type}"`).join(", ")}`);
    }),
  };
}

function components(value: unknown, ctx: Context): unknown[] {
  const customId = customIds(ctx);
  return array(value, "components", Limits.actionRows).map((r, i) => row(r, `components[${i}]`, customId, ctx));
}

// Layout messages (Discord's Components V2, IS_COMPONENTS_V2): the message is its components. Bots write them with
// string types; Discord gets its numeric ones. Each is checked for its own fields only: a misspelt one is an error
// rather than dropped.

/** A layout's walk: its custom ids, its files (by name: their types) and which a component shows, and what it adds up to. */
interface LayoutState {
  customId: CustomIds;
  ctx: Context;
  files: ReadonlyMap<string, string>;
  shown: Set<string>;
  components: number;
  chars: number;
  keepAttachments: boolean;
}

const LAYOUT_TYPES = ["container", "section", "text", "gallery", "file", "separator", "row"] as const;
const IN_CONTAINER = LAYOUT_TYPES.filter((type) => type !== "container");

function fields(value: Record<string, unknown>, at: string, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (value[key] !== undefined && !allowed.includes(key)) throw new ValidationError(`${at} has no "${key}" (it takes ${allowed.join(", ")})`);
  }
}

/** A thumbnail's or gallery item's media: https, or one of the message's files of a type it shows. */
function media(value: unknown, at: string, state: LayoutState, kinds: { types: RegExp; what: string }): Record<string, unknown> {
  const item = object(value, at);
  const url = str(item.url, `${at}.url`, Limits.url);
  let out: Record<string, unknown>;
  if (url.startsWith("attachment://")) {
    const name = url.slice("attachment://".length);
    const type = state.files.get(name);
    if (!name || (type === undefined && !state.keepAttachments)) throw new ValidationError(`${at}.url names no file of this message (its files: ${[...state.files.keys()].join(", ") || "none"})`);
    if (type !== undefined && !kinds.types.test(type)) throw new ValidationError(`${at}.url is ${name} (${type}); it shows ${kinds.what}`);
    state.shown.add(name);
    out = { media: { url } };
  } else {
    out = { media: { url: httpsUrl(url, `${at}.url`) } };
  }
  const description = optStr(item.description, `${at}.description`, Limits.mediaDescription);
  if (description) out.description = description;
  if (bool(item.spoiler, `${at}.spoiler`)) out.spoiler = true;
  return out;
}

const IMAGES = { types: /^image\//, what: "images" };
const IMAGES_OR_VIDEOS = { types: /^(image|video)\//, what: "images and videos" };

function text(content: unknown, at: string, state: LayoutState): Record<string, unknown> {
  const value = str(content, at, Limits.layoutText);
  state.chars += value.length;
  return { type: ComponentType.TEXT_DISPLAY, content: value };
}

function layoutComponent(value: unknown, at: string, state: LayoutState, inContainer: boolean): Record<string, unknown> {
  const item = object(value, at);
  const allowed: readonly string[] = inContainer ? IN_CONTAINER : LAYOUT_TYPES;
  if (item.type === "container" && inContainer) throw new ValidationError(`${at}: a container can't hold another container`);
  if (item.type === "thumbnail") throw new ValidationError(`${at}: a thumbnail goes only in a section, as its accessory`);
  if (item.type === "button" || SELECTS.includes(item.type as string)) throw new ValidationError(`${at}: a ${item.type} goes in a row ({ type: "row", components: [...] }) or, a button, as a section's accessory`);
  if (typeof item.type !== "string" || !allowed.includes(item.type)) throw new ValidationError(`${at}.type must be one of ${allowed.map((type) => `"${type}"`).join(", ")}`);
  state.components++;
  switch (item.type) {
    case "row": {
      const built = row(item, at, state.customId, state.ctx);
      state.components += built.components.length;
      return built;
    }
    case "text":
      fields(item, at, ["type", "content"]);
      return text(item.content, `${at}.content`, state);
    case "container": {
      fields(item, at, ["type", "components", "accentColor", "spoiler"]);
      const children = array(item.components, `${at}.components`, Limits.layoutComponents);
      if (children.length === 0) throw new ValidationError(`${at}.components must not be empty`);
      const out: Record<string, unknown> = { type: ComponentType.CONTAINER, components: children.map((c, i) => layoutComponent(c, `${at}.components[${i}]`, state, true)) };
      if (item.accentColor !== undefined) {
        const color = item.accentColor;
        if (!Number.isInteger(color) || (color as number) < 0 || (color as number) > 0xffffff) throw new ValidationError(`${at}.accentColor must be an integer from 0 to 0xFFFFFF`);
        out.accent_color = color;
      }
      if (bool(item.spoiler, `${at}.spoiler`)) out.spoiler = true;
      return out;
    }
    case "section": {
      fields(item, at, ["type", "text", "accessory"]);
      const texts = typeof item.text === "string" ? [item.text] : array(item.text, `${at}.text`, Limits.sectionTexts);
      if (texts.length === 0) throw new ValidationError(`${at}.text must not be empty`);
      const out: Record<string, unknown> = {
        type: ComponentType.SECTION,
        components: texts.map((t, i) => text(t, typeof item.text === "string" ? `${at}.text` : `${at}.text[${i}]`, state)),
      };
      state.components += texts.length;
      if (item.accessory === undefined) throw new ValidationError(`${at}.accessory is missing: a section has a thumbnail or a button beside its text (without one, use { type: "text" })`);
      const accessory = object(item.accessory, `${at}.accessory`);
      state.components++;
      if (accessory.type === "button") out.accessory = button(accessory, `${at}.accessory`, state.customId, state.ctx);
      else if (accessory.type === "thumbnail") {
        fields(accessory, `${at}.accessory`, ["type", "url", "description", "spoiler"]);
        out.accessory = { type: ComponentType.THUMBNAIL, ...media(accessory, `${at}.accessory`, state, IMAGES) };
      } else throw new ValidationError(`${at}.accessory.type must be "thumbnail" or "button"`);
      return out;
    }
    case "gallery": {
      fields(item, at, ["type", "items"]);
      const items = array(item.items, `${at}.items`, Limits.galleryItems);
      if (items.length === 0) throw new ValidationError(`${at}.items must not be empty`);
      return {
        type: ComponentType.MEDIA_GALLERY,
        items: items.map((m, i) => {
          if (typeof m === "object" && m !== null) fields(m as Record<string, unknown>, `${at}.items[${i}]`, ["url", "description", "spoiler"]);
          return media(m, `${at}.items[${i}]`, state, IMAGES_OR_VIDEOS);
        }),
      };
    }
    case "file": {
      fields(item, at, ["type", "url", "spoiler"]);
      const url = str(item.url, `${at}.url`, Limits.url);
      const name = url.startsWith("attachment://") ? url.slice("attachment://".length) : null;
      if (name === null) throw new ValidationError(`${at}.url must be attachment://<name> of one of the message's files (a file component shows only uploaded files)`);
      if (!name || (!state.files.has(name) && !state.keepAttachments)) throw new ValidationError(`${at}.url names no file of this message (its files: ${[...state.files.keys()].join(", ") || "none"})`);
      state.shown.add(name);
      return { type: ComponentType.FILE, file: { url }, ...(bool(item.spoiler, `${at}.spoiler`) ? { spoiler: true } : {}) };
    }
    case "separator": {
      fields(item, at, ["type", "divider", "spacing"]);
      const out: Record<string, unknown> = { type: ComponentType.SEPARATOR };
      if (bool(item.divider, `${at}.divider`) === false) out.divider = false;
      if (item.spacing !== undefined) {
        if (item.spacing !== "small" && item.spacing !== "large") throw new ValidationError(`${at}.spacing must be "small" or "large"`);
        out.spacing = item.spacing === "small" ? 1 : 2;
      }
      return out;
    }
  }
  throw new ValidationError(`${at}.type is not a layout component`);
}

/**
 * A layout message's components, as Discord takes them, with their limits: 40 components and 4000 characters of text in
 * all; in a DM with a name line, one component and the line's characters fewer (the line is a text component of its own).
 */
function layout(value: unknown, ctx: Context, files: ReadonlyArray<Required<Omit<OutgoingFile, "guild">>>, keepAttachments: boolean): unknown[] {
  const state: LayoutState = { customId: customIds(ctx), ctx, files: new Map(files.map((file) => [file.name, file.contentType])), shown: new Set(), components: 0, chars: 0, keepAttachments };
  const top = array(value, "layout", Limits.layoutComponents);
  if (top.length === 0) throw new ValidationError("layout must not be empty");
  const built = top.map((c, i) => layoutComponent(c, `layout[${i}]`, state, false));
  const line = ctx.line;
  const components = Limits.layoutComponents - (line ? 1 : 0);
  const chars = Limits.layoutText - (line?.length ?? 0);
  if (state.components > components) throw new ValidationError(`layout has ${state.components} components (nested ones, a section's texts and accessory, a row's buttons count); the limit is ${components}${line ? ` ${lineRoom(line)}` : ""}`);
  if (state.chars > chars) throw new ValidationError(`layout's texts have ${state.chars} characters in all; the limit is ${chars}${line ? ` ${lineRoom(line)}` : ""}`);
  files.forEach((file, i) => {
    if (!state.shown.has(file.name)) throw new ValidationError(`files[${i}] "${file.name}" isn't shown: a layout message shows a file only where a file, gallery or thumbnail names it as attachment://${file.name}`);
  });
  return built;
}

/** For modals.ts: a component's fields, only those it takes. */
export { fields as onlyFields };

/** What Discord makes private: only a command's or a component's reply; said where a bot asks for it elsewhere. */
export const EPHEMERAL_ONLY = "ephemeral is only for replies to commands and interactions";

/** Whether a bot's message asks to be ephemeral, and the message without that. */
export function ephemeralOf(message: OutgoingMessage | string): { ephemeral: boolean; message: OutgoingMessage | string } {
  if (typeof message !== "object" || message === null || (message as { ephemeral?: unknown }).ephemeral !== true) return { ephemeral: false, message };
  const { ephemeral: _, ...rest } = message;
  return { ephemeral: true, message: rest as OutgoingMessage };
}

/** Validate a bot's message and build the Discord payload. Throws `ValidationError` with a message meant for the bot. */
export function toDiscordMessage(input: OutgoingMessage | string, ctx: Context): DiscordMessagePayload {
  const message: Record<string, unknown> = typeof input === "string" ? { content: input } : object(input, "message");
  const out: DiscordMessagePayload = { allowed_mentions: ALLOWED_MENTIONS };
  if (message.pingRoles !== undefined) {
    const roles = Array.from(array(message.pingRoles, "pingRoles", 10), (role) => {
      if (!isSnowflake(role)) throw new ValidationError("pingRoles must contain Discord role ids");
      return role;
    });
    out.allowed_mentions = { ...ALLOWED_MENTIONS, roles: [...new Set(roles)] };
  }
  if (message.layout !== undefined) {
    for (const field of ["content", "embeds", "components"]) {
      if (message[field] !== undefined) throw new ValidationError(`a layout message has no ${field}: it is its layout only (text goes in { type: "text", content }, rows of buttons and selects in the layout)`);
    }
  }
  if (message.content !== undefined) {
    if (!ctx.edit && typeof message.content === "string" && message.content.length > Limits.content) {
      throw new ValidationError(`content is ${message.content.length} characters; the limit is ${Limits.content}: a plain message up to about 9,500 characters is split for you; one with embeds, components or files isn't, so shorten it or send the text separately`);
    }
    out.content = str(message.content, "content", Limits.content, { min: 0 });
    // In a DM, the name line and its line break come first: content that fits Discord's 2000 but not with the line is
    // cut to fit, ending with "…", rather than refused (a bot clipping at 2000 would fail in DMs only), and it is said.
    const max = Limits.content - (ctx.line ? ctx.line.length + 1 : 0);
    if (out.content.length > max) {
      out.content = shortened(out.content, max);
      ctx.warn?.(`the DM was shortened to ${max} characters, ending with "…", to fit the line with the bot's name ("${ctx.line}") that starts its messages in DMs`);
    }
  }
  const files = message.files !== undefined ? checkFiles(message.files) : [];
  if (files.length) {
    out.files = files;
    out.attachments = files.map((file, id) => ({ id, filename: file.name }));
  }
  if (message.layout !== undefined) {
    // Omitting files on an edit keeps Discord's existing attachments. Their bytes and MIME types are not here;
    // Discord resolves these references against the message. Supplying files replaces them, so validate that list.
    out.components = layout(message.layout, ctx, files, ctx.edit === true && message.files === undefined);
    out.flags = MessageFlags.IS_COMPONENTS_V2;
  }
  if (message.embeds !== undefined) {
    const total = { chars: 0 };
    const attached = new Set(out.files?.map(file => file.name));
    out.embeds = array(message.embeds, "embeds", Limits.embeds).map((e, i) => embed(e, i, total, attached, ctx.warn));
    if (total.chars > Limits.embedTotal) throw new ValidationError(`embeds have ${total.chars} characters in all; the limit is ${Limits.embedTotal}`);
  }
  if (message.components !== undefined) out.components = components(message.components, ctx);
  // An edit's privacy was settled when the message was sent, so an edit carrying the flag (a card made for a private
  // reply, edited later) leaves it as it is rather than failing.
  if (bool(message.ephemeral, "ephemeral") && !ctx.edit) {
    if (!ctx.allowEphemeral) throw new ValidationError(EPHEMERAL_ONLY);
    out.flags = (out.flags ?? 0) | MessageFlags.EPHEMERAL;
  }
  if (!out.content && !out.embeds?.length && !out.components?.length && !out.files?.length) throw new ValidationError("a message needs content, embeds, components or files (or a layout)");
  return out;
}

/** A long message's parts: how long each may be (room for a DM's name line, and a code block's closing), and how long all of it. */
const PART_CHARACTERS = 1_900;
export const SPLIT_CHARACTERS = 9_500;
const FENCE = /^```(\S*)/gm;

/** Where a part of `text` ends, at most `room` characters in: a blank line, a line, a sentence, a space, else there, not in the middle of an emoji. */
function partEnd(text: string, room: number): number {
  const window = text.slice(0, room);
  for (const [mark, least] of [["\n\n", 0.3], ["\n", 0.3], [". ", 0.5], [" ", 0.5]] as const) {
    const at = window.lastIndexOf(mark);
    if (at >= room * least) return at + mark.length;
  }
  const code = text.charCodeAt(room - 1);
  return code >= 0xd800 && code <= 0xdbff ? room - 1 : room;
}

/**
 * Plain content past Discord's limit, as the messages that carry it: broken at a sensible place, and a code block left
 * open closed there and opened again in the next. Null for anything else (it goes on to be refused as ever): a message
 * with embeds, components, files or a layout, which belong to one message, or one past SPLIT_CHARACTERS, which is a
 * bot's bug and would flood the channel.
 */
export function splitContent(message: OutgoingMessage | string): Array<OutgoingMessage | string> | null {
  const { content, ...rest } = typeof message === "string" ? { content: message } : message as { content?: unknown };
  if (typeof content !== "string" || content.length <= Limits.content || content.length > SPLIT_CHARACTERS) return null;
  if (Object.keys(rest).some(key => key !== "ephemeral")) return null;
  const parts: string[] = [];
  let left = content, opened: string | null = null;
  while (left.length) {
    const head: string = opened === null ? "" : `\`\`\`${opened}\n`;
    const room = PART_CHARACTERS - head.length;
    const end = left.length <= room ? left.length : partEnd(left, room);
    const body = left.slice(0, end);
    for (const fence of body.matchAll(FENCE)) opened = opened === null ? fence[1]! : null;
    parts.push(head + (opened === null ? body : `${body.replace(/\n$/, "")}\n\`\`\``));
    left = left.slice(end);
  }
  return typeof message === "string" ? parts : parts.map(part => ({ ...message, content: part }) as OutgoingMessage);
}

/** Whether a payload is a layout message's (IS_COMPONENTS_V2). */
export const isLayout = (payload: Pick<DiscordMessagePayload, "flags">) => ((payload.flags ?? 0) & MessageFlags.IS_COMPONENTS_V2) !== 0;

/**
 * A payload as an edit's body. Whether it is ephemeral was settled when it was sent; a layout keeps its flag (setting
 * it turns a message into a layout for good) and clears content and embeds, as Discord asks of a message becoming one.
 */
export function editBody(payload: Omit<DiscordMessagePayload, "files">): Omit<DiscordMessagePayload, "files"> {
  const { flags: _, ...body } = payload;
  return isLayout(payload) ? { ...body, content: null, embeds: [], flags: MessageFlags.IS_COMPONENTS_V2 } : body;
}
