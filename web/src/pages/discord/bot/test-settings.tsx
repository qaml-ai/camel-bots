import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { toast } from "sonner";
import type { TestSetting } from "@shared/bot-config";
import { api, type Bot, type Version } from "@/api";
import { keys } from "@/api/queries";
import { CheckboxGroup } from "@/components/discord/controls";
import { Tip } from "@/components/ui/tooltip";
import { translate, useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { valueText } from "./config-pickers";
import { ConfirmWindow } from "./page/actions";

/**
 * A bot's test settings, offered to its live bot: at its first publish with settings, wherever the web app publishes
 * its saved code (the chat's Publish card; a window before the live bar's Publish, the bot page's, the preview's, Add
 * to Discord's release, and every link to Discord's own install screen when the install itself publishes), and from
 * Configuration after (its Review window). Nothing is chosen to begin with, so publishing without a look behaves as
 * before: the live bot starts at its defaults.
 */

/** The chosen keys still offered, in the offer's order: an offer read again may have lost some. */
export function stillOffered(chosen: readonly string[], offered: readonly TestSetting[]): string[] {
  return offered.filter(setting => chosen.includes(setting.key)).map(setting => setting.key);
}

/**
 * What publishing the saved code would release (the Publish card's read): one cache entry for each save, so asking
 * again right before a publish costs nothing. Its `testSettings` are offered only at the first publish with settings.
 * Never tried again: a publish waits on it, and a read that fails publishes with nothing offered.
 */
export const changesQuery = (bot: Pick<Bot, "id" | "updatedAt">) => ({
  queryKey: [...keys.bot(bot.id), "changes", bot.updatedAt] as const,
  queryFn: () => api.changes(bot.id),
  retry: false,
});

/**
 * The settings ticked for a bot's next publish, wherever they were ticked (the chat's card, a Publish window): one
 * place both read, so a tick on the card is still there in the window the live bar opens. In this page only; a
 * publish clears it.
 */
const ticks = new Map<string, readonly string[]>();
const tickers = new Set<() => void>();
const NONE: readonly string[] = [];
export function setTicks(bot: string, next: readonly string[]) {
  if (next.length) ticks.set(bot, next);
  else ticks.delete(bot);
  for (const heard of tickers) heard();
}
export function useTicks(bot: string): [readonly string[], (next: readonly string[]) => void] {
  const read = () => ticks.get(bot) ?? NONE;
  const value = useSyncExternalStore(useCallback((heard: () => void) => { tickers.add(heard); return () => void tickers.delete(heard); }, []), read, read);
  return [value, useCallback((next: readonly string[]) => setTicks(bot, next), [bot])];
}

/** How a publish's copy went: how many went live, or refused (the refused toast is said already). */
export type Released = { released: Version; copied: number; refused: boolean };

/** "1 test setting is live too.": a line under a publish's own toast, or the card's one toast. */
export const copiedWords = (count: number) => count === 1 ? translate("1 test setting is live too.") : translate("{count} test settings are live too.", { count });

/**
 * A copy refused after the bot was published: a warning (the publish stood), 20 seconds, with Open Settings, which
 * opens Configuration on what's left.
 */
export function refusedToast(bot: string, openSettings?: () => void) {
  toast.warning(translate("Published, but your test settings didn't go live."), {
    id: `test-settings-${bot}`,
    duration: 20_000,
    ...(openSettings ? { action: { label: translate("Open Settings"), onClick: openSettings } } : {}),
  });
}

/**
 * The one way the web app publishes with test settings: release (the saved code, or `version`), then copy the chosen
 * test settings to the live bot, with the values the person saw (a value changed since is refused, nothing copied).
 * The release stands whatever the copy does. One toast a press: a refused copy says so itself (`refusedToast`, and
 * the caller says nothing more); copied ones are the caller's to say, under its own publish toast (`copiedWords`).
 * Nothing chosen: a plain release. In a component, `useReleaseAndCopy`.
 */
export async function releaseAndCopy(bot: Pick<Bot, "id">, copy: readonly Pick<TestSetting, "key" | "value">[], { version, openSettings }: { version?: number; openSettings?: () => void } = {}): Promise<Released> {
  const released = await api.release(bot.id, version);
  // The ticks stay as they are while the copy runs, and go once it's done, whatever it did.
  if (!copy.length) {
    setTicks(bot.id, NONE);
    return { released, copied: 0, refused: false };
  }
  try {
    await api.copyTestSettings(bot.id, copy.map(({ key, value }) => ({ key, value })));
    return { released, copied: copy.length, refused: false };
  } catch {
    refusedToast(bot.id, openSettings);
    return { released, copied: 0, refused: true };
  } finally {
    setTicks(bot.id, NONE);
  }
}

/**
 * A test or live setting saved, or copied: what a publish would offer may have changed, so the offer's reads are read
 * again (the card's changes, under any save; Configuration's line), and nobody ticks a value that is gone.
 */
export function refreshOffers(client: QueryClient, bot: string) {
  void client.invalidateQueries({ queryKey: keys.testSettings(bot) });
  void client.invalidateQueries({ queryKey: [...keys.bot(bot), "changes"] });
}

/** Opens the bot's Settings tab with its Configuration window open (`open=config`). */
export function useOpenSettings() {
  const navigate = useNavigate();
  return useCallback((bot: string) => void navigate({ to: "/bots/$botId", params: { botId: bot }, search: { tab: "settings", open: "config" } }), [navigate]);
}

/** `releaseAndCopy`, whose refused copy's Open Settings opens the bot's Settings tab with Configuration open. */
export function useReleaseAndCopy() {
  const openSettings = useOpenSettings();
  return useCallback((bot: Pick<Bot, "id">, copy: readonly Pick<TestSetting, "key" | "value">[], version?: number) =>
    releaseAndCopy(bot, copy, { version, openSettings: () => openSettings(bot.id) }), [openSettings]);
}

/** A tip shows this much of a long value at most (a text setting holds up to 8,000 characters). */
const TIP_CHARS = 280;
const tipText = (text: string) => (text.length > TIP_CHARS ? `${text.slice(0, TIP_CHARS).trimEnd()}…` : text);

/** One line of words, cut with "…" where it doesn't fit, whole in a tip on hover. */
function OneLine({ text, className }: { text: string; className?: string }) {
  return <Tip text={tipText(text)} cut><span className={cn("block truncate", className)}>{text}</span></Tip>;
}

/**
 * A text value: up to 2 lines (3 on a touch screen), cut with "…"; `open`, all of it. Says whether it is cut
 * (`report`), so its row can offer Show all, right under it. No tip: Show all is the way to the rest, and a tip over
 * the lines above covered them.
 */
function TextValue({ id, text, open, report, className }: { id: string; text: string; open: boolean; report: (id: string, cut: boolean) => void; className?: string }) {
  const box = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element || open) return;
    const check = () => report(id, element.scrollHeight > element.clientHeight + 1);
    check();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(check);
    watch.observe(element);
    return () => watch.disconnect();
  }, [id, text, open, report]);
  return <span ref={box} className={cn("break-words whitespace-pre-line", open ? "block" : "line-clamp-2 pointer-coarse:line-clamp-3", className)}>{text}</span>;
}

