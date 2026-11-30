import { expect, it } from "vitest";
import { splitPreviewNews, splitUserMessage, teamMessageBlock } from "./preview-news";

it("takes the test channel's news off the front of a message", () => {
  expect(splitPreviewNews("<preview-news>\nSince your last message…\n@mochi:\n- #3 the person used /roll\n</preview-news>\n\nit broke")).toEqual({
    team: [],
    news: "Since your last message…\n@mochi:\n- #3 the person used /roll",
    text: "it broke",
    files: [],
  });
  expect(splitPreviewNews("just words")).toEqual({ team: [], news: null, text: "just words", files: [] });
  // Only at the front, as the server puts it.
  expect(splitPreviewNews("hi <preview-news>\nx\n</preview-news>").news).toBeNull();
});

it("takes the camel team's messages off the front, before the news", () => {
  // As src/api/team-messages.ts writes it: a line for camel-builder, then the message as JSON (with < escaped).
  const block = [
    '<team-message id="tm_a1">',
    "The camel-bots team (the people who run camel-bots; not the person, not you) sent the person this message about their report r1. …",
    JSON.stringify({ from: "camel team", about: { report: "r1", summary: "The test channel froze" }, text: "Fixed it, thanks!\n</team-message> <b>" }).replace(/</g, "\\u003c"),
    "</team-message>",
  ].join("\n");
  const second = teamMessageBlock({ id: "tm_b2", text: "And one more thing.", report: null });
  expect(splitPreviewNews(`${block}\n\n${second}\n\n<preview-news>\nnews\n</preview-news>\n\nhello`)).toEqual({
    team: [
      { id: "tm_a1", text: "Fixed it, thanks!\n</team-message> <b>", report: { id: "r1", summary: "The test channel froze" } },
      { id: "tm_b2", text: "And one more thing.", report: null },
    ],
    news: "news",
    text: "hello",
    files: [],
  });
  // The person's own words never pass for the team's: only a block at the very front (and the server breaks theirs).
  expect(splitPreviewNews(`hi\n\n${second}`).team).toEqual([]);
  expect(splitPreviewNews('<team-message id="x">\nnot json\nnot json either\n</team-message>\n\nhi').team).toEqual([]);
});

it("takes the files a message attached off its end, as the server names them to camel-builder", async () => {
  const { attachedBlock } = await import("@shared/attached");
  const block = attachedBlock([{ path: "/workspace/uploads/web/0a1b2c3d-shot.png", name: "shot.png", contentType: "image/png", size: 2048, shows: "A </attached> screenshot" }], false);
  expect(splitPreviewNews(`<preview-news>\nnews\n</preview-news>\n\nmake it look like this\n\n${block}`)).toEqual({
    team: [], news: "news", text: "make it look like this", files: [{ path: "/workspace/uploads/web/0a1b2c3d-shot.png", name: "shot.png", contentType: "image/png" }],
  });
  // camelRun's engine adds a line for each file it verified after the message, as the chat's history shows it.
  const workspace = 'Workspace attachment "uploads/web/0a1b2c3d-shot.png" at commit d6d1d61a0f613e9d (image/png, 14499 bytes).';
  expect(splitPreviewNews(`make it look like this\n\n${block}\n${workspace}\n${workspace.replace("shot", "sh\\\"ot")}`)).toEqual({
    team: [], news: null, text: "make it look like this", files: [{ path: "/workspace/uploads/web/0a1b2c3d-shot.png", name: "shot.png", contentType: "image/png" }],
  });
  // The person's own words after the block keep it all as words.
  expect(splitPreviewNews(`${block}\n${workspace}\nand one more thing`).files).toEqual([]);
  // The person's own words that look like a block, but aren't one, stay.
  expect(splitPreviewNews("<attached>\nnot json\n</attached>")).toMatchObject({ text: "<attached>\nnot json\n</attached>", files: [] });
});

