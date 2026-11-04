import { z } from "zod";

export const teamRoleSchema = z.enum(["owner", "admin", "member"]);
export type TeamRole = z.infer<typeof teamRoleSchema>;
export const teamSchema = z.object({ id: z.string(), name: z.string(), billingSubject: z.string(), role: teamRoleSchema, createdAt: z.string() });
export type Team = z.infer<typeof teamSchema>;
export const teamMemberSchema = z.object({ userId: z.string(), name: z.string(), avatarUrl: z.string().nullable(), role: teamRoleSchema, spendLimitCredits: z.number().nullable() });
export const teamInviteSchema = z.object({ id: z.string(), userId: z.string().nullable(), role: z.enum(["admin", "member"]), expiresAt: z.string(), createdAt: z.string() });
export const teamDetailSchema = z.object({
  team: teamSchema, members: z.array(teamMemberSchema), invites: z.array(teamInviteSchema),
  bots: z.array(z.object({ id: z.string(), name: z.string(), visibility: z.enum(["team", "restricted"]), memberIds: z.array(z.string()) })),
});
export type TeamDetail = z.infer<typeof teamDetailSchema>;
export const issuedTeamInviteSchema = teamInviteSchema.omit({ createdAt: true }).extend({ token: z.string() });
export const teamInvitationSchema = z.object({ teamId: z.string(), teamName: z.string(), role: z.enum(["admin", "member"]), userId: z.string().nullable(), expiresAt: z.string() });
export const botOwnershipSchema = z.object({ bot: z.string(), owner: z.string().nullable(), teamId: z.string().nullable(), billingSubject: z.string() });
export const botVisibilitySchema = z.object({ visibility: z.enum(["team", "restricted"]), memberIds: z.array(z.string()) });
export type BotVisibility = z.infer<typeof botVisibilitySchema>;
export const botAuditSchema = z.array(z.object({ id: z.string(), actor: z.string().nullable(), actorName: z.string().nullable(), action: z.string(), detail: z.unknown(), createdAt: z.string() }));
export type BotAudit = z.infer<typeof botAuditSchema>;
export const teamCreditsSchema = z.object({
  balance: z.number(), held: z.number().default(0), transferableCredits: z.number().optional(),
  lots: z.array(z.object({ credits: z.number(), expiresAt: z.string().nullable() })).default([]),
  history: z.array(z.object({ id: z.string(), at: z.string(), credits: z.number(), label: z.string().nullable() })).default([]),
});
export type TeamCredits = z.infer<typeof teamCreditsSchema>;
export const botAuthoringSchema = z.object({ botId: z.string(), requesterId: z.string().nullable(), requesterName: z.string().nullable(), state: z.enum(["running", "idle"]) });
export type BotAuthoring = z.infer<typeof botAuthoringSchema>;