/** A small link-like button, as the card's Details and Configuration's Review. */
const linkButton = "self-start justify-self-start rounded-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

/** How many rows a chat card shows before "Show N more". */
const CARD_ROWS = 4;

/**
 * One check box a setting, none checked to begin with: its name, its test value, and quieter, what it would replace
 * (`replaces`): the default at the first publish ("Default: Hello!"), what the live bot uses after it ("Live now:
 * Hello!"). Values in words (config-pickers.ts, `valueText`): a duration as "1 minute", not the field's "1m". A text
 * value shows up to 2 lines (3 on a touch screen), and Show all right under it when it needs more; any other, one
 * line. The value and the replaced one are the box's description, in that order.
 *
 * `plain` in a chat card, at the card's sizes (an embed field's): the first 4 rows, then "Show N more". `boxed` in a
 * window, as Discord's modals draw their choices, every row (the window scrolls). `max`: at most that many can be
 * ticked (an install link's 20), said over the boxes when more are offered. Name the group with `aria-labelledby` or
 * `aria-label`.
 */
export function TestSettingChoices({ settings, value, onChange, replaces, variant = "plain", disabled, max, ...aria }: {
  settings: readonly TestSetting[];
  value: readonly string[];
  onChange: (next: string[]) => void;
  replaces: "default" | "live";
  variant?: "plain" | "boxed";
  disabled?: boolean;
  max?: number;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}) {
  const { t, locale, number } = useI18n();
  const words = { on: t("On"), off: t("Off"), empty: t("Empty"), locale };
  const boxed = variant === "boxed";
  const own = useId();
  // Text values cut short, and those shown whole.
  const [cut, setCut] = useState<ReadonlySet<string>>(new Set());
  const [whole, setWhole] = useState<ReadonlySet<string>>(new Set());
  const report = useCallback((key: string, isCut: boolean) => setCut(old => old.has(key) === isCut ? old : isCut ? new Set([...old, key]) : new Set([...old].filter(one => one !== key))), []);
  const toggle = (key: string) => setWhole(old => old.has(key) ? new Set([...old].filter(one => one !== key)) : new Set([...old, key]));
  const [all, setAll] = useState(boxed || settings.length <= CARD_ROWS);
  const group = useRef<HTMLDivElement>(null);
  const shown = all ? settings : settings.slice(0, CARD_ROWS);
  const more = settings.length - shown.length;
  const full = max !== undefined && value.length >= max;
  const showMore = () => {
    setAll(true);
    // The keyboard goes on from where the list went on: the first row it shows now.
    requestAnimationFrame(() => group.current?.querySelectorAll<HTMLInputElement>("input[type=checkbox]")[CARD_ROWS]?.focus());
  };
  const size = boxed ? "text-sm" : "text-[13px]";
  return <div ref={group} className="grid min-w-0 gap-2">
    {max !== undefined && settings.length > max ? <p className={cn("text-muted-foreground", size)}>{t("Up to {count}.", { count: number(max) })}</p> : null}
    <CheckboxGroup variant={variant} disabled={disabled} value={value} {...aria}
      // In the offer's order, whatever order they were ticked in.
      onChange={next => onChange(stillOffered(next, settings))}
      // On a touch screen each row has a thumb's room of its own (index.css), so the rows need no gap between them.
      className={cn(!boxed && "gap-2.5 text-[13px] leading-[18px] pointer-coarse:gap-0")}
      choices={shown.map(setting => {
        const test = valueText(setting.field, setting.value, words);
        const before = valueText(setting.field, setting.live, words);
        const text = setting.field.type === "text";
        const open = whole.has(setting.key);
        const replacedId = `${own}-${setting.key}-was`;
        return {
          value: setting.key,
          label: <span className="font-medium text-dc-strong">{setting.field.label}</span>,
          disabled: full && !value.includes(setting.key),
          description: text
            ? <TextValue id={setting.key} text={test} open={open} report={report} className={cn("text-dc-text leading-[18px]", size)} />
            : <OneLine text={test} className={cn("text-dc-text leading-[18px]", size)} />,
          // Under the value: Show all for a value cut short (its own press, by touch or the keyboard), then what it
          // replaces, which the box's description says after the value.
          after: <>
            {text && (cut.has(setting.key) || open)
              ? <button type="button" className={cn(linkButton, size)} aria-expanded={open} onClick={event => { event.preventDefault(); toggle(setting.key); }}>
                {open ? t("Show less") : t("Show all")}
              </button>
              : null}
            <span id={replacedId} aria-hidden="true" className="text-muted-foreground">
              <OneLine text={replaces === "default" ? t("Default: {value}", { value: before }) : t("Live now: {value}", { value: before })} className="text-xs leading-4" />
            </span>
          </>,
          describedBy: replacedId,
        };
      })} />
    {more ? <button type="button" className={cn(linkButton, size)} onClick={showMore}>{more === 1 ? t("Show 1 more") : t("Show {count} more", { count: more })}</button> : null}
  </div>;
}

