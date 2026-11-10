import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, LogOut, Pencil, Shield } from "lucide-react";
import { Dialog, DropdownMenu } from "radix-ui";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { isCut, Tip, TIP_ROOM, tipSide, type TipText } from "./tip";
import { UnsavedBarRoom } from "./unsaved-bar";

/** Who a page is for. Missing: not known yet, shown as a page for everyone. */
export type FrameAccess = "owner" | "guildAdmin" | "member";
/** A page in the dashboard's list. `unpublished`: only in the draft, not live yet. */
export type FramePage = { id: string; title: string; access?: FrameAccess; unpublished?: boolean };
export type FrameServer = { id: string; name: string; iconUrl?: string | null };
/** The person looking. `role` is the line under their name ("Owner", "Admin", "Member"), already translated. */
export type FramePerson = { name: string; avatarUrl?: string | null; role?: string };
/** What stands in for a bot with no picture, as everywhere in the app: its emoji on its colour (lib/rail.ts, faceOf). */
export type FrameFace = { emoji: string; color?: string | null };

/**
 * The dashboard around a page: the bot's name, the server menu, the list of pages and the person looking, with the
 * page itself as `children`. It lays itself out by its own width (a container, never the window): a side list when
 * wide, a top bar with a row of page tabs when narrow, as in the preview window and on a phone.
 *
 * These props are what the preview window, the owner's Dashboard tab and the full-size view are written against.
 * New optional props are fine. Renaming or removing one is not.
 */
export type DashboardFrameProps = {
  /** `face`: shown while the bot has no picture. Missing: the first letter of its name. */
  bot: { name: string; avatarUrl?: string | null; face?: FrameFace };
  pages: readonly FramePage[];
  /** The open page's id. */
  page: string | null;
  onPage: (id: string) => void;
  /** The servers the viewer can pick from. One server, or none, shows no menu. */
  servers?: readonly FrameServer[];
  server?: string | null;
  onServer?: (id: string) => void;
  viewer?: FramePerson | null;
  /** The owner's "Edit": opens the chat with camel-builder. Missing: no Edit. */
  onEdit?: () => void;
  /** Missing: no "Sign out". */
  onSignOut?: () => void;
  /** After the page list, set apart from it: the builder's "Add a page". */
  tabsEnd?: ReactNode;
  /** One line above the page: "Test data. Only you see this." */
  note?: ReactNode;
  /**
   * Keeps the row of page tabs on top however wide the frame is, for a place that is a window of its own beside
   * something else (the chat's preview window). The page stays centred, never wider than 960px of content.
   */
  pagesOnTop?: boolean;
  /** On the frame's own box. `--dash-bg` there sets the surface it sits on (black unless given). */
  className?: string;
  children: ReactNode;
};

/** Where "Made with camelAI" goes. */
const MADE_WITH_URL = "https://bots.camelai.com";

const initials = (name: string, count: number) => name.trim().split(/\s+/).slice(0, count).map(word => Array.from(word)[0] ?? "").join("");

/**
 * A round picture of the bot or a person; a square one of a server. With no picture (or one that doesn't load): the
 * bot's `face` when it has one, else the name's first letters.
 */
function Picture({ name, url, face, letters = 1, className }: { name: string; url?: string | null; face?: FrameFace; letters?: number; className?: string }) {
  const [broken, setBroken] = useState<string | null>(null);
  if (url && broken !== url) return <span className={cn("dash-pic", className)} aria-hidden="true"><img src={url} alt="" referrerPolicy="no-referrer" onError={() => setBroken(url)} /></span>;
  if (face) return <span className={cn("dash-pic dash-pic-emoji", className)} style={face.color ? { background: face.color } : undefined} aria-hidden="true">{face.emoji}</span>;
  return <span className={cn("dash-pic", className)} aria-hidden="true">{initials(name, letters)}</span>;
}
const ServerIcon = ({ server }: { server: FrameServer }) => <Picture name={server.name} url={server.iconUrl} letters={2} className="dash-server-icon" />;

