import { test } from "node:test";
import assert from "node:assert/strict";
import { compilePages } from "../src/api/pages.ts";

const page = (title: string, order?: number) =>
  `import { Page, Text } from "@camel/ui";\nexport default (<Page title="${title}" access="member"${order === undefined ? "" : ` order={${order}}`}><Text>${title}</Text></Page>);`;
const ids = (files: Record<string, string>) => {
  const compiled = compilePages(files, {});
  assert.deepEqual(compiled.problems, []);
  return compiled.pages.map(tree => tree.id);
};

test("the list of pages is sorted by order, low first, then by path; a page with no order is last", () => {
  // The files are given out of order on purpose: neither the object's order nor the path decides for a page with an order.
  assert.deepEqual(ids({
    "ui/zebra.tsx": page("Zebra", 10),
    "ui/index.tsx": page("Home"),
    "ui/admin.tsx": page("Admin"),
    "ui/moderation.tsx": page("Moderation", 20),
    "ui/cases.tsx": page("Cases", 0),
  }), ["cases", "zebra", "moderation", "admin", "index"]);
});

test("the same order twice goes by path", () => {
  assert.deepEqual(ids({
    "ui/tickets.tsx": page("Tickets", 10),
    "ui/appeals.tsx": page("Appeals", 10),
    "ui/last.tsx": page("Last", 999),
    "ui/cases.tsx": page("Cases", 10),
    "ui/first.tsx": page("First", 5),
  }), ["first", "appeals", "cases", "tickets", "last"]);
});

test("pages with no order stay by path, as before, and their trees say nothing new", () => {
  const compiled = compilePages({ "ui/stats.tsx": page("Stats"), "ui/index.tsx": page("Home"), "ui/admin.tsx": page("Admin") }, {});
  assert.deepEqual(compiled.pages.map(tree => tree.id), ["admin", "index", "stats"]);
  for (const tree of compiled.pages) {
    assert.equal("order" in tree, false);
    assert.equal("kit" in tree, false);
  }
  // A page with an order carries it at the top, beside its title.
  const ordered = compilePages({ "ui/index.tsx": page("Home", 10) }, {}).pages[0]!;
  assert.equal(ordered.order, 10);
  assert.deepEqual(Object.keys(ordered).slice(0, 5), ["v", "kit", "id", "title", "order"]);
});

test("a bot with no pages still gets its generated Settings page, alone", () => {
  assert.deepEqual(ids({ "src/bot.ts": "export default {};" }), ["index"]);
});
