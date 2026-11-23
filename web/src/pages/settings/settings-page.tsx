import { Link, linkOptions, useBlocker, useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { Bell, ChevronRight, Coins, ExternalLink, Languages, LifeBuoy, LogOut, Server, UserRound, X } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { useCallback, useEffect, useState, type ComponentType, type MouseEvent, type ReactNode } from "react";
import type { Me } from "@/api";
import { noDiscordSignIn, useDiscordSignIn } from "@/api/queries";
import { Dialog, DialogOverlay, DialogPortal } from "@/components/ui/dialog";
import { useSignOut } from "@/components/user-menu";
import { localeNames, useI18n } from "@/i18n";
import { CAMELAI_INVITE } from "@/lib/help";
import { PRIVACY_URL, TERMS_URL } from "@/lib/legal";
import { cn } from "@/lib/utils";
import { CreditsPage } from "@/pages/credits";
import { focusSignInNext } from "@/pages/discord/signed-out";
import { UnsavedGuarded, useUnsavedGuard } from "@/pages/discord/bot/page/unsaved-guard";
import { AccountSection, LanguageSection, NotificationsSection } from "./sections";
import { PhoneHeader } from "./phone-header";
import { ServersSection } from "./servers-section";

export const SETTINGS_SECTIONS = ["account", "credits", "servers", "notifications", "language"] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

/**
 * Opens Settings at `section` (none: My account on a wide screen, the list on a phone) over the page they're on, for a
 * Link or navigate: the root's `settings` search param says it's open (router.tsx), and the address shows
 * /settings/<section> (route masking). The page under it keeps its place: no scroll to the top.
 */
export const settingsLink = (section: SettingsSection | undefined) =>
  linkOptions({
    to: ".",
    search: (prev: Record<string, unknown>) => ({ ...prev, settings: section ?? ("" as const) }),
    mask: { to: "/settings/{-$section}", params: { section } },
    resetScroll: false,
  });

/** `value`: what a phone's list row shows before its chevron (the language, the credits held), as Discord mobile's do. */
type Item = { section: SettingsSection; label: string; icon: ComponentType<{ className?: string }>; value?: string };

/**
 * The sections this person has, in groups as Discord's User Settings has them. Credits only while paid credits are on;
 * Server settings only for a sign-in with Discord (`hasDiscord`), since a password one manages no servers.
 */
function useGroups(me: Me, hasDiscord: boolean): { title: string; items: Item[] }[] {
  const { t, locale, number } = useI18n();
  const held = me.credits?.balance;
  return [
    {
      title: t("User settings"),
      items: [
        { section: "account", label: t("My account"), icon: UserRound },
        ...(me.credits ? [{ section: "credits" as const, label: t("Credits and usage"), icon: Coins, value: typeof held === "number" ? number(held) : undefined }] : []),
        ...(hasDiscord ? [{ section: "servers" as const, label: t("Server settings"), icon: Server }] : []),
      ],
    },
    {
      title: t("App settings"),
      items: [
        { section: "notifications", label: t("Notifications"), icon: Bell },
        { section: "language", label: t("Language"), icon: Languages, value: localeNames[locale] },
      ],
    },
  ];
}

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** A phone's section opened from the Settings list: its back arrow goes back to it. */
    fromList?: boolean;
  }
}

const wide = () => typeof window !== "undefined" && window.matchMedia("(min-width: 768px)").matches;