/**
 * The offer at a first publish with settings. `card`, in the chat's Publish card at an embed field's sizes: a short
 * heading (a label, not a question: the card's own question is its title, over its buttons), a line under it, and the
 * check boxes. `window`, in the window before another Publish: the check boxes alone, the line being the window's own
 * text under its title. The ticks are the bot's (`useTicks`), whichever of them made them.
 */
export function TestSettingsOffer({ bot, settings, size, disabled, max }: {
  bot: Pick<Bot, "id" | "name">;
  settings: readonly TestSetting[];
  size: "card" | "window";
  disabled?: boolean;
  max?: number;
}) {
  const { t } = useI18n();
  const id = useId();
  const [ticked, setTicked] = useTicks(bot.id);
  // Ticks carried from the card into a window that takes fewer (an install link's 20): only what it sends shows ticked.
  const chosen = stillOffered(ticked, settings).slice(0, max);
  if (size === "window") return <div className="mt-4">
    <TestSettingChoices settings={settings} value={chosen} onChange={setTicked} replaces="default" variant="boxed" disabled={disabled} max={max} aria-label={t("Your test settings")} />
  </div>;
  return <div className="mt-2 grid min-w-0 gap-2">
    <div className="grid gap-0.5">
      <p id={`${id}-title`} className="text-sm font-semibold text-dc-strong">{t("Your test settings")}</p>
      <p id={`${id}-note`} className="text-[13px] text-muted-foreground">{offerNote(t, bot.name)}</p>
    </div>
    <TestSettingChoices settings={settings} value={chosen} onChange={setTicked} replaces="default" disabled={disabled} max={max}
      aria-labelledby={`${id}-title`} aria-describedby={`${id}-note`} />
  </div>;
}
const offerNote = (t: (source: string, values?: Record<string, string | number>) => string, name: string) =>
  t("You changed these while testing. Choose any to keep when @{name} goes live. The rest start at their defaults.", { name });

