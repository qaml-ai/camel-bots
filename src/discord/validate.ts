/**
 * What a bot sends is untrusted: validate an `OutgoingMessage` against Discord's limits and build the Discord payload
 * from known fields only. Component custom ids are namespaced to the sending bot (`b:<bot>:<id>`), so a bot's buttons
 * come back to it and never to another bot.
 */

import type { OutgoingFile, OutgoingMessage } from "../types.ts";
import { ButtonStyle, ComponentType, Limits, MessageFlags } from "./api.ts";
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
  allowed_mentions: { parse: string[]; replied_user?: boolean };
  message_reference?: { message_id: string; fail_if_not_exists: false };
  /** The files' metadata, `id` their index in `files` (an edit's replace the message's attachments). */
  attachments?: Array<{ id: number; filename: string }>;
  /** Uploaded with the payload as multipart `files[n]`; never part of its JSON. */
  files?: Array<Required<OutgoingFile>>;
}

/** Bot output may ping users it names, never roles, @everyone or @here. */
export const ALLOWED_MENTIONS = { parse: ["users"], replied_user: true };

type Context = { bot: string; allowEphemeral: boolean };
/** The message's file names, which an embed's image or thumbnail may show as `attachment://<name>`. */
type Attached = ReadonlySet<string>;

function str(value: unknown, field: string, max: number, { min = 1 } = {}): string {
  if (typeof value !== "string") throw new ValidationError(`${field} must be a string`);
  if (value.length < min) throw new ValidationError(`${field} must not be empty`);
  if (value.length > max) throw new ValidationError(`${field} is ${value.length} characters; the limit is ${max}`);
  return value;
}

