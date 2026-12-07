import { SendHorizontal } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AutocompleteClient, ChatMessage as AutocompleteChatMessage } from "@hyperwrite/autocomplete";
import { Autocomplete } from "@hyperwrite/autocomplete/react";
import { api, type Bot, type BuilderFile } from "@/api";
import { BotPicture } from "@/components/discord/bot-picture";
import { MAX_MESSAGE } from "@/lib/kickoff";
import { completeMention, findMentions, typingMention } from "@/lib/mentions";
import { statusLine } from "@/lib/status";
import { faceOf } from "@/lib/rail";
import { cn } from "@/lib/utils";
import { AttachButton, StagedFiles, useStaged } from "../../bot/preview/attachments";
import { AUTOCOMPLETE_SYSTEM_PROMPT, createBuilderAutocompleteClient } from "./autocomplete";
import type { ChatUi } from "./chat-store";

import { T, useI18n } from "@/i18n";

/** The box's text with its @mentions as pills, drawn under the (transparent) text the person types. */
function mirror(text: string, names: readonly string[]): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const mention of findMentions(text, names)) {
    out.push(text.slice(last, mention.start));
    out.push(
      <span key={mention.start} className="rounded-[3px] bg-dc-mention text-dc-mention-text">
        {text.slice(mention.start, mention.end)}
      </span>,
    );
    last = mention.end;
  }
  out.push(text.slice(last));
  return out;
}

/**
 * The message box to camel-builder (docs/discord-ui.md): @mentions of your bots show as pills, and typing "@" suggests
 * them, in the flow above the box (so they push the chat up rather than cover a card's buttons). Enter sends, Shift+Enter
 * starts a new line. Files (picked, pasted or dropped) upload at once into camel-builder's workspace and go with the
 * next message (`onSend`'s `files`): a screenshot to build from, a picture for a bot's look. `cue` gives it focus, with the caret where asked and, for a bot opened for building, a soft glow.
 */
const EMPTY_MESSAGES: readonly AutocompleteChatMessage[] = [];
const NOOP_SUGGESTIONS = () => Promise.resolve([] as const);

