import { useEffect, useLayoutEffect, useRef } from "react";
import { MAX_ASK } from "@/lib/kickoff";
import { StepHead } from "./step-head";

/**
 * Voice chat bot's "New" badge shows until this moment, then goes by itself: about four weeks after voice bots
 * launched.
 */
const VOICE_NEW_UNTIL = Date.parse("2026-11-17T00:00:00Z");

/**
 * Ideas, one click from a filled-in box: a voice chat bot first (it joins a voice channel and answers out loud; marked
 * New for a while), then the four simple ones the previews know, then what the first people from camelai.com/discord
 * built most (an AI to chat with, support tickets, moderation, verification and roles).
 */
const IDEAS: Array<{ emoji: string; label: string; prompt: string; newUntil?: number }> = [
  { emoji: "🎙️", label: "Voice chat bot", prompt: "A voice chat bot that joins our voice channel when we use /join, and answers out loud when someone says its name", newUntil: VOICE_NEW_UNTIL },
  { emoji: "🎲", label: "Dice roller", prompt: "Roll dice for our D&D group, with a button to roll again" },
  { emoji: "🧠", label: "Trivia night", prompt: "Post a trivia question when asked, with answer buttons, and keep score" },
  { emoji: "👋", label: "Welcome people", prompt: "Welcome new members with a friendly message and show them the rules" },
  { emoji: "💡", label: "Fun facts", prompt: "Share a fun fact when asked, and one every morning" },
  { emoji: "💬", label: "AI chat buddy", prompt: "A friendly AI character people can chat with when they mention it, that remembers the conversation" },
  { emoji: "🎫", label: "Support tickets", prompt: "Let members open a support ticket with a button, so staff can claim, answer and close it" },
  { emoji: "🛡️", label: "Moderation", prompt: "Give moderators /warn, /kick and /ban commands, and keep a list of each member's warnings" },
  { emoji: "✅", label: "Verify and roles", prompt: "Post a verify button that gives new members a role, and let people pick their own roles" },
];

/** Step 1, "What should your bot do?": one big box with no resize handle, and ideas. Enter continues. */
export function DescribeStep({ words, onWords, onNext }: { words: string; onWords: (words: string) => void; onNext: () => void }) {
  const box = useRef<HTMLTextAreaElement>(null);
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
  return (
    <>
      <StepHead title="What should your bot do?">Describe it in your own words. You can change anything later.</StepHead>
      <div className="grid w-full rounded-xl border border-input bg-muted p-3 transition-colors focus-within:border-brand">
        <textarea
          ref={box}
          value={words}
          // Room for the "@name " camel-builder gets it with.
          maxLength={MAX_ASK}
          rows={4}
          placeholder="Roll dice for our D&D group, with a button to roll again"
          aria-label="What should your bot do?"
          onChange={(event) => onWords(event.target.value)}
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
      <p id="ideas-label" className="-mb-1 text-[13px] text-muted-foreground">
        Or start from an idea:
      </p>
      <div role="group" aria-labelledby="ideas-label" className="flex flex-wrap gap-2">
        {IDEAS.map((idea) => (
          <button
            key={idea.label}
            type="button"
            onClick={() => {
              onWords(idea.prompt);
              box.current?.focus();
            }}
            className="inline-flex items-center gap-1.5 rounded-full border border-input bg-muted px-3 py-1.5 text-[13px] text-foreground transition-colors outline-none hover:border-[#46474f] hover:text-dc-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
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
  );
}
