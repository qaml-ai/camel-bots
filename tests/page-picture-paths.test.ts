import assert from "node:assert/strict";
import { test } from "node:test";
import { pagePictureIds, pagePicturePaths, PAGE_PICTURE_LIMITS } from "../src/api/page-picture-paths.ts";
import { PAGE_EACH } from "../src/api/page-paths.ts";
import { PageRoutes, PAGE_VIEW_BYTES } from "../src/api/page-routes.ts";
import type { PagePictures, PictureScope } from "../src/api/page-pictures.ts";
import { compilePage } from "../src/shared/pages/compile.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import type { PageNode, PageTree } from "../src/shared/pages/tree.ts";

const image = "pic_" + "a".repeat(26), nested = "pic_" + "b".repeat(26), hidden = "pic_" + "c".repeat(26);
const tree = (...c: PageNode[]): PageTree => ({ v: 1, id: "index", title: { lit: "Pictures" }, access: "member", refresh: "off",
  sourceHash: "pictures", configKeys: [], methods: [], data: [{ name: "read", args: {} }], root: { t: "Page", c } });

function windowPage(): PageTree {
  return tree({ t: "List", p: { of: { data: 0, path: ["panels"] }, opens: { lit: "panel" } } },
    { t: "Window", p: { id: { lit: "panel" } }, row: { t: "Section", c: [
      { t: "Image", p: { src: { row: ["banner"] } } },
      { t: "Table", p: { of: { row: ["items"] }, opensOver: { lit: "item" } } },
    ] } },
    { t: "Window", p: { id: { lit: "item" } }, row: { t: "Section", c: [
      { t: "Image", p: { src: { row: ["pic"] } } },
      { t: "Message", p: { of: { row: ["post"] } } },
      // Malformed stored trees cannot follow another window or cycle forever.
      { t: "List", p: { of: { row: ["children"] }, opensOver: { lit: "panel" } } },
    ] } });
}

const value = { panels: [{ banner: image, items: [{ pic: nested,
  post: { content: hidden, embeds: [{ image: { url: nested } }] }, children: [{ banner: hidden }] }] }] };

test("picture paths follow opensOver into the second Window and stop there", () => {
  const paths = pagePicturePaths([windowPage()]);
  assert.deepEqual(paths, [
    { name: "read", path: ["panels", PAGE_EACH, "banner"], message: false },
    { name: "read", path: ["panels", PAGE_EACH, "items", PAGE_EACH, "pic"], message: false },
    { name: "read", path: ["panels", PAGE_EACH, "items", PAGE_EACH, "post"], message: true },
  ]);
  assert.deepEqual([...pagePictureIds(value, paths)], [image, nested]);
});

function probePage(): PageTree {
  // security-final-a / paths-blowup.ts: 100 lists -> A's 100 lists -> B's 180 Images (585 nodes).
  const outer = Array.from({ length: 100 }, () => '<List of={bot.data("a")} opens="A">{(row) => <Text>{row.x}</Text>}</List>').join("");
  const inner = Array.from({ length: 100 }, () => '<List of={bot.data("b")} opens="B">{(r) => <Text>{r.y}</Text>}</List>').join("");
  const images = '<Image src={row.p} alt="p" />'.repeat(180);
  const source = `import { Page, Section, Text, List, Window, Image, bot } from "@camel/ui";
    export default <Page title="P" access="member">${outer}
      <Window id="A" title="A">{(row) => <Section>${inner}</Section>}</Window>
      <Window id="B" title="B">{(row) => <Section>${images}</Section>}</Window></Page>;`;
  const result = compilePage("ui/index.tsx", source, { data: { a: { access: "member" }, b: { access: "member" } }, methods: {} });
  assert.ok(result.ok, JSON.stringify(result));
  return result.tree;
}

