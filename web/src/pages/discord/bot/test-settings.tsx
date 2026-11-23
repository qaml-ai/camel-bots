import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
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
 * its saved code (the chat's Publish card; a window before the live bar's Publish, the bot page's, Add to Discord's
 * release, and Discord's own install screen when the install itself publishes), and from Configuration after (its Review
 * window). Nothing is chosen to begin with, so publishing without a look behaves as before: the live bot starts at its
 * defaults.
 */

/** The chosen keys still offered, in the offer's order: an offer read again may have lost some. */
export function stillOffered(chosen: readonly string[], offered: readonly TestSetting[]): string[] {
  return offered.filter(setting => chosen.includes(setting.key)).map(setting => setting.key);
}

/**
 * What publishing the saved code would release (the Publish card's read): one cache entry for each save, so asking
 * again right before a publish costs nothing. Its `testSettings` are offered only at the first publish with settings.
 */
export const changesQuery = (bot: Pick<Bot, "id" | "updatedAt">) => ({
  queryKey: [...keys.bot(bot.id), "changes", bot.updatedAt] as const,
  queryFn: () => api.changes(bot.id),
});

/**
 * The one way the web app publishes with test settings: release (the saved code, or `version`), then copy the chosen
 * test settings to the live bot. The release stands whatever the copy does; a toast says how the copy went, as it may
 * end after what asked for it is gone: a refused copy's stays 20 seconds, with Open Settings (`openSettings`, its
 * Configuration window). Nothing chosen: a plain release. In a component, `useReleaseAndCopy`.
 */
export async function releaseAndCopy(bot: Pick<Bot, "id">, copy: readonly string[], { version, openSettings }: { version?: number; openSettings?: () => void } = {}): Promise<Version> {
  const released = await api.release(bot.id, version);
  if (!copy.length) return released;
  try {
    await api.copyTestSettings(bot.id, [...copy]);
    toast.success(copy.length === 1 ? translate("1 test setting is live too.") : translate("{count} test settings are live too.", { count: copy.length }), { id: `test-settings-${bot.id}` });
  } catch {
    toast.error(translate("Published, but your test settings weren't copied."), {
      id: `test-settings-${bot.id}`,
      duration: 20_000,
      ...(openSettings ? { action: { label: translate("Open Settings"), onClick: openSettings } } : {}),
    });
  }
  return released;
}

/** `releaseAndCopy`, whose refused copy's Open Settings opens the bot's Settings tab with Configuration open. */
export function useReleaseAndCopy() {
  const navigate = useNavigate();
  return useCallback((bot: Pick<Bot, "id">, copy: readonly string[], version?: number) => releaseAndCopy(bot, copy, {
    version,
    openSettings: () => void navigate({ to: "/bots/$botId", params: { botId: bot.id }, search: { tab: "settings", open: "config" } }),
  }), [navigate]);
}

/** A tip shows this much of a long value at most (a text setting holds up to 8,000 characters). */
const TIP_CHARS = 280;
const tipText = (text: string) => (text.length > TIP_CHARS ? `${text.slice(0, TIP_CHARS).trimEnd()}…` : text);

/** One line of words, cut with "…" where it doesn't fit, whole in a tip on hover. */
function OneLine({ text, className }: { text: string; className?: string }) {
  return <Tip text={tipText(text)} cut><span className={cn("block truncate", className)}>{text}</span></Tip>;
}

/**
 * A text value: up to 2 lines (3 on a touch screen), cut with "…", whole in a tip on hover; `open`, all of it. Says
 * whether it is cut (`report`), so its row can offer Show all.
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
  return <Tip text={open ? null : tipText(text)} cut>
    <span ref={box} className={cn("break-words whitespace-pre-line", open ? "block" : "line-clamp-2 pointer-coarse:line-clamp-3", className)}>{text}</span>
  </Tip>;
}

/** A small link-like button, as the card's Details and Configuration's Review. */
const linkButton = "self-start justify-self-start rounded-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

/** How many rows a chat card shows before "Show N more". */
const CARD_ROWS = 4;

/**
 * One check box a setting, none checked to begin with: its name, its test value, and quieter, what it would replace
 * (`replaces`): the default at the first publish ("Default: Hello!"), what the live bot uses after it ("Live now:
 * Hello!"). Values in words (config-pickers.ts, `valueText`): a duration as "1 minute", not the field's "1m". A text
 * value shows up to 2 lines (3 on a touch screen), and Show all when it needs more; any other, one line.
 *
 * `plain` in a chat card, at the card's sizes (an embed field's): the first 4 rows, then "Show N more". `boxed` in a
 * window, as Discord's modals draw their choices, every row (the window scrolls). Name the group with
 * `aria-labelledby`.
 */
