import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compilePage, type PageContext } from "../src/shared/pages/compile.ts";
import { compilePages } from "../src/api/pages.ts";
import { isPageNode, prunePage, type PageNode, type PageTree } from "../src/shared/pages/tree.ts";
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

test("live Message time keeps origin/main's two fetches and stored kit 4 pruning", () => {
  // Generated with the ORIGINAL compiler and shared modules at origin/main db268d86193191e826077ef2fc4bf9445148e049,
  // extracted with git archive into /private/tmp. Existing snapshots use this same hash-free byte format.
  const expected = readFileSync(new URL("./fixtures/pages/kit4/live-message-time.json", import.meta.url), "utf8");
  const { sourceHash, ...tree } = fixture("live-message-time").tree;
  assert.equal(JSON.stringify(tree, null, 2) + "\n", expected);
  assert.deepEqual(tree.data, [{name:"preview",args:{}},{name:"preview",args:{text:{lit:"Hello"}}}]);
  const stored: PageTree = { ...JSON.parse(expected), sourceHash };
  const access = { data: { preview: "member" as const }, methods: { save: "guildAdmin" as const } };
  assert.deepEqual(prunePage(stored, "guildAdmin", access)!.data, stored.data, "Form defaults never enter the Stat's shared fetch");
  const member = prunePage(stored, "member", access)!;
  assert.deepEqual(parts(member.root).map(part => part.t), ["Page", "Stat"]);
  assert.deepEqual(member.data, [{name:"preview",args:{}}]);
  assert.deepEqual(parts(member.root)[1]!.p!.value, {data:0,path:["at"]});
});

test("kit 4 marks new features without upgrading old-only or fragment pages", () => {
  for (const name of ["field-list", "chips", "show-if", "large-window", "switch", "button-submit", "live-message", "color-emoji-hint", "choices", "filter-choices", "empty-unit", "time-zone", "markdown-role", "channel-format", "tab-count-columns", "reorder", "window-fields"]) assert.equal(fixture(name).tree.kit, 4, name);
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
  refused(form(group()+group()), "duplicate_field");
  refused(form(group(field("bad.name"))), "field_list_name");
  refused(form(group(field(), 'min={3} max={2}')), "field_list_bounds");
  for (const value of ['{}','["bad"]','[{ other: "bad" }]','bot.data("x")']) refused(form(group(field(), `default={${value}}`)), "field_list_default");
  refused(form(group(field(), 'max={1} default={[{},{}]}')), "field_list_default");
  compiled(form(group(field(), 'default={config.questions}')));
});

test("showIf targets earlier siblings in the same group, with matching values and no chains", () => {
  for (const type of ["text", "boolean", "select"]) {
    const equals = type === "boolean" ? "true" : '"yes"';
    const body = field("enabled",type,type === "select" ? 'choices={[{label:"Yes",value:"yes"}]}' : "")+field("reason","text",`showIf={{key:"enabled",equals:${equals}}} required`);
    compiled(form(body));
    compiled(form(group(body)));
    compiled(`<Button label="Edit" action={bot.method("save")} confirm="Save these changes?">${body}</Button>`);
  }
  compiled(form(field("enabled","select",'multiple choices={[{label:"One",value:1},{label:"Yes",value:"yes"}]}')+field("reason","text",'showIf={{key:"enabled",equals:[1,"yes"]}}')));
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
  refused('<Text live>Preview</Text>',"live_parent");
  const twice=compiled(form('<Message of={bot.data("preview")} live />')+form('<Message of={bot.data("preview")} live />'));
  assert.equal(twice.tree.data.length,2);
});

