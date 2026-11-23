import { useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useCallback, useEffect, useId, useRef } from "react";
import { api, type Bot, type Me } from "@/api";
import { keys, useMe } from "@/api/queries";
import type { CommunityCardAction } from "@/api/types";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import { communityCardOn } from "@/lib/community-card";
import { CAMELAI_INVITE } from "@/lib/help";
import { CamelMark } from "./camel-mark";

import {T, useI18n} from "@/i18n";

/**
 * The camelAI community card (lib/community-card.ts), on the page of someone's first bot to go live: an invite to the
 * camelAI Discord, as InviteCard looks, in the page with the other notices (never over the bot's controls). Join opens
 * the invite in a new tab; Join or × closes it for good. The holdout sees nothing, but the page still says they were
 * eligible.
 */
/**
 * Closed in this tab: gone at once, even should /api/me be asked again (the invite's tab coming back refocuses this one)
 * before the server has heard.
 */
let closedHere = false;

export function CommunityCard({ bot }: { bot: Bot }) {
  const { t } = useI18n();
  const id = useId();
  const client = useQueryClient();
  const me = useMe().data;
  const bucket = closedHere ? null : communityCardOn(me, bot);
  // Each told once a page: the server keeps each once anyway.
  const told = useRef(new Set<CommunityCardAction>());
  const tell = useCallback(
    (action: CommunityCardAction) => {
      if (told.current.has(action)) return;
      told.current.add(action);
      void api.communityCard(action).then(
        () => {
          if (action === "join_clicked" || action === "dismissed") void client.invalidateQueries({ queryKey: keys.me });
        },
        () => {},
      );
    },
    [client],
  );
  useEffect(() => {
    if (!bucket) return;
    tell("eligible");
    if (bucket === "shown") tell("shown");
  }, [bucket, tell]);
  if (bucket !== "shown") return null;
  const close = (action: CommunityCardAction) => {
    closedHere = true;
    tell(action);
    // Gone here at once, as the server will say from now on.
    client.setQueryData<Me | null>(keys.me, (me) => (me ? { ...me, communityCard: null } : me));
  };

  return (
    <section aria-labelledby={id} className="relative flex flex-wrap items-center gap-x-3.5 gap-y-3 rounded-md border bg-card py-3.5 pr-11 pl-4 max-sm:pr-4">
      <span aria-hidden className="grid size-[46px] flex-none place-items-center overflow-hidden max-sm:self-start rounded-[15px] bg-brand text-white max-sm:size-10 max-sm:rounded-[13px]">
        <CamelMark className="size-[46px] max-sm:size-10" />
      </span>
      <div className="grid min-w-[150px] flex-1 gap-0.5 max-sm:pr-6">
        <h3 id={id} className="text-[15px] font-semibold text-dc-strong">
           <T source={"Your bot is live 🎉"} /></h3>
        <p className="text-[13px] text-muted-foreground">
           <T source={"Show it off in"} /> <span className="rounded-[3px] bg-brand/18 px-0.5 font-medium text-dc-blurple-text"><T source={"#showcase"} /></span><T source={", get help, and swap ideas with other builders on the camelAI Discord."} /></p>
      </div>
      <Button asChild variant="green" size="sm" className="px-3.5 max-sm:w-full">
        <a href={CAMELAI_INVITE} target="_blank" rel="noreferrer" onClick={() => close("join_clicked")}>
           <T source={"Join the camelAI Discord"} /></a>
      </Button>
      <Tip text={t("Dismiss")}>
        <Button variant="ghost" size="icon-xs" aria-label={t("Dismiss")} className="absolute top-2 right-2 text-muted-foreground hover:text-dc-strong" onClick={() => close("dismissed")}>
          <X />
        </Button>
      </Tip>
    </section>
  );
}
