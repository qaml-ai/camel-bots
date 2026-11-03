import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { SendHorizontal, Slash } from "lucide-react";
import { type ReactNode, useId, useMemo, useState } from "react";
import type { CommandSpec } from "@/api";
import { applySuggestion, commandPath, enterPicks as picksOnEnter, parseSlash, suggest, type Suggestion, withoutBotName } from "@/lib/slash";
import { cn } from "@/lib/utils";

import {T, useI18n} from "@/i18n";

/**
 * The preview's message box: plain messages, or slash commands with Discord-style autocomplete. `command` writes a
 * command as people type it in Discord (`/mochi roll`); with it (the Discord-style UI) the box says just "Message
 * #channel" and leaves the hints to the channel's welcome.
 */
export function SlashInput({ commands, channel, botName, disabled, onText, onCommand, command, above, start, end, ready, attached = 0, onFiles }: {
  commands: CommandSpec[];
  channel: string;
  botName: string;
  disabled?: boolean;
  onText: (text: string) => void;
  onCommand: (name: string, options: Record<string, string | number | boolean>) => void;
  command?: (name: string) => string;
  /** Over the box (the files to send), at its start (attach) and its end (record a voice message). */
  above?: ReactNode;
  start?: ReactNode;
  end?: ReactNode;
  /** Files are ready to send: a message may then have no text. */
  ready?: boolean;
  /** How many: a command's attachment options take them, in order. */
  attached?: number;
  /** Files pasted into the box. */
  onFiles?: (files: File[]) => void;
}) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const [value, setValue] = useState("");
  const shown = command ?? ((name: string) => `/${name}`);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const list = useId();
  const hint = useId();
  const suggestions = useMemo(() => (dismissed ? [] : suggest(withoutBotName(value, botName), commands)), [value, commands, dismissed, botName]);
  const open = suggestions.length > 0;
  const current = Math.min(active, suggestions.length - 1);
  // Enter completes a command name or a required option; with only optional options left, it sends.
  const enterPicks = open && picksOnEnter(value, suggestions, current, botName);

  const change = (next: string) => {
    setValue(next);
    setActive(0);
    setDismissed(false);
    setProblem(null);
  };
  const pick = (suggestion: Suggestion) => change(applySuggestion(value, suggestion, botName));
  const submit = () => {
    const text = value.trim();
    if ((!text && !ready) || disabled) return;
    if (text.startsWith("/")) {
      const parsed = parseSlash(withoutBotName(text, botName), commands, attached);
      if (!parsed?.command) return setProblem(parsed?.name ? translateText("{value1} doesn't have /{value2}. Type / to see its commands.", { value1: String(botName), value2: String(parsed.name) }) : "Type a command name after /");
      if (parsed.problems.length) return setProblem(parsed.problems.join(" · "));
      // By its group and name (`giveaway create`): two groups may each have a command of that name.
      onCommand(commandPath(parsed.command), parsed.options);
    } else {
      onText(text);
    }
    change("");
  };

  return (
    <div className="relative px-4 pb-4">
      {open ? (
        <ul id={list} role="listbox" aria-label={suggestions[0].kind === "command" ? translateMessage("Commands") : translateMessage("Options")} className="absolute inset-x-4 bottom-full mb-2 max-h-64 overflow-y-auto rounded-lg border bg-popover p-1.5 shadow-xl">
          <li role="presentation" className="px-2 pt-1 pb-1.5 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
            {suggestions[0].kind === "command" ? translateMessage("{value1}'s commands", { value1: botName }) : translateMessage("{value1} options", { value1: shown(commandPath(suggestions[0].command)) })}
          </li>
          {suggestions.map((suggestion, index) => {
            const key = suggestion.kind === "command" ? commandPath(suggestion.command) : suggestion.option.name;
            return (
              <li
                key={key}
                id={`${list}-${index}`}
                role="option"
                aria-selected={index === current}
                onMouseDown={(event) => {
                  event.preventDefault();
                  pick(suggestion);
                }}
                onMouseEnter={() => setActive(index)}
                className={cn("flex cursor-pointer items-baseline gap-2 rounded-md px-2 py-1.5 text-sm", index === current && "bg-accent")}
              >
                <span className="font-medium">{suggestion.kind === "command" ? shown(key) : `${key}:`}</span>
                {suggestion.kind === "option" && suggestion.option.required ? <span className="text-xs text-brand"><T source={"required"} /></span> : null}
                <span className="truncate text-muted-foreground">{suggestion.kind === "command" ? suggestion.command.description : suggestion.option.description}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
      {above}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (enterPicks) pick(suggestions[current]);
          else submit();
        }}
        className="flex items-center gap-2 rounded-lg bg-dc-input px-3 focus-within:ring-2 focus-within:ring-ring"
      >
        {start}
        <button type="button" aria-label={t("Show commands")} onClick={() => change("/")} className="grid size-6 shrink-0 place-items-center rounded-full bg-dc-muted/25 text-dc-text hover:bg-dc-muted/40">
          <Slash className="size-3.5" />
        </button>
        <input
          role="combobox"
          aria-label={translateMessage("Message #{value1}", { value1: channel })}
          aria-expanded={open}
          aria-controls={open ? list : undefined}
          aria-activedescendant={open ? `${list}-${current}` : undefined}
          aria-autocomplete="list"
          aria-describedby={problem ? hint : undefined}
          aria-invalid={!!problem}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          value={value}
          onChange={(event) => change(event.target.value)}
          onPaste={(event) => {
            const files = [...event.clipboardData.files];
            if (!files.length || !onFiles) return;
            event.preventDefault();
            onFiles(files);
          }}
          onKeyDown={(event) => {
            if (!open) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const step = event.key === "ArrowDown" ? 1 : -1;
              setActive((current + step + suggestions.length) % suggestions.length);
            } else if (event.key === "Tab") {
              event.preventDefault();
              pick(suggestions[current]);
            } else if (event.key === "Escape") {
              event.preventDefault();
              setDismissed(true);
            }
          }}
          placeholder={command ? translateMessage("Message #{value1}", { value1: channel }) : translateMessage("Message #{value1} — type / for commands", { value1: channel })}
          className="h-11 min-w-0 flex-1 bg-transparent text-[15px] text-dc-text outline-none placeholder:text-dc-muted"
        />
        {end}
        <button type="submit" aria-label={t("Send")} disabled={(!value.trim() && !ready) || disabled} className="grid size-8 shrink-0 place-items-center rounded-md text-dc-muted hover:text-dc-text disabled:opacity-40">
          <SendHorizontal className="size-4" />
        </button>
      </form>
      <p id={hint} aria-live="polite" className={cn("mt-1.5 min-h-4 text-xs empty:hidden", !command && "empty:block", problem ? "text-destructive" : "text-dc-muted")}>
        {problem ?? (command ? "" : commands.length ? translateMessage("Try {value1}, or just say hi", { value1: commands.slice(0, 3).map((spec) => `/${spec.name}`).join(", ") }) : "")}
      </p>
    </div>
  );
}
