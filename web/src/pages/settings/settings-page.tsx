import { Link, useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { ArrowLeft, Bell, ChevronRight, Coins, ExternalLink, Languages, LifeBuoy, LogOut, UserRound, X } from "lucide-react";
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import type { Me } from "@/api";
import { PaywallHost } from "@/components/discord/rail";
import { useSignOut } from "@/components/user-menu";
import { localeNames, useI18n } from "@/i18n";
import { CAMELAI_INVITE } from "@/lib/help";
import { PRIVACY_URL, TERMS_URL } from "@/lib/legal";
import { cn } from "@/lib/utils";
import { CreditsPage } from "@/pages/credits";
import { focusSignInNext } from "@/pages/discord/signed-out";
import { AccountSection, LanguageSection, NotificationsSection } from "./sections";

export const SETTINGS_SECTIONS = ["account", "credits", "notifications", "language"] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

/** `value`: what a phone's list row shows before its chevron (the language, the credits held), as Discord mobile's do. */
type Item = { section: SettingsSection; label: string; icon: ComponentType<{ className?: string }>; value?: string };

/** The sections this person has, in groups as Discord's User Settings has them. Credits only while paid credits are on. */
function useGroups(me: Me): { title: string; items: Item[] }[] {
  const { t, locale, number } = useI18n();
  const held = me.credits?.balance;
  return [
    {
      title: t("User settings"),
      items: [
        { section: "account", label: t("My account"), icon: UserRound },
        ...(me.credits ? [{ section: "credits" as const, label: t("Credits and usage"), icon: Coins, value: typeof held === "number" ? number(held) : undefined }] : []),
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
 * Settings (docs/discord-ui.md), full screen over the rail as Discord's User Settings are: the sections on the left and
 * the open one on the right, with Close (Escape) back to where they were. On a phone, /settings is the list and each
 * section is a screen of its own with a back arrow. `section`: none is My account on a wide screen.
 */
export function SettingsPage({ me, section }: { me: Me; section: SettingsSection | undefined }) {
  const { t } = useI18n();
  const router = useRouter();
  const navigate = useNavigate();
  const isWide = useWide();
  const layer = useRef<HTMLDivElement>(null);
  const groups = useGroups(me);
  const open = section === "credits" && !me.credits ? "account" : (section ?? (isWide ? "account" : undefined));
  const fromList = useRouterState({ select: (state) => state.location.state.fromList === true });

  // Back to the page they opened it from, or camel-builder when they came straight here (a link in a DM).
  const close = () => {
    const index = (window.history.state as { __TSR_index?: number } | null)?.__TSR_index ?? 0;
    if (index > 0) router.history.back();
    else void navigate({ to: "/" });
  };
  const closeRef = useRef(close);
  closeRef.current = close;

  // Escape closes it, as in Discord, unless a dialog or menu over it took the key.
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as Node | null;
      if (target !== document.body && !layer.current?.contains(target)) return;
      closeRef.current();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  // Opened from the account menu, whose avatar went with the rail: the layer has the focus, so Tab starts in it.
  useEffect(() => layer.current?.focus({ preventScroll: true }), []);

  // The page under it doesn't scroll while it's open.
  useEffect(() => {
    const overflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = "hidden";
    return () => {
      document.documentElement.style.overflow = overflow;
    };
  }, []);

  const title = open ? groups.flatMap((group) => group.items).find((item) => item.section === open)?.label : t("Settings");

  return (
    <div
      ref={layer}
      role="region"
      aria-label={t("Settings")}
      tabIndex={-1}
      className="fixed inset-0 z-30 flex outline-none animate-in bg-background duration-200 fade-in-0 zoom-in-[1.02] motion-reduce:animate-none"
    >
      {/* A wide screen: the sidebar, right-aligned in its half as Discord's is. */}
      <aside className="flex flex-[1_0_248px] justify-end overflow-y-auto bg-card [scrollbar-width:thin] max-md:hidden">
        <Sidebar groups={groups} open={open} />
      </aside>
      {/* A phone without a section: the list. */}
      {!open ? (
        <div className="flex min-w-0 flex-1 flex-col overflow-y-auto md:hidden">
          <PhoneHeader title={t("Settings")} back={t("Close settings")} onBack={close} />
          <PhoneList groups={groups} />
        </div>
      ) : (
        <div className="flex min-w-0 flex-[1_1_800px] items-start overflow-y-auto [scrollbar-gutter:stable] max-md:flex-col">
          <PhoneHeader
            title={title ?? ""}
            back={t("Back to settings")}
            onBack={() => (fromList ? router.history.back() : void navigate({ to: "/settings/{-$section}", params: { section: undefined }, replace: true }))}
            className="md:hidden"
          />
          <main className="w-full max-w-[740px] min-w-0 flex-1 px-10 pt-[60px] pb-20 max-md:px-4 max-md:pt-4 max-md:pb-10">
            <h1 className="mb-5 text-xl leading-6 font-semibold text-dc-strong max-md:hidden">{title}</h1>
            <Section section={open} me={me} />
          </main>
          <div className="sticky top-0 flex-none pt-[60px] pr-[21px] pl-2 max-md:hidden">
            <CloseButton onClose={close} />
          </div>
        </div>
      )}
      {/* The rail, which holds it elsewhere, is under this: Credits' Buy credits opens it here. */}
      <PaywallHost />
    </div>
  );
}

function Section({ section, me }: { section: SettingsSection; me: Me }) {
  switch (section) {
    case "account":
      return <AccountSection me={me} />;
    case "credits":
      return <CreditsPage embedded />;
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

function Sidebar({ groups, open }: { groups: { title: string; items: Item[] }[]; open: SettingsSection | undefined }) {
  const { t } = useI18n();
  const signOut = useSignOut();
  return (
    <nav aria-label={t("Settings")} className="flex w-[248px] flex-col py-[60px] pr-1.5 pl-5">
      {groups.map((group) => (
        <div key={group.title} className="grid gap-0.5">
          <h2 className="px-2.5 pb-1.5 text-xs font-bold tracking-[0.02em] text-muted-foreground uppercase">{group.title}</h2>
          {group.items.map((item) => (
            <Link
              key={item.section}
              to="/settings/{-$section}"
              params={{ section: item.section }}
              replace
              aria-current={item.section === open ? "page" : undefined}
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

/** A phone's top bar: a back arrow and the screen's name, as Discord mobile's settings have. */
function PhoneHeader({ title, back, onBack, className }: { title: string; back: string; onBack: () => void; className?: string }) {
  return (
    <header className={cn("sticky top-0 z-10 flex h-12 w-full flex-none items-center gap-2 border-b bg-background px-2", className)}>
      <button type="button" onClick={onBack} aria-label={back} className="grid size-10 place-items-center rounded-full text-dc-text hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
        <ArrowLeft aria-hidden className="size-5" />
      </button>
      <h1 className="truncate text-base font-semibold text-dc-strong">{title}</h1>
    </header>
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
            <Link key={item.section} to="/settings/{-$section}" params={{ section: item.section }} state={{ fromList: true }} className={phoneRow}>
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
