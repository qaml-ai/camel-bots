import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import { ApiError, api, type Bot } from "@/api";
import { errorText, keys, storeBot, useMe } from "@/api/queries";
import { collaborates } from "@/api/types";
import { openPaywall } from "@/lib/paywall";
import { Switch } from "@/components/discord/controls";
import { madeWithNote, withoutStoreAddress } from "@/lib/made-with";

import { T, useI18n } from "@/i18n";

/**
 * "Show “Made with camelAI”" near a bot's About me, while paid credits are on (the bot's `madeWith`;
 * docs/paid-credits.md): off is free on up to 5 bots with camelBot Plus, else 100 credits every 30 days, the first at
 * once; on again frees its place in the plan. One plain line under it says which, from the server's `price`. Off
 * sends that price back: if it changed since the page loaded (the plan started or ended, another tab took the last
 * place), nothing is charged, the bot is read again and the server's words say the price now. Too few credits: the
 * server's words, with the store a click away. A founder's own bots (/api/me's `unlimited`) never show the line: the
 * switch stays off and can't be changed.
 */
export function MadeWithSwitch({ bot }: { bot: Bot }) {
  const { t, locale } = useI18n();
  const unlimited = useMe().data?.unlimited === true && !collaborates(bot);
  const client = useQueryClient();
  const switchId = useId();
  const noteId = useId();
  const change = useMutation({
    mutationFn: (shown: boolean) => api.setMadeWith(bot.id, shown, shown ? undefined : bot.madeWith?.price),
    onSuccess: (fresh) => storeBot(client, fresh),
    onError: (error) => {
      if (error instanceof ApiError && error.code === "credits_short") openPaywall("made_with");
      if (error instanceof ApiError && error.code === "price_changed") void client.invalidateQueries({ queryKey: keys.bot(bot.id) });
    },
  });
  const madeWith = bot.madeWith;
  if (!madeWith) return null;
  const short = change.error instanceof ApiError && change.error.code === "credits_short";
  return (
    <div className="grid gap-1">
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={switchId} className="text-[13px] text-dc-strong">
           <T source={"Show “Made with camelAI”"} /></label>
        <Switch
          id={switchId}
          checked={unlimited ? false : madeWith.shown}
          disabled={unlimited || change.isPending}
          aria-describedby={noteId}
          onCheckedChange={(shown) => change.mutate(shown)}
        />
      </div>
      <p id={noteId} className="text-xs text-muted-foreground">
        {unlimited ? t("Off on all your bots. Your account has no limits.") : madeWithNote(madeWith, undefined, locale)}
      </p>
      {change.isError ? (
        <p role="alert" className="text-[13px] text-dc-red-text">
          {short ? withoutStoreAddress(change.error.message) : errorText(change.error)}
          {short ? (
            <>
              {" "}
              <button type="button" onClick={() => openPaywall("made_with")} className="text-dc-link hover:underline">
                 <T source={"Get credits"} /></button>
            </>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
