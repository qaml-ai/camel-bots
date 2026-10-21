import { Check, Plus } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef } from "react";
import { MAX_ASK } from "@/lib/kickoff";
import { toggleAddOn, type StartScreen } from "@/lib/start-screens";
import { cn } from "@/lib/utils";
import { FieldLabel, StepHead } from "./step-head";

/**
 * Step 1, "What should your bot do?": one big box with no resize handle, ideas, and on some start screens add-ons.
 * Enter continues. Every text and list here is the start screen's (`/new?for=`, lib/start-screens.ts).
 */
export function DescribeStep({
  screen,
  words,
  added,
  onChange,
  onNext,
}: {
  screen: StartScreen;
  words: string;
  /** The add-ons marked as added, by id. */
  added: readonly string[];
  onChange: (change: { words: string; added?: string[] }) => void;
  onNext: () => void;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  const ids = useId();
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    element.focus();
    element.setSelectionRange(element.value.length, element.value.length);
  }, []);
  // It grows with the text, from about 4 lines to half the window, then scrolls.
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const fit = () => {
      element.style.height = "auto";
      const max = window.innerHeight * 0.5;
      element.style.height = `${Math.min(element.scrollHeight, max)}px`;
      element.style.overflowY = element.scrollHeight > max ? "auto" : "hidden";
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [words]);
  const now = Date.now();
  const hasAddOns = screen.addOnGroups.length > 0;
  return (
    <>
      <StepHead title={screen.title}>{screen.subtitle}</StepHead>
      <div className="grid w-full rounded-xl border border-input bg-muted p-3 transition-colors focus-within:border-brand">
        <textarea
          ref={box}
          value={words}
          // Room for the "@name " camel-builder gets it with.
          maxLength={MAX_ASK}
          rows={4}
          placeholder={screen.placeholder}
          aria-label={screen.title}
          onChange={(event) => onChange({ words: event.target.value })}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            // Held down, Enter repeats: only its first press counts.
            if (event.repeat) return;
            if (words.trim()) onNext();
          }}
          className="min-h-[6em] w-full resize-none border-0 bg-transparent text-base leading-normal text-foreground outline-none placeholder:text-dc-faint"
        />
      </div>
      {screen.ideas.length ? (
        <>
          <p id={`${ids}-ideas`} className="-mb-1 text-[13px] text-muted-foreground">
            {screen.ideasLabel}
          </p>
          <div role="group" aria-labelledby={`${ids}-ideas`} className="flex flex-wrap gap-2">
            {screen.ideas.map((idea) => (
              <button
                key={idea.label}
                type="button"
                onClick={() => {
                  // An idea is a new start: the add-ons' sentences went with the words it replaces.
                  onChange({ words: idea.prompt, added: [] });
                  box.current?.focus();
                }}
                className="inline-flex items-center gap-1.5 rounded-full border border-input bg-muted px-3 py-1.5 text-[13px] text-foreground transition-colors hover:border-[#46474f] hover:text-dc-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                <span aria-hidden>{idea.emoji}</span> {idea.label}
                {idea.newUntil && now < idea.newUntil ? (
                  <>
                    <span aria-hidden className="rounded-full bg-brand px-1.5 text-[10px] leading-4 font-bold tracking-wide text-brand-foreground uppercase">
                      New
                    </span>
                    <span className="sr-only"> (new)</span>
                  </>
                ) : null}
              </button>
            ))}
          </div>
        </>
      ) : null}
      {hasAddOns ? (
        <>
          <p id={`${ids}-add-ons`} className={cn("-mb-1 text-[13px] text-muted-foreground", screen.ideas.length && "mt-2")}>
            {screen.addOnsLabel}
          </p>
          {/* Add-ons add a sentence to the end of the box (ideas replace it): dashed with a + until added, then a check.
              Their focus ring, like the ideas', is the keyboard's only (no outline-none: in Tailwind 4 it would hide it). */}
          <div role="group" aria-labelledby={`${ids}-add-ons`} className="grid gap-3">
            {screen.addOnGroups.map((group, at) => (
              <div key={group.label ?? at} role={group.label ? "group" : undefined} aria-labelledby={group.label ? `${ids}-group-${at}` : undefined} className="grid gap-1.5">
                {group.label ? <FieldLabel id={`${ids}-group-${at}`}>{group.label}</FieldLabel> : null}
                <div className="flex flex-wrap gap-2">
                  {group.addOns.map((addOn) => {
                    const on = added.includes(addOn.id);
                    return (
                      <button
                        key={addOn.id}
                        type="button"
                        aria-pressed={on}
                        onClick={() => onChange(toggleAddOn({ words, added }, addOn))}
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[13px] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                          on ? "border-brand bg-brand-soft text-dc-strong" : "border-dashed border-[#46474f] text-foreground hover:border-[#6d6f78] hover:text-dc-strong",
                        )}
                      >
                        {on ? <Check aria-hidden className="size-3.5 text-dc-strong" strokeWidth={3} /> : <Plus aria-hidden className="size-3.5 text-muted-foreground" />}
                        {addOn.emoji ? <span aria-hidden>{addOn.emoji}</span> : null}
                        {addOn.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </>
      ) : null}
    </>
  );
}
