import type { Api } from "../contract";
import { ApiError, type BotHistoryChange, type HistoryPerson } from "../types";
import { ME } from "./db";
import { mockSharingOf } from "./sharing";

/**
 * A bot's history (GET /api/bots/:id/history), made up from its name: a week of changes by you, Sam (an editor once
 * it's shared: `?mockShared=<id>`), Kai (who manages a server it's in) and an automatic template update.
 * `?mockHistory=busy`: 150+ over three weeks, with a stranger who joined by a link, renamed it and changed its
 * picture before being removed (as on 2026-11-09); `empty`: nothing in 90 days; `error`: it doesn't load. As the
 * server: 50 a page, newest first; an editor (`&mockRole=collaborator`) sees no invites and no secret names.
 * `?mockTransfer=outgoing` or `incoming` (./sharing) adds the transfer that waits; `?mockHistory=transfers` is a bot
 * Sam made and gave you, which you then tried to give back: each of the four transfer rows.
 */
const PAGE = 50;
const MINUTE = 60_000;
const DAY = 86_400_000;

type Draft = Omit<BotHistoryChange, "id" | "at"> & { ago: number };

export function mockHistory(latency: () => Promise<unknown>, bots: () => Array<{ id: string; name: string }>, search: string): Pick<Api, "botHistory"> {
  const mode = new URLSearchParams(search).get("mockHistory");
  const cache = new Map<string, BotHistoryChange[]>();
  const changesOf = (id: string) => {
    let changes = cache.get(id);
    if (!changes) {
      const bot = bots().find((entry) => entry.id === id);
      if (!bot) throw new ApiError(404, "not_found", "No such bot");
      const waiting = mockSharingOf(id)?.transfer?.direction ?? null;
      changes = mode === "empty" ? [] : mode === "transfers" ? handedOver(bot.name) : made(bot.name, mockSharingOf(id)?.role === "collaborator", mode === "busy", waiting);
      cache.set(id, changes);
    }
    return changes;
  };
  return {
    async botHistory(id, cursor) {
      await latency();
      if (mode === "error") throw new ApiError(500, "internal", "Something went wrong");
      const all = changesOf(id);
      const start = cursor ? all.findIndex((change) => Number(change.id) < Number(cursor)) : 0;
      const items = start < 0 ? [] : all.slice(start, start + PAGE);
      return { items, nextCursor: start >= 0 && start + PAGE < all.length ? items.at(-1)!.id : null };
    },
  };
}

