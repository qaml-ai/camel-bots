import type { ReactNode } from "react";

/** Who a page is for. Missing: not known yet, shown as a page for everyone. */
export type FrameAccess = "owner" | "guildAdmin" | "member";
/** A page in the dashboard's list. `unpublished`: only in the draft, not live yet. */
export type FramePage = { id: string; title: string; access?: FrameAccess; unpublished?: boolean };
export type FrameServer = { id: string; name: string; iconUrl?: string | null };
/** The person looking. `role` is the line under their name ("Owner", "Admin", "Member"), already translated. */
export type FramePerson = { name: string; avatarUrl?: string | null; role?: string };

/**
 * The dashboard around a page: the bot's name, the server menu, the list of pages and the person looking, with the
 * page itself as `children`. It lays itself out by its own width (a container, never the window): a side list when
 * wide, a top bar with a row of page tabs when narrow, as in the preview window and on a phone.
 *
 * These props are what the preview window, the owner's Dashboard tab and the full-size view are written against.
 * New optional props are fine. Renaming or removing one is not.
 */
export type DashboardFrameProps = {
  bot: { name: string; avatarUrl?: string | null };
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
  children: ReactNode;
};

/** A plain stand-in until the real frame lands: same props, no look yet. */
export function DashboardFrame({ bot, pages, page, onPage, tabsEnd, note, children }: DashboardFrameProps) {
  return <div className="grid gap-4">
    <div className="flex flex-wrap items-center gap-2">
      <span className="font-semibold text-dc-strong">{bot.name}</span>
      <nav className="flex flex-wrap items-center gap-1">
        {pages.map(item => <button key={item.id} type="button" aria-current={item.id === page ? "page" : undefined} onClick={() => onPage(item.id)}>{item.title}</button>)}
        {tabsEnd}
      </nav>
    </div>
    {note}
    {children}
  </div>;
}
