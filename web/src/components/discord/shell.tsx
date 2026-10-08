import { useMatches, useMatchRoute } from "@tanstack/react-router";
import { createContext, useContext, type ReactNode } from "react";
import { useBots, useMe } from "@/api/queries";
import { cn } from "@/lib/utils";
import { Rail } from "./rail";

const InShell = createContext(false);

/** Inside the Discord-style shell, whose rail has the account menu and the way home: a page's own header steps aside. */
export const useInShell = () => useContext(InShell);

/**
 * The Discord-style UI's frame (docs/discord-ui.md): the rail on the left, the page on the right, for signed-in pages
 * (routes with `staticData.shell`). The page scrolls the window as it always has; the rail stays put beside it.
 *
 * It wraps every page from the root, and always with the same elements, so the page keeps its place in the tree, and
 * isn't mounted again, when the rail comes or goes: as the signed-in person loads, on signing out, or a 401. Without the
 * rail its wrappers are `display: contents`, as if they weren't there.
 */
export function DiscordLayout({ children }: { children: ReactNode }) {
  const me = useMe();
  const shell = useMatches({ select: (matches) => matches.some((match) => match.staticData.shell) });
  const on = !!me.data && shell;
  // On phones the create flow is a full-screen sheet, without the rail. With no bots yet, it has no rail anywhere.
  const making = !!useMatchRoute()({ to: "/new", includeSearch: false });
  const bots = useBots(on);
  const aside = making && (bots.data?.length === 0 ? "hidden" : "max-md:hidden");
  return (
    <InShell.Provider value={on}>
      <div className={on ? "flex min-h-dvh" : "contents"}>
        {on ? <Rail me={me.data!} className={cn("sticky top-0 h-dvh self-start", aside)} /> : null}
        <div className={on ? "min-w-0 flex-1" : "contents"}>{children}</div>
        {/* The page's edge beside the rail, as in Discord: a hairline down its left and along its top, rounded where
            they meet. Drawn over the page, so it takes no room and stays put while the page scrolls. */}
        {on ? <div aria-hidden className={cn("pointer-events-none fixed inset-y-0 right-0 left-[72px] z-40 rounded-tl-[12px] border-t border-l", aside)} /> : null}
      </div>
    </InShell.Provider>
  );
}
