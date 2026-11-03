import { translate as translateText } from "@/i18n";
import { Check, Plus } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { DictationButton } from "@/components/dictation-button";
import { withSpoken } from "@/lib/dictation";
import { MAX_ASK } from "@/lib/kickoff";
import { addedIds, toggleAddOn, type StartScreen } from "@/lib/start-screens";
import { cn } from "@/lib/utils";
import { FieldLabel, StepHead } from "./step-head";

import { T } from "@/i18n";

/**
 * A chip, ideas' and add-ons' alike, sized like Discord's small buttons: 32 px tall (36 px on phones, where an invisible
 * strip above and below makes the tap area 44 px), 14 px medium text, a pointer, and a ring for the keyboard only,
 * 2 px outside. Hover lifts the fill, as Discord's buttons and rows do, rather than only nudging the border.
 */
const CHIP =
  "group/chip relative inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border px-3 text-sm font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:h-9 max-md:before:absolute max-md:before:inset-x-0 max-md:before:-inset-y-1 max-md:before:content-['']";

/**
 * Step 1, "What should your bot do?": one big box with no resize handle, ideas, and on some start screens add-ons.
 * Enter continues. Every text and list here is the start screen's (`/new?for=`, lib/start-screens.ts).
 */
export function DescribeStep({ screen, words, onWords, onIdea, onNext }: {
  screen: StartScreen; words: string; onWords: (words: string) => void;
  /** The chip they clicked, by its label: operations counts which ideas are used, and which nobody picks. */
  onIdea?: (label: string) => void; onNext: () => void;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  // How many sentences add-ons have added: each one flashes the box's border.
  const [flashes, setFlashes] = useState(0);
  const ids = useId();
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    element.focus();
    element.setSelectionRange(element.value.length, element.value.length);
  }, []);
  // It grows with the text, from about 4 lines to half the window, then scrolls.
  const fit = useCallback(() => {
    const element = box.current;
    if (!element) return;
    element.style.height = "auto";
    const max = window.innerHeight * 0.5;
    element.style.height = `${Math.min(element.scrollHeight, max)}px`;
    element.style.overflowY = element.scrollHeight > max ? "auto" : "hidden";
  }, []);
  useLayoutEffect(fit, [words, fit]);
  // Again when the window changes, and when its own width does: at first the page around it can still be 0 px wide
  // (with Reduce Motion on, a filled-in box was measured at 124 px and stayed half the window tall). Its own height
  // changes are skipped.
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    window.addEventListener("resize", fit);
    let width = element.clientWidth;
    const watch = new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      fit();
    });
    watch.observe(element);
    return () => {
      window.removeEventListener("resize", fit);
      watch.disconnect();
    };
  }, [fit]);
  // What was said goes at the cursor (after any selection, which it leaves), and the cursor after it.
  const spoken = (text: string) => {
    const element = box.current;
    if (!element) return;
    const next = withSpoken(element.value, element.selectionEnd, text, MAX_ASK);
    onWords(next.text);
    if (next.cut) toast.error(translateText("That was too long, so some of it was left out."));
    requestAnimationFrame(() => {
      element.focus();
      element.setSelectionRange(next.caret, next.caret);
      if (next.caret === next.text.length) element.scrollTop = element.scrollHeight;
    });
  };
  const now = Date.now();
  // An add-on is on while its sentence is a line of the box, so its check always says what a click will do.
  const added = addedIds(screen, words);
  const hasAddOns = screen.addOnGroups.length > 0;
  return (
    <>
      <StepHead title={screen.title}>{screen.subtitle}</StepHead>
      <div className="relative grid w-full rounded-xl border border-input bg-muted p-3 transition-colors focus-within:border-brand">
        {/* An add-on's sentence went in: the border goes lavender blue twice, holding it a moment each time, as the
            previews' differences do (dc-callout). Drawn over the border, so nothing moves; a new one restarts it. With
            Reduce Motion on it doesn't show. */}
        {flashes ? (
          <span key={flashes} data-flash={flashes} aria-hidden className="pointer-events-none absolute -inset-px rounded-[inherit] border border-transparent [animation:dc-callout-border_1s_ease-in-out_2]" />
        ) : null}
        <textarea
          ref={box}
          value={words}
          // Room for the "@name " camel-builder gets it with.
          maxLength={MAX_ASK}
          rows={4}
          placeholder={screen.placeholder}
          aria-label={screen.title}
          onChange={(event) => onWords(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            // Held down, Enter repeats: only its first press counts.
            if (event.repeat) return;
            if (words.trim()) onNext();
          }}
          className="min-h-[6em] w-full resize-none border-0 bg-transparent text-base leading-normal text-foreground outline-none pr-9 placeholder:text-dc-faint max-md:pr-10"
        />
        <DictationButton onText={spoken} className="absolute right-2 bottom-2" />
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
                  // An idea is a new start: the add-ons' sentences go with the words it replaces.
                  onWords(idea.prompt);
                  onIdea?.(idea.label);
                  box.current?.focus();
                }}
                className={cn(CHIP, "border-input bg-muted pl-2.5 text-foreground hover:border-[#3f4048] hover:bg-[#222226] hover:text-dc-strong active:bg-[#2a2a30]")}
              >
                <span aria-hidden className="text-base leading-none">
                  {idea.emoji}
                </span>{" "}
                {idea.label}
                {idea.newUntil && now < idea.newUntil ? (
                  <>
                    <span aria-hidden className="rounded-full bg-brand px-1.5 text-[10px] leading-4 font-bold tracking-wide text-brand-foreground uppercase">
                       <T source={"New"} /> </span>
                    <span className="sr-only">  <T source={"(new)"} /></span>
                  </>
                ) : null}
              </button>
            ))}
          </div>
        </>
      ) : null}
      {hasAddOns ? (
        <>
          {/* A new section: further from the ideas (24 px) than a group is from the next (16 px). Over a group's own
              label it keeps the full 12 px, so the two labels don't read as one. */}
          <p id={`${ids}-add-ons`} className={cn("text-[13px] text-muted-foreground", !screen.addOnGroups[0]?.label && "-mb-1", screen.ideas.length && "mt-3")}>
            {screen.addOnsLabel}
          </p>
          {/* Add-ons add a sentence to the end of the box (ideas replace it): dashed with a + until added, then a check.
              Their focus ring, like the ideas', is the keyboard's only (no outline-none: in Tailwind 4 it would hide it). */}
          <div role="group" aria-labelledby={`${ids}-add-ons`} className="grid gap-4">
            {screen.addOnGroups.map((group, at) => (
              <div key={group.label ?? at} role={group.label ? "group" : undefined} aria-labelledby={group.label ? `${ids}-group-${at}` : undefined} className="grid gap-2">
                {group.label ? <FieldLabel id={`${ids}-group-${at}`}>{group.label}</FieldLabel> : null}
                <div className="flex flex-wrap gap-2">
                  {group.addOns.map((addOn) => {
                    const on = added.includes(addOn.id);
                    return (
                      <button
                        key={addOn.id}
                        type="button"
                        aria-pressed={on}
                        onClick={() => {
                          const next = toggleAddOn(words, addOn);
                          onWords(next);
                          if (on || next === words) return;
                          // The sentence goes at the end: once the box scrolls, bring the end into view, and flash it.
                          requestAnimationFrame(() => box.current && (box.current.scrollTop = box.current.scrollHeight));
                          setFlashes((count) => count + 1);
                        }}
                        className={cn(
                          CHIP,
                          on
                            ? // Selected: Discord's blurple outline and tint; its keyboard ring is white so it isn't a second blurple line.
                              "border-brand bg-brand-soft text-dc-strong hover:bg-[rgb(88_101_242/40%)] focus-visible:outline-white"
                            : // The dashed "add" chip the look step's "Add a banner" already uses.
                              "border-dashed border-[#4e5058] text-foreground hover:border-[#80848e] hover:bg-white/[4%] hover:text-dc-strong active:bg-white/[7%]",
                        )}
                      >
                        {on ? (
                          <Check aria-hidden className="size-3.5 text-dc-strong" strokeWidth={3} />
                        ) : (
                          <Plus aria-hidden className="size-3.5 text-muted-foreground transition-colors group-hover/chip:text-dc-strong" />
                        )}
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