export function TestSettingChoices({ settings, value, onChange, replaces, variant = "plain", disabled, ...aria }: {
  settings: readonly TestSetting[];
  value: readonly string[];
  onChange: (next: string[]) => void;
  replaces: "default" | "live";
  variant?: "plain" | "boxed";
  disabled?: boolean;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}) {
  const { t, locale } = useI18n();
  const words = { on: t("On"), off: t("Off"), empty: t("Empty"), locale };
  const boxed = variant === "boxed";
  // Text values cut short, and those shown whole.
  const [cut, setCut] = useState<ReadonlySet<string>>(new Set());
  const [whole, setWhole] = useState<ReadonlySet<string>>(new Set());
  const report = useCallback((key: string, isCut: boolean) => setCut(old => old.has(key) === isCut ? old : isCut ? new Set([...old, key]) : new Set([...old].filter(one => one !== key))), []);
  const toggle = (key: string) => setWhole(old => old.has(key) ? new Set([...old].filter(one => one !== key)) : new Set([...old, key]));
  const [all, setAll] = useState(boxed || settings.length <= CARD_ROWS);
  const group = useRef<HTMLDivElement>(null);
  const shown = all ? settings : settings.slice(0, CARD_ROWS);
  const more = settings.length - shown.length;
  const showMore = () => {
    setAll(true);
    // The keyboard goes on from where the list went on: the first row it shows now.
    requestAnimationFrame(() => group.current?.querySelectorAll<HTMLInputElement>("input[type=checkbox]")[CARD_ROWS]?.focus());
  };
  const size = boxed ? "text-sm" : "text-[13px]";
  return <div ref={group} className={cn("grid min-w-0", boxed ? "gap-1" : "gap-2")}>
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
        return {
          value: setting.key,
          label: <span className="font-medium text-dc-strong">{setting.field.label}</span>,
          description: <>
            {text
              ? <TextValue id={setting.key} text={test} open={open} report={report} className={cn("text-dc-text leading-[18px]", size)} />
              : <OneLine text={test} className={cn("text-dc-text leading-[18px]", size)} />}
            <OneLine text={replaces === "default" ? t("Default: {value}", { value: before }) : t("Live now: {value}", { value: before })} className="text-xs leading-4" />
          </>,
          // Its own press, by touch or the keyboard: a tip shows nothing there.
          after: text && (cut.has(setting.key) || open)
            ? <button type="button" className={cn(linkButton, size)} aria-expanded={open} onClick={event => { event.preventDefault(); toggle(setting.key); }}>
              {open ? t("Show less") : t("Show all")}
            </button>
            : undefined,
        };
      })} />
    {more ? <button type="button" className={cn(linkButton, size)} onClick={showMore}>{more === 1 ? t("Show 1 more") : t("Show {count} more", { count: more })}</button> : null}
  </div>;
}

/**
 * The offer at a first publish with settings: a short heading (a label, not a question: the card's own question is
 * its title, over its buttons), a line under it, and the check boxes, none checked. `card`: in the chat's Publish card,
 * at an embed field's sizes; `window`: in the window before another Publish, as a Discord modal's body.
 */