function optStr(value: unknown, field: string, max: number): string | undefined {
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

function bool(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new ValidationError(`${field} must be a boolean`);
  return value;
}

function array(value: unknown, field: string, max: number): unknown[] {
  if (!Array.isArray(value)) throw new ValidationError(`${field} must be an array`);
  if (value.length > max) throw new ValidationError(`${field} has ${value.length} items; the limit is ${max}`);
  return value;
}

function object(value: unknown, field: string): Record<string, unknown> {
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

function embed(value: unknown, i: number, total: { chars: number }, attached: Attached): Record<string, unknown> {
  const e = object(value, `embeds[${i}]`);
  const at = `embeds[${i}]`;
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

/** A component's custom id as Discord gets it: namespaced to the bot, and used once in its message. */
type CustomIds = (raw: unknown, field: string) => string;

function customIds(ctx: Context): CustomIds {
  const seen = new Set<string>();
  return (raw, field) => {
    const id = namespaceCustomId(ctx.bot, str(raw, field, Limits.customId));
    if (seen.has(id)) throw new ValidationError(`${field} "${raw as string}" is used twice in this message`);
    seen.add(id);
    return id;
  };
}

function button(item: Record<string, unknown>, at: string, customId: CustomIds): Record<string, unknown> {
  const style = item.style ?? (item.url !== undefined ? "link" : "primary");
  if (typeof style !== "string" || !(style in ButtonStyle)) throw new ValidationError(`${at}.style must be one of ${Object.keys(ButtonStyle).join(", ")}`);
  const out: Record<string, unknown> = {
    type: ComponentType.BUTTON,
    style: ButtonStyle[style as keyof typeof ButtonStyle],
    label: str(item.label, `${at}.label`, Limits.buttonLabel),
  };
  if (style === "link") {
    if (item.customId !== undefined) throw new ValidationError(`${at}: a link button has a url, not a customId`);
    out.url = httpsUrl(item.url, `${at}.url`, Limits.buttonUrl);
  } else {
    if (item.url !== undefined) throw new ValidationError(`${at}: only link buttons have a url`);
    out.custom_id = customId(item.customId, `${at}.customId`);
  }
  if (item.emoji !== undefined) out.emoji = parseEmoji(item.emoji, `${at}.emoji`);
  if (bool(item.disabled, `${at}.disabled`)) out.disabled = true;
  return out;
}

function select(item: Record<string, unknown>, at: string, customId: CustomIds): Record<string, unknown> {
  const options = array(item.options, `${at}.options`, Limits.selectOptions);
  if (options.length === 0) throw new ValidationError(`${at}.options must not be empty`);
  const values = new Set<string>();
  const out: Record<string, unknown> = {
    type: ComponentType.STRING_SELECT,
    custom_id: customId(item.customId, `${at}.customId`),
    options: options.map((o, k) => {
      const option = object(o, `${at}.options[${k}]`);
      const value = str(option.value, `${at}.options[${k}].value`, Limits.selectOptionText);
      if (values.has(value)) throw new ValidationError(`${at}.options: the value "${value}" is used twice`);
      values.add(value);
      const description = optStr(option.description, `${at}.options[${k}].description`, Limits.selectOptionText);
      return { label: str(option.label, `${at}.options[${k}].label`, Limits.selectOptionText), value, ...(description ? { description } : {}) };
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
  return out;
}

/** An action row: up to 5 buttons, or one select. */
function row(value: unknown, at: string, customId: CustomIds): { type: number; components: Array<Record<string, unknown>> } {
  const r = object(value, at);
  if (r.type !== "row") throw new ValidationError(`${at}.type must be "row"`);
  const items = array(r.components, `${at}.components`, Limits.buttonsPerRow);
  if (items.length === 0) throw new ValidationError(`${at} is empty`);
  const hasSelect = items.some((c) => (c as { type?: unknown })?.type === "select");
  if (hasSelect && items.length > 1) throw new ValidationError(`${at}: a select must be alone in its row`);
  return {
    type: ComponentType.ACTION_ROW,
    components: items.map((c, j) => {
      const item = object(c, `${at}.components[${j}]`);
      if (item.type === "button") return button(item, `${at}.components[${j}]`, customId);
      if (item.type === "select") return select(item, `${at}.components[${j}]`, customId);
      throw new ValidationError(`${at}.components[${j}].type must be "button" or "select"`);
    }),
  };
}

function components(value: unknown, ctx: Context): unknown[] {
  const customId = customIds(ctx);
  return array(value, "components", Limits.actionRows).map((r, i) => row(r, `components[${i}]`, customId));
}

// Layout messages (Discord's Components V2, IS_COMPONENTS_V2): the message is its components. Bots write them with
// string types; Discord gets its numeric ones. Each is checked for its own fields only: a misspelt one is an error
// rather than dropped.

/** A layout's walk: its custom ids, its files (by name: their types) and which a component shows, and what it adds up to. */
interface LayoutState {
  customId: CustomIds;
  files: ReadonlyMap<string, string>;
  shown: Set<string>;
  components: number;
  chars: number;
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
    if (type === undefined) throw new ValidationError(`${at}.url names no file of this message (its files: ${[...state.files.keys()].join(", ") || "none"})`);
    if (!kinds.types.test(type)) throw new ValidationError(`${at}.url is ${name} (${type}); it shows ${kinds.what}`);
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
  if (item.type === "button" || item.type === "select") throw new ValidationError(`${at}: a ${item.type} goes in a row ({ type: "row", components: [...] }) or, a button, as a section's accessory`);
  if (typeof item.type !== "string" || !allowed.includes(item.type)) throw new ValidationError(`${at}.type must be one of ${allowed.map((type) => `"${type}"`).join(", ")}`);
  state.components++;
  switch (item.type) {
    case "row": {
      const built = row(item, at, state.customId);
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
      if (accessory.type === "button") out.accessory = button(accessory, `${at}.accessory`, state.customId);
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
      if (!state.files.has(name)) throw new ValidationError(`${at}.url names no file of this message (its files: ${[...state.files.keys()].join(", ") || "none"})`);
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

/** A layout message's components, as Discord takes them, with their limits: 40 components and 4000 characters of text in all. */
function layout(value: unknown, ctx: Context, files: ReadonlyArray<Required<OutgoingFile>>): unknown[] {
  const state: LayoutState = { customId: customIds(ctx), files: new Map(files.map((file) => [file.name, file.contentType])), shown: new Set(), components: 0, chars: 0 };
  const top = array(value, "layout", Limits.layoutComponents);
  if (top.length === 0) throw new ValidationError("layout must not be empty");
  const built = top.map((c, i) => layoutComponent(c, `layout[${i}]`, state, false));
  if (state.components > Limits.layoutComponents) throw new ValidationError(`layout has ${state.components} components (nested ones, a section's texts and accessory, a row's buttons count); the limit is ${Limits.layoutComponents}`);
  if (state.chars > Limits.layoutText) throw new ValidationError(`layout's texts have ${state.chars} characters in all; the limit is ${Limits.layoutText}`);
  files.forEach((file, i) => {
    if (!state.shown.has(file.name)) throw new ValidationError(`files[${i}] "${file.name}" isn't shown: a layout message shows a file only where a file, gallery or thumbnail names it as attachment://${file.name}`);
  });
  return built;
}

/** Validate a bot's message and build the Discord payload. Throws `ValidationError` with a message meant for the bot. */
export function toDiscordMessage(input: OutgoingMessage | string, ctx: Context): DiscordMessagePayload {
  const message: Record<string, unknown> = typeof input === "string" ? { content: input } : object(input, "message");
  const out: DiscordMessagePayload = { allowed_mentions: ALLOWED_MENTIONS };
  if (message.layout !== undefined) {
    for (const field of ["content", "embeds", "components"]) {
      if (message[field] !== undefined) throw new ValidationError(`a layout message has no ${field}: it is its layout only (text goes in { type: "text", content }, rows of buttons and selects in the layout)`);
    }
  }
  if (message.content !== undefined) out.content = str(message.content, "content", Limits.content, { min: 0 });
  const files = message.files !== undefined ? checkFiles(message.files) : [];
  if (files.length) {
    out.files = files;
    out.attachments = files.map((file, id) => ({ id, filename: file.name }));
  }
  if (message.layout !== undefined) {
    out.components = layout(message.layout, ctx, files);
    out.flags = MessageFlags.IS_COMPONENTS_V2;
  }
  if (message.embeds !== undefined) {
    const total = { chars: 0 };
    const attached = new Set(out.files?.map(file => file.name));
    out.embeds = array(message.embeds, "embeds", Limits.embeds).map((e, i) => embed(e, i, total, attached));
    if (total.chars > Limits.embedTotal) throw new ValidationError(`embeds have ${total.chars} characters in all; the limit is ${Limits.embedTotal}`);
  }
  if (message.components !== undefined) out.components = components(message.components, ctx);
  if (bool(message.ephemeral, "ephemeral")) {
    if (!ctx.allowEphemeral) throw new ValidationError("ephemeral is only for replies to commands and interactions");
    out.flags = (out.flags ?? 0) | MessageFlags.EPHEMERAL;
  }
  if (!out.content && !out.embeds?.length && !out.components?.length && !out.files?.length) throw new ValidationError("a message needs content, embeds, components or files (or a layout)");
  return out;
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
