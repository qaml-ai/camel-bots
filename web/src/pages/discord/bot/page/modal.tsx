import { useContext, type ReactNode } from "react";
import { Check, ChevronDown, Upload } from "lucide-react";
import { cn } from "@/lib/utils";
import { InWindowContext, usePageHost } from "./host";
import { Markdown } from "./markdown-view";
import { NamelessContext } from "./mentions";

/**
 * Kit 5's `<Modal of={…} />` (spec-commands.md, "The page part"): a Discord form, drawn as Discord draws one, from what
 * a data handler (or the row) gives: a `Modal`, `{ title, fields }`, the shape a bot's manifest and
 * `ctx.discord.setServerForms` take. Its title, its fields with their labels, words under them and inputs (short and
 * long text boxes, a list to choose from, Discord's member, role and channel pickers, a file's drop box, radio
 * buttons, check boxes), its text in Discord's markdown, and Cancel and Submit. Nothing in it can be typed in or
 * pressed: it shows what people will get. Mentions in its text are plain pills of their kind ("@member", "#channel"):
 * nothing is looked up for it, so it names no one. Every word in it is the bot's, drawn as text, except our "Cancel",
 * "Submit" and the words Discord itself puts in an empty picker or file box.
 */

/** A choice of a select, a radio group or a group of check boxes, and whether it starts chosen. */
export interface ModalChoice { label: string; description?: string; on: boolean }
/** One part of a form, as drawn. */
export type ModalPart =
  | { k: "text"; content: string }
  | { k: "input"; label: string; description?: string; required: boolean; paragraph: boolean; placeholder?: string; value?: string }
  | { k: "select"; label: string; description?: string; required: boolean; placeholder?: string; chosen: string[] }
  | { k: "file"; label: string; description?: string; required: boolean }
  | { k: "radio" | "checkboxes"; label: string; description?: string; required: boolean; choices: ModalChoice[] }
  | { k: "checkbox"; label: string; description?: string; on: boolean };
export interface ModalShape { title: string; parts: ModalPart[] }

/** Discord's most: 5 parts in a form, 25 choices in a select, 10 in a radio or check box group. */
const MOST_PARTS = 5, MOST_OPTIONS = 25, MOST_GROUP = 10;
const isObj = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** Words a form shows: a string with something in it, cut to `most` characters. */
const words = (value: unknown, most: number): string | undefined => (typeof value === "string" && value.trim() ? [...value].slice(0, most).join("") : undefined);
const choicesOf = (value: unknown, most: number): ModalChoice[] => (Array.isArray(value) ? value : []).filter(isObj).slice(0, most).flatMap(option => {
  const label = words(option.label, 100);
  if (!label) return [];
  const description = words(option.description, 100);
  return [{ label, ...(description ? { description } : {}), on: option.default === true }];
});
const PICKERS = new Set(["userSelect", "roleSelect", "mentionableSelect", "channelSelect"]);

/**
 * A data answer as a form, or null when it isn't one (a title and at least one part it can draw). A part of a kind
 * this tab doesn't know is left out, as a field Discord doesn't know would be.
 */
export function modalShape(value: unknown): ModalShape | null {
  if (!isObj(value)) return null;
  const title = words(value.title, 45);
  if (!title || !Array.isArray(value.fields)) return null;
  const parts: ModalPart[] = [];
  for (const item of value.fields.filter(isObj).slice(0, MOST_PARTS)) {
    if (item.type === "text") {
      const content = words(item.content, 4000);
      if (content) parts.push({ k: "text", content });
      continue;
    }
    const label = words(item.label, 45);
    if (!label) continue;
    const description = words(item.description, 100);
    const about = { label, ...(description ? { description } : {}) };
    // Discord asks for every input unless the form says otherwise.
    const required = item.required !== false;
    const type = item.type ?? "input";
    if (type === "input") {
      const placeholder = words(item.placeholder, 100), filled = words(item.value, 4000);
      parts.push({ k: "input", ...about, required, paragraph: item.style === "paragraph", ...(placeholder ? { placeholder } : {}), ...(filled ? { value: filled } : {}) });
    } else if (type === "select" || (typeof type === "string" && PICKERS.has(type))) {
      const placeholder = words(item.placeholder, 150);
      const chosen = type === "select" ? choicesOf(item.options, MOST_OPTIONS).filter(choice => choice.on).map(choice => choice.label) : [];
      parts.push({ k: "select", ...about, required, ...(placeholder ? { placeholder } : {}), chosen });
    } else if (type === "file") parts.push({ k: "file", ...about, required });
    else if (type === "radio" || type === "checkboxes") {
      const choices = choicesOf(item.options, MOST_GROUP);
      if (choices.length) parts.push({ k: type, ...about, required, choices });
    } else if (type === "checkbox") parts.push({ k: "checkbox", ...about, on: item.default === true });
  }
  return parts.length ? { title, parts } : null;
}

