import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compilePage, type PageContext } from "../src/shared/pages/compile.ts";
import { compilePages } from "../src/api/pages.ts";
import { isPageNode, type PageNode } from "../src/shared/pages/tree.ts";
import type { BotManifest } from "../src/types.ts";

const page = (body: string) => `import { Page, Section, Text, Stat, Progress, Message, Table, List, Form, Field, FieldList, Switch, Button, Tabs, Tab, Window, bot, config } from "@camel/ui"; export default <Page title="Test">${body}</Page>;`;
const form = (body: string, props = "") => `<Form action={bot.method("save")} ${props}>${body}</Form>`;
const field = (name = "value", type = "text", props = "") => `<Field name="${name}" label="Value" type="${type}" ${props} />`;
const group = (body = field(), props = "") => `<FieldList name="questions" label="Questions" ${props}>${body}</FieldList>`;
function compiled(body: string, context: PageContext = {}) {
  const result = compilePage("ui/index.tsx", page(body), context);
  assert.ok(result.ok, JSON.stringify(result));
  return result;
}
function refused(body: string, code: string, context: PageContext = {}) {
  const result = compilePage("ui/index.tsx", page(body), context);
  assert.equal(result.ok, false, body);
  if (result.ok) throw new Error("expected refusal");
  assert.ok(result.problems.some(problem => problem.code === code), JSON.stringify(result.problems));
  for (const problem of result.problems) {
    assert.match(problem.code, /^[a-z][a-z0-9_]*$/);
    assert.match(problem.part, /^[A-Z][A-Za-z0-9]*$/);
    assert.ok(problem.message.endsWith("."), problem.message);
    assert.doesNotMatch(problem.message, /\b(?:sql|cron)\b/i);
  }
  return result;
}
function parts(node: PageNode): PageNode[] {
  return [node, ...(node.c ?? []).filter(isPageNode).flatMap(parts), ...(node.row ? parts(node.row) : [])];
}
const first = (body: string, type: string) => parts(compiled(body).tree.root).find(node => node.t === type)!;
const fixture = (name: string) => {
  const source = readFileSync(new URL(`./fixtures/pages/kit4/${name}.tsx.txt`, import.meta.url), "utf8");
  const result = compilePage(`ui/${name}.tsx`, source);
  assert.ok(result.ok, JSON.stringify(result));
  return result;
};

test("kit 4 marks new features without upgrading old-only or fragment pages", () => {
  for (const name of ["field-list", "chips", "show-if", "large-window", "switch", "button-submit", "live-message", "color-emoji-hint", "choices", "filter-choices", "empty-unit", "time-zone", "markdown-role", "tab-count-columns", "reorder", "window-fields"]) assert.equal(fixture(name).tree.kit, 4, name);
  assert.equal(fixture("kit3-only").tree.kit, 3);
  assert.equal(fixture("form-when").tree.kit, 4);
  assert.equal(fixture("fragment-window").tree.kit, 2);
  for (const name of ["button-label", "fragment"]) assert.equal(fixture(name).tree.kit, undefined);
  // Later kit 3 parts must not lower a kit 4 page's requirement.
  assert.equal(compiled('<Switch label="On" value={true} action={bot.method("save")} /><Progress value={1} /><Text unless={config.hide}>Shown</Text>'+form(field("duration", "duration"))).tree.kit, 4);
});

test("FieldLists have local child paths and inherit their Form's method access", () => {
  const result = compiled(form(group(field("channel", "channel") + field("label"))));
  assert.deepEqual(result.methodFields.map(({name,type}) => [name,type]), [["questions","FieldList"],["questions[].channel","channel"],["questions[].label","text"]]);
  refused(form(group(field("channel", "channel"))), "picker_access", {methods:{save:{access:"member"}}});
  refused(group(), "field_list_parent");
  refused('<Button label="Save" action={bot.method("save")} confirm="Save these changes?">'+group()+'</Button>', "field_list_parent");
  refused('<List of={bot.data("rows")}>{(row) => '+form(group())+'}</List>', "field_list_parent");
  refused(form(group(group())), "field_list_parent");
  refused(form(group('<Text>No</Text>')), "field_list_child");
  refused(form(group("")), "field_list_fields");
  refused(form(group(Array.from({length:6},(_,i)=>field(`f${i}`)).join(""))), "field_list_fields");
  refused(form(group(field()+field())), "duplicate_field");
  refused(form(group(field("bad.name"))), "field_list_name");
  refused(form(group(field(), 'min={3} max={2}')), "field_list_bounds");
  for (const value of ['{}','["bad"]','[{ other: "bad" }]','bot.data("x").rows']) refused(form(group(field(), `default={${value}}`)), "field_list_default");
  refused(form(group(field(), 'max={1} default={[{},{}]}')), "field_list_default");
  compiled(form(group(field(), 'default={config.questions}')));
});

