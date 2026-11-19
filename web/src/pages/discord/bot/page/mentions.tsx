import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { PageMentions } from "@/api/pages";
import type { DataState } from "./host";

/**
 * The names a Message's mentions show (docs/design/pages.md, Kit 3; spec 6). They come from the server with a fetch's
 * answer (`mentions`), never from the bot's data, so a bot can't make `<@id>` say another name. A part's names are its
 * own fetches' and those of every block around it (a List's rows read the List's fetch), merged: an id names the same
 * person, role or channel whichever fetch answered it.
 */

const NONE: PageMentions = {};
export const MentionsContext = createContext<PageMentions>(NONE);
export const useMentions = () => useContext(MentionsContext);
/**
 * Kit 5: what is drawn inside names no one (a `<Modal>`'s text: no lookups, no name paths). A mention there is a
 * plain pill of its kind ("@member", "@role", "#channel"), never a name, whatever names the answers around it brought.
 */
export const NamelessContext = createContext(false);

/** `b`'s names over `a`'s. The same object when there is nothing to add, so a part's names keep their identity. */
export function mergeMentions(a: PageMentions, b: PageMentions | undefined): PageMentions {
  if (!b || (!b.users && !b.roles && !b.channels)) return a;
  if (a === NONE) return b;
  return {
    users: a.users || b.users ? { ...a.users, ...b.users } : undefined,
    roles: a.roles || b.roles ? { ...a.roles, ...b.roles } : undefined,
    channels: a.channels || b.channels ? { ...a.channels, ...b.channels } : undefined,
  };
}

/** The names of these fetches' answers, for what is drawn inside. */
export function MentionsScope({ states, indexes, children }: { states: ReadonlyMap<number, DataState>; indexes: readonly number[]; children: ReactNode }) {
  const outer = useMentions();
  const answered = indexes.map(index => {
    const state = states.get(index);
    return state?.status === "ready" ? state.mentions : undefined;
  });
  // Recomputed only when an answer's names change, not on every render of the block.
  const merged = useMemo(() => answered.reduce<PageMentions>((all, one) => mergeMentions(all, one), outer), [outer, ...answered]); // eslint-disable-line react-hooks/exhaustive-deps
  // Always a provider, so what is inside never remounts when an answer brings names.
  return <MentionsContext.Provider value={merged}>{children}</MentionsContext.Provider>;
}