type Group = { key: string; heading: string | null; pages: readonly FramePage[] };

/**
 * The frame fills its parent and the page scrolls inside it, so give it a box with a height. From 900px of its own
 * width it is the side list; under that (and always with `pagesOnTop`), the top bar and the row of tabs.
 */
export function DashboardFrame(props: DashboardFrameProps) {
  // Its own, so the tips work wherever the frame is put. They wait as long as the app's.
  return <TooltipProvider delayDuration={300}><Frame {...props} /></TooltipProvider>;
}

function Frame({ bot, pages, page, onPage, servers = [], server = null, onServer, viewer, onEdit, onSignOut, tabsEnd, note, pagesOnTop, className, children }: DashboardFrameProps) {
  const { t } = useI18n();
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const nav = useRef<HTMLElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const [fade, setFade] = useState(false);

  // The 24px fade at the right edge of the tab row, only while there is more to scroll to.
  useEffect(() => {
    const box = row.current;
    if (!box) return;
    const measure = () => setFade(box.scrollWidth - box.clientWidth - box.scrollLeft > 1);
    measure();
    box.addEventListener("scroll", measure, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(box);
    return () => { box.removeEventListener("scroll", measure); observer?.disconnect(); };
  }, [pages, tabsEnd]);

  // Keep the open page's tab in view. Only the row (narrow) or the list (wide) moves, never the window.
  useEffect(() => {
    const current = row.current?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!current) return;
    for (const box of [row.current, nav.current]) {
      if (!box) continue;
      const item = current.getBoundingClientRect(), view = box.getBoundingClientRect();
      if (item.left < view.left + 16) box.scrollLeft -= view.left + 16 - item.left;
      else if (item.right > view.right - 40) box.scrollLeft += item.right - view.right + 40;
      if (item.top < view.top) box.scrollTop -= view.top - item.top + 8;
      else if (item.bottom > view.bottom) box.scrollTop += item.bottom - view.bottom + 8;
    }
  }, [page, pages]);

  const of = (access: FrameAccess) => pages.filter(item => (item.access ?? "member") === access);
  const groups: Group[] = pages.some(item => item.access)
    ? [
      { key: "member", heading: t("For everyone"), pages: of("member") },
      { key: "guildAdmin", heading: t("For admins"), pages: of("guildAdmin") },
      { key: "owner", heading: t("Only you"), pages: of("owner") },
    ].filter(group => group.pages.length)
    : [{ key: "all", heading: null, pages }];
  const made = (extra: string) => <a className={cn("dash-made dash-focus", extra)} href={MADE_WITH_URL} target="_blank" rel="noreferrer">{t("Made with camelAI")}</a>;
  // A page's tip: its whole name while that is cut short, and "Admins only" where the shield stands for those words
  // (the side list has the heading). index.css says which side it opens on: beside a list row, under a tab.
  const pageTip = (item: FramePage, button: HTMLElement): TipText | null => {
    const side = tipSide(button);
    const admins = button.querySelector(".dash-nav-shield")?.getClientRects().length ? t("Admins only") : undefined;
    if (isCut(button.querySelector(".dash-nav-title"))) return { main: item.title, sub: admins, side };
    return admins ? { main: admins, side } : null;
  };

  return <div ref={setRoot} className={cn("dash-frame", pagesOnTop && "dash-frame-tabs", className)}>
    <div className="dash-app">
      <div className="dash-top">
        <div className="dash-bot">
          <Picture name={bot.name} url={bot.avatarUrl} face={bot.face} />
          <div className="dash-bot-text">
            <div className="dash-bot-id">
              <Tip text={name => isCut(name) ? { main: bot.name, side: tipSide(name), past: name.closest(".dash-bot") } : null}><span className="dash-bot-name">{bot.name}</span></Tip>
              <span className="dash-app-tag">{t("APP")}</span>
            </div>
            {/* In the side list only (index.css): a quiet second line, so the name has the whole first line. Narrow, Edit is in the viewer's sheet. */}
            {onEdit ? <button type="button" className="dash-edit dash-focus" onClick={onEdit}>{t("Edit")}</button> : null}
          </div>
        </div>
        <ServerControl servers={servers} server={server} onServer={onServer} />
        {viewer ? onEdit || onSignOut
          ? <ViewerMenu viewer={viewer} botName={bot.name} container={root} onEdit={onEdit} onSignOut={onSignOut} />
          : <span className="dash-viewer-pic"><Picture name={viewer.name} url={viewer.avatarUrl} /></span> : null}
      </div>
      <nav ref={nav} className="dash-pages" aria-label={t("Pages")}>
        <div ref={row} className="dash-pages-row" data-fade={fade ? "end" : undefined}>
          {groups.map((group, index) => <div key={group.key} className="dash-nav-group">
            {index > 0 ? <div className="dash-nav-sep" aria-hidden="true" /> : null}
            {group.heading ? <h2 className="dash-nav-heading">{group.heading}</h2> : null}
            {group.pages.map(item => <Tip key={item.id} text={button => pageTip(item, button)}>
              <button type="button" className="dash-nav-item dash-focus-in" aria-current={item.id === page ? "page" : undefined} onClick={() => onPage(item.id)}>
                {item.access === "guildAdmin" ? <Shield className="dash-nav-shield" role="img" aria-label={t("Admins only")} /> : null}
                <span className="dash-nav-title">{item.title}</span>
                {item.unpublished ? <span className="dash-pill">{t("Not live yet")}</span> : null}
              </button>
            </Tip>)}
          </div>)}
          {tabsEnd ? <div className="dash-nav-end">{tabsEnd}</div> : null}
        </div>
      </nav>
      {made("dash-made-side")}
      {viewer ? <div className="dash-viewer">
        <Picture name={viewer.name} url={viewer.avatarUrl} />
        <div className="dash-viewer-id">
          <Tip text={name => isCut(name) ? { main: viewer.name, side: "top" } : null}><div className="dash-viewer-name">{viewer.name}</div></Tip>
          {viewer.role ? <div className="dash-viewer-role">{viewer.role}</div> : null}
        </div>
        {/* The tip is on a wrapper, not the button, so a screen reader does not hear "Sign out" twice. */}
        {onSignOut ? <Tip text={() => ({ main: t("Sign out"), side: "top" })}>
          <span className="inline-flex flex-none rounded-md">
            <button type="button" className="dash-icon-btn dash-focus" aria-label={t("Sign out")} onClick={onSignOut}><LogOut aria-hidden="true" /></button>
          </span>
        </Tip> : null}
      </div> : null}
      <div className="dash-main">
        <div className="dash-content">
          {/* The unsaved changes bar of whatever the page holds comes after the footer and sticks to the bottom. */}
          <UnsavedBarRoom>
            {note ? <div className="dash-note">{note}</div> : null}
            <div className="dash-body">{children}</div>
            <footer className="dash-foot">{made("")}</footer>
          </UnsavedBarRoom>
        </div>
      </div>
    </div>
  </div>;
}

