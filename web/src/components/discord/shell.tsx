import { useMatches, useMatchRoute } from "@tanstack/react-router";
import { createContext, useContext, type ReactNode } from "react";
import type { Me } from "@/api";
import { useMe } from "@/api/queries";
import { cn } from "@/lib/utils";
import { Rail } from "./rail";

const InShell = createContext(false);

/** Inside the Discord-style shell, whose rail has the account menu and the way home: a page's own header steps aside. */
export const useInShell = () => useContext(InShell);

/**
 * The Discord-style UI's frame (docs/discord-ui.md): the rail on the left, the page on the right. The page scrolls the
 * window as it always has; the rail stays put beside it.
 */
export function DiscordShell({ me, children }: { me: Me; children: ReactNode }) {
  // On phones the create flow is a full-screen sheet, without the rail.
  const making = !!useMatchRoute()({ to: "/new", includeSearch: false });
  return (
    <InShell.Provider value={true}>
      <div className="flex min-h-dvh">
        <Rail me={me} className={cn("sticky top-0 h-dvh self-start", making && "max-md:hidden")} />
        <div className="min-w-0 flex-1">{children}</div>
        {/* The page's edge beside the rail, as in Discord: a hairline down its left and along its top, rounded where
            they meet. Drawn over the page, so it takes no room and stays put while the page scrolls. */}
        <div aria-hidden className={cn("pointer-events-none fixed inset-y-0 right-0 left-[72px] z-40 rounded-tl-[12px] border-t border-l", making && "max-md:hidden")} />
      </div>
    </InShell.Provider>
  );
}

/**
 * Signed-in pages (routes with `staticData.shell`) inside the shell. It wraps them all from the root, so the rail stays
 * mounted, and keeps its focus, as you move between them. Signed out, loading, or on a page outside it, they show as
 * they are.
 */
export function DiscordLayout({ children }: { children: ReactNode }) {
  const me = useMe();
  const shell = useMatches({ select: (matches) => matches.some((match) => match.staticData.shell) });
  return me.data && shell ? <DiscordShell me={me.data}>{children}</DiscordShell> : children;
}