export function TestSettingsOffer({ name, settings, value, onChange, size, disabled }: {
  name: string;
  settings: readonly TestSetting[];
  value: readonly string[];
  onChange: (next: string[]) => void;
  size: "card" | "window";
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const id = useId();
  const card = size === "card";
  return <div className={cn("grid min-w-0", card ? "mt-2 gap-2" : "mt-3 gap-3")}>
    <div className="grid gap-0.5">
      <p id={`${id}-title`} className={cn("font-semibold text-dc-strong", card ? "text-sm" : "text-base")}>{t("Your test settings")}</p>
      <p id={`${id}-note`} className={cn("text-muted-foreground", card ? "text-[13px]" : "text-sm")}>
        {t("You changed these while testing. Choose any to keep when @{name} goes live. The rest start at their defaults.", { name })}
      </p>
    </div>
    <TestSettingChoices settings={settings} value={value} onChange={onChange} replaces="default" variant={card ? "plain" : "boxed"} disabled={disabled}
      aria-labelledby={`${id}-title`} aria-describedby={`${id}-note`} />
  </div>;
}

/** What a window's press does with the settings chosen. */
type Run = (copy: string[]) => Promise<unknown>;
type Ask = { settings: TestSetting[]; action: string; run: Run };

/**
 * Before a Publish of the saved code anywhere but the chat's card (which shows the offer itself): `ask(action, run)`
 * reads the changes (cached, as the card reads them) and, at the first publish with settings, opens a window titled
 * "Publish @name?" with the offer, Cancel, and the green `action` ("Publish", or Add to Discord's own words). Its
 * press runs `run` with the settings chosen while the window waits, then closes it. With nothing to offer, or when the
 * changes can't be read, `run([])` at once: the button does what it always did. While the changes are read
 * (`checking`) or the window is open, another ask does nothing, so a second press can't publish past the offer.
 * Render `dialog`.
 */
export function useTestSettingsOffer(bot: Bot): { ask: (action: string, run: Run) => void; checking: boolean; dialog: ReactNode } {
  const client = useQueryClient();
  const [checking, setChecking] = useState(false);
  const [asking, setAsking] = useState<Ask | null>(null);
  const busy = useRef(false);
  const ask = (action: string, run: Run) => {
    if (busy.current) return;
    busy.current = true;
    setChecking(true);
    void client.fetchQuery(changesQuery(bot)).then(changes => changes.testSettings, () => [] as TestSetting[]).then(settings => {
      setChecking(false);
      if (settings.length) return setAsking({ settings, action, run });
      busy.current = false;
      // What `run` fails with is said by its own caller (a toast): nothing more to do here.
      void run([]).catch(() => {});
    });
  };
  const close = () => { busy.current = false; setAsking(null); };
  return { ask, checking, dialog: asking ? <PublishOfferWindow bot={bot} {...asking} onClose={close} /> : null };
}

/** `useTestSettingsOffer`'s window: Discord's small window, the offer as its body, and the green action. */
function PublishOfferWindow({ bot, settings, action, run, onClose }: Ask & { bot: Bot; onClose: () => void }) {
  const { t } = useI18n();
  const [ticked, setTicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const chosen = stillOffered(ticked, settings);
  const go = () => {
    setBusy(true);
    void run(chosen).catch(() => {}).finally(onClose);
  };
  return <ConfirmWindow title={t("Publish @{name}?", { name: bot.name })} hidden={t("Your test settings")}
    body={<TestSettingsOffer name={bot.name} settings={settings} value={chosen} onChange={setTicked} size="window" disabled={busy} />}
    action={action} cancel={t("Cancel")} close={t("Close window")} tone="green" busy={busy} onConfirm={go} onCancel={onClose} />;
}

/**
 * Add to Discord through Discord's own screen, for a bot never published. When Discord's screen comes back to the
 * bot's page to pick the channel, that pick's confirm publishes it and asks there (add-to-discord.tsx), so nothing is
 * asked here. But a bot that needs no channel (a voice bot that reads none: `nextSteps.needsChannel` false) is added,
 * and so published, by the install itself: its first publish with settings asks first (`useTestSettingsOffer`, the
 * window's button in the add button's words), and the link carries what was chosen, for the server to copy once the
 * install has published it. That copy happens after Discord's screen: no toast here (Configuration's line shows what
 * wasn't copied). A bot published already, or one that picks its channel: `go([])` at once. `open(action, go)`;
 * render `dialog`.
 */
export function useInstallOffer(bot: Bot): { open: (action: string, go: (testSettings: string[]) => Promise<unknown>) => void; checking: boolean; dialog: ReactNode } {
  const client = useQueryClient();
  const offer = useTestSettingsOffer(bot);
  const [steps, setSteps] = useState(false);
  const busy = useRef(false);
  return {
    open: (action, go) => {
      if (bot.releasedVersion !== null) return void go([]).catch(() => {});
      if (busy.current) return;
      busy.current = true;
      setSteps(true);
      // As Add to Discord's dialog reads them (useNextSteps): unknown counts as a channel to pick, as the server's does.
      void client.fetchQuery({ queryKey: keys.nextSteps(bot.id), queryFn: () => api.nextSteps(bot.id) }).then(next => next.needsChannel, () => true).then(needsChannel => {
        busy.current = false;
        setSteps(false);
        if (needsChannel) void go([]).catch(() => {});
        else offer.ask(action, go);
      });
    },
    checking: steps || offer.checking,
    dialog: offer.dialog,
  };
}
