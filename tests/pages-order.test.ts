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
    "ui/stats.tsx": page("Stats"),
    "ui/admin.tsx": page("Admin"),
    "ui/moderation.tsx": page("Moderation", 20),
    "ui/cases.tsx": page("Cases", 0),
  }), ["cases", "zebra", "moderation", "admin", "stats"]);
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

test("ui/index.tsx with no order counts as 0: it is first unless another page asks to be", () => {
  // Before a page with no order whose path sorts before it, and before a page with an order above 0.
  assert.deepEqual(ids({ "ui/about.tsx": page("About"), "ui/index.tsx": page("Home") }), ["index", "about"]);
  assert.deepEqual(ids({ "ui/cases.tsx": page("Cases", 10), "ui/index.tsx": page("Home") }), ["index", "cases"]);
  assert.deepEqual(ids({ "ui/about.tsx": page("About"), "ui/cases.tsx": page("Cases", 10), "ui/index.tsx": page("Home") }), ["index", "cases", "about"]);
  // Given an order, index is a page like any other: after a page with a lower one.
  assert.deepEqual(ids({ "ui/about.tsx": page("About"), "ui/cases.tsx": page("Cases", 10), "ui/index.tsx": page("Home", 20) }), ["cases", "index", "about"]);
  // A page with order={0} ties with it, and a tie goes by path: about sorts before index, zebra after it.
  assert.deepEqual(ids({ "ui/index.tsx": page("Home"), "ui/about.tsx": page("About", 0) }), ["about", "index"]);
  assert.deepEqual(ids({ "ui/zebra.tsx": page("Zebra", 0), "ui/index.tsx": page("Home") }), ["index", "zebra"]);
});

test("pages with no order stay by path after ui/index.tsx, and their trees say nothing new", () => {
  const compiled = compilePages({ "ui/stats.tsx": page("Stats"), "ui/index.tsx": page("Home"), "ui/admin.tsx": page("Admin") }, {});
  assert.deepEqual(compiled.pages.map(tree => tree.id), ["index", "admin", "stats"]);
  // Being first is index's place in the list only: nothing is written into its tree for it.
  for (const tree of compiled.pages) {
    assert.equal("order" in tree, false);
    assert.equal("kit" in tree, false);
  }
  // With no ui/index.tsx the pages are by path, as before.
  assert.deepEqual(ids({ "ui/stats.tsx": page("Stats"), "ui/home.tsx": page("Home"), "ui/admin.tsx": page("Admin") }), ["admin", "home", "stats"]);
  // A page with an order carries it at the top, beside its title. The order alone is not kit 2: the tree has no `kit`.
  const ordered = compilePages({ "ui/index.tsx": page("Home", 10) }, {}).pages[0]!;
  assert.equal(ordered.order, 10);
  assert.equal("kit" in ordered, false);
  assert.deepEqual(Object.keys(ordered).slice(0, 5), ["v", "id", "title", "order", "access"]);
});

test("a bot with no pages still gets its generated Settings page, alone", () => {
  assert.deepEqual(ids({ "src/bot.ts": "export default {};" }), ["index"]);
});