/**
 * How long a press waits to know whether there's an offer, all its reads together (the card's Publish too): past that,
 * it goes on with none, as before.
 */
export const OFFER_WAIT_MS = 4_000;
/** A read done by `deadline` (a time); null when it fails or isn't (it goes on filling the cache meanwhile). */
const within = <T,>(read: Promise<T>, deadline: number): Promise<T | null> =>
  Promise.race([read, new Promise<null>(done => setTimeout(() => done(null), Math.max(0, deadline - Date.now())))]).catch(() => null);

/**
 * What a publish of the saved code would offer, never stalling it. A published bot whose live version declares
 * settings has nothing to offer (the live config says so, cheaply, often cached). Otherwise the changes (bundled code,
 * so slower), once. All of it by `deadline`; failed or slow: nothing offered.
 */
async function offerFor(client: QueryClient, bot: Bot, deadline: number): Promise<TestSetting[]> {
  if (bot.releasedVersion !== null) {
    const live = await within(client.fetchQuery({ queryKey: keys.config(bot.id, false), queryFn: () => api.botConfig(bot.id, false), retry: false }), deadline);
    if (live && Object.keys(live.schema).length) return [];
  }
  return (await within(client.fetchQuery(changesQuery(bot)), deadline))?.testSettings ?? [];
}

/** What a window's press does with the settings chosen. */
type Run = (chosen: TestSetting[]) => Promise<unknown>;
/**
 * A wrapped button's offer: the window's `title` (the same question as its button: "Publish @penny?", "Add penny to
 * #general?"), its green `action` (the button's own words), and at most `max` ticks (an install link's 20).
 */
