/**
 * Modals (forms) are declarative: the edge acks every interaction before a bot's code runs, and Discord takes a modal
 * only as the first answer, within 3 s. So a form is the manifest's (a command's `modal`, or one of `modals` by name
 * that a button opens), the edge answers with it straight from the released version, and its submit is the bot's
 * event. This checks a form against Discord's limits, builds the modal Discord shows, and reads a submit back.
 *
 * Every input sits in a Label (its label and description); a text field shows text between them.
 */

import type { Attachment, BotManifest, BotModal, InteractionEvent } from "../types.ts";
import { ComponentType, Limits, ResponseType, type RawComponent, type RawResolved } from "./api.ts";
import { FILE_TYPE, readResolved } from "./commands.ts";
import { PICKER_SELECTS, ValidationError, array, bool, object, onlyFields, optStr, parseCustomId, parseEmoji, pickerSelect, range, str } from "./validate.ts";

const FIELD_ID = /^[A-Za-z0-9_-]{1,40}$/;
const BASE = ["type", "id", "label", "description"];

/** A field's choices: a select's (25; takes `emoji`), a radio group's (2-10) or a checkbox group's (1-10), values used once. */
function options(value: unknown, at: string, least: number, most: number, { emoji = false } = {}): Array<Record<string, unknown>> {
  const list = array(value, `${at}.options`, most);
  if (list.length < least) throw new ValidationError(`${at}.options needs at least ${least}`);
  const values = new Set<string>();
  return list.map((entry, i) => {
    const where = `${at}.options[${i}]`;
    const option = object(entry, where);
    onlyFields(option, where, emoji ? ["label", "value", "description", "default", "emoji"] : ["label", "value", "description", "default"]);
    const optionValue = str(option.value, `${where}.value`, Limits.selectOptionText);
    if (values.has(optionValue)) throw new ValidationError(`${at}.options: the value "${optionValue}" is used twice`);
    values.add(optionValue);
    const description = optStr(option.description, `${where}.description`, Limits.selectOptionText);
    const parsedEmoji = emoji && option.emoji !== undefined ? parseEmoji(option.emoji, `${where}.emoji`) : undefined;
    return {
      label: str(option.label, `${where}.label`, Limits.selectOptionText), value: optionValue,
      ...(description ? { description } : {}), ...(parsedEmoji ? { emoji: parsedEmoji } : {}), ...(bool(option.default, `${where}.default`) ? { default: true } : {}),
    };
  });
}

