import { expect, test } from "vitest";
import { mockTeams, emptyTeams } from "./teams";
import { issuedTeamInviteSchema, teamDetailSchema, teamSchema, teamCreditsSchema } from "../team-types";

function fixture() {
  let who = { id: "100000000000000001", name: "Alice" };
  const data = emptyTeams();
  const bots = [{ id: "bot_one", name: "one", teamId: null as string | null }];
  const api = mockTeams(data, () => who, () => bots, () => {});
  return { api, data, bots, as: (id: string, name: string) => { who = { id, name }; } };
}

test("a team invitation adds a second member once, without revealing other teams", async () => {
  const { api, as } = fixture();
  const team = teamSchema.parse(await api.createTeam("Writers"));
  const invite = issuedTeamInviteSchema.parse(await api.inviteTeam(team.id, { role: "member" }));
  as("100000000000000002", "Bob");
  expect(await api.teams()).toEqual([]);
  expect(await api.teamInvitation(invite.token)).toMatchObject({ teamName: "Writers", role: "member" });
  await api.acceptTeamInvitation(invite.token);
  const detail = teamDetailSchema.parse(await api.team(team.id));
  expect(detail.team.role).toBe("member");
  expect(detail.members.map(member => member.name)).toEqual(["Alice", "Bob"]);
  expect(detail.invites).toEqual([]);
  await expect(api.acceptTeamInvitation(invite.token)).rejects.toMatchObject({ status: 404 });
  await expect(api.updateTeam(team.id, "Mine")).rejects.toMatchObject({ status: 403 });
  await expect(api.inviteTeam(team.id, { role: "admin" })).rejects.toMatchObject({ status: 403 });
});

test("Discord invitations stay bound to their account and the last owner cannot leave", async () => {
  const { api, as } = fixture();
  const team = await api.createTeam("Writers");
  await expect(api.removeTeamMember(team.id, "100000000000000001")).rejects.toMatchObject({ code: "last_owner" });
  const invite = await api.inviteTeam(team.id, { userId: "100000000000000002", role: "admin" });
  as("100000000000000003", "Carol");
  await expect(api.teamInvitation(invite.token)).rejects.toMatchObject({ code: "wrong_user" });
  as("100000000000000002", "Bob");
  await api.acceptTeamInvitation(invite.token);
  expect((await api.team(team.id)).team.role).toBe("admin");
  await expect(api.updateTeamMember(team.id, "100000000000000001", "member")).rejects.toMatchObject({ status: 403 });
});

test("ownership and visibility are recorded, and a member cannot move a bot", async () => {
  const { api, as, bots } = fixture();
  const team = await api.createTeam("Writers");
  await api.moveBot("bot_one", team.id);
  expect(bots[0].teamId).toBe(team.id);
  await api.setBotVisibility("bot_one", { visibility: "restricted", memberIds: ["100000000000000002"] });
  expect(await api.botVisibility("bot_one")).toEqual({ visibility: "restricted", memberIds: ["100000000000000002"] });
  expect((await api.botAudit("bot_one")).map(item => item.action)).toEqual(["visibility_changed", "ownership_changed"]);
  const invite = await api.inviteTeam(team.id, { role: "member" });
  as("100000000000000002", "Bob"); await api.acceptTeamInvitation(invite.token);
  await expect(api.moveBot("bot_one", null)).rejects.toMatchObject({ status: 403 });
});

test("an admin cannot change or remove another admin, but can demote or remove themselves", async () => {
  const { api, as } = fixture();
  const team = await api.createTeam("Writers");
  const bob = await api.inviteTeam(team.id, { userId: "100000000000000002", role: "admin" });
  const carol = await api.inviteTeam(team.id, { userId: "100000000000000003", role: "admin" });
  as("100000000000000002", "Bob"); await api.acceptTeamInvitation(bob.token);
  as("100000000000000003", "Carol"); await api.acceptTeamInvitation(carol.token);
  await expect(api.updateTeamMember(team.id, "100000000000000002", "member")).rejects.toMatchObject({ status: 403 });
  await expect(api.removeTeamMember(team.id, "100000000000000002")).rejects.toMatchObject({ status: 403 });
  await expect(api.removeTeamMember(team.id, "100000000000000001")).rejects.toMatchObject({ status: 403 });
  await api.updateTeamMember(team.id, "100000000000000003", "member");
  expect((await api.team(team.id)).team.role).toBe("member");
  as("100000000000000002", "Bob"); await api.removeTeamMember(team.id, "100000000000000002");
  expect(await api.teams()).toEqual([]);
});

test("retrying a submitted transfer keeps one entry and rejects a changed amount", async () => {
  const { api } = fixture(); const team = await api.createTeam("Writers");
  await api.transferTeamCredits(team.id, 200, "request-one");
  const balance = teamCreditsSchema.parse(await api.transferTeamCredits(team.id, 200, "request-one"));
  expect(balance.balance).toBe(200); expect(balance.history).toHaveLength(1);
  await expect(api.transferTeamCredits(team.id, 201, "request-one")).rejects.toMatchObject({ code: "request_changed" });
  await expect(api.transferTeamCredits(team.id, 0.5, "request-two")).rejects.toMatchObject({ status: 400 });
});
