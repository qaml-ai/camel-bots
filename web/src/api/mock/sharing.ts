import type { Api } from "../contract";
import { ApiError, type BotSharing } from "../types";
import { ME } from "./db";

/**
 * Shared bots in the mock (src/api/sharing.ts on the server): a bot shared, its invite link, who joined. Kept in this
 * tab only. `?mockShared=<bot id>` starts with that bot shared, with one collaborator and some activity.
 */
interface MockShare { invite: { id: string; createdAt: string; expiresAt: string; joined: number } | null; collaborators: BotSharing["collaborators"] }

const PEOPLE = [{ id: "200000000000000002", name: "Sam", avatarUrl: null, joinedAt: new Date(Date.now() - 86_400_000).toISOString() }];

/** The mock's shared bots, by id: kept in this tab only. */
const shares = new Map<string, MockShare>();

/** A bot's `sharing` as the server lists it (src/api/bots.ts): the signed-in person owns every shared bot in the mock. */
export const mockSharingOf = (id: string) => shares.has(id) ? { role: "owner" as const, owner: ME.id, ownerName: ME.name } : undefined;

export function mockSharing(latency: () => Promise<unknown>, bots: () => Array<{ id: string; name: string; avatarEmoji: string }>, search: string): Pick<Api, "sharing" | "setShared" | "invite" | "revokeInvite" | "removeCollaborator" | "botActivity" | "invitation" | "joinBot"> {
  const seeded = new URLSearchParams(search).get("mockShared");
  if (seeded) shares.set(seeded, { invite: null, collaborators: [...PEOPLE] });
  const bot = (id: string) => {
    const found = bots().find((entry) => entry.id === id);
    if (!found) throw new ApiError(404, "not_found", "No such bot");
    return found;
  };
  const view = (id: string): BotSharing => {
    bot(id);
    const share = shares.get(id);
    return { bot: id, shared: !!share, role: "owner", owner: { id: ME.id, name: ME.name }, collaborators: share?.collaborators ?? [], invite: share?.invite ?? null };
  };
  return {
    async sharing(id) { await latency(); return view(id); },
    async setShared(id, shared) {
      await latency();
      bot(id);
      if (shared && !shares.has(id)) shares.set(id, { invite: null, collaborators: [] });
      if (!shared) shares.delete(id);
      return view(id);
    },
    async invite(id) {
      await latency();
      bot(id);
      const share = shares.get(id) ?? { invite: null, collaborators: [] };
      const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
      share.invite = { id: `inv_${Date.now()}`, createdAt: new Date().toISOString(), expiresAt, joined: 0 };
      shares.set(id, share);
      return { url: `${window.location.origin}/join/mock-${id}-${"x".repeat(20)}`, expiresAt };
    },
    async revokeInvite(id) {
      await latency();
      const share = shares.get(id);
      if (share) share.invite = null;
      return view(id);
    },
    async removeCollaborator(id, user) {
      await latency();
      const share = shares.get(id);
      if (!share?.collaborators.some((person) => person.id === user)) throw new ApiError(404, "not_found", "They aren't working on this bot");
      share.collaborators = share.collaborators.filter((person) => person.id !== user);
    },
    async botActivity(id) {
      await latency();
      bot(id);
      if (!shares.has(id)) return { objective: null, briefs: [] };
      const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
      return {
        objective: "A dice bot with a leaderboard",
        briefs: [
          { id: "mb_2", status: "running", queuePosition: 1, requester: { id: PEOPLE[0]!.id, name: PEOPLE[0]!.name, avatarUrl: null }, summary: null, saved: false, releasedVersion: null, createdAt: at(2), endedAt: null },
          { id: "mb_1", status: "done", queuePosition: null, requester: { id: ME.id, name: ME.name, avatarUrl: null }, summary: "Added /roll with any number of sides.", saved: true, releasedVersion: null, createdAt: at(30), endedAt: at(26) },
        ],
      };
    },
    async invitation(token) {
      await latency();
      const id = /^mock-(.+)-x{20}$/.exec(token)?.[1];
      const found = id ? bots().find((entry) => entry.id === id) : undefined;
      if (!found || !shares.get(found.id)?.invite) throw new ApiError(404, "not_found", "This invite link doesn't work: it expired or was revoked. Ask the bot's owner for a new one.");
      return { bot: { id: found.id, name: found.name, avatarEmoji: found.avatarEmoji }, owner: { name: ME.name }, expiresAt: shares.get(found.id)!.invite!.expiresAt, joined: true };
    },
    async joinBot(token) {
      const invitation = await this.invitation(token);
      return view(invitation.bot.id);
    },
  };
}
