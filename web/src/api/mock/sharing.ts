import type { Api } from "../contract";
import { ApiError, type BotInvitation, type BotSharing } from "../types";
import { ME } from "./db";

/**
 * Named, one-use editor invites, kept in this tab. `?mockShared=<bot id>` starts shared, with Sam and some activity
 * (`&mockEditors=2`: Mia too); with `&mockRole=collaborator` it's Sam's bot instead, and you and Leo are its editors.
 * `?mockInvites=pending` adds an invite for leo_builds there (or on mochi), `ended` one for kit_rolls that ran out two
 * days ago (`pending,ended` both). `?mockInvite=<status>` previews any of the six invitation states with mochi's
 * details, for any token (`not_for_you_nouser`: one whose Discord username isn't known); Join works for ok. As on the server, the last editor leaving unshares the bot, and links that
 * ran out stay listed (`ended`) for 7 days.
 */
interface MockShare { shared: boolean; owner: BotSharing["owner"]; collaborators: BotSharing["collaborators"] }
interface MockInvite { bot: string; invite: BotSharing["invites"][number]; revoked: boolean; used: boolean }
const DAY = 86_400_000;
const PEOPLE = [
  { id: "200000000000000002", name: "Sam", username: "sam_rolls", avatarUrl: null, joinedAt: new Date(Date.now() - DAY).toISOString() },
  { id: "200000000000000004", name: "Mia", username: "mia_draws", avatarUrl: null, joinedAt: new Date(Date.now() - 4 * DAY).toISOString() },
];
/** How long a link that ran out stays listed, as the server's INVITE_DAYS.default. */
const ENDED_DAYS = 7;
const SAM = { id: PEOPLE[0]!.id, name: PEOPLE[0]!.name, username: PEOPLE[0]!.username, avatarUrl: null };
const me = () => ({ id: ME.id, name: ME.name, username: ME.username, avatarUrl: ME.avatarUrl ?? null });
const shares = new Map<string, MockShare>();

/** A bot's sharing in the bot list; pending invites alone do not share it. */
export const mockSharingOf = (id: string) => {
  const share = shares.get(id);
  return share?.shared ? { role: share.owner.id === ME.id ? "owner" as const : "collaborator" as const, owner: share.owner.id, ownerName: share.owner.name } : undefined;
};

type MockBot = { id: string; name: string; avatarEmoji: string; avatarColor?: string | null; picture?: string | null };
/** A bot as the invite shows it to the named person. */
const card = (found: MockBot) => ({ id: found.id, name: found.name, avatarEmoji: found.avatarEmoji, avatarColor: found.avatarColor ?? null, picture: found.picture ?? null });

