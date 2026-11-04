import { z } from "zod";
import type { Teams } from "../app/teams.ts";
import type { Session } from "./auth.ts";
import { ApiError, body, json, type Params } from "./http.ts";

const Role = z.enum(["owner", "admin", "member"]);
export const Team = z.object({ id: z.string(), name: z.string(), billingSubject: z.string(), role: Role, createdAt: z.string() }).meta({ id: "Team" });
export const TeamName = z.object({ name: z.string().trim().min(1).max(100) }).strict().meta({ id: "TeamName" });
export const TeamInviteInput = z.object({ userId: z.string().regex(/^\d{15,21}$/).optional(), role: z.enum(["admin", "member"]), expiresInDays: z.number().int().min(1).max(30).optional() }).strict().meta({ id: "TeamInviteInput" });
export const TeamMemberRole = z.object({ role: Role }).strict().meta({ id: "TeamMemberRole" });
export const TeamVisibility = z.object({ visibility: z.enum(["team", "restricted"]), memberIds: z.array(z.string()) }).strict().meta({ id: "TeamVisibility" });
export const TeamOwnershipInput = z.object({ teamId: z.string().nullable() }).strict().meta({ id: "TeamOwnershipInput" });
export const TeamOwnership = z.object({ bot: z.string(), owner: z.string().nullable(), teamId: z.string().nullable(), billingSubject: z.string() }).meta({ id: "TeamOwnership" });
const Invite = z.object({ id: z.string(), userId: z.string().nullable(), role: z.enum(["admin", "member"]), expiresAt: z.string(), createdAt: z.string() });
export const TeamInvite = Invite.omit({ createdAt: true }).extend({ token: z.string() }).meta({ id: "TeamInvite" });
export const TeamInvitation = z.object({ teamId: z.string(), teamName: z.string(), role: z.enum(["admin", "member"]), userId: z.string().nullable(), expiresAt: z.string() }).meta({ id: "TeamInvitation" });
export const TeamDetail = z.object({
  team: Team,
  members: z.array(z.object({ userId: z.string(), name: z.string(), avatarUrl: z.string().nullable(), role: Role, spendLimitCredits: z.number().nullable() })),
  invites: z.array(Invite),
  bots: z.array(z.object({ id: z.string(), name: z.string(), visibility: z.enum(["team", "restricted"]), memberIds: z.array(z.string()) })),
}).meta({ id: "TeamDetail" });
export const TeamAuditEntry = z.object({ id: z.string(), actor: z.string(), actorName: z.string().nullable(), action: z.string(), detail: z.record(z.string(), z.unknown()), createdAt: z.string() }).meta({ id: "TeamAuditEntry" });
export const TeamCreditView = z.object({
  balance: z.number(), held: z.number(), transferableCredits: z.number().optional(),
  lots: z.array(z.object({ credits: z.number(), expiresAt: z.string().nullable() })),
  history: z.array(z.object({ id: z.string(), at: z.string(), credits: z.number(), label: z.string().nullable() })),
}).meta({ id: "TeamCreditView" });
export const TeamTransfer = z.object({ credits: z.number().int().positive().safe(), requestId: z.string().min(1).max(128) }).strict().meta({ id: "TeamTransfer" });
type CreditView = z.infer<typeof TeamCreditView>;
export interface TeamCreditRoutes {
  get(user: string, team: string): Promise<CreditView>;
  transfer(user: string, team: string, input: z.infer<typeof TeamTransfer>): Promise<CreditView>;
}
type Context = { session: Session | null };
type Register<C extends Context> = (method: string, path: string, handler: (request: Request, params: Params, context: C) => Promise<Response>) => unknown;