test("showIf targets earlier siblings in the same group, with matching values and no chains", () => {
  for (const type of ["text", "boolean", "select"]) {
    const equals = type === "boolean" ? "true" : '"yes"';
    const body = field("enabled",type)+field("reason","text",`showIf={{key:"enabled",equals:${equals}}} required`);
    compiled(form(body));
    compiled(form(group(body)));
    compiled(`<Button label="Edit" action={bot.method("save")} confirm="Save these changes?">${body}</Button>`);
  }
  compiled(form(field("enabled","select","multiple")+field("reason","text",'showIf={{key:"enabled",equals:[1,"yes"]}}')));
  for (const condition of ['{}','{ key: "enabled" }','{ key: "enabled", equals: [] }','{ key: "enabled", equals: {} }','{ key: "enabled", equals: null }','{ key: "enabled", equals: true, extra: 1 }',`{ key: "enabled", equals: [${Array(26).fill('true').join(',')}] }`]) refused(form(field("enabled","boolean")+field("reason","text",`showIf={${condition}}`)), "show_if_shape");
  const dependent = field("reason","text",'showIf={{key:"enabled",equals:true}}');
  refused(form(dependent+field("enabled","boolean")), "show_if_key");
  refused(form(field("enabled","boolean"))+form(dependent), "show_if_key");
  refused(form(field("enabled","boolean")+group(dependent)), "show_if_key");
  refused(form(field("enabled","boolean")+dependent+field("note","text",'showIf={{key:"reason",equals:"yes"}}')), "show_if_chain");
  refused(form(field("enabled","number")+dependent), "show_if_type");
  refused(form(field("enabled","text","multiple")+dependent), "show_if_type");
  refused(form(field("enabled","text")+dependent), "show_if_value");
  for (const prop of ['when={config.on}','unless={config.on}']) refused(form(field("enabled","boolean")+field("reason","text",`showIf={{key:"enabled",equals:true}} ${prop}`)), "show_if_condition");
});

test("Switches register boolean fields, preserve args and refuse collisions", () => {
  const result=compiled('<Switch label="Enabled" value={bot.data("state").on} action={bot.method("save")} args={{id:config.id}} />');
  assert.equal(result.methodFields[0]!.name,"on");
  assert.equal(result.methodFields[0]!.type,"boolean");
  assert.equal(result.methodFields[0]!.checked,true);
  assert.deepEqual(result.tree.methods,["save"]);
  refused('<Switch label="On" value={true} action={bot.method("save")} args={{on:true}} />',"switch_arg");
  refused('<Switch label="On" value={true} action={bot.method("save")} name="constructor" />',"switch_name");
  refused('<Switch label="On" value={true} action="save" />',"method_action");
});

test("live previews get one private fetch seeded only from literal Form args and defaults", () => {
  const result=fixture("live-message");
  assert.deepEqual(result.tree.data,[{name:"preview",args:{}},{name:"preview",args:{kind:{lit:"welcome"},text:{lit:"Hello"},color:{lit:5793266}}}]);
  const body=form(field("text","text",'default="Hello"')+'<Message of={bot.data("preview")} live />');
  const missing=compiled(body,{data:{preview:{}}});
  assert.ok(missing.warnings.some(warning=>warning.code==="live_input"));
  const valid=compiled(body,{data:{preview:{input:{type:"object",properties:{text:{type:"string"}},additionalProperties:false}}}});
  assert.ok(!valid.warnings.some(warning=>warning.code==="live_input"));
  refused(body,"live_defaults",{data:{preview:{input:{type:"object",properties:{text:{type:"integer"}}}}}});
  refused('<Message of={bot.data("preview")} live />',"live_parent");
  refused('<List of={bot.data("rows")}>{(row) => '+body+'}</List>',"live_parent");
  refused(form('<Message of={bot.data("preview")} />'),"form_message");
  refused(form('<Message of={bot.data("preview")} live /><Message of={bot.data("preview")} live />'),"live_count");
  refused(form('<Message of={config.preview} live />'),"live_data");
  refused('<Text live>Preview</Text>',"unknown_prop");
  const twice=compiled(form('<Message of={bot.data("preview")} live />')+form('<Message of={bot.data("preview")} live />'));
  assert.equal(twice.tree.data.length,2);
});