export function Composer({ bots, value, onChange, onSend, cue, userId, conversationId, botId, messages = EMPTY_MESSAGES, systemPrompt = AUTOCOMPLETE_SYSTEM_PROMPT, additionalContext, autocompleteEnabled = false, autocompleteClient }: {
  bots: readonly Bot[];
  value: string;
  onChange: (text: string) => void;
  onSend: (text: string, files: BuilderFile[]) => void;
  cue: ChatUi["cue"];
  /** Authenticated user ID: scopes the autocomplete client and contextKey. */
  userId?: string;
  /** Conversation identifier: changes contextKey across chat switches. */
  conversationId?: string;
  /** Currently focused bot ID: changes contextKey when switching bots. */
  botId?: string | null;
  /** Recent completed turns for HyperWrite Autocomplete (draft stays in `value`). */
  messages?: readonly AutocompleteChatMessage[];
  /** Product-level writing guidance for HyperWrite Autocomplete (`system_prompt`). */
  systemPrompt?: string;
  /** Labeled, PII-free bot/channel reference context (`additional_context`). */
  additionalContext?: string;
  /** Enable inline predictive text when the user is signed in and eligible. */
  autocompleteEnabled?: boolean;
  /** Optional injected client for deterministic tests. */
  autocompleteClient?: AutocompleteClient;
}) {
  const { t } = useI18n();
  const { number } = useI18n();
  const upload = useCallback((file: File) => api.uploadBuilderFile(file, { name: file.name }), []);
  const staged = useStaged(upload);
  // Waiting on an upload: not sent until it's in (or taken off).
  const uploading = staged.staged.some((entry) => !entry.file && !entry.failed);
  const field = useRef<HTMLTextAreaElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const list = useId();
  const [caret, setCaret] = useState(value.length);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const pendingCaret = useRef<number | null>(null);
  const names = useMemo(() => bots.map((bot) => bot.name), [bots]);
  const [serverDisabled, setServerDisabled] = useState(false);
  useEffect(() => {
    setServerDisabled(false);
  }, [userId, autocompleteClient]);
  const ownedClient = useMemo(
    () =>
      autocompleteClient || !userId
        ? null
        : createBuilderAutocompleteClient({ onDisabled: () => setServerDisabled(true) }),
    [autocompleteClient, userId],
  );
  const client = autocompleteClient ?? ownedClient;
  const eligible = !!client && autocompleteEnabled && !serverDisabled;
  // Reset session on cleanup/account change without permanently disposing the client under React StrictMode.
  useEffect(() => {
    if (!client) return;
    return () => client.resetSession();
  }, [client]);
  const warmAutocomplete = useCallback(() => {
    if (!client || !eligible) return;
    void client.warmSession().catch(() => {});
  }, [client, eligible]);

  // Asked to: focus, the caret where it goes, and a glow for about a second so you see where to type.
  useLayoutEffect(() => {
    const element = field.current;
    if (!cue.tick || !element) return;
    element.focus();
    const at = cue.caret ?? element.value.length;
    element.setSelectionRange(at, at);
    setCaret(at);
    // Only when asked again, not as the caret moves.
  }, [cue.tick]);
  useEffect(() => {
    const element = box.current;
    if (!cue.tick || !cue.glow || !element || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const on = "0 0 0 2px rgb(88 101 242 / 0.9), 0 0 24px rgb(88 101 242 / 0.45)";
    // After the next paint, once a prefilled request has grown the box.
    const frame = requestAnimationFrame(() => element.animate([{ boxShadow: on }, { offset: 0.3, boxShadow: on }, { boxShadow: "0 0 0 2px rgb(88 101 242 / 0), 0 0 24px rgb(88 101 242 / 0)" }], { duration: 1200, easing: "ease-out" }));
    return () => cancelAnimationFrame(frame);
  }, [cue.tick, cue.glow]);
  // After picking a suggestion: the caret goes after the mention.
  useLayoutEffect(() => {
    if (pendingCaret.current === null || !field.current) return;
    field.current.setSelectionRange(pendingCaret.current, pendingCaret.current);
    setCaret(pendingCaret.current);
    pendingCaret.current = null;
  });

  const typed = typingMention(value, caret, names);
  const open = !!typed && dismissed !== `${typed.start}:${typed.query}`;
  const matches = open ? typed.matches.map((name) => bots.find((bot) => bot.name === name)!).filter(Boolean) : [];
  const current = Math.min(active, Math.max(0, matches.length - 1));
  useEffect(() => setActive(0), [typed?.query]);
  const tooLong = value.length > MAX_MESSAGE;
  const autocompleteContextKey = `${userId ?? "anonymous"}:${conversationId ?? "builder"}:${botId ?? "none"}`;
  const activeAutocomplete = eligible && !open && !tooLong && value.length > 0;
  const handleAutocompleteChange = useCallback((next: string) => {
    onChange(next);
    setCaret(next.length);
    setDismissed(null);
  }, [onChange]);

  const pick = (bot: Bot) => {
    if (!typed) return;
    const next = completeMention(value, typed, bot.name);
    pendingCaret.current = next.caret;
    onChange(next.text);
    field.current?.focus();
  };
  const sendable = (!!value.trim() || staged.staged.length > 0) && !tooLong;
  // Sent while a file still uploads: it goes once the upload is in (one that failed is left out).
  const [queued, setQueued] = useState(false);
  const send = () => {
    if (!sendable) return;
    if (uploading) return setQueued(true);
    onSend(value, staged.files);
    staged.clear();
  };
  useEffect(() => {
    if (!queued || uploading) return;
    setQueued(false);
    if (value.trim() || staged.files.length) {
      onSend(value, staged.files);
      staged.clear();
    }
    // Only as the uploads finish.
  }, [queued, uploading]);

  return (
    <div className="relative">
      {open && matches.length ? (
        <div className="mb-2 rounded-lg border border-input bg-popover p-2 shadow-[0_8px_24px_rgb(0_0_0/0.5)]">
          <div id={`${list}-head`} className="px-2 pt-1 pb-2 text-xs font-semibold text-muted-foreground uppercase">
             <T source={"Bots matching"} /> <strong className="text-dc-strong normal-case">@{typed!.query}</strong>
          </div>
          <div id={list} role="listbox" aria-labelledby={`${list}-head`}>
            {matches.map((bot, index) => (
              <div
                key={bot.id}
                id={`${list}-${index}`}
                role="option"
                aria-selected={index === current}
                onMouseEnter={() => setActive(index)}
                onMouseDown={(event) => {
                  event.preventDefault();
                  pick(bot);
                }}
                className={cn("flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5", index === current && "bg-white/10")}
              >
                <BotPicture {...faceOf(bot)} className="size-6 text-[24px]" />
                <span className="font-medium text-dc-strong">{bot.name}</span>
                <span className="ml-auto text-xs text-muted-foreground">{statusLine(bot).text}</span>
              </div>
            ))}
          </div>
        </div>
      ) : null}
      <StagedFiles staged={staged.staged} onRemove={staged.remove} />
      <div
        ref={box}
        onDragOver={(event) => event.dataTransfer.types.includes("Files") && event.preventDefault()}
        onDrop={(event) => {
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          staged.add([...event.dataTransfer.files]);
        }}
        className={cn("flex items-end rounded-lg border border-input bg-dc-embed focus-within:border-[#42434a]", tooLong && "border-dc-red-text focus-within:border-dc-red-text")}>
        <div className="mb-2.5 ml-3 flex-none">
          <AttachButton onFiles={staged.add} label={t("Attach files for camel-builder")} />
        </div>
        <div className="relative grid max-h-[40vh] min-w-0 flex-1 overflow-y-auto">
          <div aria-hidden className="pointer-events-none col-start-1 row-start-1 min-h-11 px-4 py-[11px] text-base leading-[22px] break-words whitespace-pre-wrap text-dc-text [overflow-wrap:anywhere] max-md:px-2.5 max-md:text-[15px]">
            {mirror(value, names)}
            {"​"}
          </div>
          <Autocomplete
            value={value}
            onValueChange={handleAutocompleteChange}
            messages={messages}
            systemPrompt={systemPrompt}
            additionalContext={additionalContext}
            contextKey={autocompleteContextKey}
            getSuggestions={client ? client.getSuggestions : NOOP_SUGGESTIONS}
            getAvailability={client?.getAvailability}
            enabled={activeAutocomplete}
            ghostColor="var(--dc-text)"
          >
            <textarea
              ref={field}
              rows={1}
              value={value}
              role="combobox"
              aria-label={t("Message camel-builder")}
              placeholder={t("Message camel-builder")}
              aria-autocomplete="list"
              aria-haspopup="listbox"
              aria-expanded={open && matches.length > 0}
              aria-controls={open && matches.length ? list : undefined}
              aria-activedescendant={open && matches.length ? `${list}-${current}` : undefined}
              aria-invalid={tooLong || undefined}
              aria-describedby={tooLong ? `${list}-long` : undefined}
              onFocus={warmAutocomplete}
              onChange={(event) => {
                onChange(event.target.value);
                setCaret(event.target.selectionStart);
                setDismissed(null);
              }}
              onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
              onPaste={(event) => {
                // A pasted screenshot is a file to attach, not text.
                const files = [...event.clipboardData.files];
                if (!files.length) return;
                event.preventDefault();
                staged.add(files);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (open && matches.length) {
                  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault();
                    setActive((current + (event.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
                    return;
                  }
                  if (event.key === "Enter" || event.key === "Tab") {
                    event.preventDefault();
                    pick(matches[current]);
                    return;
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setDismissed(`${typed!.start}:${typed!.query}`);
                    return;
                  }
                }
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  send();
                }
              }}
              className="col-start-1 row-start-1 min-h-11 w-full resize-none overflow-hidden bg-transparent px-4 py-[11px] text-base leading-[22px] break-words whitespace-pre-wrap text-transparent caret-dc-strong outline-none [overflow-wrap:anywhere] placeholder:truncate placeholder:whitespace-nowrap placeholder:text-dc-faint selection:bg-brand/45 selection:text-transparent max-md:px-2.5 max-md:text-[15px]"
            />
          </Autocomplete>
        </div>
        <button
          type="button"
          aria-label={t("Send")}
          title={t("Send")}
          disabled={!sendable}
          onClick={send}
          className={cn(
            "mr-1.5 mb-1.5 grid size-8 flex-none place-items-center rounded-md transition-colors disabled:opacity-40",
            sendable
              ? "bg-brand text-white hover:bg-brand/90"
              : "text-muted-foreground",
          )}
        >
          <SendHorizontal className="size-4" />
        </button>
      </div>
      {tooLong ? (
        // Said once as it gets too long, not again with each key: only the count changes.
        <p id={`${list}-long`} className="mt-1 text-sm text-dc-red-text">
          <span role="alert"><T source={"That's too long to send."} /></span> {number(value.length)}  <T source={"of"} /> {number(MAX_MESSAGE)}  <T source={"characters."} /></p>
      ) : null}
    </div>
  );
}