/** Whether the screen is wide enough for the sidebar beside the section (Tailwind's `md`). */
function useWide() {
  const [value, setValue] = useState(wide);
  useEffect(() => {
    const query = window.matchMedia("(min-width: 768px)");
    const change = () => setValue(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  return value;
}

/**
 * Settings (docs/discord-ui.md), over the page they were on: the sections on the left and the open one on the right,
 * with Close (Escape, or a click beside it) back to where they were. From 1024px wide a large panel, narrower full
 * screen. On a phone /settings is the list and each section is a screen of its own with a back arrow. `section`: none
 * is My account on a wide screen. With unsaved changes in a section (a bot's settings for a server), closing it, going
 * to another section or the browser's back is held back as Discord's own settings do: the unsaved changes bar turns
 * red and shakes, and nothing moves until Save or Reset.
 */
export function SettingsPage({ me, section }: { me: Me; section: SettingsSection | undefined }) {
  const { t } = useI18n();
  const router = useRouter();
  const navigate = useNavigate();
  const isWide = useWide();
  const guilds = useDiscordSignIn();
  const hasDiscord = !noDiscordSignIn(guilds.error);
  const groups = useGroups(me, hasDiscord);
  const open = (section === "credits" && !me.credits) || (section === "servers" && !hasDiscord) ? "account" : (section ?? (isWide ? "account" : undefined));
  const fromList = useRouterState({ select: (state) => state.location.state.fromList === true });
  // What had the focus as it opened, where it goes back to. The account menu's item is gone by then: its button instead.
  const [opener] = useState(() => document.activeElement);
  // What the sections have unsaved (their Settings blocks report it). While something is, a press that would throw it
  // away is held back and the bar shakes (page/unsaved-guard.tsx).
  const guard = useUnsavedGuard();
  const leave = (go: () => void) => guard.leave(go);
  /** For a link to another section: held back while something is unsaved. */
  const leaveTo = (event: MouseEvent) => {
    if (!guard.unsaved()) return;
    event.preventDefault();
    guard.ask();
  };
  // Any other way out while something is unsaved (the browser's back, a link behind it), and a reload, the browser's way.
  useBlocker({
    shouldBlockFn: useCallback(() => {
      if (!guard.unsaved()) return false;
      guard.ask();
      return true;
    }, [guard]),
    enableBeforeUnload: useCallback(() => guard.unsaved(), [guard]),
  });

  // Back to the page they opened it from, or camel-builder when they came straight here (a link in a DM), in its place:
  // Back from there doesn't open Settings again.
  const close = () => leave(() => {
    const index = (window.history.state as { __TSR_index?: number } | null)?.__TSR_index ?? 0;
    if (index > 0) router.history.back();
    else void navigate({ to: "/", replace: true });
  });

  const title = open ? groups.flatMap((group) => group.items).find((item) => item.section === open)?.label : t("Settings");

  // Radix's dialog: the page under it doesn't scroll, the focus stays in it, and Escape closes it unless a dialog or menu
  // over it took the key.
  return (
    <Dialog open onOpenChange={(next) => !next && close()}>
      <DialogPortal>
        <DialogOverlay className="bg-black/75 motion-reduce:animate-none max-lg:hidden" />
        <DialogPrimitive.Content
          aria-label={t("Settings")}
          aria-modal
          // The panel takes the focus, so Tab starts in it.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement | null)?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const menu = opener?.closest("[role=menu]");
            ((menu ? document.getElementById(menu.getAttribute("aria-labelledby") ?? "") : opener) as HTMLElement | null)?.focus();
          }}
          // Full screen below 1024px, where a panel would leave only slivers of the page around it.
          className="fixed inset-0 z-50 flex overflow-hidden bg-background outline-none animate-in duration-200 fade-in-0 zoom-in-[1.02] motion-reduce:animate-none lg:m-auto lg:h-[min(860px,calc(100dvh-48px))] lg:w-[min(1120px,calc(100vw-48px))] lg:rounded-xl lg:border lg:border-input lg:shadow-[0_24px_64px_rgb(0_0_0/0.7)] lg:zoom-in-95"
        >
          {/* A wide screen: the sections down the left. */}
          <aside className="w-[248px] flex-none overflow-y-auto bg-card [scrollbar-width:thin] max-md:hidden">
            <Sidebar groups={groups} open={open} onLeave={leaveTo} />
          </aside>
          {/* A phone without a section: the list. */}
          {!open ? (
            <div className="flex min-w-0 flex-1 flex-col overflow-y-auto md:hidden">
              <PhoneHeader title={t("Settings")} back={t("Close settings")} onBack={close} />
              <PhoneList groups={groups} />
            </div>
          ) : (
            <div className="flex min-w-0 flex-1 items-start overflow-y-auto [scrollbar-gutter:stable] max-md:flex-col">
              <PhoneHeader
                title={title ?? ""}
                back={t("Back to settings")}
                onBack={() => leave(() => (fromList ? router.history.back() : void navigate({ ...settingsLink(undefined), replace: true })))}
                className="md:hidden"
              />
              {/* The title, the sidebar's first heading and the close share one line, 42px down (the close's middle). */}
              <main className="w-full max-w-[740px] min-w-0 flex-1 px-10 pt-6 pb-20 max-md:px-4 max-md:pt-4 max-md:pb-10">
                <h1 className="mb-3 text-xl leading-9 font-semibold text-dc-strong max-md:hidden">{title}</h1>
                <UnsavedGuarded guard={guard}>
                  <Section section={open} me={me} />
                </UnsavedGuarded>
              </main>
              {/* In the corner, in a column of its own: the section never runs under it. */}
              <div className="sticky top-0 ml-auto flex-none pt-6 pr-6 pl-2 max-md:hidden">
                <CloseButton onClose={close} />
              </div>
            </div>
          )}
        </DialogPrimitive.Content>
      </DialogPortal>
    </Dialog>
  );
}

function Section({ section, me }: { section: SettingsSection; me: Me }) {
  switch (section) {
    case "account":
      return <AccountSection me={me} />;
    case "credits":
      return <CreditsPage embedded />;
    case "servers":
      return <ServersSection />;
    case "notifications":
      return <NotificationsSection me={me} />;
    case "language":
      return <LanguageSection />;
  }
}

/** Discord's close: a ringed X with "ESC" under it. */
function CloseButton({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  return (
    <div className="flex w-9 flex-col items-center gap-2">
      <button
        type="button"
        onClick={onClose}
        aria-label={t("Close settings")}
        className="group grid size-9 place-items-center rounded-full border-2 border-[#b5bac1] text-[#b5bac1] transition-colors hover:border-dc-strong hover:bg-accent hover:text-dc-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <X aria-hidden className="size-[18px]" strokeWidth={2.5} />
      </button>
      <span aria-hidden className="text-[13px] font-semibold text-[#b5bac1]">
        ESC
      </span>
    </div>
  );
}

const itemClass = (selected: boolean) =>
  cn(
    "flex min-h-8 w-full items-center gap-2 rounded-[4px] px-2.5 py-1.5 text-left text-base leading-5 font-medium transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
    selected ? "bg-accent text-dc-strong" : "text-muted-foreground hover:bg-white/5 hover:text-dc-text",
  );

function Sidebar({ groups, open, onLeave }: { groups: { title: string; items: Item[] }[]; open: SettingsSection | undefined; onLeave: (event: MouseEvent) => void }) {
  const { t } = useI18n();
  const signOut = useSignOut();
  return (
    <nav aria-label={t("Settings")} className="flex flex-col px-3 pt-[34px] pb-6">
      {groups.map((group) => (
        <div key={group.title} className="grid gap-0.5">
          <h2 className="px-2.5 pb-1.5 text-xs font-bold tracking-[0.02em] text-muted-foreground uppercase">{group.title}</h2>
          {group.items.map((item) => (
            <Link
              key={item.section}
              {...settingsLink(item.section)}
              replace
              aria-current={item.section === open ? "page" : undefined}
              onClick={item.section === open ? undefined : onLeave}
              className={itemClass(item.section === open)}
            >
              {item.label}
            </Link>
          ))}
          <Divider />
        </div>
      ))}
      <a href={CAMELAI_INVITE} target="_blank" rel="noreferrer" className={cn(itemClass(false), "justify-between")}>
        {t("Get help in our Discord")}
        <ExternalLink aria-hidden className="size-4 flex-none" />
        <span className="sr-only">{t("(opens in a new tab)")}</span>
      </a>
      <button
        type="button"
        onClick={() => {
          focusSignInNext();
          void signOut();
        }}
        className={cn(itemClass(false), "justify-between")}
      >
        {t("Sign out")}
        <LogOut aria-hidden className="size-4 flex-none" />
      </button>
      <Divider />
      <Legal className="px-2.5" />
    </nav>
  );
}

function Divider() {
  return <div aria-hidden className="mx-2.5 my-2 h-px bg-input" />;
}

function Legal({ className }: { className?: string }) {
  const { t } = useI18n();
  return (
    <div className={cn("flex gap-3 text-xs text-muted-foreground", className)}>
      <a href={PRIVACY_URL} target="_blank" rel="noreferrer" className="hover:text-dc-text hover:underline">
        {t("Privacy")}
      </a>
      <a href={TERMS_URL} target="_blank" rel="noreferrer" className="hover:text-dc-text hover:underline">
        {t("Terms")}
      </a>
    </div>
  );
}

function PhoneList({ groups }: { groups: { title: string; items: Item[] }[] }) {
  const { t } = useI18n();
  const signOut = useSignOut();
  return (
    <nav aria-label={t("Settings")} className="grid gap-6 px-4 pt-4 pb-[max(24px,env(safe-area-inset-bottom))]">
      {groups.map((group) => (
        <PhoneGroup key={group.title} title={group.title}>
          {group.items.map((item) => (
            <Link key={item.section} {...settingsLink(item.section)} state={{ fromList: true }} className={phoneRow}>
              <item.icon aria-hidden className="size-5 flex-none text-muted-foreground" />
              <span className="min-w-0 flex-1">{item.label}</span>
              {item.value ? <span className="flex-none text-[15px] font-normal text-muted-foreground">{item.value}</span> : null}
              <ChevronRight aria-hidden className="size-4 flex-none text-muted-foreground" />
            </Link>
          ))}
        </PhoneGroup>
      ))}
      <PhoneGroup>
        <a href={CAMELAI_INVITE} target="_blank" rel="noreferrer" className={phoneRow}>
          <LifeBuoy aria-hidden className="size-5 flex-none text-muted-foreground" />
          <span className="flex-1">{t("Get help in our Discord")}</span>
          <ExternalLink aria-hidden className="size-4 flex-none text-muted-foreground" />
          <span className="sr-only">{t("(opens in a new tab)")}</span>
        </a>
      </PhoneGroup>
      <PhoneGroup>
        <button
          type="button"
          onClick={() => {
            focusSignInNext();
            void signOut();
          }}
          className={cn(phoneRow, "text-dc-red-text")}
        >
          <LogOut aria-hidden className="size-5 flex-none" />
          <span className="flex-1 text-left">{t("Sign out")}</span>
        </button>
      </PhoneGroup>
      <Legal className="justify-center" />
    </nav>
  );
}

// A row of a phone's list: 52px, its divider starting at the label (past the icon), as Discord mobile's.
const phoneRow =
  "relative flex min-h-[52px] w-full items-center gap-3 px-4 text-base font-medium text-dc-strong transition-colors first:rounded-t-lg last:rounded-b-lg not-first:before:absolute not-first:before:top-0 not-first:before:right-0 not-first:before:left-12 not-first:before:h-px not-first:before:bg-input active:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

function PhoneGroup({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="grid gap-2">
      {title ? <h2 className="px-1 text-xs font-bold tracking-[0.02em] text-muted-foreground uppercase">{title}</h2> : null}
      <div className="overflow-hidden rounded-lg border border-input bg-card">{children}</div>
    </section>
  );
}