/** These routes use createApi's session, Origin and X-Requested-With checks. */
export function registerTeamRoutes<C extends Context>(route: Register<C>, signedIn: (context: C) => Session, teams: Teams, credits?: TeamCreditRoutes) {
  const user = (context: C) => signedIn(context).user.id;
  const answer = (schema: z.ZodType, value: unknown, status = 200) => json(schema.parse(value), status);
  const wallet = () => { if (!credits) throw new ApiError(503, "credits_unavailable", "Team credits are unavailable right now"); return credits; };
  route("GET", "/api/teams", async (_r, _p, c) => answer(z.array(Team), await teams.list(user(c))));
  route("POST", "/api/teams", async (r, _p, c) => answer(Team, await teams.create(user(c), (await body(r, TeamName)).name), 201));
  route("GET", "/api/teams/:id", async (_r, p, c) => answer(TeamDetail, await teams.get(user(c), p.id)));
  route("PATCH", "/api/teams/:id", async (r, p, c) => answer(Team, await teams.update(user(c), p.id, (await body(r, TeamName)).name)));
  route("POST", "/api/teams/:id/invites", async (r, p, c) => answer(TeamInvite, await teams.invite(user(c), p.id, await body(r, TeamInviteInput)), 201));
  route("DELETE", "/api/teams/:id/invites/:invite", async (_r, p, c) => { await teams.revokeInvite(user(c), p.id, p.invite); return new Response(null, { status: 204 }); });
  route("GET", "/api/team-invites/:token", async (_r, p) => answer(TeamInvitation, await teams.invitation(p.token)));
  route("POST", "/api/team-invites/:token/accept", async (_r, p, c) => answer(Team, await teams.accept(user(c), p.token)));
  route("PATCH", "/api/teams/:id/members/:user", async (r, p, c) => { await teams.setRole(user(c), p.id, p.user, (await body(r, TeamMemberRole)).role); return new Response(null, { status: 204 }); });
  route("DELETE", "/api/teams/:id/members/:user", async (_r, p, c) => { await teams.removeMember(user(c), p.id, p.user); return new Response(null, { status: 204 }); });
  route("POST", "/api/bots/:id/ownership", async (r, p, c) => {
    const moved = await teams.moveBot(user(c), p.id, (await body(r, TeamOwnershipInput)).teamId);
    return answer(TeamOwnership, { bot: moved.bot, owner: moved.owner, teamId: moved.teamId, billingSubject: moved.subject });
  });
  route("GET", "/api/bots/:id/visibility", async (_r, p, c) => answer(TeamVisibility, await teams.visibility(user(c), p.id)));
  route("PATCH", "/api/bots/:id/visibility", async (r, p, c) => {
    const input = await body(r, TeamVisibility);
    return answer(TeamVisibility, await teams.setVisibility(user(c), p.id, input.visibility, input.memberIds));
  });
  route("GET", "/api/bots/:id/audit", async (_r, p, c) => answer(z.array(TeamAuditEntry), await teams.audit(user(c), p.id)));
  route("GET", "/api/teams/:id/credits", async (_r, p, c) => {
    const actor = user(c); await teams.requireTeam(actor, p.id);
    return answer(TeamCreditView, await wallet().get(actor, p.id));
  });
  route("POST", "/api/teams/:id/credits/transfers", async (r, p, c) => {
    const actor = user(c); await teams.requireTeam(actor, p.id);
    return answer(TeamCreditView, await wallet().transfer(actor, p.id, await body(r, TeamTransfer)));
  });
}

/** Spread into API_ROUTES so every live route has a generated contract. */
export const TEAM_API_ROUTES = [
  { method: "GET", path: "/api/teams", summary: "The signed-in person's teams", response: z.array(Team) },
  { method: "POST", path: "/api/teams", summary: "Create a team with the signed-in person as owner", body: TeamName, response: Team, status: 201 },
  { method: "GET", path: "/api/teams/{id}", summary: "Team membership and visible bots; pending invitations for admins", response: TeamDetail },
  { method: "PATCH", path: "/api/teams/{id}", summary: "Rename a team as owner or admin", body: TeamName, response: Team },
  { method: "POST", path: "/api/teams/{id}/invites", summary: "Make a single-use Discord or link invitation; token returned only here", body: TeamInviteInput, response: TeamInvite, status: 201 },
  { method: "DELETE", path: "/api/teams/{id}/invites/{invite}", summary: "Revoke a pending invitation", status: 204 },
  { method: "GET", path: "/api/team-invites/{token}", summary: "Read an invitation before accepting shared team access", response: TeamInvitation },
  { method: "POST", path: "/api/team-invites/{token}/accept", summary: "Accept an invitation as the signed-in person", response: Team },
  { method: "PATCH", path: "/api/teams/{id}/members/{user}", summary: "Change a team member's role without removing the last owner", body: TeamMemberRole, status: 204 },
  { method: "DELETE", path: "/api/teams/{id}/members/{user}", summary: "Remove a team member or leave a team", status: 204 },
  { method: "POST", path: "/api/bots/{id}/ownership", summary: "Move a bot into a team or back to a personal account", body: TeamOwnershipInput, response: TeamOwnership },
  { method: "GET", path: "/api/bots/{id}/visibility", summary: "Read a bot's member visibility", response: TeamVisibility },
  { method: "PATCH", path: "/api/bots/{id}/visibility", summary: "Limit a team bot to selected members; owners and admins retain access", body: TeamVisibility, response: TeamVisibility },
  { method: "GET", path: "/api/bots/{id}/audit", summary: "Recent shared bot changes and their authenticated actors", response: z.array(TeamAuditEntry) },
  { method: "GET", path: "/api/teams/{id}/credits", summary: "Team balance, lots and transfers", response: TeamCreditView },
  { method: "POST", path: "/api/teams/{id}/credits/transfers", summary: "Transfer the signed-in person's paid credits to a team, idempotently", body: TeamTransfer, response: TeamCreditView },
];
