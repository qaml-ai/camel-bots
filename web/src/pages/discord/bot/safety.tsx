import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, ShieldAlert } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";
import { api, type Bot } from "@/api";
import { errorText, storeBot, useMe } from "@/api/queries";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { currentLimits, raises, sameLimits } from "@/lib/safety-limits";
import { SAFETY_DEFAULTS, SAFETY_KINDS, SAFETY_LABELS, SAFETY_RATE_CEILING, raisedText, safetyChoices, safetyLimitsChanged, safetyLimitsRaised, safetyRateCeiling, safetyRateChoices, type SafetyKind, type SafetyLimits } from "@shared/safety-limits";
import { small } from "./problems";

import {T, useI18n} from "@/i18n";

const select = "h-8 w-full rounded-md border-input bg-dc-field text-sm text-dc-strong sm:w-28";

/**
 * Settings → Safety limits (@shared/safety-limits): what stops a runaway bot or a nuke, for this bot alone: its
 * moderation and role actions a minute, up to its app's ceiling, whether those past it wait for room (on by default),
 * and the moderation breaker's limit for each kind, up to 5 times its default. Raising one asks first, with what it
 * risks; anything else saves at once. Only its owner can: camel-builder explains it and links here.
 */
export function SafetyRow({ bot }: { bot: Bot }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t, number, date } = useI18n();
  const client = useQueryClient();
  const me = useMe();
  const now = currentLimits(bot);
  const [draft, setDraft] = useState<SafetyLimits>(now);
  const [confirming, setConfirming] = useState(false);
  const queueId = useId();
  const save = useMutation({
    mutationFn: (limits: SafetyLimits) => api.setSafetyLimits(bot.id, limits),
    onSuccess: (saved) => {
      storeBot(client, saved);
      setDraft(currentLimits(saved));
      setConfirming(false);
      toast.success(saved.safetyLimits ? translateText("{value1}'s safety limits are {value2}", { value1: String(saved.name), value2: String((safetyLimitsRaised(currentLimits(saved)) ? translateText("raised") : translateText("saved"))) }) : translateText("{value1} is back on the default safety limits", { value1: String(saved.name) }), { id: `safety-${bot.id}` });
    },
    onError: (error) => toast.error(errorText(error), { id: `safety-${bot.id}` }),
  });
  const submit = (limits: SafetyLimits) => (raises(now, limits) ? setConfirming(true) : save.mutate(limits));
  const own = bot.safetyLimits && safetyLimitsChanged(now) ? bot.safetyLimits : undefined;
  const ownApp = Boolean(bot.app);
  const mostRate = safetyRateCeiling(ownApp);
  const setter = own ? t(own.setBy === me.data?.id ? "you" : "another account") : null;

  return (
    <div className="border-t px-4 py-2">
      <Collapsible>
        <CollapsibleTrigger className="group inline-flex min-h-8 items-center gap-1 rounded-sm py-1 text-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring">
           <T source={"Safety limits"} /> <ChevronRight aria-hidden className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />
        </CollapsibleTrigger>
        {own ? (
          <p className="pb-1 text-[13px] text-muted-foreground">
            {safetyLimitsRaised(now) ? t("Raised") : t("Changed")} {date(own.setAt, { month: "short", day: "numeric", year: "numeric" })}  <T source={"by"} /> {setter}: {raisedText(now)}.
          </p>
        ) : null}
        {own && own.moderationPerMinute > mostRate ? (
          <p className="pb-1 text-[13px] text-muted-foreground">
             <T source={"It's set to"} /> {number(own.moderationPerMinute)}  <T source={"actions a minute, but a bot on the camel app stops at"} /> {number(mostRate)}<T source={". It's at"} /> {number(mostRate)}  <T source={"now, and back at"} /> {number(own.moderationPerMinute)}  <T source={"if it moves to its own Discord app, unless you save here."} /> </p>
        ) : null}
        <CollapsibleContent className="grid gap-3 py-2">
          <p className="text-[13px] text-muted-foreground">
             <T source={"Camel stops a bot that bans, kicks or deletes too much at once, so a bug or someone misusing it can't wreck a server. If"} /> {bot.name}  <T source={"does big cleanups on purpose (an anti-raid bot, a mass rename), you can raise its limits here. Its rate goes up to"} /> {number(mostRate)}  <T source={"a minute"} />{ownApp ? "" : translateMessage(" on the camel app ({value1} on its own Discord app)", { value1: number(SAFETY_RATE_CEILING.ownApp) })}<T source={", the rest up to 5 times the default. This changes"} /> {bot.name}  <T source={"only."} /> </p>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <span className="min-w-0 flex-1 text-sm text-dc-strong"><T source={"Moderation and role actions a minute"} /></span>
            <LimitSelect label={t("Moderation and role actions a minute")} value={draft.moderationPerMinute} defaultValue={SAFETY_DEFAULTS.moderationPerMinute} choices={safetyRateChoices(ownApp, draft.moderationPerMinute)} onChange={(value) => setDraft({ ...draft, moderationPerMinute: value })} />
          </div>
          <div className="flex items-center gap-4">
            <div className="grid min-w-0 flex-1 gap-0.5 text-sm">
              <label htmlFor={queueId} className="text-dc-strong">
                 <T source={"Wait instead of failing"} /> </label>
              <span className="text-[13px] text-muted-foreground"><T source={"Past that rate, an action waits for room while its event has time and nobody is waiting behind it, instead of failing at once."} /></span>
            </div>
            <Switch id={queueId} checked={draft.queue} className="data-[state=checked]:bg-brand" onCheckedChange={(queue) => setDraft({ ...draft, queue })} />
          </div>
          <b className="pt-1 text-sm font-semibold text-dc-strong"><T source={"Runaway-bot stop"} /></b>
          <span className="-mt-2 text-[13px] text-muted-foreground"><T source={"Past one of these in 10 minutes,"} /> {bot.name}<T source={"'s bans, kicks and deletes are stopped for 30 minutes and you're told."} /></span>
          {SAFETY_KINDS.map((kind) => (
            <div key={kind} className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <span className="min-w-0 flex-1 text-sm text-dc-strong first-letter:uppercase">{translateText(SAFETY_LABELS[kind])}</span>
              <LimitSelect label={translateText(SAFETY_LABELS[kind])} value={draft.breaker[kind]} defaultValue={SAFETY_DEFAULTS.breaker[kind]} onChange={(value) => setDraft({ ...draft, breaker: { ...draft.breaker, [kind as SafetyKind]: value } })} />
            </div>
          ))}
          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            {safetyLimitsChanged(now) ? (
              <Button variant="text-link" className={small} disabled={save.isPending} onClick={() => save.mutate(structuredClone(SAFETY_DEFAULTS) as SafetyLimits)}>
                 <T source={"Back to defaults"} /> </Button>
            ) : null}
            <Button variant="grey" className={small} disabled={sameLimits(now, draft) || save.isPending} onClick={() => submit(draft)}>
               <T source={"Save"} /> </Button>
          </div>
        </CollapsibleContent>
      </Collapsible>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent className="border-input bg-popover">
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2 text-dc-strong">
              <ShieldAlert aria-hidden className="size-5 text-warning" />
               <T source={"Raise"} /> {bot.name}<T source={"'s safety limits?"} /> </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="grid gap-2">
                <p>
                   <T source={"These limits are what stops a bot from nuking a server: banning its members or deleting its channels and roles, which can't be undone. With them raised, a bug in"} />{" "}
                  {bot.name}<T source={"'s code, or someone using it in a raid, can do more damage before it's stopped: up to 5 times more with a higher stop, and faster with a higher rate."} /> </p>
                <p><T source={"Discord's own rate limits still apply: actions past them still fail. This changes"} /> {bot.name}  <T source={"only, and is recorded with your account and the time."} /></p>
                <p className="text-dc-strong"><T source={"New limits:"} /> {raisedText(draft)}.</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button variant="text-link"><T source={"Cancel"} /></Button>
            </AlertDialogCancel>
            <Button variant="danger" disabled={save.isPending} onClick={() => save.mutate(draft)}>
               <T source={"Raise limits"} /> </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function LimitSelect({ label, value, defaultValue, choices = safetyChoices(defaultValue), onChange }: { label: string; value: number; defaultValue: number; choices?: number[]; onChange: (value: number) => void }) {
  const { t: translateMessage } = useMessageTranslation();
  return (
    <Select value={String(value)} onValueChange={(next) => onChange(Number(next))}>
      <SelectTrigger aria-label={label} className={select}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {choices.map((choice) => (
          <SelectItem key={choice} value={String(choice)}>
            {choice}
            {choice === defaultValue ? translateMessage(" (default)") : ""}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