/** More than one server: a menu. One: its name, no menu. None: nothing. */
function ServerControl({ servers, server, onServer }: { servers: readonly FrameServer[]; server: string | null; onServer?: (id: string) => void }) {
  const { t } = useI18n();
  const current = servers.find(item => item.id === server) ?? (servers.length === 1 ? servers[0] : undefined);
  const pick = useRef<HTMLButtonElement>(null);
  const [align, setAlign] = useState<"start" | "end">("start");
  // The server's whole name while it is cut short: beside the side list, under the top bar's button (index.css).
  const whole = (on: HTMLElement): TipText | null => current && isCut(on.querySelector(".dash-server-name")) ? { main: current.name, side: tipSide(on) } : null;
  // A cut name in the menu: its tip opens beside the menu, on the side with the room for it, so it covers no row.
  // With room on neither side (a narrow window), over the row.
  const rowTip = (item: FrameServer, name: HTMLElement): TipText | null => {
    if (!isCut(name)) return null;
    const menu = name.closest(".dash-menu"), box = menu?.getBoundingClientRect();
    const side = !box ? "top" : window.innerWidth - box.right >= TIP_ROOM ? "right" : box.left >= TIP_ROOM ? "left" : "top";
    return { main: item.name, side, past: menu };
  };
  if (servers.length < 2 || !onServer) {
    if (!current) return null;
    return <div className="dash-server" role="group" aria-label={t("Server")}>
      <Tip text={whole}><div className="dash-server-static"><ServerIcon server={current} /><span className="dash-server-name">{current.name}</span></div></Tip>
    </div>;
  }
  // The menu shares an edge with its button: the right one where the button sits in the right half of the frame (the
  // top bar), the left one in the side list. A menu wider than its button then never hangs off both of its edges.
  const place = (open: boolean) => {
    const button = pick.current, frame = button?.closest(".dash-frame");
    if (!open || !button || !frame) return;
    const at = button.getBoundingClientRect(), box = frame.getBoundingClientRect();
    setAlign(at.left + at.width / 2 > box.left + box.width / 2 ? "end" : "start");
  };
  return <div className="dash-server" role="group" aria-label={t("Server")}>
    <DropdownMenu.Root onOpenChange={place}>
      <Tip text={whole}>
        <DropdownMenu.Trigger ref={pick} className="dash-server-pick dash-focus-in">
          {current ? <ServerIcon server={current} /> : null}
          <span className="dash-server-name">{current ? current.name : t("Choose a server")}</span>
          <ChevronDown className="dash-server-chevron" aria-hidden="true" />
        </DropdownMenu.Trigger>
      </Tip>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="dash-menu" align={align} sideOffset={4} collisionPadding={8}>
          <DropdownMenu.RadioGroup value={current?.id ?? ""} onValueChange={onServer}>
            {servers.map(item => <DropdownMenu.RadioItem key={item.id} value={item.id} className="dash-menu-item">
              <ServerIcon server={item} />
              {/* The tip is on the name, never the row: the row's highlight and focus are the menu's. */}
              <Tip inMenu text={name => rowTip(item, name)}><span className="dash-server-name">{item.name}</span></Tip>
              <DropdownMenu.ItemIndicator asChild><Check aria-hidden="true" /></DropdownMenu.ItemIndicator>
            </DropdownMenu.RadioItem>)}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  </div>;
}