test("new Field types, chip limits, hints and zones use the specified sources", () => {
  assert.deepEqual(first(form(field("color","color",'default="#AAbB00"')), "Field").p!.default,{lit:0xaabb00});
  for (const value of ['-1','16777216','1.2','"#fff"','"red"']) refused(form(field("color","color",`default={${value}}`)),"color_default");
  for (const max of [1,25,1000]) compiled(form(field("words","text",`multiple max={${max}}`)));
  refused(form(field("words","text","multiple max={1001}")),"field_multiple_max");
  refused(form(field("channel","channel","multiple max={26}")),"field_multiple_max");
  refused(form(field("text","text",'hint={bot.data("help").text}')),"field_hint");
  refused('<List of={bot.data("rows")}>{(row) => '+form(field("text","text",'hint={row.help}'))+'}</List>',"field_hint");
  for (const type of ["date","datetime","time"]) compiled(form(field("at",type,'zone="America/New_York"')));
  refused(form(field("at","text",'zone="UTC"')),"field_zone_type");
  for (const zone of ['"No/Such_Zone"','"+05:00"','bot.data("x").zone']) refused(form(field("at","time",`zone={${zone}}`)),"field_zone");
  compiled(form(field("at","time",'zone={config.zone}')),{config:["zone"],configTypes:{zone:"timezone"}});
  refused(form(field("at","time",'zone={config.zone}')),"field_zone_config",{config:["zone"],configTypes:{zone:"text"}});
});

test("new value props cannot introduce unrelated fetches into old rendering paths", () => {
  refused('<Stat label="Total" value={bot.data("stats").total} unit={bot.data("other").unit} />',"unit_source");
  refused('<Progress value={1} when={bot.data("stats").on} unit={bot.data("stats").unit} />',"unit_source");
  for (const part of ["Stat","Progress"]) compiled(`<${part} label="Total" unit={bot.data("stats").unit} value={bot.data("stats").total} />`);
  refused('<List of={bot.data("items").rows} empty={bot.data("other").empty}>{(row)=><Text>{row.name}</Text>}</List>',"empty_source");
  for (const control of ['paged','search="Search"','filters={[{name:"kind",label:"Kind",choices:"kinds"}]}']) refused(`<List of={bot.data("items").rows} ${control} empty={bot.data("items").empty}>{(row)=><Text>{row.name}</Text>}</List>`,"empty_source");
  refused(form(field("item","select",'choices={bot.data("items")}')),"field_choices");
  const filters=compiled('<Table of={bot.data("items").rows} filters={[{name:"kind",label:"Kind",choices:"kinds"}]} columns={[{key:"name",label:"Name"}]} />',{data:{items:{input:{type:"object",properties:{kind:{type:"string"}}},output:{type:"object",properties:{rows:{type:"array",items:{type:"object",properties:{name:{type:"string"}}}},kinds:{type:"array"}}}}}});
  assert.deepEqual(filters.tree.data[0]!.args,{});
  refused('<Table of={bot.data("items")} filters={[{name:"kind",label:"Kind",choices:"kinds"}]} columns={[{key:"name",label:"Name"}]} />',"filter_choices_rows");
});

test("markdown, roles, counts, fragments and reorder retain the old shapes", () => {
  for (const prop of ['quote','title','spoiler']) refused(`<Text format="markdown" ${prop}>Words</Text>`,prop==="quote"?"quote_format":"markdown_style");
  for (const part of ["Stat","Progress"]) refused(`<${part} label="Value" value={1} format="role" />`,"format_value");
  for (const count of ['1','"5"']) refused(`<Tabs><Tab title="Queue" count={${count}}><Text>Queue</Text></Tab></Tabs>`,"tab_count");
  const content='<Text>{row.name}</Text><Button label="Save" action={bot.method("save")} args={{id:row.id}} />';
  const fragment=compiled(`<List of={bot.data("rows")}>{(row)=><>${content}</>}</List>`).tree;
  const section=compiled(`<List of={bot.data("rows")}>{(row)=><Section>${content}</Section>}</List>`).tree;
  const {sourceHash:a,...f}=fragment; const {sourceHash:b,...s}=section;
  assert.equal(JSON.stringify(f),JSON.stringify(s));
  const window=fixture("fragment-window").tree;
  assert.equal(parts(window.root).find(part=>part.t==="Window")!.row!.t,"Section");
  for (const control of ['paged','search="Search"','filters={[{name:"kind",label:"Kind",choices:"kinds"}]}']) refused(`<List of={bot.data("items").rows} reorder={bot.method("move")} ${control}>{(row)=><Text>{row.name}</Text>}</List>`,"reorder_controls");
  refused('<Table of={bot.data("items")} reorderArgs={{group:1}} columns={[{key:"name",label:"Name"}]} />',"reorder_action");
  refused('<Table of={bot.data("items")} reorder={bot.method("move")} reorderArgs={{ids:[]}} columns={[{key:"name",label:"Name"}]} />',"reorder_ids");
});

