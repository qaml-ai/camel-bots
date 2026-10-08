import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ArrowUp, Loader2 } from "lucide-react";
import { useId, useRef, useState } from "react";
import { toast } from "sonner";
import { api, ApiError } from "@/api";
import { errorText, keys } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { CHIPS } from "@/lib/examples";
import { shortDescription, suggestIdentity } from "@/lib/naming";
import { cn } from "@/lib/utils";

/** The builder starts on what the person asked for (all of it, not just the short description), once. */
export const KICKOFF_KEY = (botId: string) => `camel-bots:kickoff:${botId}`;

export function DescribeBox({ autoFocus = true, className }: { autoFocus?: boolean; className?: string }) {
  const [text, setText] = useState("");
  const area = useRef<HTMLTextAreaElement>(null);
  const hint = useId();
  const client = useQueryClient();
  const navigate = useNavigate();
  const create = useMutation({
    mutationFn: async (ask: string) => {
      const { name, emoji, alternatives } = suggestIdentity(ask);
      const description = shortDescription(ask);
      // Names are unique per person: on a clash, the next idea.
      for (const candidate of [name, ...alternatives]) {
        try {
          const bot = await api.createBot({ name: candidate, description });
          return { bot: await api.updateBot(bot.id, { avatarEmoji: emoji }), ask };
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 409)) throw error;
        }
      }
      throw new Error("Couldn't find a free name. Try describing it a little differently.");
    },
    onSuccess: ({ bot, ask }) => {
      try {
        window.sessionStorage.setItem(KICKOFF_KEY(bot.id), ask);
      } catch {
        // Without storage the builder just waits for the first message.
      }
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
      void navigate({ to: "/bots/$botId", params: { botId: bot.id } });
    },
    onError: (error) => toast.error(errorText(error)),
  });
  const description = text.trim();
  const submit = () => {
    if (description.length >= 3 && !create.isPending) create.mutate(description);
  };

  return (
    <form
      className={cn("w-full", className)}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div className="rounded-2xl border bg-card shadow-sm transition-shadow focus-within:border-ring focus-within:ring-4 focus-within:ring-ring/15">
        <label htmlFor="describe" className="sr-only">What should your bot do?</label>
        <textarea
          id="describe"
          ref={area}
          autoFocus={autoFocus}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              submit();
            }
          }}
          placeholder="What should your bot do?"
          aria-describedby={hint}
          rows={4}
          className="block w-full resize-none bg-transparent px-5 pt-5 pb-2 text-lg leading-relaxed outline-none placeholder:text-muted-foreground/70 sm:text-xl"
        />
        <div className="flex items-center justify-between gap-3 px-4 pb-4">
          <span id={hint} className="hidden text-xs text-muted-foreground sm:block">
            Plain words are perfect. You can change anything later.
          </span>
          <Button type="submit" disabled={description.length < 3 || create.isPending} className="ml-auto h-10 gap-2 rounded-xl bg-brand px-4 text-brand-foreground hover:bg-brand/90">
            {create.isPending ? <Loader2 className="animate-spin" /> : <ArrowUp />}
            {create.isPending ? "Creating…" : "Create bot"}
          </Button>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap justify-center gap-2" role="group" aria-label="Ideas">
        {CHIPS.map((chip) => (
          <button
            key={chip.label}
            type="button"
            onClick={() => {
              setText(chip.prompt);
              area.current?.focus();
            }}
            className="rounded-full border bg-card px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:border-foreground/20 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            {chip.label}
          </button>
        ))}
      </div>
    </form>
  );
}