export function mockSharing(latency: () => Promise<unknown>, bots: () => MockBot[], search: string): Pick<Api, "sharing" | "setShared" | "invite" | "editorInviteCard" | "cancelInvite" | "removeCollaborator" | "botActivity" | "invitation" | "joinBot"> {
  const params = new URLSearchParams(search);
  const seeded = params.get("mockShared");
  const screenshot = params.get("mockInvite");
  let screenshotJoined = false;
  const invites = new Map<string, MockInvite>();
  if (seeded && params.get("mockRole") === "collaborator") shares.set(seeded, {
    shared: true, owner: { ...SAM },
    collaborators: [
      { id: "200000000000000003", name: "Leo", username: "leo_builds", avatarUrl: null, joinedAt: new Date(Date.now() - 3 * DAY).toISOString() },
      { ...me(), joinedAt: new Date(Date.now() - 2 * DAY).toISOString() },
    ],
  });
  else if (seeded) shares.set(seeded, { shared: true, owner: me(), collaborators: PEOPLE.slice(0, params.get("mockEditors") === "2" ? 2 : 1).map(person => ({ ...person })) });
  if (screenshot === "ok" || screenshot === "joined") shares.set("bot_mochi", {
    shared: screenshot === "joined", owner: { ...SAM },
    collaborators: screenshot === "joined" ? [{ ...me(), joinedAt: new Date().toISOString() }] : [],
  });
  const bot = (id: string) => {
    const found = bots().find(entry => entry.id === id);
    if (!found) throw new ApiError(404, "not_found", "No such bot");
    return found;
  };
  const state = (id: string): MockShare => {
    bot(id);
    let share = shares.get(id);
    if (!share) { share = { shared: false, owner: me(), collaborators: [] }; shares.set(id, share); }
    return share;
  };
  const pending = (entry: MockInvite) => !entry.used && !entry.revoked && Date.parse(entry.invite.expiresAt) > Date.now();
  /** Listed for its owner: unused and not canceled, live or ended within ENDED_DAYS. */
  const listed = (entry: MockInvite) => !entry.used && !entry.revoked && Date.parse(entry.invite.expiresAt) > Date.now() - ENDED_DAYS * DAY;
  const view = (id: string): BotSharing => {
    const share = state(id);
    const role = share.owner.id === ME.id ? "owner" : "collaborator";
    if (role === "collaborator" && !share.collaborators.some(person => person.id === ME.id)) throw new ApiError(404, "not_found", "No such bot");
    return {
      bot: id, shared: share.shared, role, owner: { ...share.owner }, collaborators: [...share.collaborators],
      invites: role === "owner" ? [...invites.values()].filter(entry => entry.bot === id && listed(entry)).map(entry => ({ ...entry.invite, ended: !pending(entry) }))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)) : [],
    };
  };
  const owner = (id: string, what: string) => {
    if (view(id).role !== "owner") throw new ApiError(403, "owner_only", `Only the bot's owner can ${what}`);
    return state(id);
  };
  const makeInvite = (id: string, username: string, at = Date.now()) => {
    const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const invite = { id: `inv_${crypto.randomUUID()}`, username, createdAt: new Date(at).toISOString(), expiresAt: new Date(at + 7 * DAY).toISOString(), ended: false };
    invites.set(token, { bot: id, invite, revoked: false, used: false });
    return { url: `${window.location.origin}/join/${token}`, expiresAt: invite.expiresAt, invite };
  };
  const seededInvites = params.get("mockInvites")?.split(",") ?? [];
  if (seededInvites.includes("ended")) makeInvite(seeded ?? "bot_mochi", "kit_rolls", Date.now() - 9 * DAY);
  if (seededInvites.includes("pending")) makeInvite(seeded ?? "bot_mochi", "leo_builds");
  const ended = () => new ApiError(404, "not_found", "This invite has ended. Ask whoever sent it for a new one.");
  const used = () => new ApiError(410, "invite_used", "This invite was already used. Each one works once.");
  return {
    async sharing(id) { await latency(); return view(id); },
    async setShared(id, shared) {
      await latency();
      const share = owner(id, shared ? "share it" : "unshare it");
      share.shared = shared;
      if (!shared) {
        share.collaborators = [];
        for (const entry of invites.values()) if (entry.bot === id && !entry.used) entry.revoked = true;
      }
      return view(id);
    },
    async invite(id, input) {
      await latency();
      const share = owner(id, "add editors");
      const username = input.trim().replace(/^@/, "").toLowerCase();
      if (!/^(?!.*\.\.)[a-z0-9_.]{2,32}$/.test(username)) throw new ApiError(400, "invalid_username", "That doesn't look like a Discord username. It's the @name on their profile, with no spaces.");
      if (username === ME.username.toLowerCase()) throw new ApiError(400, "invalid_username", "That's your username. Type theirs.");
      if (share.collaborators.some(person => person.username?.toLowerCase() === username)) throw new ApiError(409, "already_editor", `@${username} is already an editor.`);
      for (const entry of invites.values()) if (entry.bot === id && entry.invite.username === username && !entry.used) entry.revoked = true;
      return makeInvite(id, username);
    },
    async editorInviteCard(id, card) {
      await latency();
      owner(id, "add editors");
      for (const [token, entry] of invites) {
        if (entry.bot === id && entry.invite.id === card && pending(entry))
          return { username: entry.invite.username, url: `${window.location.origin}/join/${token}` };
      }
      throw ended();
    },
    async cancelInvite(id, inviteId) {
      await latency();
      owner(id, "cancel invites");
      const entry = [...invites.values()].find(entry => entry.bot === id && entry.invite.id === inviteId && !entry.used && !entry.revoked);
      if (!entry) throw new ApiError(404, "not_found", "No such invite");
      entry.revoked = true;
      return view(id);
    },
    async removeCollaborator(id, user) {
      await latency();
      if (view(id).role !== "owner" && user !== ME.id) throw new ApiError(403, "owner_only", "Only the bot's owner can remove people from it");
      const share = state(id);
      if (!share.collaborators.some(person => person.id === user)) throw new ApiError(404, "not_found", "They aren't working on this bot");
      share.collaborators = share.collaborators.filter(person => person.id !== user);
      // The last one out unshares it; pending invites stay.
      if (!share.collaborators.length) share.shared = false;
    },
    async botActivity(id) {
      await latency();
      if (!view(id).shared) return { objective: null, briefs: [] };
      const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
      return {
        objective: "A dice bot with a leaderboard",
        briefs: [
          { id: "mb_2", status: "running", queuePosition: 1, requester: { id: PEOPLE[0]!.id, name: PEOPLE[0]!.name, avatarUrl: null }, summary: null, saved: false, releasedVersion: null, createdAt: at(2), endedAt: null },
          { id: "mb_1", status: "done", queuePosition: null, requester: { id: ME.id, name: ME.name, avatarUrl: null }, summary: "Added /roll with any number of sides.", saved: true, releasedVersion: null, createdAt: at(30), endedAt: at(26) },
        ],
      };
    },
    async invitation(token): Promise<BotInvitation> {
      await latency();
      if (screenshot && ["ok", "joined", "yours", "not_for_you", "not_for_you_nouser", "used", "ended"].includes(screenshot)) {
        const found = card(bot("bot_mochi"));
        if (screenshot === "used" || screenshot === "ended") return { status: screenshot };
        if (screenshot === "not_for_you") return { status: "not_for_you", you: "kai_plays" };
        if (screenshot === "not_for_you_nouser") return { status: "not_for_you", you: null };
        if (screenshot === "yours") return { status: "yours", bot: found, username: "leo_builds" };
        if (screenshot === "joined" || screenshotJoined) {
          if (screenshotJoined && !state(found.id).collaborators.some(person => person.id === ME.id)) return { status: "used" };
          return { status: "joined", bot: found };
        }
        return { status: "ok", bot: found, owner: { name: "Sam" }, username: ME.username, expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString() };
      }
      const entry = invites.get(token);
      if (!entry) return { status: "ended" };
      const share = state(entry.bot);
      const found = card(bot(entry.bot));
      if (share.owner.id === ME.id) return { status: "yours", bot: found, username: entry.invite.username };
      if (share.collaborators.some(person => person.id === ME.id)) return { status: "joined", bot: found };
      // As the server: anyone but the named person learns only that it isn't theirs, not whether it was used or ended.
      if (ME.username.toLowerCase() !== entry.invite.username) return { status: "not_for_you", you: ME.username };
      if (entry.used) return { status: "used" };
      if (!pending(entry)) return { status: "ended" };
      return { status: "ok", bot: found, owner: { name: share.owner.name }, username: entry.invite.username, expiresAt: entry.invite.expiresAt };
    },
    async joinBot(token) {
      const invitation = await this.invitation(token);
      if (invitation.status === "ended") throw ended();
      if (invitation.status === "used") throw used();
      if (invitation.status === "not_for_you") throw new ApiError(403, "not_for_you", invitation.you
        ? `This invite is for a different Discord account. You're signed in as @${invitation.you}.`
        : "We couldn't check your Discord account. Sign out and back in, then open this link again.");
      if (invitation.status === "ok") {
        const share = state(invitation.bot.id);
        if (screenshot === "ok") { share.owner = { ...SAM }; screenshotJoined = true; }
        share.shared = true;
        share.collaborators.push({ ...me(), joinedAt: new Date().toISOString() });
        const entry = invites.get(token);
        if (entry) entry.used = true;
      }
      return view(invitation.bot.id);
    },
  };
}