/** One field as Discord's component: an input in a Label, or a text display. */
function field(value: unknown, at: string, ids: Set<string>): Record<string, unknown> {
  const item = object(value, at);
  if (item.type === "text") {
    onlyFields(item, at, ["type", "content"]);
    return { type: ComponentType.TEXT_DISPLAY, content: str(item.content, `${at}.content`, Limits.layoutText) };
  }
  const id = item.id;
  if (typeof id !== "string" || !FIELD_ID.test(id)) throw new ValidationError(`${at}.id must be 1-40 letters, digits, - or _`);
  if (ids.has(id)) throw new ValidationError(`${at}.id ${id} is used twice`);
  ids.add(id);
  const required = bool(item.required, `${at}.required`);
  let input: Record<string, unknown>;
  switch (item.type ?? "input") {
    case "input": {
      onlyFields(item, at, [...BASE, "style", "required", "placeholder", "min", "max", "value"]);
      if (item.style !== undefined && item.style !== "short" && item.style !== "paragraph") throw new ValidationError(`${at}.style must be "short" or "paragraph"`);
      const min = item.min ?? 0, max = item.max ?? Limits.textInputValue;
      if (!Number.isInteger(min) || (min as number) < 0 || (min as number) > Limits.textInputValue) throw new ValidationError(`${at}.min must be an integer from 0 to ${Limits.textInputValue}`);
      if (!Number.isInteger(max) || (max as number) < 1 || (max as number) > Limits.textInputValue || (max as number) < (min as number)) {
        throw new ValidationError(`${at}.max must be an integer from max(1, min) to ${Limits.textInputValue}`);
      }
      const placeholder = optStr(item.placeholder, `${at}.placeholder`, Limits.textInputPlaceholder);
      const prefilled = optStr(item.value, `${at}.value`, Limits.textInputValue);
      input = {
        type: ComponentType.TEXT_INPUT, custom_id: id, style: item.style === "paragraph" ? 2 : 1, required: required ?? true,
        ...(placeholder ? { placeholder } : {}), ...(item.min !== undefined ? { min_length: min } : {}), ...(item.max !== undefined ? { max_length: max } : {}),
        ...(prefilled ? { value: prefilled } : {}),
      };
      break;
    }
    case "select": {
      onlyFields(item, at, [...BASE, "options", "placeholder", "min", "max", "required"]);
      const choices = options(item.options, at, 1, Limits.selectOptions, { emoji: true });
      const { min, max } = range(item, at, choices.length, true);
      const placeholder = optStr(item.placeholder, `${at}.placeholder`, Limits.selectPlaceholder);
      input = { type: ComponentType.STRING_SELECT, custom_id: id, options: choices, min_values: min, max_values: max, required: required ?? true, ...(placeholder ? { placeholder } : {}) };
      break;
    }
    case "userSelect": case "roleSelect": case "mentionableSelect": case "channelSelect":
      onlyFields(item, at, [...BASE, "placeholder", "min", "max", "required", ...(item.type === "channelSelect" ? ["channelTypes"] : [])]);
      input = { ...pickerSelect(item, at, id, { modal: true }), required: required ?? true };
      break;
    case "file": {
      onlyFields(item, at, [...BASE, "min", "max", "required", "fileTypes"]);
      const { min, max } = range(item, at, Limits.uploadFiles, true);
      input = { type: ComponentType.FILE_UPLOAD, custom_id: id, min_values: min, max_values: max, required: required ?? true };
      if (item.fileTypes !== undefined) {
        const types = array(item.fileTypes, `${at}.fileTypes`, Limits.fileTypes);
        if (!types.length || types.some((type) => typeof type !== "string" || !FILE_TYPE.test(type))) throw new ValidationError(`${at}.fileTypes must be 1-${Limits.fileTypes} of image, video, audio or extensions such as .pdf`);
        input.file_types = [...new Set((types as string[]).map((type) => type.toLowerCase()))];
      }
      break;
    }
    case "radio": {
      onlyFields(item, at, [...BASE, "options", "required"]);
      const choices = options(item.options, at, 2, Limits.radioOptions);
      if (choices.filter((choice) => choice.default).length > 1) throw new ValidationError(`${at}: a radio group has one default at most`);
      input = { type: ComponentType.RADIO_GROUP, custom_id: id, options: choices, required: required ?? true };
      break;
    }
    case "checkboxes": {
      onlyFields(item, at, [...BASE, "options", "min", "max", "required"]);
      const choices = options(item.options, at, 1, Limits.checkboxOptions);
      const { min, max } = range(item, at, choices.length, true, { min: 1, max: choices.length });
      input = { type: ComponentType.CHECKBOX_GROUP, custom_id: id, options: choices, min_values: min, max_values: max, required: required ?? true };
      break;
    }
    case "checkbox":
      onlyFields(item, at, [...BASE, "default"]);
      input = { type: ComponentType.CHECKBOX, custom_id: id, ...(bool(item.default, `${at}.default`) ? { default: true } : {}) };
      break;
    default:
      throw new ValidationError(`${at}.type must be one of "input" (the default), "select", ${Object.keys(PICKER_SELECTS).map((type) => `"${type}"`).join(", ")}, "file", "radio", "checkboxes", "checkbox" or "text"`);
  }
  const description = optStr(item.description, `${at}.description`, Limits.modalDescription);
  return { type: ComponentType.LABEL, label: str(item.label, `${at}.label`, Limits.modalLabel), ...(description ? { description } : {}), component: input };
}