/** The changes, newest first, numbered as the server's rows are. */
function made(name: string, editor: boolean, busy: boolean, waiting: "outgoing" | "incoming" | null = null): BotHistoryChange[] {
  const person = (fields: Omit<HistoryPerson, "you" | "avatarUrl">, you = false): HistoryPerson => ({ ...fields, avatarUrl: null, you });
  // Whose bot it is: yours, or (as an editor) Sam's.
  const you = person({ name: ME.name, username: ME.username, role: editor ? "editor" : "owner" }, true);
  // The other person: Sam, or (receiving a transfer, where you are Sam: ./sharing) Rowan, the owner.
  const sam = ME.username === "sam_rolls"
    ? person({ name: "Rowan", username: "rowan", role: editor ? "owner" : "editor" })
    : person({ name: "Sam", username: "sam_rolls", role: editor ? "owner" : "editor" });
  const kai = person({ name: "Kai", username: "kai_plays", role: null });
  const nova = person({ name: "nova ✦", username: "nova_tt", role: null });
  const owner = editor ? sam : you;
  const at = (days: number, hours = 0, minutes = 0) => days * DAY + hours * 3_600_000 + minutes * MINUTE;
  // Who joined as an editor, when: Sam a day ago, or you (as Sam's editor) two days ago, as the Editors tab says.
  const joiner = editor ? you : sam;
  const joined = editor ? at(2) : at(1);
  // A busy bot's releases before these: 14 of them.
  const v = (version: number) => version + (busy ? 14 : 0);
  const drafts: Draft[] = [
    { ago: at(6, 5), by: owner, via: "camel-builder", kind: "created", detail: { name } },
    ...saves(owner, "camel-builder", at(6, 4, 40), 5),
    { ago: at(6, 4), by: owner, via: "web", kind: "released", detail: { version: v(1) } },
    { ago: at(5, 22), by: owner, via: "web", kind: "channel_added", detail: { server: "Dice Goblins", channel: "dice-tower" } },
    { ago: at(5, 21), by: owner, via: "web", kind: "secret_set", detail: { secret: "DICE_API_KEY" } },
    { ago: at(3, 8), by: owner, via: "web", kind: "picture", detail: { emoji: { from: "🎲", to: "🔎" } } },
    { ago: at(1, 4), by: owner, via: "camel-builder", kind: "voice", detail: { voice: { from: "rachel", to: "roger" } } },
    { ago: at(1, 3), by: kai, via: "web", kind: "settings", detail: { server: "Kai's Hangout", fields: ["Welcome message", "Roll channel"], manager: true } },
    { ago: joined + at(0, 1), by: owner, via: "web", kind: "invite_made", detail: { username: joiner.username } },
    { ago: joined, by: joiner, via: "web", kind: "editor_joined", detail: {} },
    ...saves(joiner, "manager", at(0, 9), 3),
    { ago: at(0, 8, 30), by: joiner, via: "web", kind: "released", detail: { version: v(2), label: "Roll again button" } },
    { ago: at(0, 5), by: joiner, via: "web", kind: "renamed", detail: { name: { from: name, to: `${name}-dice` } } },
    ...saves(owner, "camel-builder", at(0, 2, 10), 2),
    { ago: at(0, 1, 50), by: null, via: null, kind: "released", detail: { version: v(3), templateUpdate: true } },
    { ago: at(0, 0, 12), by: owner, via: "web", kind: "channel_added", detail: { server: "Cozy Corner", channel: "general" } },
  ];
  if (busy) drafts.push(...crowd(name, { kai, nova, owner }));
  // The transfer that waits, sent an hour ago (./sharing): to Sam, or (as Sam's editor) to you.
  if (waiting) drafts.push({ ago: at(0, 1), by: owner, via: "web", kind: "transfer_sent", detail: { editor: waiting === "outgoing" ? sam : you } });
  const shown = drafts
    // As the server: an editor sees no invites, and no secret's name.
    .filter((draft) => !editor || (draft.kind !== "invite_made" && draft.kind !== "invite_cancelled"))
    .map((draft) => (editor && (draft.kind === "secret_set" || draft.kind === "secret_removed") ? { ...draft, detail: {} } : draft))
    .sort((a, b) => b.ago - a.ago);
  const now = Date.now();
  return shown.map((draft, index) => {
    const { ago, ...change } = draft;
    return { ...change, id: String(1000 + index), at: new Date(now - ago).toISOString() };
  }).reverse();
}

/**
 * Sam made it and gave it to you two weeks ago, and Sam edits it. This week you tried to give it back: you canceled
 * the first transfer, and Sam declined the second. Its owner's view, as the Editors tab's.
 */
function handedOver(name: string): BotHistoryChange[] {
  const you: HistoryPerson = { name: ME.name, username: ME.username, avatarUrl: null, you: true, role: "owner" };
  const sam: HistoryPerson = { name: "Sam", username: "sam_rolls", avatarUrl: null, you: false, role: "editor" };
  const at = (days: number, hours = 0) => days * DAY + hours * 3_600_000;
  const drafts: Draft[] = [
    { ago: at(15, 5), by: sam, via: "camel-builder", kind: "created", detail: { name } },
    { ago: at(15, 4), by: sam, via: "web", kind: "released", detail: { version: 1 } },
    { ago: at(14, 2), by: sam, via: "web", kind: "invite_made", detail: { username: ME.username } },
    { ago: at(14, 1), by: you, via: "web", kind: "editor_joined", detail: {} },
    // Only ever sent on the website: camel-builder can't send one.
    { ago: at(13, 3), by: sam, via: "web", kind: "transfer_sent", detail: { editor: you } },
    { ago: at(13, 1), by: you, via: "web", kind: "owner_changed", detail: { editor: sam } },
    { ago: at(6, 5), by: you, via: "web", kind: "released", detail: { version: 2 } },
    { ago: at(3, 2), by: you, via: "web", kind: "transfer_sent", detail: { editor: sam } },
    { ago: at(3, 1), by: you, via: "web", kind: "transfer_cancelled", detail: { editor: sam } },
    { ago: at(2, 4), by: you, via: "web", kind: "transfer_sent", detail: { editor: sam } },
    { ago: at(2, 2), by: sam, via: "web", kind: "transfer_declined", detail: { editor: you } },
  ];
  const now = Date.now();
  return drafts.sort((a, b) => a.ago - b.ago).map(({ ago, ...change }, index) => ({ ...change, id: String(2000 - index), at: new Date(now - ago).toISOString() }));
}

