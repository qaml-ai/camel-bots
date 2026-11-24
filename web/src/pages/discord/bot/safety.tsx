import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, ShieldAlert } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, type Bot } from "@/api";
import { errorText, storeBot, useMe } from "@/api/queries";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Select, Switch } from "@/components/discord/controls";
import { currentLimits, raises, sameLimits } from "@/lib/safety-limits";
import { SAFETY_DEFAULTS, SAFETY_KINDS, SAFETY_LABELS, raisedText, safetyChoices, safetyLimitsChanged, safetyLimitsRaised, safetyRateCeiling, safetyRateChoices, type SafetyKind, type SafetyLimits } from "@shared/safety-limits";
import { cn } from "@/lib/utils";
import { flashRow } from "./invite-link";
import { UnsavedBar } from "./page/unsaved-bar";
import { small } from "./problems";
import { SettingsWindow, WindowRow, type WindowOpening } from "./settings-window";
import { useUnsavedBlock } from "./unsaved-tabs";

import {T, useI18n} from "@/i18n";

/** A limit's field: the window's width on a phone, under its words; beside them on a wider screen. 40px, as the
 * Configuration window's fields. */
const select = "sm:w-44";
/** The stops' fold's trigger, a thumb's height on a touch screen. */
const fold = "group inline-flex min-h-8 items-center gap-1 rounded-sm text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring pointer-coarse:min-h-10";

/**
 * Settings → Safety limits (@shared/safety-limits): what stops a runaway bot or a nuke, for this bot alone: its
 * moderation and role actions a minute, up to its app's ceiling, whether those past it wait for room (on by default),
 * and the moderation breaker's limit for each kind, up to 5 times its default. On the tab, one row that says how many
 * differ from the defaults and opens them in a window (settings-window.tsx). There a change shows the unsaved changes
 * bar (page/unsaved-bar.tsx), whose "Save changes" saves it; raising one asks first, with what it risks. Back to
 * defaults saves at once. Its signed-in owner and editors can change these limits; camel-builder explains it and links here.
 */
export function SafetyRow({ bot }: { bot: Bot }) {
  const { t, number } = useI18n();
  const [open, setOpen] = useState<WindowOpening | null>(null);
  const now = currentLimits(bot);
  // How many limits differ from their defaults, as saved.
  const changed = Number(now.moderationPerMinute !== SAFETY_DEFAULTS.moderationPerMinute) + Number(now.queue !== SAFETY_DEFAULTS.queue)
    + SAFETY_KINDS.filter((kind) => now.breaker[kind] !== SAFETY_DEFAULTS.breaker[kind]).length;
  return (
    <>
      <WindowRow place="safety" title={t("Safety limits")} summary={changed ? t("{count} changed", { count: number(changed) }) : t("Default limits")} onOpen={setOpen} />
      {open ? <SafetyWindow opening={open} bot={bot} onClose={() => setOpen(null)} /> : null}
    </>
  );
}

function SafetyWindow({ bot, opening, onClose }: { bot: Bot; opening: WindowOpening; onClose: () => void }) {
  const { t } = useI18n();
  const box = useRef<HTMLDivElement | null>(null);
  return (
    <SettingsWindow linkedRow={opening.linkedRow} title={t("Safety limits")} box={box} onClose={onClose}>
      <SafetyForm bot={bot} box={box} opening={opening} />
    </SettingsWindow>
  );
}

/** Bring a linked stop into the window's scroll area, including the last row on a phone. */
export function showSafetyStop(stop: SafetyKind) {
  const id = `safety-stop-${stop}`;
  document.getElementById(id)?.scrollIntoView({ block: "center" });
  flashRow(id);
}

