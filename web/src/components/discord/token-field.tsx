import { useI18n as useMessageTranslation } from "@/i18n";
import { ChevronRight, ExternalLink, Lock } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { ApiError } from "@/api";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { errorText } from "@/lib/errors";
import { looksLikeToken } from "@/lib/token";
import { cn } from "@/lib/utils";

import {T, useI18n} from "@/i18n";

const PORTAL = "https://discord.com/developers/applications";

type Problem = { kind: "rejected" } | { kind: "not_token" } | { kind: "other"; text: string };

/** Discord's loading dots. */
function Dots() {
  return (
    <span aria-hidden className="inline-flex gap-[3px]">
      {[0, 0.2, 0.4].map((delay) => (
        <i key={delay} className="size-1.5 rounded-full bg-current [animation:dc-dots_1.4s_ease-in-out_infinite_both]" style={{ animationDelay: `${delay}s` }} />
      ))}
    </span>
  );
}

/**
 * The private field for a Discord bot token (docs/discord-ui.md), shaped like Discord's Add Friend box: one dark field
 * with its button inside, and a lock line under it. Pasting is the whole action: a token is checked as it's pasted, on
 * Enter, with the button, or shortly after typing stops when it looks like one. Text that isn't a token is caught here
 * and never sent.
 *
 * The token stays in the input and in `onToken`'s call only: never in React state (no mutation variables, which a query
 * cache keeps), logs or the address. The field is cleared after every check, ready for the next paste.
 *
 * `onToken` checks and uses the token, and throws when it can't: Discord saying no (an ApiError `invalid_token`) reads
 * as such, anything else shows its own words.
 */