/** `count` code changes one after another, a few minutes apart, ending at `ago`. */
function saves(by: HistoryPerson, via: Draft["via"], ago: number, count: number): Draft[] {
  return Array.from({ length: count }, (_, index) => ({ ago: ago + index * 4 * MINUTE, by, via, kind: "code_saved", detail: {} }));
}

/** Two busy weeks before that: building every day, releases 1 to 14, settings in two servers; and a stranger let in by a link. */
function crowd(name: string, people: Record<"kai" | "nova" | "owner", HistoryPerson>): Draft[] {
  const { kai, nova, owner } = people;
  const drafts: Draft[] = [];
  const hour = 3_600_000;
  for (let day = 7; day < 21; day++) {
    const base = day * DAY;
    const version = 21 - day;
    drafts.push(...saves(owner, "camel-builder", base + 9 * hour, 2 + (day % 4)));
    drafts.push({ ago: base + 8 * hour, by: owner, via: "web", kind: "released", detail: { version } });
    if (day % 3 === 0) drafts.push({ ago: base + 6 * hour, by: kai, via: "web", kind: "settings", detail: { server: "Kai's Hangout", fields: ["Roll channel"], manager: true } });
    if (day % 4 === 1) drafts.push({ ago: base + 5 * hour, by: owner, via: "web", kind: "settings", detail: { server: "Dice Goblins", fields: ["Max dice", "Show totals"] } });
    if (day % 5 === 2) drafts.push({ ago: base + 4 * hour, by: owner, via: "web", kind: "version_label", detail: { version, label: "Leaderboard" } });
    if (day === 12) drafts.push({ ago: base + 3 * hour, by: owner, via: "web", kind: "webhook_added", detail: { webhook: "orders" } });
    if (day === 15) drafts.push({ ago: base + 3 * hour, by: owner, via: "web", kind: "safety_limits", detail: { raised: "40 deleted messages a minute" } });
    if (day === 17) drafts.push({ ago: base + 2 * hour, by: owner, via: "web", kind: "look", detail: { fields: ["displayName", "bio"], displayName: { from: null, to: "Mochi" } } });
    if (day === 19) drafts.push({ ago: base + 7 * hour, by: owner, via: "web", kind: "rolled_back", detail: { version, copyOf: 1 } });
  }
  // The stranger (a link posted in public): joined, renamed it, changed its picture and look, and was removed.
  const raid = 2 * DAY + 20 * hour;
  drafts.push(
    { ago: raid + 40 * MINUTE, by: owner, via: "web", kind: "invite_made", detail: { username: "nova_tt" } },
    { ago: raid + 30 * MINUTE, by: nova, via: "web", kind: "editor_joined", detail: {} },
    { ago: raid + 28 * MINUTE, by: nova, via: "web", kind: "renamed", detail: { name: { from: name, to: "raided-by-nova" } } },
    { ago: raid + 27 * MINUTE, by: nova, via: "web", kind: "picture", detail: { uploaded: "added" } },
    { ago: raid + 25 * MINUTE, by: nova, via: "web", kind: "look", detail: { fields: ["displayName", "bio", "avatar"], displayName: { from: "Mochi", to: "free nitro" } } },
    { ago: raid + 20 * MINUTE, by: nova, via: "web", kind: "channel_removed", detail: { server: "Dice Goblins", channel: "dice-tower", leftServer: true } },
    { ago: raid + 5 * MINUTE, by: owner, via: "web", kind: "editor_removed", detail: { editor: nova } },
    { ago: raid, by: owner, via: "web", kind: "renamed", detail: { name: { from: "raided-by-nova", to: name } } },
  );
  return drafts;
}