/** A form as Discord's modal (its title and components), checked against Discord's limits. Throws `ValidationError`. */
export function modalComponents(value: unknown, at = "modal"): { title: string; components: Array<Record<string, unknown>> } {
  const modal = object(value, at);
  onlyFields(modal, at, ["title", "fields"]);
  const title = str(modal.title, `${at}.title`, Limits.modalTitle);
  const list = array(modal.fields, `${at}.fields`, Limits.modalFields);
  if (!list.length) throw new ValidationError(`${at}.fields needs 1 to ${Limits.modalFields}`);
  const ids = new Set<string>();
  const components = list.map((entry, i) => field(entry, `${at}.fields[${i}]`, ids));
  if (!ids.size) throw new ValidationError(`${at} asks nothing: it needs a field besides text`);
  return { title, components };
}

/** What's wrong with a form (nothing: empty), for manifestProblems. */
export function modalProblems(at: string, value: unknown): string[] {
  try {
    modalComponents(value, at);
    return [];
  } catch (error) {
    if (error instanceof ValidationError) return [error.message];
    throw error;
  }
}

/** A command's form: its own, or the manifest's `modals` entry it names (undefined when there is none such). */
export function commandModal(manifest: Pick<BotManifest, "modals">, modal: BotModal | string | undefined, stored: Record<string, BotModal> = {}): BotModal | undefined {
  return typeof modal === "string" ? (Object.hasOwn(stored, modal) ? stored[modal] : manifest.modals?.[modal]) : modal;
}

/** The interaction response that opens a form, with the custom id its submit will carry. */
export function modalResponse(customId: string, modal: BotModal) {
  return { type: ResponseType.MODAL, data: { custom_id: customId, ...modalComponents(modal) } };
}

/** What a modal's submit carries, as `InteractionEvent` has it. */
export type ModalValues = Pick<InteractionEvent, "fields" | "selected" | "checked" | "files" | "resolved">;

/**
 * A submit's values by field id: text inputs and radio groups' choices (`fields`), selects' and checkbox groups'
 * (`selected`), checkboxes (`checked`), file uploads' files (`files`, as Discord resolved them), and who and what the
 * ids name (`resolved`). Inputs sit in labels (or, in older modals, action rows); an id the bot namespaced is its own.
 */
export function readModalSubmit(bot: string, components: RawComponent[], resolved: RawResolved | undefined, guild?: string | null): ModalValues {
  const out: Required<Omit<ModalValues, "resolved">> = { fields: {}, selected: {}, checked: {}, files: {} };
  const visit = (c: RawComponent) => {
    if (c.custom_id) {
      const parsed = parseCustomId(c.custom_id);
      const id = parsed?.bot === bot ? parsed.id : c.custom_id;
      if (c.type === ComponentType.CHECKBOX && typeof c.value === "boolean") out.checked[id] = c.value;
      else if (c.type === ComponentType.FILE_UPLOAD && Array.isArray(c.values)) {
        out.files[id] = c.values.flatMap((file): Attachment[] => {
          const found = resolved?.attachments?.[file];
          return found ? [{ id: found.id, name: found.filename, url: found.url, contentType: found.content_type ?? null, size: found.size }] : [];
        });
      } else if (Array.isArray(c.values)) out.selected[id] = c.values.map(String);
      else if (typeof c.value === "string") out.fields[id] = c.value;
    }
    for (const child of c.components ?? []) visit(child);
    if (c.component) visit(c.component);
  };
  for (const c of components) visit(c);
  const names = readResolved(resolved, guild);
  return {
    fields: out.fields,
    ...(Object.keys(out.selected).length ? { selected: out.selected } : {}),
    ...(Object.keys(out.checked).length ? { checked: out.checked } : {}),
    ...(Object.keys(out.files).length ? { files: out.files } : {}),
    ...(names ? { resolved: names } : {}),
  };
}
