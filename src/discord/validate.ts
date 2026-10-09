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
  content?: string;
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

function components(value: unknown, ctx: Context): unknown[] {
  const seen = new Set<string>();
  const customId = (raw: unknown, field: string) => {
    const id = namespaceCustomId(ctx.bot, str(raw, field, Limits.customId));
    if (seen.has(id)) throw new ValidationError(`${field} "${raw as string}" is used twice in this message`);
    seen.add(id);
    return id;
  };
  return array(value, "components", Limits.actionRows).map((r, i) => {
    const row = object(r, `components[${i}]`);
    if (row.type !== "row") throw new ValidationError(`components[${i}].type must be "row"`);
    const items = array(row.components, `components[${i}].components`, Limits.buttonsPerRow);
    if (items.length === 0) throw new ValidationError(`components[${i}] is empty`);
    const hasSelect = items.some((c) => (c as { type?: unknown })?.type === "select");
    if (hasSelect && items.length > 1) throw new ValidationError(`components[${i}]: a select must be alone in its row`);
    return {
      type: ComponentType.ACTION_ROW,
      components: items.map((c, j) => {
        const at = `components[${i}].components[${j}]`;
        const item = object(c, at);
        if (item.type === "button") {
          const style = item.style ?? (item.url !== undefined ? "link" : "primary");
          if (typeof style !== "string" || !(style in ButtonStyle)) throw new ValidationError(`${at}.style must be one of ${Object.keys(ButtonStyle).join(", ")}`);
          const button: Record<string, unknown> = {
            type: ComponentType.BUTTON,
            style: ButtonStyle[style as keyof typeof ButtonStyle],
            label: str(item.label, `${at}.label`, Limits.buttonLabel),
          };
          if (style === "link") {
            if (item.customId !== undefined) throw new ValidationError(`${at}: a link button has a url, not a customId`);
            button.url = httpsUrl(item.url, `${at}.url`, Limits.buttonUrl);
          } else {
            if (item.url !== undefined) throw new ValidationError(`${at}: only link buttons have a url`);
            button.custom_id = customId(item.customId, `${at}.customId`);
          }
          if (item.emoji !== undefined) button.emoji = parseEmoji(item.emoji, `${at}.emoji`);
          if (bool(item.disabled, `${at}.disabled`)) button.disabled = true;
          return button;
        }
        if (item.type === "select") {
          const options = array(item.options, `${at}.options`, Limits.selectOptions);
          if (options.length === 0) throw new ValidationError(`${at}.options must not be empty`);
          const values = new Set<string>();
          const select: Record<string, unknown> = {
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
          if (placeholder) select.placeholder = placeholder;
          const min = item.min ?? 1;
          const max = item.max ?? 1;
          if (!Number.isInteger(min) || (min as number) < 0 || (min as number) > options.length) throw new ValidationError(`${at}.min must be an integer from 0 to the number of options`);
          if (!Number.isInteger(max) || (max as number) < 1 || (max as number) > options.length || (max as number) < (min as number)) {
            throw new ValidationError(`${at}.max must be an integer from max(1, min) to the number of options`);
          }
          select.min_values = min;
          select.max_values = max;
          return select;
        }
        throw new ValidationError(`${at}.type must be "button" or "select"`);
      }),
    };
  });
}

/** Validate a bot's message and build the Discord payload. Throws `ValidationError` with a message meant for the bot. */
export function toDiscordMessage(input: OutgoingMessage | string, ctx: Context): DiscordMessagePayload {
  const message: Record<string, unknown> = typeof input === "string" ? { content: input } : object(input, "message");
  const out: DiscordMessagePayload = { allowed_mentions: ALLOWED_MENTIONS };
  if (message.content !== undefined) out.content = str(message.content, "content", Limits.content, { min: 0 });
  if (message.files !== undefined) {
    const files = checkFiles(message.files);
    if (files.length) {
      out.files = files;
      out.attachments = files.map((file, id) => ({ id, filename: file.name }));
    }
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
    out.flags = MessageFlags.EPHEMERAL;
  }
  if (!out.content && !out.embeds?.length && !out.components?.length && !out.files?.length) throw new ValidationError("a message needs content, embeds, components or files");
  return out;
}
