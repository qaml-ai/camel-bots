import assert from "node:assert/strict";
import { test } from "node:test";
import { compilePages } from "../src/api/pages.ts";
import { offeredFields, pageBoundedArgs, pageFieldValues, pageMentionIds, pageMessagePaths, pageNormalizedArgs, pageVisibleArgs } from "../src/api/page-fields.ts";
import { formatPageUsers, pageUserPaths } from "../src/api/page-users.ts";
import type { PageMentionPath } from "../src/api/page-fields.ts";
import type { BotManifest } from "../src/types.ts";

const page = (body: string) => `import { Page, Table, List, Window, Section, Text, Form, Field, FieldList, bot } from "@camel/ui"; export default <Page title="Test">${body}</Page>`;
const range = (length: number) => Array.from({ length }, (_, i) => i);
const compile = (bodies: string[]) => {
  const result = compilePages(Object.fromEntries(bodies.map((body, i) => [`ui/p${i}.tsx`, page(body)])), {
    ui: { data: { rows: { access: "owner" } }, methods: { save: { access: "owner" } } },
  } as BotManifest);
  assert.deepEqual(result.problems, []);
  return result.pages;
};

test("B2 mention attack: 290 openers × 290 markdown Texts dedupe across ten pages", t => {
  const body = '<Table of={bot.data("rows").rows} columns={[{key:"n",label:"N"}]} opens="w" />'.repeat(290)
    + '<Window id="w" title="Row">{(row) => <Section>' + '<Text format="markdown">{row.bio}</Text>'.repeat(290) + '</Section>}</Window>';
  const pages = compile(Array(10).fill(body));
  const value = { rows: Array.from({ length: 21_000 }, () => ({})) };
  assert.ok(JSON.stringify(value).length < 64_000);
  const start = performance.now();
  const paths = pageMessagePaths(pages, "rows");
  assert.deepEqual(paths, [{ path: ["rows", "*", "bio"], format: "markdown" }]);
  assert.equal(pageMessagePaths(pages, "rows"), paths, "paths are cached for this version and data name");
  assert.equal(pageMentionIds(value, paths).users.size, 0);
  const ms = performance.now() - start;
  t.diagnostic(`B2 mention attack (ten pages, cold paths + 21,000 rows): ${ms.toFixed(2)} ms`);
  assert.ok(ms < 250, `mention attack took ${ms.toFixed(2)} ms`);
});

test("distinct mention paths read each answer property once and stop when the id caps fill", () => {
  let reads = 0;
  const paths: PageMentionPath[] = range(500).map(i => ({ path: ["rows", "*", `p${i}`], format: "markdown" }));
  const value = { rows: range(200).map(() => ({ get unused() { reads++; return ""; } })) };
  pageMentionIds(value, paths);
  assert.ok(reads <= 200, `walked irrelevant fields ${reads} times`);
  let visited = 0;
  const rows = range(100).map(i => ({ get words() {
    visited++;
    const id = String(300000000000000000n + BigInt(i));
    return `<@${id}> <@&${id}> <#${id}>`;
  } }));
  const ids = pageMentionIds({ rows }, [{ path: ["rows", "*", "words"], format: "markdown" }]);
  assert.equal(visited, 50);
  assert.deepEqual([ids.users.size, ids.roles.size, ids.channels.size], [50, 50, 50]);
});

test("user names dedupe dense columns and walk a large answer without promises per empty row", async t => {
  const columns = range(1500).map(i => `{key:"p${i}",label:"N",format:"user"}`).join(",");
  const pages = compile([`<Table of={bot.data("rows").rows} columns={[${columns}]} />`]);
  const value = { rows: Array.from({ length: 21_000 }, () => ({})) };
  const start = performance.now();
  const paths = pageUserPaths(pages, "rows");
  assert.equal(pageUserPaths(pages, "rows"), paths);
  assert.equal(await formatPageUsers(pages, "rows", value, new Map(), async () => { throw new Error("No ids"); }), value);
  const ms = performance.now() - start;
  t.diagnostic(`User paths (1,500 distinct columns + 21,000 rows): ${ms.toFixed(2)} ms`);
  assert.ok(ms < 250, `user paths took ${ms.toFixed(2)} ms`);
  const repeated = compile(['<Table of={bot.data("rows").rows} columns={[{key:"id",label:"N",format:"user"}]} />'.repeat(290)]);
  assert.deepEqual(pageUserPaths(repeated, "rows"), [["rows", "*", "id"]]);
  const ids = { rows: [{ id: "300000000000000001" }, { id: "300000000000000001" }] };
  let calls = 0;
  assert.deepEqual(await formatPageUsers(repeated, "rows", ids, new Map(), async () => { calls++; return "Name"; }), { rows: [{ id: "@Name" }, { id: "@Name" }] });
  assert.equal(calls, 1);
  assert.equal(ids.rows[0].id, "300000000000000001", "the handler's answer is unchanged");
});