type AskFor = {
  title: string; action: string; run: Run; max?: number;
  /** Where the focus goes back to, when what asked read something first (its press, before anything disabled it). */
  from?: Element | null;
  /** When the reads must be done by (a time), when what asked read something first: one wait for them all. */
  deadline?: number;
};
type Asking = AskFor & { settings: TestSetting[]; from: Element | null };

/**
 * Before a Publish of the saved code anywhere but the chat's card (which shows the offer itself): `ask({ title, action,
 * run })` reads what it would offer (`offerFor`: never more than a few seconds, nothing when it can't tell) and, at the
 * first publish with settings, opens a window with that title, the offer's line, the check boxes (as ticked on the
 * card, if they were), Cancel, and the green `action`. Its press runs `run` with the settings chosen while the window
 * waits, then closes it. With nothing to offer, `run([])` at once: the button does what it always did. While it reads
 * (`checking`) or the window is open another ask does nothing, so a second press can't publish past the offer. The
 * window gives the focus back to what had it at the press (the button was disabled meanwhile). Render `dialog`.
 */
export function useTestSettingsOffer(bot: Bot): { ask: (ask: AskFor) => void; show: (ask: AskFor, settings: TestSetting[]) => void; checking: boolean; dialog: ReactNode } {
  const client = useQueryClient();
  const [checking, setChecking] = useState(false);
  const [asking, setAsking] = useState<Asking | null>(null);
  const busy = useRef(false);
  const show = (wanted: AskFor, settings: TestSetting[]) => {
    if (busy.current) return;
    if (!settings.length) return void wanted.run([]).catch(() => {});
    busy.current = true;
    const from = wanted.from ?? (typeof document === "undefined" ? null : document.activeElement);
    setAsking({ ...wanted, settings, from });
  };
  const ask = (wanted: AskFor) => {
    if (busy.current) return;
    busy.current = true;
    const from = wanted.from ?? (typeof document === "undefined" ? null : document.activeElement);
    setChecking(true);
    void offerFor(client, bot, wanted.deadline ?? Date.now() + OFFER_WAIT_MS).then(settings => {
      setChecking(false);
      if (settings.length) return setAsking({ ...wanted, settings, from });
      busy.current = false;
      // What `run` fails with is said by its own caller (a toast): nothing more to do here.
      void wanted.run([]).catch(() => {});
    });
  };
  const close = () => { busy.current = false; setAsking(null); };
  return { ask, show, checking, dialog: asking ? <PublishOfferWindow bot={bot} {...asking} onClose={close} /> : null };
}

/** `useTestSettingsOffer`'s window: Discord's small window, its title the button's question, and the green action. */
function PublishOfferWindow({ bot, title, action, run, max, settings, from, onClose }: Asking & { bot: Bot; onClose: () => void }) {
  const { t } = useI18n();
  const [ticked] = useTicks(bot.id);
  const [busy, setBusy] = useState(false);
  const chosen = settings.filter(setting => ticked.includes(setting.key)).slice(0, max);
  const go = () => {
    setBusy(true);
    void run(chosen).catch(() => {}).finally(onClose);
  };
  return <ConfirmWindow title={title} text={offerNote(t, bot.name)} from={from}
    body={<TestSettingsOffer bot={bot} settings={settings} size="window" disabled={busy} max={max} />}
    action={action} cancel={t("Cancel")} close={t("Close window")} tone="green" busy={busy} onConfirm={go} onCancel={onClose} />;
}

/** How many test settings an install link carries at most (GET /api/bots/:id/install). */
const INSTALL_KEYS = 20;

/**
 * Every link to Discord's own install screen (the bot page's Add to Discord, Add to Discord's Install and Wrong server,
 * the template card's Add). When that install will publish the bot (never published, or in no channel with saved code
 * ahead: the server's rule) and add it without coming back to pick a channel (one that needs none: a voice bot that
 * reads none), its first publish with settings asks first (`useTestSettingsOffer`: "Add penny to Discord?", the
 * button's own words), and the link carries what was chosen, at most 20: the server copies them as it publishes, and
 * says how that went on the way back (the bot page's `testSettings` return). Any other: `go([])` at once, as before;
 * one that comes back to pick its channel asks at that pick's confirm. `open({ title, action, go })`; render `dialog`.
 */
