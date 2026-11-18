import assert from "node:assert/strict";
import { test } from "node:test";
import { pagePictureIds, pagePicturePaths } from "../src/api/page-picture-paths.ts";
import { PAGE_EACH } from "../src/api/page-paths.ts";
import { PageRoutes } from "../src/api/page-routes.ts";
import type { PagePictures, PictureScope } from "../src/api/page-pictures.ts";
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
