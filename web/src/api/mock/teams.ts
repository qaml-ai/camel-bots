import type { Api } from "../contract";
import type { Team, TeamDetail, TeamCredits, BotAudit, BotVisibility, TeamRole } from "../team-types";
import { ApiError } from "../types";

export type MockTeams = { teams: TeamDetail[]; tokens: Record<string, { teamId: string; inviteId: string }>; balances: Record<string, TeamCredits>; audit: Record<string, BotAudit>; visibility: Record<string, BotVisibility>; transfers: Record<string, number> };
export const emptyTeams = (): MockTeams => ({ teams: [], tokens: {}, balances: {}, audit: {}, visibility: {}, transfers: {} });
type TeamMethods = "teams" | "createTeam" | "team" | "updateTeam" | "inviteTeam" | "teamInvitation" | "acceptTeamInvitation" | "revokeTeamInvitation" | "updateTeamMember" | "removeTeamMember" | "moveBot" | "botVisibility" | "setBotVisibility" | "botAudit" | "botAuthoring" | "teamCredits" | "transferTeamCredits";

/** An in-browser server for the team flows. Every method checks the current member, including tests with two people. */
export function mockTeams(data: MockTeams, user: () => { id: string; name: string }, bots: () => Array<{ id: string; name: string; teamId?: string | null }>, save: () => void): Pick<Api, TeamMethods> {
  const missing = () => new ApiError(404, "not_found", "This team or invitation is no longer available.");
  const find = (id: string) => data.teams.find(entry => entry.team.id === id) ?? (() => { throw missing(); })();
  const member = (id: string) => find(id).members.find(entry => entry.userId === user().id) ?? (() => { throw missing(); })();
  const manage = (id: string, owner = false) => {
    const role = member(id).role;
    if (role === "member" || (owner && role !== "owner")) throw new ApiError(403, "forbidden", "Your team role does not allow this change.");
  };
  const team = (id: string): Team => ({ ...find(id).team, role: member(id).role });
  const detail = (id: string): TeamDetail => {
    const role = member(id).role;
    return structuredClone({ ...find(id), team: team(id), invites: role === "member" ? [] : find(id).invites,
      bots: bots().filter(bot => bot.teamId === id).map(bot => ({ id: bot.id, name: bot.name, ...(data.visibility[bot.id] ?? { visibility: "team" as const, memberIds: [] }) })) });
  };
  const now = () => new Date().toISOString();
  const audit = (id: string, action: string, detail: unknown) => {
    (data.audit[id] ??= []).unshift({ id: crypto.randomUUID(), actor: user().id, actorName: user().name, action, detail, createdAt: now() });
  };
  const balance = (id: string) => data.balances[id] ??= { balance: 0, held: 0, lots: [], history: [] };
  const invitation = (token: string) => {
    const binding = data.tokens[token];
    const value = binding && find(binding.teamId).invites.find(item => item.id === binding.inviteId);
    if (!value || Date.parse(value.expiresAt) <= Date.now()) throw missing();
    if (value.userId && value.userId !== user().id) throw new ApiError(403, "wrong_user", "This invitation is for a different Discord account.");
    return { binding, value };
  };
  return {
    async teams() { return data.teams.filter(entry => entry.members.some(person => person.userId === user().id)).map(entry => team(entry.team.id)); },
    async createTeam(name) {
      const id = `team_${crypto.randomUUID()}`;
      const made: Team = { id, name: name.trim(), role: "owner", billingSubject: id, createdAt: now() };
      data.teams.push({ team: made, members: [{ userId: user().id, name: user().name, avatarUrl: null, role: "owner", spendLimitCredits: null }], invites: [], bots: [] }); save(); return made;
    },
    async team(id) { return detail(id); },
    async updateTeam(id, name) { manage(id); find(id).team.name = name.trim(); save(); return team(id); },
    async inviteTeam(id, input) {
      manage(id); const token = crypto.randomUUID(), invite = { id: crypto.randomUUID(), userId: input.userId ?? null, role: input.role, expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(), createdAt: now() };
      find(id).invites.push(invite); data.tokens[token] = { teamId: id, inviteId: invite.id }; save(); return { ...invite, token };
    },
    async teamInvitation(token) { const { binding, value } = invitation(token); return { teamId: binding.teamId, teamName: find(binding.teamId).team.name, role: value.role, userId: value.userId, expiresAt: value.expiresAt }; },
    async acceptTeamInvitation(token) {
      const { binding, value } = invitation(token), entry = find(binding.teamId);
      if (!entry.members.some(person => person.userId === user().id)) entry.members.push({ userId: user().id, name: user().name, avatarUrl: null, role: value.role, spendLimitCredits: null });
      entry.invites = entry.invites.filter(item => item.id !== value.id); delete data.tokens[token]; save(); return team(binding.teamId);
    },
    async revokeTeamInvitation(id, invite) { manage(id); find(id).invites = find(id).invites.filter(item => item.id !== invite); save(); },
    async updateTeamMember(id, who, role: TeamRole) {
      manage(id, role === "owner"); const entry = find(id), person = entry.members.find(item => item.userId === who);
      if (!person) throw missing();
      if (person.role === "owner" || (person.role === "admin" && who !== user().id)) manage(id, true);
      if (person.role === "owner" && role !== "owner" && entry.members.filter(item => item.role === "owner").length === 1) throw new ApiError(409, "last_owner", "Choose another owner before removing the last owner.");
      person.role = role; save();
    },
    async removeTeamMember(id, who) {
      if (who !== user().id) manage(id); const person = find(id).members.find(item => item.userId === who);
      if (person?.role === "owner" || (person?.role === "admin" && who !== user().id)) manage(id, true);
      if (person?.role === "owner" && find(id).members.filter(item => item.role === "owner").length === 1) throw new ApiError(409, "last_owner", "Choose another owner before leaving.");
      find(id).members = find(id).members.filter(item => item.userId !== who); save();
    },
    async moveBot(id, teamId) {
      const bot = bots().find(item => item.id === id); if (!bot) throw missing();
      if (bot.teamId) manage(bot.teamId, true); if (teamId) manage(teamId);
      bot.teamId = teamId; audit(id, "ownership_changed", { teamId }); save();
    },
    async botVisibility(id) { return structuredClone(data.visibility[id] ?? { visibility: "team", memberIds: [] }); },
    async setBotVisibility(id, visibility) { const bot = bots().find(item => item.id === id); if (bot?.teamId) manage(bot.teamId); data.visibility[id] = structuredClone(visibility); audit(id, "visibility_changed", visibility); save(); },
    async botAudit(id) { return structuredClone(data.audit[id] ?? []); },
    async botAuthoring(id) { return { botId: id, requesterId: null, requesterName: null, state: "idle" }; },
    async teamCredits(id) { member(id); return structuredClone(balance(id)); },
    async transferTeamCredits(id, credits, requestId) {
      member(id); if (!Number.isSafeInteger(credits) || credits <= 0) throw new ApiError(400, "invalid_credits", "Enter a whole number of credits.");
      const key = `${user().id}:${id}:${requestId}`;
      if (data.transfers[key] !== undefined && data.transfers[key] !== credits) throw new ApiError(409, "request_changed", "This transfer was already submitted with a different amount.");
      if (data.transfers[key] === undefined) { data.transfers[key] = credits; balance(id).balance += credits; balance(id).history.unshift({ id: requestId, at: now(), credits, label: `Transfer from ${user().name}` }); save(); }
      return structuredClone(balance(id));
    },
  };
}
