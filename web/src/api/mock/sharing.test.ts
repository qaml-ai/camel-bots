import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { botInvitationSchema, botInviteSchema, botSharingSchema } from "../types";

const bots = () => [{ id: "bot_mochi", name: "mochi", avatarEmoji: "🎲" }, { id: "bot_other", name: "other", avatarEmoji: "🤖" }];
const tokenOf = (url: string) => new URL(url).pathname.slice("/join/".length);
beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("window", { location: { origin: "https://bots.example" } });
});
afterEach(() => vi.unstubAllGlobals());
const setup = async (search = "") => (await import("./sharing")).mockSharing(async () => {}, bots, search);

it("keeps pending invites separate from sharing, replaces one username and cancels only the named invite", async () => {
  const api = await setup();
  const first = botInviteSchema.parse(await api.invite("bot_mochi", " @LEO_BUILDS "));
  const second = await api.invite("bot_mochi", "kai_plays");
  expect(first.invite.username).toBe("leo_builds");
  const card = await api.editorInviteCard("bot_mochi", first.invite.id);
  expect(card.username).toBe(first.invite.username);
  expect(card.url === first.url).toBe(true);
  await expect(api.editorInviteCard("bot_other", first.invite.id)).rejects.toMatchObject({ status: 404 });
  const before = botSharingSchema.parse(await api.sharing("bot_mochi"));
  expect(before.shared).toBe(false);
  expect(before.invites).toHaveLength(2);
  const next = await api.invite("bot_mochi", "leo_builds");
  expect((await api.sharing("bot_mochi")).invites.map(invite => invite.id).sort()).toEqual([second.invite.id, next.invite.id].sort());
  await expect(api.cancelInvite("bot_other", next.invite.id)).rejects.toMatchObject({ status: 404 });
  expect((await api.cancelInvite("bot_mochi", next.invite.id)).invites).toEqual([second.invite]);
  await expect(api.cancelInvite("bot_mochi", next.invite.id)).rejects.toMatchObject({ status: 404 });
  expect((await api.setShared("bot_mochi", false)).invites).toEqual([]);
  expect(await api.invitation("unknown")).toEqual({ status: "ended" });
});

it("validates Discord usernames, the owner's name and a seeded editor", async () => {
  const api = await setup("?mockShared=bot_mochi");
  for (const username of ["x", "a..b", "@@foo", "two words"]) await expect(api.invite("bot_mochi", username)).rejects.toMatchObject({ status: 400, code: "invalid_username" });
  await expect(api.invite("bot_mochi", " @ROWAN ")).rejects.toMatchObject({ status: 400, code: "invalid_username" });
  await expect(api.invite("bot_mochi", " @SAM_ROLLS ")).rejects.toMatchObject({ status: 409, code: "already_editor" });
  expect((await api.sharing("bot_mochi")).collaborators[0]!.username).toBe("sam_rolls");
});

it.each(["ok", "joined", "yours", "not_for_you", "not_for_you_nouser", "used", "ended"] as const)("previews the %s screenshot for any token", async status => {
  const api = await setup(`?mockInvite=${status}`);
  const found = botInvitationSchema.parse(await api.invitation("any-token"));
  expect(found.status).toBe(status === "not_for_you_nouser" ? "not_for_you" : status);
  if ("bot" in found) expect(found.bot).toEqual({ ...bots()[0], avatarColor: null, picture: null });
  if (status === "not_for_you") expect(found).toEqual({ status, you: "kai_plays" });
  if (status === "not_for_you_nouser") expect(found).toEqual({ status: "not_for_you", you: null });
  if (status === "used" || status === "ended") expect(found).toEqual({ status });
});