test("the nested-window blowup probe keeps one path in under a second and its ten-page view is cached", () => {
  const page = probePage(), started = performance.now();
  const paths = pagePicturePaths([page]);
  assert.ok(performance.now() - started < 1000);
  assert.ok(paths.length <= PAGE_PICTURE_LIMITS.paths);
  assert.deepEqual(paths, [{ name: "b", path: [PAGE_EACH, "p"], message: false }]);
  const routes: any = new PageRoutes({ setPageAuthorizer() {} } as any, {} as any);
  const build = { version: 1, config: {}, manifest: { ui: { data: { a: { access: "member" }, b: { access: "member" } } } },
    pages: Array.from({ length: 10 }, (_, i) => ({ ...page, id: `p${i}` })) };
  const view = routes.view("pictures", false, build, "member");
  assert.deepEqual(view.picturePaths, paths, "paths dedupe across pages too");
  assert.ok(view.bytes < PAGE_VIEW_BYTES);
  // A cache hit must not revisit any tree, even to prepare picture paths for a data call.
  for (const page of build.pages) Object.defineProperty(page, "root", { get() { assert.fail("cached tree was read again"); } });
  assert.equal(routes.view("pictures", false, build, "member"), view);
});

test("normal pages keep every distinct name/path/message binding, including different openers", () => {
  const page = tree(
    ...["one", "two", "one"].map(key => ({ t: "List", p: { of: { data: 0, path: [key] }, opens: { lit: "row" } } } as PageNode)),
    { t: "Window", p: { id: { lit: "row" } }, row: { t: "Section", c: [
      { t: "Image", p: { src: { row: ["p"] } } },
      { t: "Message", p: { of: { row: ["p"] } } },
      { t: "List", p: { of: { data: 1, path: [] }, opensOver: { lit: "inner" } } },
    ] } },
    { t: "Window", p: { id: { lit: "inner" } }, row: { t: "Image", p: { src: { row: ["p"] } } } },
    { t: "Image", p: { src: { data: 0, path: [0] } } },
    { t: "Image", p: { src: { data: 0, path: ["0"] } } });
  page.data.push({ name: "other", args: {} });
  assert.deepEqual(pagePicturePaths([page]), [
    { name: "read", path: ["one", PAGE_EACH, "p"], message: false },
    { name: "read", path: ["one", PAGE_EACH, "p"], message: true },
    { name: "other", path: [PAGE_EACH, "p"], message: false },
    { name: "read", path: ["two", PAGE_EACH, "p"], message: false },
    { name: "read", path: ["two", PAGE_EACH, "p"], message: true },
    { name: "read", path: [0], message: false },
    { name: "read", path: ["0"], message: false },
  ]);
});

test("the 256-path cap leaves only excess picture positions unsigned and resets for each page", t => {
  t.mock.method(console, "log", () => {}); takeLimitHits();
  const nodes = Array.from({ length: 257 }, (_, i): PageNode => ({ t: "Image", p: { src: { data: 0, path: [`p${i}`] } } }));
  const values = Object.fromEntries(nodes.map((_, i) => [`p${i}`, "pic_" + i.toString(2).padStart(26, "0").replaceAll("0", "a").replaceAll("1", "b")]));
  const normal = pagePicturePaths([tree(...nodes.slice(0, 10))]);
  assert.deepEqual([...pagePictureIds(values, normal)], Object.values(values).slice(0, 10));
  // Repeated positions do not spend the path cap.
  const paths = pagePicturePaths([tree(...nodes.flatMap(node => [node, node]))], "pictures");
  assert.equal(paths.length, 256);
  const ids = pagePictureIds(values, paths);
  assert.deepEqual([...ids], Object.values(values).slice(0, 256));
  assert.equal(ids.has(values.p256), false);
  const nextPage = tree({ t: "Image", p: { src: { data: 0, path: ["extra"] } } });
  assert.equal(pagePicturePaths([tree(...nodes), nextPage]).length, 257);
  assert.ok(takeLimitHits().some(hit => hit.limit === "page_picture_paths" && hit.bot === "pictures" && hit.value === 256));
});

