import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { AlarmClock, Play } from "lucide-react";
import type { PreviewSchedule } from "@/api";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ago } from "@/lib/time";

import {T, useI18n} from "@/i18n";

/** A schedule as its manifest declares it. */
export interface ManifestSchedule {
  name: string;
  every: string | number;
}

const every = (spec: string | number) => (typeof spec === "number" ? translateText("every {value1}", { value1: String((spec >= 3_600_000 ? `${spec / 3_600_000} h` : translateText("{value1} min", { value1: String(Math.round(spec / 60_000)) }))) }) : translateText("cron {value1}", { value1: String(spec) }));

/**
 * The test channel's ⏰: the schedules and alarms the bot set while you tried it, and its manifest's, each with when it
 * would run next and Run now. None of them fires on its own here but an alarm set to go off soon.
 */
export function Timers({ schedules, manifest, onFire }: { schedules: readonly PreviewSchedule[]; manifest: readonly ManifestSchedule[]; onFire: (name: string) => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const set = new Set(schedules.map((entry) => entry.name));
  const rows = [
    ...schedules.map((entry) => ({
      name: entry.name,
      what: entry.kind === "at" ? (entry.auto ? translateText("alarm, goes off {value1}", { value1: String(ago(entry.nextAt)) }) : translateText("alarm, {value1}", { value1: String(ago(entry.nextAt)) })) : translateText("{value1}, next {value2}", { value1: String(every(entry.every ?? "")), value2: String(ago(entry.nextAt)) }),
    })),
    ...manifest.filter((entry) => !set.has(entry.name)).map((entry) => ({ name: entry.name, what: translateText("{value1}, in the manifest", { value1: String(every(entry.every)) }) })),
  ];
  if (!rows.length) return null;
  return (
    <Popover>
      <PopoverTrigger
        aria-label={translateMessage("Schedules and alarms ({value1})", { value1: rows.length })}
        className="relative grid size-8 place-items-center rounded-md hover:bg-white/5 hover:text-dc-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-[state=open]:bg-white/5"
      >
        <AlarmClock aria-hidden className="size-[18px]" />
        <span aria-hidden className="absolute -top-0.5 -right-0.5 grid min-w-4 place-items-center rounded-full bg-brand px-1 text-[10px] leading-4 font-semibold text-white">{rows.length}</span>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[300px] border-input p-1.5">
        <p className="px-2 pt-1 pb-2 text-xs text-muted-foreground"><T source={"Here they run when you say, but an alarm set to go off within 15 minutes, which goes off by itself. They never run the live bot."} /></p>
        <ul aria-label={t("Schedules and alarms")}>
          {rows.map((row) => (
            <li key={row.name} className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-white/5">
              <div className="min-w-0 flex-1">
                <div className="truncate font-mono text-[13px] text-dc-strong">{row.name}</div>
                <div className="truncate text-xs text-muted-foreground">{row.what}</div>
              </div>
              <Button variant="grey" size="sm" className="h-7 px-2" onClick={() => onFire(row.name)} aria-label={translateMessage("Run {value1} now", { value1: row.name })}>
                <Play aria-hidden />
                 <T source={"Run now"} /> </Button>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