export function useInstallOffer(bot: Bot | undefined): {
  open: (wanted: { title: string; action: string; go: (testSettings: string[]) => Promise<unknown> }) => void;
  checking: boolean;
  /** True when prefetched queries already prove no test-settings dialog is needed, so callers can navigate directly. */
  readyWithoutDialog: boolean;
  dialog: ReactNode;
} {
  const client = useQueryClient();
  const offer = useTestSettingsOffer(bot ?? ({} as Bot));
  const [steps, setSteps] = useState(false);
  const busy = useRef(false);
  const releases = !!bot && (bot.releasedVersion === null || (!bot.bindings.length && bot.draftChanged));
  const nextQuery = useQuery({
    queryKey: keys.nextSteps(bot?.id ?? ""),
    queryFn: () => api.nextSteps(bot!.id),
    enabled: !!bot?.id && releases && typeof api.nextSteps === "function",
    retry: false,
  });
  const needsOfferCheck = !!bot?.id && releases && nextQuery.data?.needsChannel === false;
  const liveConfigQuery = useQuery({
    queryKey: keys.config(bot?.id ?? "", false),
    queryFn: () => api.botConfig(bot!.id, false),
    enabled: needsOfferCheck && bot.releasedVersion !== null && typeof api.botConfig === "function",
    retry: false,
  });
  const liveHasSchema = !!liveConfigQuery.data && Object.keys(liveConfigQuery.data.schema).length > 0;
  const changesQ = useQuery({
    queryKey: bot ? changesQuery(bot).queryKey : (["bots", "", "changes", ""] as const),
    queryFn: () => api.changes(bot!.id),
    enabled: needsOfferCheck && !liveHasSchema && (bot.releasedVersion === null || !liveConfigQuery.isPending) && typeof api.changes === "function",
    retry: false,
  });
  const prefetchedSettings: TestSetting[] | null = !bot || !releases
    ? []
    : nextQuery.isError || (nextQuery.data && nextQuery.data.needsChannel !== false)
      ? []
      : needsOfferCheck
        ? liveHasSchema || changesQ.isError
          ? []
          : changesQ.data
            ? changesQ.data.testSettings
            : null
        : null;
  return {
    open: ({ title, action, go }) => {
      if (!bot || !releases) return void go([]).catch(() => {});
      // Fast synchronous path when prefetched queries are warm: keeps user-gesture activation intact for mobile/desktop browsers.
      if (prefetchedSettings !== null) {
        if (!prefetchedSettings.length) return void go([]).catch(() => {});
        const from = typeof document === "undefined" ? null : document.activeElement;
        return offer.show({ title, action, max: INSTALL_KEYS, from, run: chosen => go(chosen.map(setting => setting.key)) }, prefetchedSettings);
      }
      if (busy.current) return;
      busy.current = true;
      // Read at the press, before anything disables the button: where the window gives the focus back. And one wait
      // for all of its reads.
      const from = typeof document === "undefined" ? null : document.activeElement;
      const deadline = Date.now() + OFFER_WAIT_MS;
      setSteps(true);
      // As Add to Discord's dialog reads them (useNextSteps): unknown counts as a channel to pick, as the server's does.
      void within(client.fetchQuery({ queryKey: keys.nextSteps(bot.id), queryFn: () => api.nextSteps(bot.id), retry: false }), deadline).then(next => {
        busy.current = false;
        setSteps(false);
        if (next?.needsChannel !== false) void go([]).catch(() => {});
        else offer.ask({ title, action, max: INSTALL_KEYS, from, deadline, run: chosen => go(chosen.map(setting => setting.key)) });
      });
    },
    checking: steps || offer.checking,
    readyWithoutDialog: prefetchedSettings !== null && prefetchedSettings.length === 0,
    dialog: bot ? offer.dialog : null,
  };
}