/** Narrow: the viewer's picture opens a sheet from the bottom of the frame with what they can do. */
function ViewerMenu({ viewer, botName, container, onEdit, onSignOut }: { viewer: FramePerson; botName: string; container: HTMLElement | null; onEdit?: () => void; onSignOut?: () => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const run = (action: () => void) => () => { setOpen(false); action(); };
  return <Dialog.Root open={open} onOpenChange={setOpen}>
    <Dialog.Trigger className="dash-viewer-pic dash-focus" aria-label={viewer.name}><Picture name={viewer.name} url={viewer.avatarUrl} /></Dialog.Trigger>
    <Dialog.Portal container={container}>
      <Dialog.Overlay className="dash-sheet-dim" />
      <Dialog.Content className="dash-sheet" aria-describedby={undefined}>
        <div className="dash-sheet-grab" aria-hidden="true" />
        <div className="dash-sheet-head">
          <Picture name={viewer.name} url={viewer.avatarUrl} />
          <div className="min-w-0">
            <Dialog.Title className="dash-sheet-name">{viewer.name}</Dialog.Title>
            {viewer.role ? <div className="dash-sheet-role">{viewer.role}</div> : null}
          </div>
        </div>
        <div className="dash-sheet-list">
          {onEdit ? <button type="button" className="dash-sheet-row dash-focus-in" onClick={run(onEdit)}><Pencil aria-hidden="true" /><span className="min-w-0 truncate">{t("Edit {name}", { name: botName })}</span></button> : null}
          {onSignOut ? <button type="button" className="dash-sheet-row dash-focus-in" onClick={run(onSignOut)}><LogOut aria-hidden="true" /><span className="min-w-0 truncate">{t("Sign out")}</span></button> : null}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
