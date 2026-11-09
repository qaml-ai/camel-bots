import { test } from "node:test";
import assert from "node:assert/strict";
import { compilePages } from "../src/api/pages.ts";
import { previewPage } from "../src/api/preview-ui.ts";

test("browserless page evidence prunes config metadata and never dispatches steps as methods", async () => {
  const manifest = { config: { secret: { type: "text" as const, label: "Secret", default: "hidden" } }, ui: {
    data: { private: { access: "owner" as const, input: { type: "object" as const } }, rows: { access: "member" as const, input: { type: "object" as const } } },
    methods: { save: { access: "owner" as const, input: { type: "object" as const } } },
  } };
  const compiled = compilePages({ "ui/index.tsx": `import { Page, Text, List, Button, bot, config } from "@camel/ui";
    export default (<Page title="Dashboard" access="member"><Text>{config.secret}{bot.data("private")}</Text><List of={bot.data("rows")}>{(row) => <Text>{row.name}</Text>}</List><Button label="Save" action={bot.method("save")}/></Page>);` }, manifest);
  assert.deepEqual(compiled.problems, []);
  const events: unknown[] = [];
  const result = await previewPage({ as: "member", steps: [{ type: "click", label: "Save" }, { type: "type", label: "Name", text: "test" }, { type: "assert", text: "Row 1" }] }, {
    ...compiled, manifest, config: { secret: "hidden" }, guild: { id: "100000000000000001", name: "Preview" },
  }, "bot", { id: "200000000000000001", name: "Member" }, async event => {
    events.push(event);
    assert.equal(event.op, "data");
    assert.equal(event.name, "rows");
    assert.equal(event.call.rights, "member");
    assert.equal(event.call.preview, true);
    return { ok: true, result: [{ name: "Row 1" }], wallMs: 0, logs: [] };
  });
  assert.equal(events.length, 1);
  assert.equal(result.callErrors.length, 1);
  assert.equal(result.stepErrors.length, 1);
  assert.equal(result.assertions[0].passed, true);
  assert.doesNotMatch(JSON.stringify(result), /private|secret|hidden|"save"/);
  assert.match(result.outline, /List: 1 rows/);
  const unavailable = await previewPage({ page: "missing" }, { ...compiled, manifest, config: {}, guild: { id: "100000000000000001", name: "Preview" } }, "bot", { id: "200000000000000001", name: "Owner" }, async () => { throw new Error("must not run"); });
  assert.equal(unavailable.tree, null);
  assert.deepEqual(unavailable.data, []);
});