test("new Field types, chip limits, hints and zones use the specified sources", () => {
  assert.deepEqual(first(form(field("color","color",'default="#AAbB00"')), "Field").p!.default,{lit:0xaabb00});
  for (const value of ['-1','16777216','1.2','"#fff"','"red"']) refused(form(field("color","color",`default={${value}}`)),"color_default");
  for (const max of [1,25,500]) compiled(form(field("words","text",`multiple max={${max}}`)));
  const ceiling = refused(form(field("words","text","multiple max={501}")),"field_multiple_max");
  assert.match(ceiling.problems[0]!.message, /1 to 500.*32 KiB/);
  refused(form(field("channel","channel","multiple max={26}")),"field_multiple_max");
  refused(form(field("text","text",'hint={bot.data("help").text}')),"field_hint");
  refused('<List of={bot.data("rows")}>{(row) => '+form(field("text","text",'hint={row.help}'))+'}</List>',"field_hint");
  for (const type of ["date","datetime","time"]) compiled(form(field("at",type,'zone="America/New_York"')));
  refused(form(field("at","text",'zone="UTC"')),"field_zone_type");
  for (const zone of ['"No/Such_Zone"','"+05:00"']) refused(form(field("at","time",`zone={${zone}}`)),"field_zone");
  refused(form(field("at","time",'zone={bot.data("x").zone}')),"field_zone_fetch");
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

test("channel format marks Text and Table columns as kit 4 and refuses incompatible props", () => {
  for (const body of [
    '<Text format="channel">{bot.data("info").channel}</Text>',
    '<Table of={bot.data("rows")} columns={[{key:"channel",label:"Channel",format:"channel"}]} />',
  ]) {
    const { tree } = compiled(body);
    assert.equal(tree.kit, 4);
    assert.equal(tree.v, 1);
  }
  for (const format of ["role", "channel"]) {
    for (const prop of ["quote", "title", "spoiler"]) refused(`<Text format="${format}" ${prop}>123456789012345678</Text>`, prop === "quote" ? "quote_format" : `${format}_style`);
    refused(`<Button label="Details" action={bot.method("save")} confirm="Open details?"><Text title format="${format}">123456789012345678</Text></Button>`, `${format}_style`);
    for (const part of ["Stat", "Progress"]) refused(`<${part} label="Value" value={1} format="${format}" />`, "format_value");
    refused(`<Table of={bot.data("rows")} columns={[{key:"id",label:"Id",format:"${format}",unit:"XP"}]} />`, "unit_format");
    for (const prop of ["avatar", "tag", "channel", "progress"]) refused(`<Table of={bot.data("rows")} columns={[{key:"id",label:"Id",format:"${format}",${prop}:"other"}]} />`, "column_format");
  }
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
  // A button's bare words in a window's confirm still compile, as kits 2 and 3 wrote them; the renderer draws them as its button.
  for (const confirm of ['Save','Delete now']) compiled(`<Button label="Save" action={bot.method("save")} confirm="${confirm}"><Text>Details</Text></Button>`);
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
  assert.deepEqual(cross(form(group(field("channel","channel"))),form(group(field("label"))+field("channel","text"))).problems,[]);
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


test("reorder ids conflict with Fields, args, Switches and FieldLists in either page order", () => {
  const reorder = '<List of={bot.data("items")} reorder={bot.method("save")}>{(row)=><Text>{row.name}</Text>}</List>';
  const manifest = { ui: { data: { items: {} }, methods: { save: { access: "guildAdmin" } } } } as unknown as BotManifest;
  const declared = compiled(reorder).methodFields[0]!;
  assert.deepEqual([declared.name, declared.type, declared.checked, declared.part], ["ids", "reorder", true, "List"]);
  for (const [other, code] of [
    [form(field("ids", "channel", "multiple")), "field_conflict"],
    [form(field("ids", "select", 'multiple choices={[{label:"One",value:"one"}]}')), "field_conflict"],
    ['<Button label="Save" action={bot.method("save")} args={{ids:"elsewhere"}} />', "field_arg_clash"],
    ['<Switch label="On" name="ids" value={true} action={bot.method("save")} />', "field_conflict"],
    [form(group().replace('name="questions"', 'name="ids"')), "field_conflict"],
  ]) for (const bodies of [[reorder, other!], [other!, reorder]]) {
    const result = compilePages({ "ui/a.tsx": page(bodies[0]!), "ui/b.tsx": page(bodies[1]!) }, manifest);
    assert.ok(result.problems.some(problem => problem.code === code), JSON.stringify(result.problems));
    assert.ok(result.problems.some(problem => /own method/.test(problem.message)));
  }
});

test("FieldList and reorder methods require compatible callers everywhere", () => {
  const manifest = { ui: { data: { items: {} }, methods: { save: { access: "guildAdmin" }, other: {} } } } as unknown as BotManifest;
  const reorder = '<Table of={bot.data("items")} reorder={bot.method("save")} columns={[{key:"name",label:"Name"}]} />';
  const callers = [form(field("title")), '<Button label="Save" action={bot.method("save")} />', '<Switch label="On" value={true} action={bot.method("save")} />'];
  for (const owner of [form(group()), reorder]) for (const caller of callers) for (const bodies of [[owner, caller], [caller, owner]]) {
    const result = compilePages({ "ui/a.tsx": page(bodies[0]!), "ui/b.tsx": page(bodies[1]!) }, manifest);
    const problem = result.problems.find(problem => problem.code === "method_callers");
    assert.ok(problem, JSON.stringify(result));
    assert.match(problem.message, /own method.*bot.method/);
  }
  const cross = (a: string, b: string) => compilePages({ "ui/a.tsx": page(a), "ui/b.tsx": page(b) }, manifest);
  assert.deepEqual(cross(form(group()), form(group(field("label")))).problems, []);
  assert.deepEqual(cross(reorder, reorder).problems, []);
  assert.ok(cross(form(group()), form(group().replace('name="questions"', 'name="answers"'))).problems.some(p => p.code === "method_callers"));
  assert.deepEqual(cross(form(group()), callers[1]!.replace('method("save")', 'method("other")')).problems, []);
});

test("Form args may be overwritten by Fields, but never by showIf Fields, including row cells", () => {
  compiled(form(field("target"), 'args={{target:"original"}}'));
  const manifest = {ui:{methods:{save:{access:"guildAdmin"}}}} as unknown as BotManifest;
  assert.deepEqual(compilePages({"ui/index.tsx":page(form(field("target", "channel"), 'args={{target:"original"}}'))}, manifest).problems, []);
  compiled(form(field("target") + field("target")));
  const hidden = field("mode", "text") + field("target", "text", 'showIf={{key:"mode",equals:"pick"}}');
  for (const body of [hidden, group(hidden)]) {
    const result = refused(form(body, 'args={{target:"row-42"}}'), "show_if_arg");
    assert.match(result.problems[0]!.message, /Rename the Field, or take it out of args/);
  }
  const window = '<List of={bot.data("items")} opens="edit">{(row)=><Text>{row.name}</Text>}</List><Window id="edit" title="Edit">{(row)=>' + form(hidden, 'args={{target:row.id}}') + '}</Window>';
  refused(window, "show_if_arg");
  refused('<Button label="Save" action={bot.method("save")} args={{target:"original"}} confirm="Save changes?">' + field("target") + '</Button>', "field_arg");
});

test("literal zones accept current and older IANA names as written, with usable suggestions", () => {
  for (const [written, canonical] of [["tokyo", "Asia/Tokyo"], ["london", "Europe/London"], ["paris", "Europe/Paris"], ["Z", "UTC"], ["z", "UTC"], ["US/Eastern", "America/New_York"], ["asia/tokyo", "Asia/Tokyo"]]) {
    const result = refused(form(field("at", "datetime", `zone="${written}"`)), "field_zone");
    assert.ok(result.problems.some(problem => problem.message.includes(`zone="${canonical}"`)));
  }
  for (const zone of ["UTC", "Asia/Tokyo", "America/New_York", "Asia/Kolkata", "Asia/Calcutta", "Europe/Kyiv", "Europe/Kiev", "Asia/Ho_Chi_Minh", "Asia/Saigon", "America/Argentina/Buenos_Aires", "America/Nuuk", "Etc/GMT+5"]) assert.deepEqual(first(form(field("at", "datetime", `zone="${zone}"`)), "Field").p!.zone, { lit: zone });
});

test("live Message own args survive compilation and pruning, with collisions refused", () => {
  const body = form(field("text", "text", 'default="Hello"') + '<Message of={bot.data("preview", {kind:"welcome"})} live />', 'args={{panel:"main"}}');
  const tree = compiled(body).tree;
  const args = { kind: { lit: "welcome" }, panel: { lit: "main" }, text: { lit: "Hello" } };
  assert.deepEqual(tree.data[0]!.args, args);
  assert.deepEqual(prunePage(tree, "owner")!.data[0]!.args, args);
  for (const body of [form('<Message of={bot.data("preview", {kind:"welcome"})} live />', 'args={{kind:"form"}}'), form(field("kind") + '<Message of={bot.data("preview", {kind:"welcome"})} live />')]) refused(body, "live_arg_clash");
  // The same arg written the same way on the preview and its Form is one arg, not a clash.
  compiled(form('<Message of={bot.data("preview", {kind:"welcome"})} live />', 'args={{kind:"welcome"}}'));
  const privateField = field("secret", "select", 'choices={bot.data("private").choices} default="secret"');
  const withPrivate = compiled(form(privateField + '<Message of={bot.data("preview", {kind:"welcome"})} live />')).tree;
  assert.deepEqual(prunePage(withPrivate, "owner", { data: { private: "guildAdmin", preview: "owner" } })!.data.at(-1)!.args, { kind: {lit:"welcome"}, secret: {lit:"secret"} });
  const publicTree = { ...withPrivate, access: "member" as const };
  assert.deepEqual(prunePage(publicTree, "member", { methods: {save:"member"}, data: {private:"owner",preview:"member"} })!.data[0]!.args, {kind:{lit:"welcome"}});
  const window = compiled('<List of={bot.data("items")} opens="edit">{(row)=><Text>{row.name}</Text>}</List><Window id="edit" title="Edit">{(row)=>' + form(field("text") + '<Message of={bot.data("preview", {id:row.id})} live />') + '}</Window>').tree;
  assert.deepEqual(window.data.at(-1)!.args, { id: {row:["id"]} });
  assert.deepEqual(prunePage(window, "owner")!.data.at(-1)!.args, { id: {row:["id"]} });
});

test("kit 3 childless and Form confirms and duplicate Form fields still compile", () => {
  for (const confirm of ["Delete", "Ban them", "このメンバーをサーバーから追放しますか？", "确定要删除所有记录吗？"]) {
    compiled(`<Button label="Ban" action={bot.method("save")} confirm="${confirm}" tone="danger" />`);
    compiled(form(field(), `confirm="${confirm}"`));
  }
  for (const confirm of ["保存しますか？", "保存しました。", "保存して！", "保存．"]) compiled(`<Button label="Save" action={bot.method("save")} confirm="${confirm}"><Text>Details</Text></Button>`);
  compiled(form(field() + field()));
  refused('<Button label="Ban" action={bot.method("save")} submit="Ban" />', "submit_confirm");
});

test("scalar value props require a data field path", () => {
  for (const body of ['<Button label={bot.data("state")} action={bot.method("save")} />', '<Tabs><Tab title="Queue" count={bot.data("state")}><Text>Queue</Text></Tab></Tabs>', '<Switch label="On" value={bot.data("state")} action={bot.method("save")} />', '<Switch label={bot.data("state")} value={true} action={bot.method("save")} />']) refused(body, "value_field");
  compiled('<Button label={bot.data("state").label} action={bot.method("save")} /><Switch label="On" value={bot.data("state").on} action={bot.method("save")} /><Tabs><Tab title="Queue" count={bot.data("state").total}><Text>Queue</Text></Tab></Tabs>');
});

test("time and emoji defaults use the server's exact syntax", () => {
  for (const value of ["00:00", "23:59", "12:30"]) compiled(form(field("at", "time", `default=${JSON.stringify(value)}`)));
  for (const value of ["24:00", "12:60", "1:30", "12:30:00", 1230]) refused(form(field("at", "time", `default={${JSON.stringify(value)}}`)), "time_default");
  for (const value of ["🇺🇸", "1️⃣", "👩🏽‍💻", "👍🏿", "👨‍👩‍👧‍👦", "❤️", "<:party:123456789012345678>"]) compiled(form(field("emoji", "emoji", `default=${JSON.stringify(value)}`)));
  for (const value of ["word", "🙂🙂", "a🙂", "🇦", "<:party:123>", "🙂\n", 1]) refused(form(field("emoji", "emoji", `default={${JSON.stringify(value)}}`)), "emoji_default");
});


test("FieldList row defaults check times and emojis too", () => {
  compiled(form(group(field("at", "time") + field("emoji", "emoji"), 'default={[{at:"18:30",emoji:"🇺🇸"}]}')));
  refused(form(group(field("at", "time"), 'default={[{at:"25:00"}]}')), "time_default");
  refused(form(group(field("emoji", "emoji"), 'default={[{emoji:"word"}]}')), "emoji_default");
});

test("reorder refuses limits and both ways of drawing List cards", () => {
  const list = (props = "") => `<List of={bot.data("items")} reorder={bot.method("move")} ${props}>{(row)=><Text>{row.name}</Text>}</List>`;
  const table = '<Table of={bot.data("items")} reorder={bot.method("move")} columns={[{key:"name",label:"Name"}]} />';
  for (const body of [list('limit={10}'), table.replace('/>', 'limit={200} />')]) {
    const result = refused(body, "reorder_limit");
    assert.match(result.problems[0]!.message, /every row, up to 200.*Take out limit/);
  }
  for (const columns of [2, 3]) refused(list(`columns={${columns}}`), "reorder_cards");
  for (const columns of [1, 2, 3, 4]) refused(`<Section columns={${columns}}>${list()}</Section>`, "reorder_cards");
  compiled(list());
  compiled(table);
  compiled(`<Section>${list()}</Section>`);
  compiled(`<Section columns={2}><Text>Details</Text>${list()}</Section>`);
  compiled(`<Section columns={2}>${table}</Section>`);
});

test("showIf requires typed literal choices and a nonempty equals", () => {
  const dependent = (equals: unknown) => field("note", "text", `showIf={{key:"mode",equals:${JSON.stringify(equals)}}}`);
  for (const wrap of [form, (body: string) => form(group(body)), (body: string) => `<Button label="Edit" action={bot.method("save")} confirm="Save changes?">${body}</Button>`]) {
    for (const multiple of ["", "multiple"]) {
      const numeric = field("mode", "select", `${multiple} choices={[{label:"One",value:1},{label:"Two",value:2}]}`);
      const text = field("mode", "select", `${multiple} choices={[{label:"One",value:"1"},{label:"Two",value:"2"}]}`);
      compiled(wrap(numeric + dependent([1, 2])));
      compiled(wrap(text + dependent("2")));
      for (const equals of ["2", 3, [1, "2"], true]) refused(wrap(numeric + dependent(equals)), "show_if_value");
      refused(wrap(text + dependent(2)), "show_if_value");
    }
    refused(wrap(field("mode", "boolean") + dependent(1)), "show_if_value");
    for (const equals of ["", ["yes", ""]]) {
      const result = refused(wrap(field("mode", "text") + dependent(equals)), "show_if_empty");
      assert.match(result.problems[0]!.message, /showIf waits for a value.*boolean Field/);
    }
  }
  for (const choices of ['bot.data("options").choices', 'config.choices']) {
    refused(form(field("mode", "select", `choices={${choices}}`) + dependent(2)), "show_if_choices");
  }
});

test("FieldList children use showIf instead of when or unless", () => {
  for (const condition of ['when={config.on}', 'unless={config.on}', 'when={!config.on}']) {
    const result = refused(form(group(field("text", "text", condition))), "field_list_when");
    assert.match(result.problems[0]!.message, /Inside a FieldList, use showIf on a Field/);
    compiled(form(field("text", "text", condition)));
  }
  compiled(form(group(field("on", "boolean") + field("text", "text", 'showIf={{key:"on",equals:true}}'))));
});

test("FieldList defaults can read saved rows from a data field and keep access pruning", () => {
  const body = form(group(field(), 'default={bot.data("panel").questions}'));
  const result = compiled(body, { data: { panel: { output: { type: "object", properties: { questions: { type: "array", items: { type: "object" } } } } } } });
  assert.deepEqual(parts(result.tree.root).find(node => node.t === "FieldList")!.p!.default, { data: 0, path: ["questions"] });
  assert.deepEqual(result.tree.data, [{ name: "panel", args: {} }]);
  assert.equal(result.tree.v, 1);
  assert.equal(result.tree.kit, 4);
  const pruned = prunePage({ ...result.tree, access: "member" }, "member", { methods: { save: "member" }, data: { panel: "owner" } });
  assert.ok(!pruned || !parts(pruned.root).some(node => node.t === "FieldList" || node.t === "Form"));
  refused(form(group(field(), 'default={bot.data("panel")}')), "field_list_default");
});

test("live preview compilation and pruning keep the same literal precedence and dynamic omissions", () => {
  const body = form(field("text", "text", 'default="field"') + field("dynamic", "text", 'default={config.text}')
    + group(field("label"), 'default={[{label:"Saved"}]}')
    + '<Message of={bot.data("preview", {kind:"welcome"})} live />', 'args={{text:"arg",panel:"main",dynamicArg:config.panel}}');
  const tree = compiled(body).tree;
  const args = { kind: {lit:"welcome"}, text: {lit:"field"}, panel: {lit:"main"}, questions: {lit:[{label:"Saved"}]} };
  assert.deepEqual(tree.data[0]!.args, args);
  assert.deepEqual(prunePage(tree, "owner")!.data[0]!.args, args);
  for (const part of [field("kind", "text", 'default={config.text}'), group().replace('name="questions"', 'name="kind"')]) {
    refused(form(part + '<Message of={bot.data("preview", {kind:"welcome"})} live />'), "live_arg_clash");
  }
});


test("showIf fields cannot share args with any other caller on any page", () => {
  const hidden = form(field("mode", "text") + field("target", "text", 'showIf={{key:"mode",equals:"pick"}}'));
  const callers = [
    '<Button label="Post" action={bot.method("save")} args={{target:"row-42"}} />',
    '<Switch label="Post" value={false} action={bot.method("save")} args={{target:"row-42"}} />',
    form(field("note"), 'args={{target:"row-42"}}'),
    form(field("target"), 'args={{target:"row-42"}}'),
    '<List of={bot.data("rows")} reorder={bot.method("save")} reorderArgs={{target:"row-42"}}>{(row) => <Text>{row.name}</Text>}</List>',
  ];
  for (const caller of callers) for (const together of [true, false]) {
    const files: Record<string, string> = together ? {"ui/index.tsx":page(hidden+caller)} : {"ui/index.tsx":page(hidden),"ui/other.tsx":page(caller)};
    const result = compilePages(files, {ui:{methods:{save:{access:"owner"}},data:{rows:{access:"owner"}}}} as unknown as BotManifest);
    const problem = result.problems.find(problem => problem.code === "show_if_arg");
    assert.ok(problem, JSON.stringify(result.problems));
    assert.match(problem.message, /Rename the arg or the Field.*write args/);
  }
});

test("pruning a required FieldList drops its Form and live fetch but retains unrelated content", () => {
  const result = compiled('<Text>Still here</Text>' + form(group(field(), 'default={bot.data("panel").questions}') + '<Message of={bot.data("preview")} live />'));
  const pruned = prunePage({...result.tree,access:"member"}, "member", {methods:{save:"member"},data:{panel:"owner",preview:"member"}})!;
  assert.deepEqual(parts(pruned.root).map(node => node.t), ["Page","Text"]);
  assert.deepEqual(pruned.data, []);
  const owner = prunePage({...result.tree,access:"member"}, "owner", {methods:{save:"member"},data:{panel:"owner",preview:"member"}})!;
  assert.ok(parts(owner.root).some(node => node.t === "Form"));
});

test("Switch help and disabled values and Message time require data fields", () => {
  for (const prop of ["hint", "disabled"]) {
    refused(`<Switch label="On" value={true} action={bot.method("save")} ${prop}={bot.data("state")} />`, "value_field");
    compiled(`<Switch label="On" value={true} action={bot.method("save")} ${prop}={bot.data("state").${prop}} />`);
  }
  refused('<Message of={bot.data("preview")} time={bot.data("state")} />', "value_field");
  compiled('<Message of={bot.data("preview")} time={bot.data("state").time} />');
});

test("literal choices have no outer spaces and chips defaults fit their word and count limits", () => {
  for (const value of [" pick", "pick ", " pick ", "\tYES\n"]) refused(form(field("mode", "select", `choices={[{label:"Pick",value:${JSON.stringify(value)}}]}`)), "choice_spaces");
  const chips = (value: unknown, max = 2) => field("words", "text", `multiple max={${max}} default={${JSON.stringify(value)}}`);
  for (const value of [5, "word", [""], ["a".repeat(101)], ["x", "x"], ["a","b","c"]]) {
    refused(form(chips(value)), "chips_default");
    refused(form(group(chips(value))), "chips_default");
    refused(form(group(field("words", "text", 'multiple max={2}'), `default={[{words:${JSON.stringify(value)}}]}`)), "chips_default");
  }
  for (const value of [[], ["hello", "world"], ["😀".repeat(100)]]) compiled(form(chips(value)));
});