/** A field's label (a red star after a must, as Discord's) and the words under it. */
function Label({ part, children }: { part: { label: string; description?: string; required?: boolean }; children?: ReactNode }) {
  return <div className="dash-dmo-label-box">
    <div className={cn("dash-dmo-label", part.required && "is-required")}><bdi>{part.label}</bdi></div>
    {part.description ? <p className="dash-dmo-desc">{part.description}</p> : null}
    {children}
  </div>;
}

/** A choice of a radio or check box group: its mark, its label, and the words under it. */
function Choice({ choice, round }: { choice: ModalChoice; round: boolean }) {
  return <div className={cn("dash-dmo-choice", choice.on && "is-on")}>
    <span aria-hidden="true" className={cn("dash-dmo-mark", round ? "is-round" : "is-square")}>{choice.on && !round ? <Check /> : null}</span>
    <span className="dash-dmo-choice-words">
      <bdi className="dash-dmo-choice-label">{choice.label}</bdi>
      {choice.description ? <span className="dash-dmo-choice-desc">{choice.description}</span> : null}
    </span>
  </div>;
}

function Part({ part }: { part: ModalPart }) {
  const { t } = usePageHost();
  switch (part.k) {
    case "text": return <div className="dash-dmo-text"><Markdown source={part.content} /></div>;
    case "input": return <Label part={part}>
      <div className={cn("dash-dmo-box", part.paragraph && "is-long", !part.value && "is-empty")}><bdi>{part.value ?? part.placeholder ?? ""}</bdi></div>
    </Label>;
    case "select": return <Label part={part}>
      <div className={cn("dash-dmo-box dash-dmo-select", !part.chosen.length && "is-empty")}>
        <bdi className="dash-dmo-select-words">{part.chosen.length ? part.chosen.join(", ") : part.placeholder ?? t("Make a selection")}</bdi>
        <ChevronDown aria-hidden="true" className="dash-dmo-chev" />
      </div>
    </Label>;
    case "file": return <Label part={part}>
      <div className="dash-dmo-file"><Upload aria-hidden="true" /><span>{t("Upload a file")}</span></div>
    </Label>;
    case "radio":
    case "checkboxes": return <Label part={part}>
      <div className="dash-dmo-choices">{part.choices.map((choice, index) => <Choice key={index} choice={choice} round={part.k === "radio"} />)}</div>
    </Label>;
    case "checkbox": return <div className="dash-dmo-check">
      <span aria-hidden="true" className="dash-dmo-mark is-square">{part.on ? <Check /> : null}</span>
      <Label part={part} />
    </div>;
  }
}

/**
 * The form: its title and the cross at the top, its parts, then Cancel and Submit at the right of its foot, as
 * Discord's forms put them. A screen reader hears it as a group named by its title. Nothing in it reacts.
 */
export function DiscordModal({ shape }: { shape: ModalShape }) {
  const { t } = usePageHost();
  // Round 3 (critic 1): in a row's window, whose own cross is just above it, the form's cross would be a second one
  // that does nothing: it is left out there.
  const inWindow = useContext(InWindowContext);
  return <div role="group" aria-label={shape.title} className="dash-dmo">
    <div className="dash-dmo-head">
      <bdi className="dash-dmo-title">{shape.title}</bdi>
      {/* Discord's cross, as drawn in its forms: thin, 15px across. */}
      {inWindow ? null : <svg viewBox="0 0 16 16" aria-hidden="true" className="dash-dmo-close"><path d="M1.25 1.25l13.5 13.5m0-13.5l-13.5 13.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>}
    </div>
    <NamelessContext.Provider value={true}>
      <div className="dash-dmo-body">{shape.parts.map((part, index) => <Part key={index} part={part} />)}</div>
    </NamelessContext.Provider>
    <div className="dash-dmo-foot">
      <span className="dash-dmo-btn is-cancel">{t("Cancel")}</span>
      <span className="dash-dmo-btn is-submit">{t("Submit")}</span>
    </div>
  </div>;
}

/** A form on its way: its title's and two fields' shapes. */
export function ModalLoading() {
  return <div className="dash-dmo is-loading" aria-hidden="true">
    <div className="dash-dmo-head"><span className="dash-skel" style={{ width: 160, height: 20 }} /></div>
    <div className="dash-dmo-body">
      {[0, 1].map(index => <div key={index} className="dash-dmo-label-box"><span className="dash-skel" style={{ width: 120, height: 14 }} /><span className="dash-skel dash-dmo-skel-box" /></div>)}
    </div>
  </div>;
}