it("joins the ok screenshot once, keeps a repeat harmless and refuses reuse after leaving", async () => {
  const api = await setup("?mockInvite=ok");
  const joined = botSharingSchema.parse(await api.joinBot("any-token"));
  expect(joined.role).toBe("collaborator");
  expect(joined.shared).toBe(true);
  expect(joined.invites).toEqual([]);
  expect(joined.collaborators[0]!.username).toBe("rowan");
  expect((await api.joinBot("any-token")).collaborators).toHaveLength(1);
  await api.removeCollaborator("bot_mochi", joined.collaborators[0]!.id);
  expect(await api.invitation("any-token")).toEqual({ status: "used" });
  await expect(api.joinBot("any-token")).rejects.toMatchObject({ status: 410, code: "invite_used" });
});

it.each(["", "&mockShared=bot_other"])("seeds leo_builds as pending with %s", async suffix => {
  const api = await setup(`?mockInvites=pending${suffix}`);
  const view = await api.sharing(suffix ? "bot_other" : "bot_mochi");
  expect(view.invites).toHaveLength(1);
  expect(view.invites[0]!.username).toBe("leo_builds");
  expect(view.shared).toBe(!!suffix);
});

it("uses the same username check and one-use state when the mock's signed-in account changes", async () => {
  const api = await setup();
  const { ME } = await import("./db");
  const original = { ...ME };
  const made = await api.invite("bot_mochi", "leo_builds");
  const token = tokenOf(made.url);
  try {
    ME.id = "friend"; ME.username = "kai_plays";
    // Never who it's for.
    expect(await api.invitation(token)).toEqual({ status: "not_for_you", you: "kai_plays" });
    await expect(api.joinBot(token)).rejects.toMatchObject({ status: 403 });
    ME.username = "Leo_Builds";
    expect((await api.invitation(token)).status).toBe("ok");
    expect((await api.joinBot(token)).shared).toBe(true);
    await api.removeCollaborator("bot_mochi", "friend");
    await expect(api.joinBot(token)).rejects.toMatchObject({ status: 410 });
    // Someone else opening the used link hears only that it isn't theirs.
    ME.username = "kai_plays";
    expect(await api.invitation(token)).toEqual({ status: "not_for_you", you: "kai_plays" });
  } finally { Object.assign(ME, original); }
});

it("unshares when the last editor is removed, keeping pending invites, as the server does", async () => {
  const api = await setup("?mockShared=bot_mochi&mockInvites=pending");
  const before = await api.sharing("bot_mochi");
  expect(before.shared).toBe(true);
  await api.removeCollaborator("bot_mochi", before.collaborators[0]!.id);
  const after = await api.sharing("bot_mochi");
  expect(after.shared).toBe(false);
  expect(after.collaborators).toEqual([]);
  expect(after.invites.map(invite => invite.username)).toEqual(["leo_builds"]);
});

it("previews an editor's own view with mockRole=collaborator", async () => {
  const api = await setup("?mockShared=bot_mochi&mockRole=collaborator");
  const view = botSharingSchema.parse(await api.sharing("bot_mochi"));
  expect(view.role).toBe("collaborator");
  expect(view.owner.name).toBe("Sam");
  expect(view.collaborators.map(person => person.username)).toEqual(["leo_builds", "rowan"]);
  expect(view.invites).toEqual([]);
});

it("lists a link that ran out as ended for its owner, and cancels it", async () => {
  const api = await setup("?mockInvites=pending,ended");
  const view = botSharingSchema.parse(await api.sharing("bot_mochi"));
  expect(view.owner).toMatchObject({ name: "Rowan", username: "rowan" });
  expect(view.invites.map(invite => [invite.username, invite.ended])).toEqual([["kit_rolls", true], ["leo_builds", false]]);
  const ended = view.invites[0]!;
  expect((await api.cancelInvite("bot_mochi", ended.id)).invites.map(invite => invite.username)).toEqual(["leo_builds"]);
  // A new link for the same person replaces their old one, ended or not.
  await api.invite("bot_mochi", "leo_builds");
  expect((await api.sharing("bot_mochi")).invites.filter(invite => invite.username === "leo_builds")).toHaveLength(1);
});
