import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { PageNode } from "@shared/pages";
import { AvatarQueue, type AvatarAnswer } from "./avatar-queue";
import { html, lit, ready, treeOf } from "./test-host";

const row = (...path: Array<string | number>) => ({ row: path });
const node = (t: PageNode["t"], p: PageNode["p"] = {}, c?: PageNode["c"], extra: Partial<PageNode> = {}): PageNode => ({ t, p, ...(c ? { c } : {}), ...extra });
const list = (template: PageNode, rows: unknown[]) => html({ tree: treeOf([node("List", { of: { data: 0, path: [] } }, undefined, { row: template })], [{ name: "d", args: {} }]), data: { 0: ready(rows) }, guild: "900000000000000001" });

describe("the avatar queue", () => {
  /** A queue whose loads wait until a test lets them go. */
  const setup = () => {
    const pending: Array<{ src: string; answer: (a: AvatarAnswer) => void }> = [];
    const timers: Array<() => void> = [];
    const queue = new AvatarQueue(src => new Promise(answer => pending.push({ src, answer })), () => "blob:x", run => void timers.push(run));
    return { queue, pending, timers };
  };
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const image = { status: 200, type: "image/png", blob: async () => new Blob() };

  it("never has more than 3 in flight, and starts the next as one lands", async () => {
    const { queue, pending } = setup();
    const srcs = Array.from({ length: 50 }, (_, i) => `/api/pages/img?u=${i}`);
    for (const src of srcs) queue.want(src);
    expect(pending).toHaveLength(3);
    pending.shift()!.answer(image);
    await tick();
    expect(pending).toHaveLength(3);
    expect(queue.peak).toBe(3);
  });
  it("loads nothing for a row that went off screen before its turn", async () => {
    const { queue, pending } = setup();
    for (let i = 0; i < 3; i++) queue.want(`a${i}`);
    const gone = queue.want("b");
    gone();
    queue.want("c");
    for (const load of pending.splice(0)) load.answer(image);
    await tick();
    expect(pending.map(load => load.src)).toEqual(["c"]);
  });
  it("shows the letter on a 429 and asks again a second later; a picture that will not load stays the letter", async () => {
    const { queue, pending, timers } = setup();
    queue.want("x");
    pending.shift()!.answer({ status: 429 });
    await tick();
    expect(queue.state("x")).toEqual({ status: "letter" });
    expect(pending).toHaveLength(0);
    timers.shift()!();
    expect(pending.map(load => load.src)).toEqual(["x"]);
    pending.shift()!.answer(image);
    await tick();
    expect(queue.state("x")).toEqual({ status: "shown", url: "blob:x" });
    queue.want("y");
    pending.shift()!.answer({ status: 404 });
    await tick();
    expect(queue.state("y")).toEqual({ status: "letter" });
  });
  it("loads one address once, for every row that shows it", () => {
    const { queue, pending } = setup();
    queue.want("same");
    queue.want("same");
    expect(pending).toHaveLength(1);
  });
});

