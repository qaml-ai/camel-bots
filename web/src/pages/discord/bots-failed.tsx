import { useI18n as useMessageTranslation } from "@/i18n";
import { TriangleAlert } from "lucide-react";
import type { UseQueryResult } from "@tanstack/react-query";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { Button } from "@/components/ui/button";
import { CAMELAI_INVITE } from "@/lib/help";

import { T } from "@/i18n";

/**
 * Home (the chat with camel-builder) when your bots didn't load (`GET /api/bots` failed, after its own retries): the
 * chat's header, and one steady screen with Try again, which asks once. It stays while that try is on (Try again keeps
 * the focus, saying "Trying again…"), and says "still" when it fails again, so a screen reader hears that too. Still
 * stuck: the camelAI Discord.
 */
export function BotsFailed({ bots }: { bots: Pick<UseQueryResult<unknown>, "isFetching" | "errorUpdateCount" | "refetch"> }) {
  const { t: translateMessage } = useMessageTranslation();
  const trying = bots.isFetching;
  return (
    <div className="flex h-dvh min-w-0 flex-col">
      <header className="flex h-[52px] flex-none items-center gap-2.5 border-b pr-3 pl-4">
        <CamelAvatar className="size-6" />
        <h1 className="text-base font-semibold whitespace-nowrap text-dc-strong"><T source={"camel-builder"} /></h1>
      </header>
      <main className="grid flex-1 place-items-center px-4 py-10">
        <div className="grid max-w-sm justify-items-center gap-3 text-center">
          <TriangleAlert aria-hidden className="size-8 text-warning" />
          <p role="alert" className="text-base font-semibold text-dc-strong">
            {bots.errorUpdateCount > 1 ? translateMessage("Your bots still didn't load.") : translateMessage("Your bots didn't load.")}
          </p>
          <Button variant="blurple" className="mt-1 px-4 aria-disabled:opacity-70" aria-disabled={trying || undefined} onClick={() => !trying && void bots.refetch()}>
            {trying ? translateMessage("Trying again…") : translateMessage("Try again")}
          </Button>
          <p className="text-[13px] text-muted-foreground">
             <T source={"Still stuck? Get help in our"} />{" "}
            <a href={CAMELAI_INVITE} target="_blank" rel="noreferrer" className="text-dc-link hover:underline focus-visible:underline focus-visible:outline-none">
               <T source={"camelAI Discord"} /> </a>
            .
          </p>
        </div>
      </main>
    </div>
  );
}
