import { ChevronRight, Plug } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import type { Bot, DiscordApp } from "@/api";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

import { useI18n } from "@/i18n";

/** A row's small button, as problems.tsx's `small` (not imported: this file stays light for its test). */
const small = "h-8 gap-1.5 px-3 text-sm pointer-coarse:h-10 pointer-coarse:px-3.5";

/** The use row's id: Editors' "Let people use it" and the Dashboard tab's "Open Share" scroll to it. */
export const USE_ROW_ID = "let-people-use";

/**
 * Scrolls to a row (`id`) and moves the focus to its title (`[data-row-title]`, else the row), so a screen reader
 * reads it next: Share's "Let people use {name}" from Editors, Settings' Secrets from the add-editor dialog. The row lights up in
 * blurple for a second and fades, as Discord's jump to a message does, so the eye lands there too (not with reduced
 * motion: then the scroll is instant and the focus says where).
 */
export function showRow(id: string) {
  const row = document.getElementById(id);
  if (!row) return;
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const scroll = () => row.scrollIntoView({ behavior: still ? "auto" : "smooth", block: "center" });
  scroll();
  // Rows above it that are still loading (Configuration) grow the page as it scrolls: aim again while they do.
  const growing = new ResizeObserver(scroll);
  growing.observe(document.body);
  window.setTimeout(() => growing.disconnect(), 1500);
  (row.querySelector<HTMLElement>("[data-row-title]") ?? row).focus({ preventScroll: true });
  flashRow(id);
}

