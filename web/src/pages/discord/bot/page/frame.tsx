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
/**
 * The person looking. `role` is the line under their name ("Owner", "Admin", "Member"), already translated. `tint`: the
 * colour behind their initial while they have no picture, for someone who has one colour everywhere (the test server's Sam).
 */
export type FramePerson = { name: string; avatarUrl?: string | null; role?: string; tint?: string };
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
  /**
   * Where the server menu sits, in its place: the Discord Activity's "Switch bot" (an Activity is in one server). It
   * brings its own `dash-server` box.
   */
  serverSlot?: ReactNode;
  viewer?: FramePerson | null;
  /** The owner's "Edit": opens the chat with camel-builder. Missing: no Edit. */
  onEdit?: () => void;
  /**
   * "Sign out", for someone who came from the bot's public page: an icon after the viewer in the side list, a row of
   * the viewer's sheet when narrow. Missing: none.
   */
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
function Picture({ name, url, face, tint, letters = 1, className }: { name: string; url?: string | null; face?: FrameFace; tint?: string; letters?: number; className?: string }) {
  const [broken, setBroken] = useState<string | null>(null);
  if (url && broken !== url) return <span className={cn("dash-pic", className)} aria-hidden="true"><img src={url} alt="" referrerPolicy="no-referrer" onError={() => setBroken(url)} /></span>;
  if (face) return <span className={cn("dash-pic dash-pic-emoji", className)} style={face.color ? { background: face.color } : undefined} aria-hidden="true">{face.emoji}</span>;
  return <span className={cn("dash-pic", tint && "text-white", className)} style={tint ? { background: tint } : undefined} aria-hidden="true">{initials(name, letters)}</span>;
}
/** The person looking, in their own colour when they have one. */
const Person = ({ viewer }: { viewer: FramePerson }) => <Picture name={viewer.name} url={viewer.avatarUrl} tint={viewer.tint} />;
/**
 * A tip in the side list opens beside the list: 8px outside its edge (the 248px line), however far inside that edge
 * its own element ends. The pages' box is the list's column. Anywhere else (index.css says which): under, as usual.
 */
const besideList = (on: Element): Pick<TipText, "side" | "past" | "gap"> =>
  tipSide(on) === "right" ? { side: "right", past: on.closest(".dash-app")?.querySelector(":scope > .dash-pages"), gap: 8 } : {};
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