export function TokenField({
  onToken,
  submitLabel,
  onCancel,
  appId,
  autoFocus,
  bare,
  className,
}: {
  onToken: (token: string) => Promise<void>;
  /** The button inside the field ("Save", "Connect"); none without it. */
  submitLabel?: string;
  onCancel?: () => void;
  /** The app it's for, when known: help links go straight to its Bot page. */
  appId?: string;
  autoFocus?: boolean;
  /** Inside steps that already say where the token is: no help, and a line saying pasting is enough. */
  bare?: boolean;
  className?: string;
}) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const pause = useRef<number | undefined>(undefined);
  // In a ref as well as state: a paste checks from a timer, after the render that would have told it.
  const checking = useRef(false);
  const [busy, setBusy] = useState(false);
  const [hasText, setHasText] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const statusId = useId();
  useEffect(() => () => window.clearTimeout(pause.current), []);

  const clear = () => {
    if (input.current) input.current.value = "";
    setHasText(false);
  };
  const submit = async () => {
    const field = input.current;
    window.clearTimeout(pause.current);
    if (!field || checking.current || !field.value.trim()) return;
    if (!looksLikeToken(field.value)) {
      clear();
      setProblem({ kind: "not_token" });
      field.focus();
      return;
    }
    setProblem(null);
    checking.current = true;
    setBusy(true);
    try {
      await onToken(field.value.trim());
      clear();
    } catch (error) {
      clear();
      setProblem(error instanceof ApiError && error.code === "invalid_token" ? { kind: "rejected" } : { kind: "other", text: errorText(error) });
      field.focus();
    } finally {
      checking.current = false;
      setBusy(false);
    }
  };

  const button = !!submitLabel;
  // Too narrow for the button inside (a card on a phone): the field takes the whole width and the button goes under
  // it, like Discord's mobile Add Friend screen. Red stays red while it's focused.
  const narrow = button
    ? cn(
        "@max-[300px]:h-11 @max-[300px]:basis-full @max-[300px]:rounded-md @max-[300px]:border @max-[300px]:bg-dc-field @max-[300px]:px-3",
        problem ? "@max-[300px]:border-dc-red-text @max-[300px]:focus:border-dc-red-text" : "@max-[300px]:focus:border-brand",
      )
    : "";
  const bot = (
    <a href={appId ? `${PORTAL}/${appId}/bot` : PORTAL} target="_blank" rel="noreferrer" className="text-dc-link hover:underline">
       <T source={"Bot page"} /> </a>
  );
  return (
    <div className={cn("@container grid min-w-0 gap-2 text-left", className)}>
      <div className={cn("flex min-w-0 items-center gap-2", button && "@max-[300px]:flex-wrap")}>
        <div
          className={cn(
            "flex h-11 min-w-0 flex-1 items-center gap-2 rounded-md border bg-dc-field pr-1.5 pl-3 transition-colors",
            problem ? "border-dc-red-text focus-within:border-dc-red-text" : "border-input focus-within:border-brand",
            button && "@max-[300px]:contents",
          )}
        >
          <input
            ref={input}
            // A password field everywhere: only its value stays out of the accessibility tree (a text field with
            // dots drawn over it would hand the token to screen readers and to every app reading that tree).
            type="password"
            aria-label={t("Bot token")}
            aria-invalid={!!problem}
            aria-describedby={statusId}
            aria-busy={busy}
            placeholder={problem?.kind === "rejected" || appId ? translateMessage("Paste a new token") : translateMessage("Paste your bot token")}
            // A one-time code, to the browser: not a password to offer to save or fill in (if one still offers, it's a
            // prompt to decline, not a leak).
            autoComplete="one-time-code"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            autoFocus={autoFocus}
            enterKeyHint="go"
            readOnly={busy}
            // Password managers and writing assistants: nothing to save, fill or read here.
            data-1p-ignore=""
            data-lpignore="true"
            data-bwignore=""
            data-form-type="other"
            data-gramm="false"
            data-gramm_editor="false"
            data-enable-grammarly="false"
            data-lt-active="false"
            onInput={(event) => {
              const text = event.currentTarget.value.trim();
              setHasText(!!text);
              setProblem(null);
              window.clearTimeout(pause.current);
              if (looksLikeToken(text)) pause.current = window.setTimeout(() => void submit(), 300);
            }}
            onPaste={() => {
              window.setTimeout(() => void submit(), 0);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              void submit();
            }}
            className={cn(
              "h-full min-w-0 flex-1 border-0 border-input bg-transparent text-base tracking-[0.04em] text-dc-strong outline-none placeholder:tracking-normal placeholder:text-muted-foreground read-only:text-muted-foreground",
              narrow,
            )}
          />
          {button ? (
            <Button
              variant="blurple"
              size="sm"
              disabled={!busy && !hasText}
              aria-disabled={busy || undefined}
              onClick={() => void submit()}
              className="min-w-20 rounded-[6px] disabled:bg-white/[0.07] @max-[300px]:rounded-md"
            >
              {busy ? (
                <>
                  <Dots />
                  <span className="sr-only"><T source={"Checking"} /></span>
                </>
              ) : (
                submitLabel
              )}
            </Button>
          ) : busy ? (
            <span className="grid size-8 flex-none place-items-center text-muted-foreground">
              <Dots />
            </span>
          ) : null}
        </div>
        {onCancel ? (
          <Button variant="text-link" size="sm" disabled={busy} onClick={onCancel} className="px-2">
             <T source={"Cancel"} /> </Button>
        ) : null}
      </div>
      <p id={statusId} aria-live="polite" className={cn("text-sm text-muted-foreground empty:hidden", problem && "text-dc-red-text")}>
        {busy ? (
          translateMessage("Checking with Discord…")
        ) : problem?.kind === "rejected" ? (
          <><T source={"Discord didn't accept that token. Reset it on your app's"} /> {bot}  <T source={"and paste the new one."} /></>
        ) : problem?.kind === "not_token" ? (
          <><T source={"That's not a bot token. Find it on your app's"} /> {bot}<T source={": click Reset Token, then Copy."} /></>
        ) : problem?.kind === "other" ? (
          problem.text
        ) : bare ? (
          translateMessage("It's checked with Discord as soon as you paste it.")
        ) : null}
      </p>
      {bare ? null : (
        <Collapsible>
          <CollapsibleTrigger className="group inline-flex items-center gap-1 rounded-sm text-[13px] text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring">
             <T source={"How do I find my token?"} /> <ChevronRight className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />
          </CollapsibleTrigger>
          <CollapsibleContent className="mt-1.5 grid gap-1.5 text-sm">
            <ol className="grid list-decimal gap-1 pl-5">
              <li>
                 <T source={"Open the"} />{" "}
                <a href={PORTAL} target="_blank" rel="noreferrer" className="text-dc-link hover:underline">
                   <T source={"Discord Developer Portal"} /> <ExternalLink className="ml-0.5 inline size-3 align-[-1px]" />
                </a>{" "}
                 <T source={"and pick your app."} /> </li>
              <li>
                 <T source={"Click"} /> <strong><T source={"Bot"} /></strong>  <T source={"in the side menu, then"} /> <strong><T source={"Reset Token"} /></strong>.
              </li>
              <li>
                 <T source={"Click"} /> <strong><T source={"Copy"} /></strong><T source={", then paste it above."} /> </li>
            </ol>
            <p className="text-[13px] text-muted-foreground">
               <T source={"Discord shows each token only once, so Reset Token makes a new one and the old one stops working. It may ask for your password first."} /> </p>
          </CollapsibleContent>
        </Collapsible>
      )}
      <p className="flex items-start gap-1.5 text-xs leading-4 text-muted-foreground">
        <Lock aria-hidden className="mt-0.5 size-3 shrink-0" />
        <span>
           <T source={"Goes straight to Camel, not into the chat."} /> <span className="whitespace-nowrap"><T source={"camel-builder"} /></span>  <T source={"never sees it."} /> </span>
      </p>
    </div>
  );
}
