import { useId } from "react";
import { Button } from "@/components/ui/button";
import { CAMELAI_INVITE } from "@/lib/help";
import { cn } from "@/lib/utils";
import { CamelMark } from "./camel-mark";

import {T, useI18n} from "@/i18n";

/**
 * The camelAI Discord, as Discord shows a server invite: its icon, its name and why to join, and a green Join that
 * opens the invite in a new tab. No member counts: we don't have real ones.
 */
export function InviteCard({ className }: { className?: string }) {
  const { t } = useI18n();
  const id = useId();
  return (
    <section aria-labelledby={id} className={cn("rounded-md border bg-card px-3.5 pt-3 pb-3.5 text-left", className)}>
      <h3 id={id} className="mb-2.5 text-[11.5px] font-bold tracking-[0.02em] text-muted-foreground uppercase">
         <T source={"Join the camelAI server"} /> </h3>
      <div className="flex items-center gap-3">
        <span aria-hidden className="grid size-[46px] flex-none place-items-center overflow-hidden rounded-[15px] bg-brand text-white">
          <CamelMark className="size-[46px]" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[15px] font-semibold text-dc-strong"><T source={"camelAI"} /></p>
          <p className="text-[13px] text-muted-foreground"><T source={"Fastest answers from the team and community"} /></p>
        </div>
        <Button asChild variant="green" className="flex-none">
          <a href={CAMELAI_INVITE} target="_blank" rel="noreferrer" aria-label={t("Join the camelAI Discord")}>
             <T source={"Join"} /> </a>
        </Button>
      </div>
    </section>
  );
}