test("B2 method attack: 4,250 declared cells never multiply 16,000 submitted rows", t => {
  for (const type of ["text", "color"]) {
    const pages = compile(range(10).map(p => range(85).map(f => '<Form action={bot.method("save")}><FieldList name="q" label="Q">'
      + range(5).map(c => `<Field name="k${p * 425 + f * 5 + c}" label="L" type="${type}" />`).join("") + '</FieldList></Form>').join("")));
    const args = { q: Array(16_000).fill(0) };
    assert.ok(JSON.stringify(args).length < 32_768);
    const start = performance.now();
    const fields = offeredFields(pages, pages, "save");
    assert.equal(offeredFields(pages, pages, "save"), fields, "offerings are cached");
    assert.equal(pageBoundedArgs(fields, args)?.field, "q");
    const cold = performance.now() - start;
    const warmStart = performance.now();
    for (let i = 0; i < 100; i++) assert.equal(pageBoundedArgs(offeredFields(pages, pages, "save"), args)?.field, "q");
    const warm = (performance.now() - warmStart) / 100;
    t.diagnostic(`B2 ${type} cells: cold ${cold.toFixed(2)} ms; cached refusal ${warm.toFixed(3)} ms`);
    assert.ok(cold < 250 && warm < 5, `method work took cold ${cold} ms, cached ${warm} ms`);
    // A legal sparse call visits its one sent cell, even though 4,250 are declared.
    const sparse = { q: [{ k0: type === "color" ? "657930" : "hello" }] };
    assert.equal(pageBoundedArgs(fields, sparse), null);
    const sent = pageNormalizedArgs(fields, pageVisibleArgs(pages, "save", sparse));
    assert.deepEqual(pageFieldValues(fields, sent).map(({ field }) => field.name), ["q", "q.0.k0"]);
    assert.deepEqual(sent, { q: [{ k0: type === "color" ? 657930 : "hello" }] });
  }
});

test("B2 controller attack: 3,000 dependents reject a 16,300-entry select before visibility", t => {
  const choices = range(24).map(i => `{label:"${i+1}",value:${i+1}}`).join(",");
  const equals = range(24).map(i => i+1).join(",");
  const pages = compile(range(10).map(p => `<Form action={bot.method("save")}> <Field name="mode" label="Mode" type="select" multiple choices={[${choices}]} />`
    + range(300).map(i => `<Field name="f${p}_${i}" label="F" type="text" showIf={{key:"mode",equals:[${equals}]}} />`).join("") + '</Form>'));
  const args = { mode: Array(16_300).fill(0) };
  assert.ok(JSON.stringify(args).length < 32_768);
  const start = performance.now();
  const fields = offeredFields(pages, pages, "save");
  assert.equal(pageBoundedArgs(fields, args)?.field, "mode");
  const ms = performance.now() - start;
  t.diagnostic(`B2 controller attack (cold declarations + refusal): ${ms.toFixed(2)} ms`);
  assert.ok(ms < 250, `controller work took ${ms.toFixed(2)} ms`);
});


test("overlapping wildcard and explicit paths visit once and keep format meanings separate", async () => {
  let reads = 0;
  const rows = [{ get words() { reads++; return "<@300000000000000001>"; } }];
  const ids = pageMentionIds({rows}, [
    {path:["rows","*","words"],format:"markdown"},
    {path:["rows",0,"words"],format:"markdown"},
    {path:["rows",0,"words"],format:"role"},
  ]);
  assert.equal(reads,1);
  assert.deepEqual([...ids.users],["300000000000000001"]);
  assert.equal(ids.roles.size,0);
  const pages = compile(['<Text format="user">{bot.data("rows").rows[0].id}</Text><Table of={bot.data("rows").rows} columns={[{key:"id",label:"N",format:"user"}]} />']);
  let calls = 0;
  assert.deepEqual(await formatPageUsers(pages,"rows",{rows:[{id:"300000000000000001"}]},new Map(),async()=>{calls++;return "Here";}),{rows:[{id:"@Here"}]});
  assert.equal(calls,1);
});
