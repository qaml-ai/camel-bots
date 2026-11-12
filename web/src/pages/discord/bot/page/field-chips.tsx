import { useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { usePageHost } from "./host";

/**
 * Words as chips (kit 4, `<Field type="text" multiple>`), Discord's AutoMod keyword box: the words typed so far, each
 * a chip with a cross, and a box to type the next one in. Enter or a comma makes a chip; a paste with commas or new
 * lines makes several; Backspace in the empty box takes the last one off; leaving the box keeps what was typed. A
 * word is 1 to 100 characters and comes once. Under the box: what was refused, else the problem the form found, and
 * at the right the count against the most ("3/25").
 *
 * For the keyboard the chips are one stop away: the left arrow at the start of the empty box goes onto the last
 * chip's cross, the arrows move along them, Backspace or Delete takes one off, and the right arrow past the last
 * comes back to the box.
 */

/** The words in what was typed or pasted: split at commas and new lines, trimmed, the empty ones dropped. */
export function wordsIn(text: string): string[] {
  return text.split(/[,\n\r]+/).map(word => word.trim()).filter(Boolean);
}

/**
 * The list with `words` added: repeats dropped, each 1 to `chars` characters, `max` at most. What could not be added
 * is said back: the words too long, and those past the most.
 */
export function addWords(list: readonly string[], words: readonly string[], max: number, chars: number): { next: string[]; long: string[]; over: string[] } {
  const next = [...list], long: string[] = [], over: string[] = [];
  for (const word of words) {
    if (next.includes(word)) continue;
    if ([...word].length > chars) long.push(word);
    else if (next.length >= max) over.push(word);
    else next.push(word);
  }
  return { next, long, over };
}

export function ChipsField({ id, label, value, max, chars, busy, invalid, describedBy, problem, problemId, onChange, onEnter }: {
  id: string; label: string; value: readonly string[]; max: number; chars: number; busy: boolean; invalid?: boolean; describedBy?: string;
  /** The form's own words about the field, shown where a refused word's are. */
  problem?: string; problemId?: string;
  onChange: (next: string[]) => void; onEnter?: () => void;
}) {
  const { t, locale } = usePageHost();
  const [typed, setTyped] = useState("");
  // What was refused just now: a word too long, or one past the most. The next change takes it away.
  const [refused, setRefused] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const noteId = `${id}-note`, chosenId = `${id}-chosen`;

  /** Adds the words; what can't go in stays in the box, and says why. */
  const add = (words: readonly string[], rest = "") => {
    const { next, long, over } = addWords(value, words, max, chars);
    if (next.length !== value.length) onChange(next);
    setRefused(long.length ? t("Use {count} characters or fewer for each.", { count: chars }) : over.length ? t("Up to {count}.", { count: max }) : null);
    setTyped([...long, ...over, ...(rest ? [rest] : [])].join(", "));
  };
  const remove = (at: number) => {
    if (busy) return;
    onChange(value.filter((_, index) => index !== at));
    setRefused(null);
  };
  const cross = (at: number) => list.current?.querySelectorAll<HTMLButtonElement>(".dash-chip-x")[at];

  const type = (text: string) => {
    if (busy) return;
    setRefused(null);
    // A comma or a new line ends a word: what comes before it goes in, what comes after stays in the box.
    if (/[,\n\r]/.test(text)) {
      const parts = text.split(/[,\n\r]/);
      add(parts.slice(0, -1).map(word => word.trim()).filter(Boolean), parts.at(-1)!.trimStart());
    } else setTyped(text);
  };
  const paste = (event: ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData.getData("text");
    if (busy || !/[,\n\r]/.test(text)) return;
    event.preventDefault();
    add(wordsIn(`${typed}${text}`));
  };
  const keys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      // Taking a word is not sending the form; an empty box in a window presses its action, as a field's Enter does.
      event.preventDefault();
      if (typed.trim()) add(wordsIn(typed));
      else onEnter?.();
    } else if (event.key === "Backspace" && !typed && value.length && !busy) {
      event.preventDefault();
      remove(value.length - 1);
    } else if (event.key === "ArrowLeft" && !typed && value.length) {
      event.preventDefault();
      cross(value.length - 1)?.focus();
    }
  };
  const chipKeys = (event: KeyboardEvent<HTMLButtonElement>, at: number) => {
    if (event.key === "ArrowLeft") { event.preventDefault(); cross(Math.max(0, at - 1))?.focus(); }
    else if (event.key === "ArrowRight") { event.preventDefault(); if (at + 1 < value.length) cross(at + 1)?.focus(); else input.current?.focus(); }
    else if (event.key === "Backspace" || event.key === "Delete") {
      event.preventDefault();
      remove(at);
      // The focus goes to the chip before, or back to the box when none is left before it.
      requestAnimationFrame(() => (at > 0 ? cross(at - 1) : input.current)?.focus());
    } else if (event.key === "Escape") { event.preventDefault(); input.current?.focus(); }
  };

  const shown = refused ?? problem;
  const number = new Intl.NumberFormat(locale);
  return <>
    <div className={cn("dash-input dash-chips is-typed", busy && "is-busy", (invalid || refused) && "is-invalid")} onClick={event => { if (event.target === event.currentTarget || event.target === list.current) input.current?.focus(); }}>
      {/* The box to type in is the list's last line item, so it follows the last chip on its line (and takes a line of
          its own only while it is typed in and the line has no room). It is no item of the list for a screen reader. */}
      <ul ref={list} className="dash-chips-list" aria-label={value.length ? t("Chosen for {setting}", { setting: label }) : undefined}>
        {value.map((word, index) => <li key={word} className="dash-chip">
          <bdi className="dash-pick-name">{word}</bdi>
          <button type="button" tabIndex={-1} className="dash-chip-x dash-focus" aria-label={t("Remove {name}", { name: word })}
            onClick={() => { remove(index); input.current?.focus(); }} onKeyDown={event => chipKeys(event, index)}><X aria-hidden="true" /></button>
        </li>)}
        <li role="none" className="dash-chips-typing" data-typed={typed ? "" : undefined}>
          <input ref={input} id={id} type="text" className="dash-chips-input" autoComplete="off" spellCheck={false} enterKeyHint="enter" readOnly={busy} value={typed}
            placeholder={value.length ? undefined : t("Type, then press Enter or a comma")}
            aria-invalid={invalid || refused ? true : undefined} aria-describedby={[value.length ? chosenId : "", shown ? (refused ? noteId : problemId ?? "") : "", describedBy ?? ""].filter(Boolean).join(" ") || undefined}
            onChange={event => type(event.target.value)} onPaste={paste} onKeyDown={keys}
            onBlur={() => { if (typed.trim()) add(wordsIn(typed)); }} />
        </li>
      </ul>
      <span id={chosenId} className="sr-only">{value.join(", ")}</span>
    </div>
    <div className="dash-field-under">
      {shown ? <p id={refused ? noteId : problemId} className="dash-error" role={refused ? "alert" : undefined}>{shown}</p> : <span />}
      <span className={cn("dash-field-count", value.length >= max && "is-full")}>{`${number.format(value.length)}/${number.format(max)}`}</span>
    </div>
  </>;
}