/** The limits, in the window. `box`: the window, where the focus goes when what had it goes with a save. */
export function SafetyForm({ bot, box, opening }: { bot: Bot; box: { current: HTMLDivElement | null }; opening: WindowOpening }) {
  const { t, number, date } = useI18n();
  const client = useQueryClient();
  const me = useMe();
  const now = currentLimits(bot);
  const [draft, setDraft] = useState<SafetyLimits>(now);
  const [stopsOpen, setStopsOpen] = useState(!!opening.stop);
  useLayoutEffect(() => {
    const { stop } = opening;
    if (!stop) return;
    // Following another stop while the window is open keeps any unsaved edits.
    setStopsOpen(true);
    const frame = requestAnimationFrame(() => showSafetyStop(stop));
    return () => cancelAnimationFrame(frame);
  }, [opening]);
  const [confirming, setConfirming] = useState(false);
  const queueId = useId();
  const formId = useId();
  const saved = useRef(false);
  const save = useMutation({
    mutationFn: (limits: SafetyLimits) => api.setSafetyLimits(bot.id, limits),
    onSuccess: (saved_) => {
      saved.current = true;
      storeBot(client, saved_);
      setDraft(currentLimits(saved_));
      setConfirming(false);
      toast.success(saved_.safetyLimits ? translateText("{value1}'s safety limits are {value2}", { value1: String(saved_.name), value2: String((safetyLimitsRaised(currentLimits(saved_)) ? translateText("raised") : translateText("saved"))) }) : translateText("{value1} is back on the default safety limits", { value1: String(saved_.name) }), { id: `safety-${bot.id}` });
    },
    onError: (error) => toast.error(errorText(error), { id: `safety-${bot.id}` }),
  });
  const submit = (limits: SafetyLimits) => (raises(now, limits) ? setConfirming(true) : save.mutate(limits));
  const own = bot.safetyLimits && safetyLimitsChanged(now) ? bot.safetyLimits : undefined;
  const ownApp = Boolean(bot.app);
  const mostRate = safetyRateCeiling(ownApp);
  const setter = own ? t(own.setBy === me.data?.id ? "you" : "another account") : null;
  // How many runaway-bot stops differ from the default, saved or not.
  const stopsChanged = SAFETY_KINDS.filter((kind) => draft.breaker[kind] !== SAFETY_DEFAULTS.breaker[kind]).length;
  const unsaved = !sameLimits(now, draft);
  // Unsaved limits hold back closing the window and another tab (unsaved-tabs.tsx): the bar shakes instead.
  useUnsavedBlock(unsaved);
  const settled = !unsaved && !safetyLimitsChanged(now);
  // Saved, Save (and Back to defaults) go: the focus they had goes to the window.
  useEffect(() => {
    if (!saved.current || unsaved) return;
    saved.current = false;
    const at = document.activeElement;
    if (!at || at === document.body || (at instanceof HTMLElement && at.matches(":disabled"))) box.current?.focus();
  }, [unsaved, settled, box]);

  return (
    <>
      {own ? (
        <p className="text-sm text-muted-foreground">
          {safetyLimitsRaised(now) ? t("Raised") : t("Changed")} {date(own.setAt, { month: "short", day: "numeric", year: "numeric" })}  <T source={"by"} /> {setter}: {raisedText(now)}.
        </p>
      ) : null}
      {own && own.moderationPerMinute > mostRate ? (
        <p className="text-sm text-muted-foreground">
           <T source={"It's set to"} /> {number(own.moderationPerMinute)}  <T source={"actions a minute, but a bot on the camel app stops at"} /> {number(mostRate)}<T source={". It's at"} /> {number(mostRate)}  <T source={"now, and back at"} /> {number(own.moderationPerMinute)}  <T source={"if it moves to its own Discord app, unless you save here."} /></p>
      ) : null}
      {/* A form, so the bar's "Save changes" saves it. */}
      <form id={formId} noValidate className="grid gap-4" onSubmit={(event) => { event.preventDefault(); if (unsaved && !save.isPending) submit(draft); }}>
        <p className="text-sm text-muted-foreground">
          {t("Camel stops a bot that bans, kicks or deletes too much at once, so a bug or a raid can't wreck a server. Raise these only if {name} does big cleanups on purpose.", { name: bot.name })}
        </p>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <span className="min-w-0 flex-1 text-sm text-dc-strong"><T source={"Moderation and role actions a minute"} /></span>
          <LimitSelect label={t("Moderation and role actions a minute")} value={draft.moderationPerMinute} defaultValue={SAFETY_DEFAULTS.moderationPerMinute} choices={safetyRateChoices(ownApp, draft.moderationPerMinute)} onChange={(value) => setDraft({ ...draft, moderationPerMinute: value })} />
        </div>
        {/* The switch on its title's line, as Discord's settings rows. */}
        <div className="flex items-start gap-4">
          <div className="grid min-w-0 flex-1 gap-0.5 text-sm">
            <label htmlFor={queueId} className="text-dc-strong">
               <T source={"Wait instead of failing"} /></label>
            <span id={`${queueId}-note`} className="text-[13px] text-muted-foreground">{t("When it hits that rate, actions wait their turn.")}</span>
          </div>
          {/* On the title's 20px line: 2px up (the dashboard's switch keeps its own margin). */}
          <Switch id={queueId} className="relative -top-0.5" aria-describedby={`${queueId}-note`} checked={draft.queue} onCheckedChange={(queue) => setDraft({ ...draft, queue })} />
        </div>
        {/* The ten stops, one fold deeper: most people never change them. Shut, it says how many differ from the
            default. */}
        <Collapsible open={stopsOpen} onOpenChange={setStopsOpen}>
          <CollapsibleTrigger className={`${fold} text-left font-semibold text-dc-strong`}>
            <ChevronRight aria-hidden className="size-4 flex-none text-muted-foreground transition-transform group-data-[state=open]:rotate-90" />
            <T source={"Runaway-bot stops"} />
            {stopsChanged ? <>{" "}<span className="font-normal text-muted-foreground"><span aria-hidden="true">· </span>{t("{count} changed", { count: number(stopsChanged) })}</span></> : null}
          </CollapsibleTrigger>
          {/* Give the fold the highlight's full width. Each row keeps 8px inside its painted edges. */}
          <CollapsibleContent className="-mx-2 grid gap-3 pt-2">
            <span className="mx-2 text-[13px] text-muted-foreground"><T source={"Past one of these in 10 minutes,"} /> {bot.name}<T source={"'s bans, kicks and deletes are stopped for 30 minutes and you're told."} /></span>
            {SAFETY_KINDS.map((kind) => (
              <div key={kind} id={`safety-stop-${kind}`} className="-my-1 flex flex-col gap-2 rounded-[6px] px-2 py-1 sm:flex-row sm:items-center">
                <span className="min-w-0 flex-1 text-sm text-dc-strong first-letter:uppercase">{translateText(SAFETY_LABELS[kind])}</span>
                <LimitSelect label={translateText(SAFETY_LABELS[kind])} value={draft.breaker[kind]} defaultValue={SAFETY_DEFAULTS.breaker[kind]} onChange={(value) => setDraft({ ...draft, breaker: { ...draft.breaker, [kind as SafetyKind]: value } })} />
              </div>
            ))}
          </CollapsibleContent>
        </Collapsible>
        {/* Back to defaults saves at once. While a change is unsaved it would only make the bar shake, so it waits
            for Save or Reset. */}
        {safetyLimitsChanged(now) && !unsaved ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="text-link" className={cn(small, "px-0")} disabled={save.isPending} onClick={() => save.mutate(structuredClone(SAFETY_DEFAULTS) as SafetyLimits)}>
               <T source={"Back to defaults"} /></Button>
          </div>
        ) : null}
      </form>
      {unsaved ? <UnsavedBar form={formId} saving={save.isPending} onReset={() => setDraft(now)} /> : null}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        {/* Raised and saved, the bar's Save it was opened from is gone: the focus goes to the window. */}
        <AlertDialogContent className="border-input bg-popover" onCloseAutoFocus={(event) => {
          if (unsaved) return;
          event.preventDefault();
          box.current?.focus();
        }}>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2 text-dc-strong">
              <ShieldAlert aria-hidden className="size-5 text-warning" />
               <T source={"Raise"} /> {bot.name}<T source={"'s safety limits?"} /></AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="grid gap-2">
                <p>
                   <T source={"These limits are what stops a bot from nuking a server: banning its members or deleting its channels and roles, which can't be undone. With them raised, a bug in"} />{" "}
                  {bot.name}<T source={"'s code, or someone using it in a raid, can do more damage before it's stopped: up to 5 times more with a higher stop, and faster with a higher rate."} /></p>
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
               <T source={"Raise limits"} /></Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function LimitSelect({ label, value, defaultValue, choices = safetyChoices(defaultValue), onChange }: { label: string; value: number; defaultValue: number; choices?: number[]; onChange: (value: number) => void }) {
  const { t: translateMessage } = useMessageTranslation();
  return (
    <Select
      aria-label={label}
      className={select}
      value={String(value)}
      choices={choices.map((choice) => ({ value: String(choice), label: `${choice}${choice === defaultValue ? translateMessage(" (default)") : ""}` }))}
      onChange={(next) => onChange(Number(next))}
    />
  );
}
