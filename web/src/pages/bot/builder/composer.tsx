import { ArrowUp, Square } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { MAX_MESSAGE } from "@/lib/kickoff";

/** `initial`: a message handed over by the page that opened the builder, there to edit or send. */
export function Composer({ busy, disabled, initial, onSend, onStop }: { busy: boolean; disabled: boolean; initial?: string; onSend: (text: string) => void; onStop: () => void }) {
  const [text, setText] = useState(initial ?? "");
  const area = useRef<HTMLTextAreaElement>(null);
  const send = () => {
    const value = text.trim();
    if (!value || busy || disabled) return;
    onSend(value);
    setText("");
  };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
      className="border-t bg-background p-3"
    >
      <div className="rounded-2xl border bg-card transition-shadow focus-within:border-ring focus-within:ring-4 focus-within:ring-ring/15">
        <label htmlFor="builder-input" className="sr-only">Message the builder</label>
        <textarea
          id="builder-input"
          ref={area}
          rows={2}
          autoFocus={!!initial}
          onFocus={(event) => {
            // A handed-over message: the cursor goes after it.
            if (initial) event.currentTarget.setSelectionRange(event.currentTarget.value.length, event.currentTarget.value.length);
          }}
          value={text}
          maxLength={MAX_MESSAGE}
          disabled={disabled}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              send();
            }
          }}
          placeholder="Ask for a change… (“add a /help command”)"
          className="block max-h-48 min-h-14 w-full resize-none bg-transparent px-4 pt-3 text-[15px] outline-none [field-sizing:content] placeholder:text-muted-foreground/70"
        />
        <div className="flex items-center justify-between gap-2 px-3 pb-2.5">
          <span className="text-xs text-muted-foreground">Changes stay in your draft until you publish.</span>
          {busy ? (
            <Button type="button" size="icon-sm" variant="secondary" onClick={onStop} aria-label="Stop" className="rounded-full">
              <Square className="size-3.5 fill-current" />
            </Button>
          ) : (
            <Button type="submit" size="icon-sm" disabled={!text.trim() || disabled} aria-label="Send" className="rounded-full bg-brand text-brand-foreground hover:bg-brand/90">
              <ArrowUp />
            </Button>
          )}
        </div>
      </div>
    </form>
  );
}