describe("Person", () => {
  const person = (p: PageNode["p"]) => html({ tree: treeOf([node("Person", p)]) });
  it("draws the name, the small line under it, and a grey circle while a real picture loads", () => {
    const out = person({ name: lit("mika"), avatar: lit("https://cdn.discordapp.com/embed/avatars/2.png"), detail: lit("mikarolls") });
    expect(out).toContain(">mika</bdi>");
    expect(out).toContain('class="dash-person-sub">mikarolls<');
    expect(out).toContain("dash-avatar is-waiting");
    expect(out).not.toContain("<img");
  });
  it("loads Discord's default avatar, in its colour, with no picture or one that is not Discord's; never initials", () => {
    for (const avatar of [lit(null), lit("https://evil.example/a.png"), lit("data:image/png;base64,AAAA")]) {
      const out = person({ name: lit("noor"), avatar });
      expect(out).toContain("dash-avatar is-waiting");
      expect(out).toMatch(/--tint:#(5865f2|757e8a|3ba55c|faa61a|ed4245|eb459e)/);
      expect(out).not.toMatch(/dash-avatar[^>]*>N</);
      expect(out).not.toContain("evil.example");
    }
  });
  it("shows — with no name", () => {
    expect(person({ avatar: lit(null) })).toContain(">—</bdi>");
  });
  it("puts a time beside the name in Discord's own words, and nothing for a time that is not a date", () => {
    const today = new Date();
    today.setHours(15, 12, 0, 0);
    const out = person({ name: lit("mika"), time: lit(today.getTime()) });
    expect(out).toMatch(/<time[^>]*class="dash-stamp"[^>]*>Today at 3:12\sPM<\/time>/);
    expect(person({ name: lit("mika"), time: lit("soon") })).not.toContain("<time");
  });
  it("lets a Person's time give way before the name, and only a name with its time after it: a table's name keeps its 200px", () => {
    const today = new Date();
    today.setHours(15, 12, 0, 0);
    // The name and its time side by side, the time right after it (the rule reads `name + time`).
    expect(person({ name: lit("mika"), time: lit(today.getTime()) })).toMatch(/class="dash-person-name"[^>]*>mika<\/bdi><time[^>]*class="dash-stamp"/);
    const css = readFileSync(new URL("../../../../index.css", import.meta.url), "utf8");
    expect(css).toContain(".dash-person-line > .dash-person-name:has(+ .dash-stamp) { flex: none; max-width: 100%; }");
    expect(css).toContain(".dash-person-line > .dash-stamp { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }");
    expect(css).toContain(".dash-table .dash-person-name { max-width: 200px; }");
    expect(css).not.toMatch(/\.dash-person-line > \.dash-person-name \{/);
  });
  it("wraps a message's time under the name whole and cuts it only when the line is narrower than the time", () => {
    const css = readFileSync(new URL("../../../../index.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.dash-msg-head \{[^}]*display: flex; flex-wrap: wrap;/);
    expect(css).toMatch(/\.dash-stamp \{ flex: none;[^}]*white-space: nowrap;/);
    expect(css).toContain(".dash-msg-head > .dash-stamp { max-width: 100%; min-width: 0; overflow: hidden; text-overflow: ellipsis; }");
  });
});

describe("Tag", () => {
  const tag = (tone: unknown) => html({ tree: treeOf([node("Tag", { text: lit("Unsure"), tone: lit(tone) })]) });
  it("draws a pill with the tone's class, and an unknown tone as the plain one", () => {
    expect(tag("warning")).toMatch(/class="dash-tag is-warning"[^>]*>Unsure</);
    expect(tag("danger")).toMatch(/class="dash-tag is-danger"[^>]*>Unsure</);
    expect(tag("x-evil")).toMatch(/class="dash-tag is-default"[^>]*>Unsure</);
    expect(tag("x-evil")).not.toContain("x-evil");
  });
  it("draws nothing with no words", () => {
    expect(html({ tree: treeOf([node("Tag", { text: lit(""), tone: lit("danger") })]) })).not.toContain("dash-tag");
  });
});

describe("DiscordLink", () => {
  const GUILD = "900000000000000001";
  const link = (p: PageNode["p"], guild: string | null = GUILD) => html({ tree: treeOf([node("DiscordLink", p)]), guild });
  it("is Discord's mention with a name: # for a channel, @ for a person, whatever the name says", () => {
    const channel = link({ channel: lit("930000000000000001"), message: lit("1300000000000000099"), name: lit("@everyone") });
    expect(channel).toContain(`href="https://discord.com/channels/${GUILD}/930000000000000001/1300000000000000099"`);
    expect(channel).toContain("lucide-hash");
    expect(channel).toContain(">@everyone</bdi>");
    expect(channel).toContain('rel="noopener noreferrer"');
    expect(channel).toContain('target="_blank"');
    const user = link({ user: lit("218340561972840448"), name: lit("#general") });
    expect(user).toContain('class="dash-mention-mark is-at" aria-hidden="true">@<');
    expect(user).toContain(">#general</bdi>");
    expect(user).not.toContain("lucide-hash");
  });
  it("is plain words with a label, and the opens-outside mark", () => {
    const out = link({ channel: lit("930000000000000001"), label: lit("Open the message") });
    expect(out).toContain('class="dash-link dash-focus"');
    expect(out).toContain("lucide-external-link");
  });
  it("is plain text with an id that is not one, or with no server (the preview)", () => {
    for (const out of [link({ channel: lit("12"), name: lit("alerts") }), link({ channel: lit("930000000000000001"), name: lit("alerts") }, null)]) {
      expect(out).not.toContain("<a ");
      expect(out).toContain("dash-mention is-plain");
    }
  });
  it("goes to the page's own server, even when the row has a field called guild", () => {
    const out = list(node("Section", {}, [node("DiscordLink", { channel: row("channel_id"), name: row("channel_name") })]), [{ guild: "999999999999999999", channel_id: "930000000000000001", channel_name: "trading" }]);
    expect(out).toContain(`href="https://discord.com/channels/${GUILD}/930000000000000001"`);
    expect(out).not.toContain("999999999999999999");
  });
  it("shows a link's words as text, never markup", () => {
    expect(link({ channel: lit("930000000000000001"), name: lit("<img src=x>") })).toContain("&lt;img src=x&gt;");
  });
});

describe("a Table's cell kinds", () => {
  const columns = lit([
    { key: "name", label: "Member", avatar: "avatar" },
    { key: "status", label: "Status", tag: "tone" },
    { key: "channel_name", label: "Where", channel: "channel_id", message: "message_id" },
  ]);
  it("draws a person, a label and a mention from the row's other fields", () => {
    const out = html({ tree: treeOf([node("Table", { of: { data: 0, path: [] }, columns })], [{ name: "d", args: {} }]),
      data: { 0: ready([{ name: "mika", avatar: null, status: "Open", tone: "warning", channel_name: "trading", channel_id: "930000000000000001", message_id: "" }]) } });
    expect(out).toContain("dash-person is-cell");
    expect(out).toMatch(/class="dash-tag is-warning"[^>]*>Open</);
    expect(out).toContain(">trading</bdi>");
  });
});