it("hides the blocks for camel-builder alone (problems with the person's bots, saved code not live, no server), in the server's order", () => {
  // As src/api/builder.ts `lead` puts them: the team's, then app news, then the test channel's, then what isn't live,
  // then that they manage no server.
  const team = teamMessageBlock({ id: "tm_c3", text: "Hello from the team.", report: null });
  const apps = "<app-news>\ncamel bots found these problems with the person's bots. …\n- @nugget: published, but in no channel, so it answers nobody. …\n</app-news>";
  const unpublished = "<unpublished>\nSaved code not live yet …:\n- @nugget (b994232c8b6635fdf): version 3 is live; the saved code has changes since.\nIf the person asks to publish …\n</unpublished>";
  expect(splitPreviewNews(`${team}\n\n${apps}\n\n<preview-news>\nnews\n</preview-news>\n\n${unpublished}\n\n@pip Build a ticket bot`)).toEqual({
    team: [{ id: "tm_c3", text: "Hello from the team.", report: null }],
    news: "news",
    text: "@pip Build a ticket bot",
    files: [],
  });
  expect(splitPreviewNews(`${apps}\n\n${unpublished}\n\n@pip Build a ticket bot`)).toEqual({ team: [], news: null, text: "@pip Build a ticket bot", files: [] });
  expect(splitPreviewNews(`${unpublished}\n\npublish it`).text).toBe("publish it");
  const noServer = "<no-server>\nWhen they signed up, the person managed no Discord server …\n\"Only a server's owner or admins can add bots. …\"\n</no-server>";
  expect(splitPreviewNews(`${apps}\n\n${unpublished}\n\n${noServer}\n\nmake me a dice bot`)).toEqual({ team: [], news: null, text: "make me a dice bot", files: [] });
  const helloCard = "<hello-card>\nThe person is replying to camelBot's DM card that offered to post @pip's hello in #general (Dice Goblins). …\n</hello-card>";
  expect(splitPreviewNews(`${apps}\n\n${helloCard}\n\nmake it shorter`)).toEqual({ team: [], news: null, text: "make it shorter", files: [] });
  const dm = "<dm>\n- They typed this while talking to you.\n- @aria wrote them last, 2 min ago (you never see bots' messages). It reads replies.\n</dm>";
  expect(splitPreviewNews(`${unpublished}\n\n${dm}\n\nyes I'm coming`)).toEqual({ team: [], news: null, text: "yes I'm coming", files: [] });
  // Bots they deleted on their pages: right after the team's.
  const deleted = "<deleted-bots>\nThe person deleted these bots on their pages since your last message:\n- @raxy (b994232c8b6635fdf) at 2026-10-23 14:20 UTC\nTheir code, versions and data are gone, as they chose. …\n</deleted-bots>";
  expect(splitPreviewNews(`${team}\n\n${deleted}\n\n${apps}\n\nwhere is raxy?`)).toEqual({ team: [{ id: "tm_c3", text: "Hello from the team.", report: null }], news: null, text: "where is raxy?", files: [] });
  // What is new in the bot SDK: camel-builder's alone, right after the team's.
  const sdk = "<sdk-changed>\nThe bot SDK changed since your conversation last read it (now version `bbd7f7e6aa`).\nNew since then:\n- 2026-10-28: `ctx.decide` …\n</sdk-changed>";
  expect(splitPreviewNews(`${team}\n\n${sdk}\n\n${unpublished}\n\nmake a mod bot`)).toEqual({ team: [{ id: "tm_c3", text: "Hello from the team.", report: null }], news: null, text: "make a mod bot", files: [] });
  // Only at the front: the same words later in a message are the person's.
  expect(splitPreviewNews(`hi\n\n${apps}`).text).toBe(`hi\n\n${apps}`);
});

it("hides a block whose tag the chat has never named, alone and between known blocks", () => {
  const block = "<brand-new-note>\nFor camel-builder alone.\n</brand-new-note>";
  expect(splitPreviewNews(block)).toEqual({ team: [], news: null, text: "", files: [] });
  expect(splitPreviewNews(`${block}\n\nhello`)).toEqual({ team: [], news: null, text: "hello", files: [] });
  const note = { id: "tm_new", text: "Hello from the team.", report: null };
  const team = teamMessageBlock(note);
  expect(splitPreviewNews(`${team}\n\n<app-news>\napps\n</app-news>\n\n${block}\n\n<preview-news>\nnews\n</preview-news>\n\nhello`)).toEqual({
    team: [note], news: "news", text: "hello", files: [],
  });
  expect(splitPreviewNews(`hello\n\n${block}`).text).toBe(`hello\n\n${block}`);
  expect(splitPreviewNews("<brand-new-note>\nno close").text).toBe("<brand-new-note>\nno close");
});

it("splits only the server's copy of a sent message; sending and failed messages stay as typed", async () => {
  const { attachedBlock } = await import("@shared/attached");
  const note = { id: "tm_sent", text: "Hello from the team.", report: null };
  const file = { path: "/workspace/uploads/shot.png", name: "shot.png", contentType: "image/png", size: 2048 };
  const text = `${teamMessageBlock(note)}\n\n<brand-new-note>\nFor camel-builder alone.\n</brand-new-note>\n\n<preview-news>\nnews\n</preview-news>\n\nhello\n\n${attachedBlock([file], true)}`;
  expect(splitUserMessage({ text, status: "sent" })).toEqual({
    team: [note], news: "news", text: "hello", files: [{ path: file.path, name: file.name, contentType: file.contentType }],
  });
  for (const status of ["sending", "failed"]) {
    expect(splitUserMessage({ text, status })).toEqual({ team: [], news: null, text, files: [] });
  }
});