/** Light up the row without scrolling or taking focus from the window's return target. */
export function flashRow(id: string) {
  const row = document.getElementById(id);
  if (!row?.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const brand = getComputedStyle(row).getPropertyValue("--brand").trim() || "#5865f2";
  const lit = `color-mix(in srgb, ${brand} 10%, transparent)`;
  // Held 1s, then 600ms to nothing.
  row.animate([{ backgroundColor: lit }, { backgroundColor: lit, offset: 0.625 }, { backgroundColor: "transparent" }], { duration: 1600, easing: "ease-out" });
}
export const showUseRow = () => showRow(USE_ROW_ID);

/**
 * The Share tab's row (share.tsx, docs/discord-ui.md): how other people get to use the bot, for both apps. Its own
 * app has a link anyone can follow to add it to their server (safe to post: it only adds the bot). On Camel's app its
 * owner adds it with the header's Add to Discord flow (`onAdd`), and its link anyone can post is `publicLink`'s
 * (docs/design/public-add-link.md); where the server has none, a bot gets one by moving to its own app (`onSwitchApp`).
 * `onOpen`: its server link was followed here (not copied for someone else), so the picker watches for the app to join.
 */
export function UseRow({ bot, app, onOpen, onAdd, addReady = true, adding = false, oneDatabase = false, onSwitchApp, publicLink }: {
  bot: Pick<Bot, "name" | "app">;
  app: DiscordApp | undefined;
  onOpen?: (() => void) | undefined;
  onAdd?: (() => void) | undefined;
  /** Whether Add to Discord can start yet: it needs a command or a release, as the header's button does. */
  addReady?: boolean;
  adding?: boolean;
  /** The released version is one database with a page others could see: in servers its owner doesn't own, those pages stay hidden (Bot.strangerPagesHidden, docs/design/pages.md). */
  oneDatabase?: boolean;
  /** Absent where people's own apps aren't offered: then there's nothing to move to. */
  onSwitchApp?: (() => void) | undefined;
  /**
   * On Camel's app, its link anyone can post (public-link.tsx), given what the row shows where the server has no such
   * links: the way to one by moving to its own app.
   */
  publicLink?: ((fallback: ReactNode) => ReactNode) | undefined;
}) {
  const { t } = useI18n();
  // Its own app's name on its own app: that's the name people see when they add it.
  const title = t("Let people use {name}", { name: bot.app?.name ?? bot.name });
  if (!bot.app) {
    const ownAppWay = onSwitchApp ? (
      <Disclosure label={t("Want a link anyone can post?")}>
        {/* Not "we walk you through it": Switch app only says where to make one and takes its token. */}
        <p className="text-[13px] text-muted-foreground">{t("Only you can add {name} while it runs on Camel's app. To get a link anyone can post, move it to its own Discord app. It's free.", { name: bot.name })}</p>
        <div>
          <Button variant="grey" className={small} onClick={onSwitchApp}>{t("Set up its own app")}</Button>
        </div>
      </Disclosure>
    ) : null;
    return (
      <UseRowFrame
        title={title}
        line={t("Add {name} to your servers. Everyone there can use it.", { name: bot.name })}
        action={onAdd ? (
          <Button variant="blurple" className={cn(small, "self-start sm:self-auto")} disabled={!addReady || adding} onClick={onAdd}>
            <Plug aria-hidden />
            {t("Add to a server")}
          </Button>
        ) : null}
      >
        {onAdd && !addReady ? <p className="text-[13px] text-muted-foreground">{t("Ready to add once camel-builder gives it a command")}</p> : null}
        {publicLink ? publicLink(ownAppWay) : ownAppWay}
      </UseRowFrame>
    );
  }
  // Its app isn't working (the notice above the tabs says why, with the fix): no link to give until it is.
  if (bot.app.status !== "ready" || (app?.id === bot.app.id && app.status !== "ready")) {
    return <UseRowFrame title={title} line={t("Its link shows here again once {app} is working.", { app: bot.app.name })} />;
  }
  if (app?.id !== bot.app.id || !app.installUrl) return null;
  return (
    <UseRowFrame title={title} line={t("Anyone with this link can add {app} to a server they manage. It's safe to post anywhere.", { app: bot.app.name })}>
      <div className="grid gap-1.5">
        <LinkField url={app.installUrl} label={t("{app}'s link", { app: bot.app.name })} copyText={t("Copy link")} follow onOpen={onOpen} onCopied={() => toast.success(t("Link copied"))} />
        {onOpen ? <p className="text-[13px] text-muted-foreground">{t("After you add it, come back to this tab.")}</p> : null}
        {oneDatabase ? <p className="text-[13px] text-muted-foreground">{t("In servers you don't own, its pages stay hidden. It keeps one set of data for all its servers.")}</p> : null}
      </div>
      {app.userInstallUrl ? (
        <Disclosure label={t("More ways to use it")}>
          <div className="grid gap-0.5 text-sm">
            <b className="font-semibold text-dc-strong">{t("Add to my apps")}</b>
            <p className="text-[13px] text-muted-foreground">{t("Anyone with this link can add {name} to their own Discord account and use its commands in any server or DM.", { name: bot.app.name })}</p>
          </div>
          <LinkField url={app.userInstallUrl} label={t("Add to my apps link")} copyText={t("Copy link")} copyLabel={t("Copy {value1}", { value1: t("Add to my apps link") })} follow onCopied={() => toast.success(t("Link copied"))} />
        </Disclosure>
      ) : null}
    </UseRowFrame>
  );
}

/** The row as Settings' others: its title and line (and its button on the right, under them on phones), then the rest. */
function UseRowFrame({ title, line, action, children }: { title: string; line: string; action?: ReactNode; children?: ReactNode }) {
  return (
    <div id={USE_ROW_ID} className="flex scroll-mt-20 flex-col gap-3 border-t px-4 py-3.5 first:border-t-0">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-4">
        <div className="grid min-w-0 flex-1 gap-0.5 text-sm">
          <h3 data-row-title tabIndex={-1} className="font-semibold text-dc-strong outline-none">{title}</h3>
          <p className="text-[13px] text-muted-foreground">{line}</p>
        </div>
        {action}
      </div>
      {children}
    </div>
  );
}

/** A "›" link that opens what's rarely needed under it, as Settings' other disclosures do. */
export function Disclosure({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <Collapsible className={className}>
      <CollapsibleTrigger className="group -my-1 inline-flex min-h-8 items-center gap-1 rounded-sm text-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
        {label}
        <ChevronRight aria-hidden className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />
      </CollapsibleTrigger>
      <CollapsibleContent className="grid gap-2.5 pt-2">{children}</CollapsibleContent>
    </Collapsible>
  );
}

/**
 * Discord's invite-link field: the link on one line (cut short with "…", never wrapping), and Copy inside its right
 * end, which turns green and says Copied for a moment at the same width. Too narrow for both (a card on a phone), Copy
 * goes under the field, full width, as TokenField's does. `follow`: the link opens (in a new tab) rather than being a
 * read-only box to select.
 */
export function LinkField({ url, label, copyText, copyLabel, follow = false, keepScheme = false, icon, autoFocusCopy = false, onOpen, onCopied }: {
  url: string;
  /** Shows the address whole, https:// and all: a value to paste somewhere that wants it as it is (a redirect). */
  keepScheme?: boolean;
  /** What the link is, for screen readers. */
  label: string;
  copyText: string;
  /** The Copy button's name for screen readers, when its words alone would be ambiguous on the page. */
  copyLabel?: string;
  follow?: boolean;
  /** At the field's left: the editor link's lock, so it never looks like a link to post. */
  icon?: ReactNode;
  /** Copy takes the focus as it appears (the link just made), so Enter copies it. */
  autoFocusCopy?: boolean;
  onOpen?: (() => void) | undefined;
  onCopied?: () => void;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const shown = keepScheme ? url : url.replace(/^https:\/\//, "");
  const copy = () =>
    void navigator.clipboard.writeText(url).then(
      () => {
        setCopied(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 2000);
        onCopied?.();
      },
      () => toast.error(t("Couldn't copy: select the link and copy it.")),
    );
  // Narrow, the box lets go of its children (`contents`): the link takes the box's look on a line of its own, and Copy
  // the line under it.
  return (
    <div className="@container min-w-0">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="flex h-10 min-w-0 flex-1 items-center gap-2 rounded-[8px] border border-input bg-dc-field pr-1 pl-3 has-[input:focus]:border-brand @max-[300px]:contents">
          <div className="flex min-w-0 flex-1 items-center gap-2 @max-[300px]:h-10 @max-[300px]:basis-full @max-[300px]:rounded-[8px] @max-[300px]:border @max-[300px]:border-input @max-[300px]:bg-dc-field @max-[300px]:px-3 @max-[300px]:has-[input:focus]:border-brand">
            {icon}
            {follow ? (
              <Tip text={url} cut>
                <a href={url} target="_blank" rel="noreferrer" onClick={onOpen} aria-label={label} className="min-w-0 flex-1 truncate rounded-sm text-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                  {/* Shown without its https://, as Discord shows invite links: more of what tells it apart fits. The
                      whole link is its tip while it is cut short. */}
                  {shown}
                </a>
              </Tip>
            ) : (
              // Shown without its https:// too. A copy by hand still takes the whole link, so Discord makes it a link.
              <input
                readOnly
                value={shown}
                aria-label={label}
                onFocus={(event) => event.target.select()}
                onCopy={(event) => {
                  event.preventDefault();
                  event.clipboardData.setData("text/plain", url);
                }}
                className="h-full min-w-0 flex-1 truncate bg-transparent text-sm text-dc-strong outline-none"
              />
            )}
          </div>
          <Button
            type="button"
            variant={copied ? "green" : "blurple"}
            className="h-8 w-[88px] flex-none rounded-[6px] px-3 text-[13px] @max-[300px]:h-10 @max-[300px]:w-full @max-[300px]:rounded-[8px] @max-[300px]:text-sm"
            aria-label={copyLabel}
            autoFocus={autoFocusCopy}
            onClick={copy}
          >
            {copied ? t("Copied") : copyText}
          </Button>
        </div>
      </div>
      {/* A toast (`onCopied`) says it already. */}
      {onCopied ? null : <span role="status" className="sr-only">{copied ? t("Link copied") : ""}</span>}
    </div>
  );
}
