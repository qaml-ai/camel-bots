import { useEffect, useMemo, useRef, useState } from "react";
import { CircleAlert } from "lucide-react";
import { resolveProps, type PageNode } from "@shared/pages";
import { cn } from "@/lib/utils";
import { DiscordMessage, messageShape } from "./discord-message";
import { pageDate } from "./format";
import { dataIndexOf, errorHeadline, useFetchRow, usePageHost, type DataState } from "./host";
import { MentionsScope } from "./mentions";

/**
 * A Form's live preview (kit 4, spec 4: `<Message of={bot.data("welcomePreview")} live />` inside a Form): the bot's
 * message as it would post it with what is in the form now, not what was saved. Its fetch is its own. From the first
 * draw it asks with exactly what Save would send (the Form's args, config, data and a Window's row resolved, each
 * field as the method gets it, a field Save leaves out left out) over the preview's own args; after a change it asks
 * again once the changes have stopped for half a second. The last answer
 * stays on screen while the next one loads, so the message never flashes back to its loading shape; a preview that
 * fails says so inside its frame, and the fields go on working.
 *
 * Its place (index.css, `.dash-form.has-preview`): beside the fields, on the right and staying in view while the page
 * scrolls, when the form is at least 720px wide; under the fields, over the form's button, when it is narrower.
 */

/** How long after the last change the preview asks again. */
export const PREVIEW_WAIT_MS = 500;

/** The Message node a Form previews live: its first Message with `live`, else none. */
export const liveMessageOf = (form: PageNode): PageNode | undefined =>
  (form.c ?? []).find((child): child is PageNode => typeof child === "object" && child !== null && "t" in child && (child.t as string) === "Message" && child.p?.live !== undefined);

/**
 * `args` once they have stopped changing for `wait` ms: the same object while they are the same (compared as JSON).
 * When `flush` changes (the form was saved), they settle at once: no wait, so no old answer outlives the save.
 */
export function useSettled<T>(args: T, wait = PREVIEW_WAIT_MS, flush = 0): T {
  const text = JSON.stringify(args);
  const [settled, setSettled] = useState<{ text: string; args: T; flush: number }>({ text, args, flush });
  if (flush !== settled.flush) setSettled({ text, args, flush });
  useEffect(() => {
    if (text === settled.text) return;
    const timer = setTimeout(() => setSettled(old => ({ text, args, flush: old.flush })), wait);
    return () => clearTimeout(timer);
    // `args` is read by its text: a new object with the same values is no change.
  }, [text]); // eslint-disable-line react-hooks/exhaustive-deps
  return settled.args;
}

export function LivePreview({ node, args, changed = false, flush = 0 }: {
  node: PageNode;
  /** What the form would send now, every field it holds named (actions.tsx, `previewArgs`), written over the preview's own args. */
  args: Record<string, unknown>;
  /**
   * The form has unsaved changes: it edits what is saved and shows something else (actions.tsx, `editsSaved` and
   * `formChanged`). A form that tries something ("Which one answers?") never has: it saves nothing.
   */
  changed?: boolean;
  /** A count the form adds one to at each save that worked: the preview asks again at once with what the form shows. */
  flush?: number;
}) {
  const host = usePageHost();
  const { t } = host;
  const index = dataIndexOf(node.p?.of);
  const settled = useSettled(args, PREVIEW_WAIT_MS, flush);
  const indexes = useMemo(() => (index === undefined ? [] : [index]), [index]);
  const over = useMemo(() => (index !== undefined ? new Map([[index, settled]]) : undefined), [index, settled]);
  const row = useFetchRow();
  const { states, retry } = host.useData(indexes, { ...row, ...(over ? { args: over } : {}), keep: true });
  const state: DataState | undefined = index === undefined ? undefined : states.get(index);
  const data: unknown[] = [];
  if (index !== undefined && state?.status === "ready") data[index] = state.value;
  const props = state?.status === "ready" ? resolveProps(node, { data, config: host.config }) : null;
  const shape = props ? messageShape(props.of) : null;
  const sent = props && node.p?.time !== undefined ? pageDate(props.time)?.getTime() ?? null : null;
  // What the answer on screen was asked with: until the answer for what the form holds now lands, it is "Updating…".
  // Nothing before the first answer, so the first load says nothing.
  const answered = useRef<string | null>(null);
  if (state?.status === "error" || (state?.status === "ready" && !state.stale)) answered.current = JSON.stringify(settled);
  const updating = answered.current !== null && JSON.stringify(args) !== answered.current;
  // No words while the form is as it opened or was saved; from the first change, "Updating…" until the new answer is
  // in, then "Not saved yet" while the change is unsaved (never on a form that saves nothing).
  const note = updating ? t("Updating…") : changed ? t("Not saved yet") : null;
  return <aside className="dash-form-preview" aria-label={t("Preview")} aria-busy={state?.status === "loading" || updating || undefined}>
    <div className="dash-form-preview-head">
      <span className="dash-form-preview-title">{t("Preview")}</span>
      {note ? <span className={cn("dash-form-preview-note", updating && "is-busy")} role="status">{note}</span> : null}
    </div>
    <div className="dash-form-preview-box">
      {!state || state.status === "loading"
        ? <div className="dash-dcm is-loading"><span className="sr-only">{t("Loading…")}</span><span className="dash-skel dash-dcm-pic" /><span className="dash-skel-lines"><span className="dash-skel my-[4px]" style={{ width: 120, height: 14 }} /><span className="dash-skel my-[4px]" style={{ width: 240, height: 14 }} /><span className="dash-skel my-[4px]" style={{ width: 180, height: 14 }} /></span></div>
        : state.status === "error"
          ? <div role="alert" className="dash-form-preview-error">
            <CircleAlert aria-hidden="true" />
            <div className="dash-form-preview-error-text">
              {/* The bot's own no, a lost access, a newer page or "too many" say so; anything else is ours, without a second
                  "Try again": the button under the words says it. */}
              <p>{errorHeadline(state.error, t, "preview")}</p>
              {state.error.status !== 403 ? <button type="button" className="dash-pick-retry dash-focus" onClick={retry}>{t("Try again")}</button> : null}
            </div>
          </div>
          : shape ? <MentionsScope states={states} indexes={indexes}><DiscordMessage shape={shape} at={sent} /></MentionsScope>
            : <p className="dash-form-preview-none">{t("Nothing to show yet.")}</p>}
    </div>
  </aside>;
}