function Frame({ bot, pages, page, onPage, servers = [], server = null, onServer, serverSlot, viewer, onEdit, onSignOut, tabsEnd, note, pagesOnTop, className, children }: DashboardFrameProps) {
  const { t } = useI18n();
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  // Round 5: the page's unsaved changes bar, docked under the page area.
  const [dock, setDock] = useState<HTMLDivElement | null>(null);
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

  // Keep the open page's tab in view. Only the row (narrow) or the list (wide) moves, never the window. It moves when
  // another page opens or the pages themselves change, never because the same pages came again as a new list (the
  // chat's window draws again with every word camel-builder writes): a row scrolled by hand stays where it was put.
  const ids = pages.map(item => item.id).join("\n");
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
  }, [page, ids]);

  const of = (access: FrameAccess) => pages.filter(item => (item.access ?? "member") === access);
  const groups: Group[] = pages.some(item => item.access)
    ? [
      { key: "member", heading: t("For everyone"), pages: of("member") },
      { key: "guildAdmin", heading: t("For admins"), pages: of("guildAdmin") },
      { key: "owner", heading: t("Only you"), pages: of("owner") },
    ].filter(group => group.pages.length)
      // A lone group of pages for everyone has no heading: there is no other group to tell it from. A lone "For
      // admins" or "Only you" still says who can open it.
      .map((group, _, all) => all.length === 1 && group.key === "member" ? { ...group, heading: null } : group)
    // No pages at all: no group, so what ends the list (tabsEnd) comes first, with no rule above it.
    : pages.length ? [{ key: "all", heading: null, pages }] : [];
  const made = (extra: string) => <a className={cn("dash-made dash-focus", extra)} href={MADE_WITH_URL} target="_blank" rel="noreferrer">{t("Made with camelAI")}</a>;
  // A page's tip: its whole name while that is cut short, and "Admins only" where the shield stands for those words
  // (the side list has the heading). index.css says which side it opens on: beside a list row, under a tab.
  const pageTip = (item: FramePage, button: HTMLElement): TipText | null => {
    const admins = button.querySelector(".dash-nav-shield")?.getClientRects().length ? t("Admins only") : undefined;
    if (isCut(button.querySelector(".dash-nav-title"))) return { main: item.title, sub: admins, ...besideList(button) };
    return admins ? { main: admins, ...besideList(button) } : null;
  };

  return <div ref={setRoot} className={cn("dash-frame", pagesOnTop && "dash-frame-tabs", className)}>
    <div className="dash-app">
      <div className="dash-top">
        <div className="dash-bot">
          <Picture name={bot.name} url={bot.avatarUrl} face={bot.face} />
          <div className="dash-bot-text">
            <div className="dash-bot-id">
              <Tip text={name => isCut(name) ? { main: bot.name, ...besideList(name) } : null}><span className="dash-bot-name">{bot.name}</span></Tip>
              <span className="dash-app-tag">{t("APP")}</span>
            </div>
            {/* In the side list only (index.css): a pencil and a quiet word on a second line, so the name has the whole first line. Its tip says where it goes. Narrow, Edit is in the viewer's sheet. */}
            {onEdit ? <Tip text={on => ({ main: t("Ask camel-builder to change {value1}", { value1: bot.name }), ...besideList(on) })}>
              <button type="button" className="dash-edit dash-focus" onClick={onEdit}><Pencil aria-hidden="true" />{t("Edit")}</button>
            </Tip> : null}
          </div>
        </div>
        {serverSlot ?? <ServerControl servers={servers} server={server} onServer={onServer} />}
        {viewer ? onEdit || onSignOut
          ? <ViewerMenu viewer={viewer} botName={bot.name} container={root} onEdit={onEdit} onSignOut={onSignOut} />
          : <span className="dash-viewer-pic"><Person viewer={viewer} /></span> : null}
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
        <Person viewer={viewer} />
        <div className="dash-viewer-id">
          <Tip text={name => isCut(name) ? { main: viewer.name, side: "top" } : null}><div className="dash-viewer-name">{viewer.name}</div></Tip>
          {viewer.role ? <div className="dash-viewer-role">{viewer.role}</div> : null}
        </div>
        {onSignOut ? <Tip text={() => ({ main: t("Sign out"), side: "top" })}>
          <button type="button" className="dash-signout dash-focus" aria-label={t("Sign out")} onClick={onSignOut}><LogOut aria-hidden="true" /></button>
        </Tip> : null}
      </div> : null}
      <div className="dash-main-box">
        <div className="dash-main">
          <div className="dash-content">
            {/* The unsaved changes bar of whatever the page holds is docked under the page area (round 5, the probe):
                the page scrolls above it, so it never lies over a Form's own Save. */}
            <UnsavedBarRoom room={dock}>
              {note ? <div className="dash-note">{note}</div> : null}
              <div className="dash-body">{children}</div>
              <footer className="dash-foot">{made("")}</footer>
            </UnsavedBarRoom>
          </div>
        </div>
        <div className="dash-content dash-dock"><div ref={setDock} className="dash-save-slot dash-page-dock" /></div>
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
  const [fit, setFit] = useState(false);
  // The server's whole name while it is cut short: beside the side list, under the top bar's button (index.css).
  const whole = (on: HTMLElement): TipText | null => current && isCut(on.querySelector(".dash-server-name")) ? { main: current.name, ...besideList(on) } : null;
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
  // In the side list (index.css marks it, as it does for the tips) the menu is exactly as wide as its button, so it
  // stays inside the list.
  const place = (open: boolean) => {
    const button = pick.current, frame = button?.closest(".dash-frame");
    if (!open || !button || !frame) return;
    const at = button.getBoundingClientRect(), box = frame.getBoundingClientRect();
    setAlign(at.left + at.width / 2 > box.left + box.width / 2 ? "end" : "start");
    setFit(tipSide(button) === "right");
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
        <DropdownMenu.Content className={cn("dash-menu", fit && "dash-menu-fit")} align={align} sideOffset={4} collisionPadding={8}>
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
    <Dialog.Trigger className="dash-viewer-pic dash-focus" aria-label={viewer.name}><Person viewer={viewer} /></Dialog.Trigger>
    <Dialog.Portal container={container}>
      <Dialog.Overlay className="dash-sheet-dim" />
      <Dialog.Content className="dash-sheet" aria-describedby={undefined}>
        <div className="dash-sheet-grab" aria-hidden="true" />
        <div className="dash-sheet-head">
          <Person viewer={viewer} />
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
