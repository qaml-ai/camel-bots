import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

describe("transfers of ownership", () => {
  it("sends to an editor only, their username typed, one at a time, and cancels", async () => {
    const api = await setup("?mockShared=bot_mochi&mockEditors=2");
    const view = botSharingSchema.parse(await api.sharing("bot_mochi"));
    const [sam] = view.collaborators;
    expect(view.transfer).toBeNull();
    expect(sam).toMatchObject({ transferProblems: [] });
    await expect(api.sendTransfer("bot_mochi", sam!.id, "mochi")).rejects.toMatchObject({ status: 400, code: "confirm_mismatch" });
    await expect(api.sendTransfer("bot_mochi", "200000000000000099", "sam_rolls")).rejects.toMatchObject({ status: 409, code: "not_editor" });
    const sent = await api.sendTransfer("bot_mochi", sam!.id, "  @SAM_ROLLS ");
    expect(sent).toMatchObject({ direction: "outgoing", to: { id: sam!.id }, problems: [], facts: { secrets: 0, appName: null } });
    expect(Date.parse(sent.expiresAt) - Date.parse(sent.createdAt)).toBe(7 * 86_400_000);
    await expect(api.sendTransfer("bot_mochi", sam!.id, "sam_rolls")).rejects.toMatchObject({ status: 409, code: "transfer_exists" });
    const { mockSharingOf } = await import("./sharing");
    expect(mockSharingOf("bot_mochi")?.transfer).toMatchObject({ direction: "outgoing", person: { name: "Sam" } });
    await api.cancelTransfer("bot_mochi");
    const canceled = await api.sharing("bot_mochi");
    expect(canceled.transfer).toBeNull();
    // How it ended, for the two of them.
    expect(canceled.lastTransfer).toMatchObject({ outcome: "cancelled", to: { name: "Sam" } });
    await expect(api.cancelTransfer("bot_mochi")).rejects.toMatchObject({ status: 404 });
  });

  it("says what each editor would need to do before accepting, and sends anyway; only a recent owner change refuses", async () => {
    const api = await setup("?mockShared=bot_mochi&mockEditors=2&mockEditorProblems=mia_draws:name_taken,sam_rolls:voice_live");
    const [sam, mia] = (await api.sharing("bot_mochi")).collaborators;
    expect(mia!.transferProblems).toEqual([{ code: "name_taken" }]);
    expect(sam!.transferProblems).toEqual([{ code: "voice_live" }]);
    // What only Mia (or a rename) can fix goes with it, and stops the accept instead.
    expect(await api.sendTransfer("bot_mochi", mia!.id, "mia_draws")).toMatchObject({ direction: "outgoing", problems: [{ code: "name_taken" }] });
    const soon = await setup("?mockShared=bot_mochi&mockTransferSoon");
    const view = await soon.sharing("bot_mochi");
    expect(Date.parse(view.transferAvailableAt!)).toBeGreaterThan(Date.now());
    await expect(soon.sendTransfer("bot_mochi", view.collaborators[0]!.id, "sam_rolls")).rejects.toMatchObject({ status: 409, code: "too_soon" });
  });

  it("receiving, you're Sam: accepting makes you the owner and Rowan an editor, and cancels their links", async () => {
    const api = await setup("?mockTransfer=incoming&mockSecrets&mockTransferCredits=80");
    const before = botSharingSchema.parse(await api.sharing("bot_mochi"));
    expect(before.role).toBe("collaborator");
    expect(before.transfer).toMatchObject({ direction: "incoming", from: { name: "Rowan" }, to: { username: "sam_rolls" }, facts: { secrets: 2, credits7d: 80 } });
    await expect(api.acceptTransfer("bot_mochi", "not-it")).rejects.toMatchObject({ status: 409, code: "transfer_ended" });
    await api.acceptTransfer("bot_mochi", before.transfer!.id);
    const after = await api.sharing("bot_mochi");
    expect(after.role).toBe("owner");
    expect(after.transfer).toBeNull();
    expect(after.collaborators.map((person) => person.name)).toEqual(["Leo", "Rowan"]);
    const { mockSharingOf } = await import("./sharing");
    expect(mockSharingOf("bot_mochi")).toMatchObject({ role: "owner", transfer: null });
  });

  it("a problem stops the accept, with its counts; a decline, or the editor leaving, ends it", async () => {
    const blocked = await setup("?mockTransfer=incoming-blocked&mockTransferProblems=over_feeds,voice_live");
    const waiting = await blocked.sharing("bot_mochi");
    expect(waiting.transfer?.problems).toEqual([{ code: "over_feeds", count: 112, limit: 100, adds: 12, scope: "all" }, { code: "voice_live" }]);
    // The refusal carries its counts, as the server's error body does.
    await expect(blocked.acceptTransfer("bot_mochi", waiting.transfer!.id)).rejects.toMatchObject({ status: 409, code: "over_feeds", extra: { count: 112, limit: 100, adds: 12, scope: "all" } });
    await blocked.declineTransfer("bot_mochi", waiting.transfer!.id);
    expect((await blocked.sharing("bot_mochi"))).toMatchObject({ transfer: null, lastTransfer: { outcome: "declined", from: { name: "Rowan" } } });
    const api = await setup("?mockTransfer=outgoing");
    const out = await api.sharing("bot_mochi");
    expect(out.transfer?.to.name).toBe("Sam");
    await api.removeCollaborator("bot_mochi", out.transfer!.to.id);
    expect((await api.sharing("bot_mochi")).transfer).toBeNull();
  });

  it("tells its owner yes or no: no counts, no limits before sending, and not whether the \"Made with camelAI\" line comes back", async () => {
    const owner = await setup("?mockTransfer=outgoing&mockTransferProblems=over_feeds&mockMadeWithReturns&mockEditorProblems=sam_rolls:over_feeds,sam_rolls:not_on_app_team");
    const seen = await owner.sharing("bot_mochi");
    // Waiting, the limit's code (so the note can say Sam needs to make room), never its counts.
    expect(seen.transfer?.problems).toEqual([{ code: "over_feeds" }]);
    expect(seen.transfer?.facts.madeWithReturns).toBe(false);
    expect(seen.madeWithHidden).toBe(true);
    // Before sending, never a limit: in the list, nor in the check for one editor.
    expect(seen.collaborators[0]!.transferProblems).toEqual([{ code: "not_on_app_team" }]);
    expect(await owner.transferCheck("bot_mochi", seen.collaborators[0]!.id)).toEqual([{ code: "not_on_app_team" }]);
    await expect(owner.transferCheck("bot_mochi", "200000000000000099")).rejects.toMatchObject({ status: 404 });
  });

  it("cancels once (a second is a 404), and the new owner must wait 7 days to send it on", async () => {
    const api = await setup("?mockTransfer=outgoing");
    await api.cancelTransfer("bot_mochi");
    await expect(api.cancelTransfer("bot_mochi")).rejects.toMatchObject({ status: 404 });
    const taker = await setup("?mockTransfer=incoming");
    const before = await taker.sharing("bot_mochi");
    await taker.acceptTransfer("bot_mochi", before.transfer!.id);
    const after = await taker.sharing("bot_mochi");
    expect(Date.parse(after.transferAvailableAt!)).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    expect(after.lastTransfer).toMatchObject({ outcome: "accepted", to: { username: "sam_rolls" } });
    await expect(taker.sendTransfer("bot_mochi", after.collaborators[0]!.id, after.collaborators[0]!.username!)).rejects.toMatchObject({ code: "too_soon" });
  });

  it("counts the secrets each editor set, and drops them when they go", async () => {
    const dropped: string[] = [];
    const { mockEditorSecrets } = await import("./sharing");
    const api = await setup("?mockShared=bot_mochi&mockEditors=2");
    mockEditorSecrets({ count: (_bot, user) => (user === "200000000000000002" ? 2 : 0), drop: (_bot, user) => void dropped.push(user) });
    const [sam, mia] = (await api.sharing("bot_mochi")).collaborators;
    expect([sam!.secrets, mia!.secrets]).toEqual([2, 0]);
    await api.removeCollaborator("bot_mochi", sam!.id);
    await api.setShared("bot_mochi", false);
    expect(dropped).toEqual([sam!.id, mia!.id]);
  });

  it("an accept refused by a check only the accept makes isn't in the next read", async () => {
    const api = await setup("?mockTransfer=incoming&mockTransferAccept=voice_live");
    const before = await api.sharing("bot_mochi");
    await expect(api.acceptTransfer("bot_mochi", before.transfer!.id)).rejects.toMatchObject({ code: "voice_live" });
    expect((await api.sharing("bot_mochi")).transfer?.problems).toEqual([]);
  });

  it("other people's caps, by scope", async () => {
    const api = await setup("?mockTransfer=incoming-blocked&mockTransferProblems=over_feeds&mockTransferScope=others");
    expect((await api.sharing("bot_mochi")).transfer?.problems).toEqual([{ code: "over_feeds", count: 59, limit: 50, adds: 12, scope: "others" }]);
  });

  it("tells each side how its last transfer ended (mockLastTransfer)", async () => {
    const declined = await setup("?mockLastTransfer=declined");
    expect(await declined.sharing("bot_mochi")).toMatchObject({ role: "owner", transfer: null, lastTransfer: { outcome: "declined", from: { name: "Rowan" }, to: { name: "Sam" } } });
    // Accepted: it's Sam's now, and you edit it.
    const accepted = await setup("?mockLastTransfer=accepted");
    expect(await accepted.sharing("bot_mochi")).toMatchObject({ role: "collaborator", owner: { name: "Sam" }, lastTransfer: { outcome: "accepted", to: { name: "Sam" } } });
    const ended = await setup("?mockLastTransfer=incoming-expired");
    const view = await ended.sharing("bot_mochi");
    expect(view).toMatchObject({ role: "collaborator", owner: { name: "Rowan" }, transfer: null, lastTransfer: { outcome: "expired", to: { username: "sam_rolls" } } });
    expect(Date.parse(view.lastTransfer!.endedAt)).toBeLessThan(Date.now());
  });

  it("refuses the send as asked (mockTransferRefuse), for the owner's problem screens", async () => {
    const api = await setup("?mockShared=bot_mochi&mockTransferRefuse=not_on_app_team");
    const [sam] = (await api.sharing("bot_mochi")).collaborators;
    await expect(api.sendTransfer("bot_mochi", sam!.id, "sam_rolls")).rejects.toMatchObject({ status: 409, code: "not_on_app_team" });
  });
});