test("builder guesses and short confirmations say what to write", () => {
  for (const [guess,example] of [["Toggle","<Switch"],["Checkbox","<Switch"],["Repeater","<FieldList"],["ColorPicker",'type="color"'],["EmojiPicker",'type="emoji"'],["TimePicker",'type="time"']]) {
    const result=refused(`<${guess} />`,"unknown_part");
    assert.ok(result.problems[0]!.message.includes(example!));
  }
  for (const type of ["list","array","colour","hex","emojis"]) refused(form(field("value",type)),"field_type");
  refused(form('<List of={bot.data("rows")}>{(row)=><Text>{row.name}</Text>}</List>'),"form_list");
  refused(form(field("value","text",'description="Help"')),"unknown_prop");
  refused('<Tabs><Tab title="Queue" badge={config.count} /></Tabs>',"unknown_prop");
  for (const confirm of ['Save','Delete now']) refused(`<Button label="Save" action={bot.method("save")} confirm="${confirm}" />`,"confirm_sentence");
  // A short question or sentence is a confirm, as kit 1 pages write it.
  for (const confirm of ['Save settings?','Sure?','Done.']) compiled(`<Button label="Save" action={bot.method("save")} confirm="${confirm}" />`);
  const result=refused('<Button label="Save" action="change" />',"method_action");
  assert.equal(result.problems[0]!.message,'Write action={bot.method("change")}.');
});

test("cross-page checks use FieldList paths and Switch booleans regardless of page order", () => {
  const manifest={ui:{data:{},methods:{save:{access:"guildAdmin"}}}} as unknown as BotManifest;
  const cross=(left:string,right:string)=>compilePages({"ui/a.tsx":page(left),"ui/b.tsx":page(right)},manifest);
  for (const [left,right] of [
    [form(group(field("channel","channel"))),form(group(field("channel","text")))],
    ['<Switch label="On" value={true} action={bot.method("save")} />',form(field("on","text"))],
    [form(group()),form(field("questions","text"))],
  ]) for (const pair of [[left!,right!],[right!,left!]]) assert.ok(cross(pair[0]!,pair[1]!).problems.some(problem=>problem.code==="field_conflict"));
  assert.deepEqual(cross(form(group(field("channel","channel"))),form(field("channel","text"))).problems,[]);
  assert.ok(cross(form(group()),'<Button label="Save" action={bot.method("save")} args={{questions:[]}} />').problems.some(problem=>problem.code==="field_arg_clash"));
  const bool=form(field("on","boolean"));
  const switches='<Switch label="On" value={true} action={bot.method("save")} />';
  for (const pair of [[bool,switches],[switches,bool]]) {
    const result=compilePages({"ui/a.tsx":page(pair[0]!),"ui/b.tsx":page(pair[1]!),"ui/c.tsx":page('<Button label="Save" action={bot.method("save")} args={{on:true}} />')},manifest);
    assert.ok(result.problems.some(problem=>problem.code==="field_arg_clash"));
  }
});

test("a later Switch checks every earlier field type, including discarded plain variants", () => {
  const manifest={ui:{methods:{save:{access:"guildAdmin"}}}} as unknown as BotManifest;
  const bodies=[form(field("on","boolean")),form(field("on","text")),'<Switch label="On" value={true} action={bot.method("save")} />'];
  for (const order of [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]]) {
    const files=Object.fromEntries(order.map((index,i)=>[`ui/p${i}.tsx`,page(bodies[index]!)]));
    assert.ok(compilePages(files,manifest).problems.some(problem=>problem.code==="field_conflict"));
  }
});

test("reorderArgs never adds a separate fetch for old tabs", () => {
  refused('<List of={bot.data("items").rows} reorder={bot.method("move")} reorderArgs={{group:bot.data("private").id}}>{(row)=><Text>{row.name}</Text>}</List>',"reorder_args_data");
  compiled('<List of={bot.data("items").rows} reorder={bot.method("move")} reorderArgs={{group:bot.data("items").id}}>{(row)=><Text>{row.name}</Text>}</List>');
});

test("live preview validates partial literals without applying a whole-object enum", () => {
  const context: PageContext={data:{preview:{input:{type:"object",properties:{text:{type:"string"},id:{type:"string"}},required:["text","id"],enum:[{text:"Hi",id:"1"}]}}}};
  const body=field("text","text",'default="Hi"')+'<Message of={bot.data("preview")} live />';
  compiled(form(body,'args={{id:config.id}}'),context);
  compiled(form(field("id")+body),context);
  refused(form(body,'args={{id:"2"}}'),"live_defaults",context);
});
