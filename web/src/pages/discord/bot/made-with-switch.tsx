import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import { ApiError, api, type Bot } from "@/api";
import { errorText, storeBot } from "@/api/queries";
import { Switch } from "@/components/ui/switch";
import { madeWithNote, withoutStoreAddress } from "@/lib/made-with";

/**
 * "Show “Made with camelAI”" near a bot's About me, while paid credits are on (the bot's `madeWith`;
 * docs/paid-credits.md): off is free on up to 3 bots with camelBot Plus, else 100 credits every 30 days, the first at
 * once; on again frees its place in the plan. One plain line under it says which. Too few credits: the server's
 * words, with the store a click away.
 */
export function MadeWithSwitch({ bot }: { bot: Bot }) {
  const client = useQueryClient();
  const switchId = useId();
  const noteId = useId();
  const change = useMutation({
    mutationFn: (shown: boolean) => api.setMadeWith(bot.id, shown),
    onSuccess: (fresh) => storeBot(client, fresh),
  });
  const madeWith = bot.madeWith;
  if (!madeWith) return null;
  const short = change.error instanceof ApiError && change.error.code === "credits_short";
  return (
    <div className="grid gap-1">
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={switchId} className="text-[13px] text-dc-strong">
          Show “Made with camelAI”
        </label>
        <Switch
          id={switchId}
          checked={madeWith.shown}
          disabled={change.isPending}
          aria-describedby={noteId}
          className="data-[state=checked]:bg-brand"
          onCheckedChange={(shown) => change.mutate(shown)}
        />
      </div>
      <p id={noteId} className="text-xs text-muted-foreground">
        {madeWithNote(madeWith)}
      </p>
      {change.isError ? (
        <p role="alert" className="text-[13px] text-dc-red-text">
          {short ? withoutStoreAddress(change.error.message) : errorText(change.error)}
          {short ? (
            <>
              {" "}
              <a href={madeWith.storeUrl} target="_blank" rel="noreferrer" className="text-dc-link hover:underline">
                Open the store
              </a>
            </>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