test("the node budget stops distinct opener expansions even when there are few picture paths", t => {
  t.mock.method(console, "log", () => {}); takeLimitHits();
  const page = tree(
    ...Array.from({ length: 100 }, (_, i): PageNode => ({ t: "List", p: { of: { data: 0, path: [`p${i}`] }, opens: { lit: "row" } } })),
    { t: "Window", p: { id: { lit: "row" } }, row: { t: "Section", c: [
      { t: "Image", p: { src: { row: ["pic"] } } }, ...Array.from({ length: 100 }, (): PageNode => ({ t: "Text", c: [{ lit: "Text" }] })),
    ] } },
    { t: "Image", p: { src: { data: 0, path: ["last"] } } });
  const paths = pagePicturePaths([page], "pictures");
  assert.ok(paths.length > 0 && paths.length < 100);
  assert.equal(pagePictureIds({ last: hidden }, paths).has(hidden), false);
  assert.ok(takeLimitHits().some(hit => hit.limit === "page_picture_nodes" && hit.bot === "pictures" && hit.value === 4096));
});

test("member pages sign nested-window pictures only for a data call the viewer can read", async () => {
  const guild = "100000000000000001", user = "300000000000000001";
  const session = { id: "member-session", user: { id: user, name: "Member", avatarUrl: null } };
  const state = { dataAccess: "member", pageAccess: "member", refused: false };
  const signed: string[] = [], dispatched: string[] = [];
  const bots = { setPageAuthorizer() {},
    pageBuild: async () => ({ version: 1,
      manifest: { ui: { data: { read: { access: state.dataAccess } } } }, config: {},
      pages: [{ ...windowPage(), sourceHash: `pictures-${state.pageAccess}`, access: state.pageAccess }], guild: { id: guild, name: "Server" } }),
    runPage: async (_bot: string, _user: string, _build: unknown, event: { name: string }) => {
      dispatched.push(event.name);
      return state.refused ? { ok: false, reason: "page_forbidden" } : { ok: true, result: value };
    },
  };
  const access = { pageRights: async () => ({ rights: "member", guild: { id: guild, name: "Server" }, version: 1 }) };
  const pictures = { signIds: async (scope: PictureScope, ids: Iterable<string>) => {
    assert.deepEqual([scope.bot, scope.guild, scope.preview], ["pictures", guild, false]);
    return Object.fromEntries([...ids].map(id => { signed.push(id); return [id, `https://pictures.example/${id}`]; }));
  } } as PagePictures;
  const routes = new PageRoutes(bots as any, access as any, pictures);
  const read = async () => (await routes.data(session, "pictures",
    { guild, preview: false, version: 1, fetches: [{ name: "read", args: {} }] }))[0];
  const allowed = await read();
  assert.ok(allowed.ok);
  assert.deepEqual(allowed.pictures, { [image]: `https://pictures.example/${image}`, [nested]: `https://pictures.example/${nested}` });
  assert.deepEqual(signed, [image, nested]);
  signed.length = 0;
  state.dataAccess = "owner";
  const denied = await read();
  assert.ok(!denied.ok);
  assert.equal(denied.error.code, "page_forbidden");
  assert.equal("pictures" in denied, false);
  assert.deepEqual(signed, []);
  assert.deepEqual(dispatched, ["read"], "a refused data call never dispatches");
  state.dataAccess = "member"; state.refused = true;
  const refused = await read();
  assert.ok(!refused.ok);
  assert.equal(refused.error.code, "page_forbidden");
  assert.equal("pictures" in refused, false);
  assert.deepEqual(signed, [], "a dispatch-time refusal cannot sign pictures either");
  state.refused = false; state.pageAccess = "owner";
  const hiddenPage = await read();
  assert.equal("pictures" in hiddenPage, false);
  assert.deepEqual(signed, [], "a page hidden from the viewer contributes no image positions");
});
