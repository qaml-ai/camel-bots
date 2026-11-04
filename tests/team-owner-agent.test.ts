// Persistent bot owners and their coordinated implementation agents. Personal builders never mount bot drafts.
// A real node on Postgres, with Discord and camelRun faked at their HTTP boundaries and signed tool identities.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { V8Exec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { HEAL_TOOLS, OWNER_INSTRUCTIONS, OWNER_TOOLS, WORKER_INSTRUCTIONS, WORKER_TOOLS, workerDefinitionKey, workerKey } from "../src/api/bot-workers.ts";
import { Agents } from "@camelai/run";
import { Drafts } from "../src/api/drafts.ts";
import { draftKey } from "../src/api/builder.ts";
import { HEAL_SUBJECT } from "../src/ops/heal-verdict.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const USERS = {
  ana: { id: "300000000000000011", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000012", username: "bo", global_name: null, avatar: null },
};
const publicUrl = "https://bots.example";

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new V8Exec({ prespawn: 0 });
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") {
    const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
    return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
  }
  const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
  if (req.path === "/users/@me" && user) return { body: USERS[user] };
  if (req.path === "/users/@me/guilds" && user) return { body: [] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};
const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "team-owner-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});

const signIn = (user: keyof typeof USERS) => signInAt(node.url, user);
const [ana, bo] = [await signIn("ana"), await signIn("bo")];
const api = async (cookie: string, method: string, path: string, json?: unknown) => {
  const response = await fetch(`${node.url}${path}`, {
    method, headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};

type Identity = { subject: string; context: Record<string, unknown>; agent: string; requestId?: string; actor?: string; parentAgentId?: string; rootAgentId?: string };
const tools = `${publicUrl}/builder/mcp`;
const mcp = camelRun.recorded(request => fetch(`${node.url}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit));
const builderOf = async (cookie: string, user: keyof typeof USERS): Promise<Identity> =>
  ({ subject: USERS[user].id, context: { builder: "user" }, agent: (await api(cookie, "POST", "/api/builder/session")).body.agentId });
const asAna = await builderOf(ana, "ana");
const asBo = await builderOf(bo, "bo");
/** A tools/call as camelRun makes it: the raw MCP result. */
const call = async (name: string, args: Record<string, unknown>, as: Identity, key?: string) => {
  const params = { name, arguments: args, ...(key ? { _meta: { "agent-runtime/idempotencyKey": key } } : {}) };
  return (await (await mcp(await camelRun.runtime.request(tools, { jsonrpc: "2.0", id: 1, method: "tools/call", params }, as))).json()).result;
};
const tool = async (name: string, args: Record<string, unknown>, as: Identity = asAna, key?: string) => {
  const result = await call(name, args, as, key);
  const text = (result.content[0] as { text: string }).text;
  // A spawn directive's text is a line for the model, not JSON.
  return { error: result.isError === true, value: result.isError || result._meta?.["camelrun/spawn"] ? text : JSON.parse(text), result };
};
const listed = async (as: Identity) => (await (await mcp(await camelRun.runtime.request(tools, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, as))).json()).result.tools.map((entry: { name: string }) => entry.name).sort();
const mountedAt = (agent: string) => camelRun.agent(agent)!.mounts.find(mount => mount.path === "/bot")?.volumeId;
const draftVolume = async (bot: string) => (await db.query("select draft_volume from app_bots where bot = $1", [bot])).rows[0].draft_volume;
const create = async (name: string) => {
  const made = await tool("create_bot", { description: `The ${name} bot`, name });
  assert.equal(made.error, false, made.value);
  return made.value.bot.id as string;
};
/** The persistent owner keeps its own payer, while actor and root identify the requesting human. */
const asWorker = (bot: string, agent: string, root = asAna.agent, subject = USERS.ana.id): Identity =>
  ({ subject, actor: USERS.ana.id, context: { builder: "worker", bot }, agent, parentAgentId: root, rootAgentId: root });
const asImplementation = (bot: string, agent: string, parent: string): Identity =>
  ({ ...asWorker(bot, agent), context: { builder: "worker", bot, implementation: true }, parentAgentId: parent });
const missingTool = async (name: string, as: Identity, args: Record<string, unknown> = {}) => {
  const answer = await (await mcp(await camelRun.runtime.request(tools, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, as))).json();
  assert.ok(answer.error || answer.result?.isError, `${name}: ${JSON.stringify(answer)}`);
  assert.match(JSON.stringify(answer), /Tool is missing|owner agent|own bot/);
};

let dice = "";
let mochi = "";
let diceWorker = "";
let diceImplementation = "";


camelRun.serveTools(request => fetch(`${node.url}/builder/mcp`, {method:request.method,headers:request.headers,body:request.body,duplex:"half"} as RequestInit));
let sharedBot = "", teamId = "", sharedOwner = "", implementation = "";
const teamIdentity = (who: "ana"|"bo", extra: Record<string,unknown> = {}) => ({subject:`team:${teamId}`,agent:sharedOwner,actor:USERS[who].id,context:{builder:"worker",bot:sharedBot},parentAgentId:who==="ana"?asAna.agent:asBo.agent,rootAgentId:who==="ana"?asAna.agent:asBo.agent,...extra});

test("moving a personal bot replaces its fixed-principal owner without mounting either personal front",async()=>{
  sharedBot=await create("shared-team-helper");
  const original=camelRun.agent(workerKey(publicUrl,sharedBot))!;
  const made=await api(ana,"POST","/api/teams",{name:"Team owners"});
  assert.equal(made.status,201,JSON.stringify(made.body));teamId=made.body.id;
  const invitation=await api(ana,"POST",`/api/teams/${teamId}/invites`,{userId:USERS.bo.id,role:"member"});
  assert.equal(invitation.status,201,JSON.stringify(invitation.body));
  assert.equal((await api(bo,"POST",`/api/team-invites/${invitation.body.token}/accept`)).status,200);
  const moved=await api(ana,"POST",`/api/bots/${sharedBot}/ownership`,{teamId});
  assert.equal(moved.status,200,JSON.stringify(moved.body));
  const owner=camelRun.agent(workerKey(publicUrl,sharedBot))!;sharedOwner=owner.id;
  assert.notEqual(owner.id,original.id);
  assert.equal(camelRun.agent(original.id),undefined);
  assert.equal(owner.body.subject,`team:${teamId}`);
  assert.equal(mountedAt(asAna.agent),undefined);assert.equal(mountedAt(asBo.agent),undefined);
  assert.equal(mountedAt(owner.id),await draftVolume(sharedBot));
  assert.equal(owner.mounts.find(m=>m.path==="/bot")!.mode,"ro");
});

test("two members delegate into one owner with separate authenticated senders",async()=>{
  const a=await tool("work_on_bot",{bot:sharedBot,task:"Add a /hello command"},asAna,"shared-request-ana");
  const b=await tool("work_on_bot",{bot:sharedBot,task:"Then add a /goodbye command"},asBo,"shared-request-bo");
  assert.equal(a.error,false,a.value);assert.equal(b.error,false,b.value);
  assert.equal(a.result._meta["camelrun/spawn"].agent,sharedOwner);
  assert.equal(b.result._meta["camelrun/spawn"].agent,sharedOwner);
  for(const who of ["ana","bo"] as const){const sender=await tool("sender_context",{},teamIdentity(who));assert.equal(sender.error,false,sender.value);assert.equal(sender.value.sender.id,USERS[who].id);assert.equal(sender.value.billingSubject,`team:${teamId}`);}
  const rows=(await db.query("select distinct billing_subject from bot_authoring_requests where bot=$1",[sharedBot])).rows;
  assert.deepEqual(rows,[{billing_subject:`team:${teamId}`}]);
  const forged={...teamIdentity("bo"),approval:{input:"fake",at:Date.now(),by:{actor:USERS.bo.id}}};
  const denied=await tool("publish_bot",{bot:sharedBot},forged);
  assert.equal(denied.error,true);assert.match(denied.value,/owner or admin/);
  assert.equal((await db.query("select count(*)::int n from bot_versions where bot=$1",[sharedBot])).rows[0].n,0);
});

test("a completion goes only to the private front which requested that implementation",async()=>{
  const started=await tool("implement_bot",{task:"Implement Ana's /hello request"},teamIdentity("ana"),"team-implementation-ana");
  assert.equal(started.error,false,started.value);implementation=started.result._meta["camelrun/spawn"].agent;
  const before=camelRun.agent(asBo.agent)!.prompts.length;
  const result=await tool("deliver_result",{summary:"Added /hello",checks:"passed",saved:true,questions:[]},{subject:`team:${teamId}`,agent:sharedOwner,context:{builder:"worker",bot:sharedBot},requestId:"child_spawn_team-implementation-ana"} as Identity);
  assert.equal(result.error,false,result.value);
  assert.match(camelRun.agent(asAna.agent)!.prompts.at(-1)!.text,/Added \/hello/);
  assert.equal(camelRun.agent(asBo.agent)!.prompts.length,before);
  const again=await tool("deliver_result",{summary:"Added /hello",checks:"passed",saved:true,questions:[]},{subject:`team:${teamId}`,agent:sharedOwner,context:{builder:"worker",bot:sharedBot},requestId:"child_spawn_team-implementation-ana"} as Identity);
  assert.equal(again.error,false);
  assert.equal(camelRun.agent(asAna.agent)!.prompts.filter(p=>p.text.includes("Added /hello")).length,1);
});

test("authenticated web commands execute in the owner and implementation queues",async()=>{
  const checked=await api(bo,"POST",`/api/bots/${sharedBot}/check`,{});
  assert.equal(checked.status,200,JSON.stringify(checked.body));assert.equal(checked.body.ok,true);
  const commands=(await db.query("select * from bot_owner_commands where bot=$1",[sharedBot])).rows;
  assert.equal(commands.length,1);assert.equal(commands[0].requester,USERS.bo.id);assert.equal(commands[0].agent,sharedOwner);assert.equal(commands[0].implementation_agent,implementation);assert.ok(commands[0].result);
  const calls=camelRun.calls.filter(c=>c.path.endsWith("/requests")&&c.body?.method==="execute");
  assert.equal(calls.length,2);assert.equal(calls[0].body.params.actor,USERS.bo.id);assert.equal(calls[1].body.params.actor,USERS.bo.id);
});

test("coordinator draft tools run in its existing implementation queue",async()=>{
  const checked=await tool("check",{bot:sharedBot},teamIdentity("bo"),"owner-coordinator-check");
  assert.equal(checked.error,false,JSON.stringify(checked));assert.equal(checked.value.ok,true);
  const row=(await db.query("select * from bot_owner_commands where action='tool' and bot=$1",[sharedBot])).rows[0];
  assert.equal(row.agent,sharedOwner);assert.equal(row.implementation_agent,implementation);
  assert.equal(row.requester,USERS.bo.id);assert.equal(row.payload.name,"check");
});

test("migration retires a legacy writable worker before promoting its bot owner",async()=>{
  const prior=camelRun.agent(sharedOwner)!;
  await db.query("update bot_workers set generation=1 where bot=$1",[sharedBot]);
  const started=await tool("work_on_bot",{bot:sharedBot,task:"Inspect the shared bot after its owner migration"},asAna,"migration-owner");
  assert.equal(started.error,false,started.value);
  const replaced=started.result._meta["camelrun/spawn"].agent;
  assert.notEqual(replaced,prior.id);assert.equal(camelRun.agent(prior.id),undefined);
  assert.equal((await db.query("select generation from bot_workers where bot=$1",[sharedBot])).rows[0].generation,2);
  sharedOwner=replaced;
});

test("self-heal follows the owner's implementation completion instead of its initial delegation",async()=>{
  await db.query(`insert into heal_attempts(bot,version,class,kind,signature,mode,state,agent,request_id)
    values($1,1,'validation','invalid_message','owner-heal-completion','on','prompted',$2,'heal-owner-request')`,[sharedBot,sharedOwner]);
  const started=await tool("implement_bot",{task:"Repair the failed handler and preserve bot data"},teamIdentity("ana",{requestId:"heal-owner-request"}),"heal-owner-implementation");
  assert.equal(started.error,false,started.value);
  assert.equal((await db.query("select request_id from heal_attempts where signature='owner-heal-completion'")).rows[0].request_id,"child_spawn_heal-owner-implementation");
  const sender=await tool("sender_context",{},{subject:`team:${teamId}`,agent:sharedOwner,context:{builder:"worker",bot:sharedBot},requestId:"child_spawn_heal-owner-implementation"} as Identity);
  assert.equal(sender.error,false,sender.value);assert.equal(sender.value.sender.id,USERS.ana.id);
});

test("owner commands preserve the API status and code of application errors",async()=>{
  const refused=await api(ana,"POST",`/api/bots/${sharedBot}/release`,{version:999});
  assert.equal(refused.status,404,JSON.stringify(refused.body));
  assert.equal(refused.body.error.code,"not_found");assert.match(refused.body.error.message,/No version 999/);
});

test("owner approvals are shown only in the requesting member's private builder",async()=>{
  const approval=camelRun.ask(sharedOwner,{requestId:"member-approval",kind:"approval",message:"Release the reviewed code",detail:{tool:"publish_bot",arguments:{bot:sharedBot}},audience:[USERS.ana.id]});
  assert.deepEqual((await tool("pending_bot_inputs",{bot:sharedBot},asBo)).value.inputs,[]);
  const listed=await tool("pending_bot_inputs",{bot:sharedBot},asAna);
  assert.equal(listed.value.inputs[0].id,approval.id);
  const params={name:"answer_bot_input",arguments:{bot:sharedBot,input:approval.id},_meta:{"agent-runtime/idempotencyKey":"proxy-approval"}};
  const asked=(await (await mcp(await camelRun.runtime.request(tools,{jsonrpc:"2.0",id:1,method:"tools/call",params},asAna))).json()).result;
  assert.equal(asked.resultType,"input_required");assert.equal(approval.state,"pending");
  const answered=(await (await mcp(await camelRun.runtime.request(tools,{jsonrpc:"2.0",id:1,method:"tools/call",params:{...params,inputResponses:{input_1:{action:"accept"}}}},asAna))).json()).result;
  assert.equal(answered.isError,undefined,JSON.stringify(answered));assert.equal(approval.state,"answered");
  assert.equal((approval.answer?.by.from as {id:string}).id,USERS.ana.id);
  const decline=camelRun.ask(sharedOwner,{requestId:"decline-approval",kind:"approval",message:"Delete the bot",detail:{tool:"delete_bot",arguments:{bot:sharedBot}},audience:[USERS.ana.id]});
  const declined=(await (await mcp(await camelRun.runtime.request(tools,{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"answer_bot_input",arguments:{bot:sharedBot,input:decline.id},inputResponses:{input_1:{action:"decline"}}}},asAna))).json()).result;
  assert.equal(declined.isError,undefined,JSON.stringify(declined));assert.equal(decline.state,"declined");
  const denied=camelRun.ask(sharedOwner,{requestId:"member-denied",kind:"approval",message:"Release code",detail:{tool:"publish_bot",arguments:{bot:sharedBot}},audience:[USERS.bo.id]});
  assert.deepEqual((await tool("pending_bot_inputs",{bot:sharedBot},asBo)).value.inputs,[]);assert.equal(denied.state,"declined");
});

test("only selected files cross between a private builder and the bot's implementation",async()=>{
  const front=camelRun.workspace(asAna.agent).volume;
  front.files.set("/selected.txt",{content:Buffer.from("selected attachment"),version:++front.seq});
  front.files.set("/private.txt",{content:Buffer.from("private conversation notes"),version:++front.seq});
  const handed=await tool("work_on_bot",{bot:sharedBot,task:"Use the selected attachment",files:["/workspace/selected.txt"]},asAna,"selected-files");
  assert.equal(handed.error,false,handed.value);
  const started=await tool("implement_bot",{task:"Use the selected attachment"},teamIdentity("ana"),"selected-file-output");
  assert.equal(started.error,false,started.value);implementation=started.result._meta["camelrun/spawn"].agent;
  const child=camelRun.workspace(implementation).volume;
  assert.ok([...child.files.values()].some(f=>f.content.toString()==="selected attachment"));
  assert.equal([...child.files.values()].some(f=>f.content.toString()==="private conversation notes"),false);
  child.files.set("/report.txt",{content:Buffer.from("selected result"),version:++child.seq});
  const delivered=await tool("deliver_result",{summary:"Report ready",files:["/workspace/report.txt"]},{subject:`team:${teamId}`,agent:sharedOwner,context:{builder:"worker",bot:sharedBot},requestId:"child_spawn_selected-file-output"} as Identity);
  assert.equal(delivered.error,false,delivered.value);assert.ok([...front.files.values()].some(f=>f.content.toString()==="selected result"));
});

test("implementation images charge the fixed team subject",async()=>{
  camelRun.endUser(`team:${teamId}`).balance=10_000_000;
  const drawn=await tool("draw_picture",{kind:"picture",prompt:"An abstract orange robot icon"},{...teamIdentity("ana"),agent:implementation,parentAgentId:sharedOwner,context:{builder:"worker",bot:sharedBot,implementation:true}});
  assert.equal(drawn.error,false,drawn.value);assert.equal(camelRun.images.at(-1).subject,`team:${teamId}`);
});


test("a suspended implementation notifies its requester and its resumed result arrives separately",async()=>{
  const started=await tool("implement_bot",{task:"Prepare a report and ask for the required choice"},teamIdentity("ana"),"input-liveness");
  assert.equal(started.error,false,started.value);implementation=started.result._meta["camelrun/spawn"].agent;
  const original="spawn_input-liveness";
  const [input]=camelRun.suspend(implementation,original,[{kind:"form",message:"Choose report format",detail:{requestedSchema:{type:"object",properties:{format:{type:"string"}}}}}]);
  const pending=await tool("pending_bot_inputs",{bot:sharedBot},asAna);
  assert.equal(pending.value.inputs[0].id,input.id);
  const notice={subject:`team:${teamId}`,agent:sharedOwner,context:{builder:"worker",bot:sharedBot},requestId:`child_${original}`} as Identity;
  const blocked=await tool("deliver_result",{summary:"Choose the report format using pending_bot_inputs and answer_bot_input"},notice);
  assert.equal(blocked.error,false,blocked.value);assert.match(camelRun.agent(asAna.agent)!.prompts.at(-1)!.text,/answer_bot_input/);
  const response=(await (await mcp(await camelRun.runtime.request(tools,{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"answer_bot_input",arguments:{bot:sharedBot,input:input.id},inputResponses:{input_1:{action:"accept",content:{format:"pdf"}}}}},asAna))).json()).result;
  assert.equal(response.isError,undefined,JSON.stringify(response));
  const resumed={...notice,requestId:`child_${camelRun.resumeOf(original)}`};
  const finished=await tool("deliver_result",{summary:"The PDF report is ready"},resumed);
  assert.equal(finished.error,false,finished.value);assert.match(camelRun.agent(asAna.agent)!.prompts.at(-1)!.text,/PDF report is ready/);
  const count=camelRun.agent(asAna.agent)!.prompts.length;
  await tool("deliver_result",{summary:"The PDF report is ready"},resumed);
  assert.equal(camelRun.agent(asAna.agent)!.prompts.length,count);
});

test("a private release approval cannot publish code saved after the card was shown",async()=>{
  const before=(await db.query("select saved_hash from app_bots where bot=$1",[sharedBot])).rows[0].saved_hash;
  const input=camelRun.ask(sharedOwner,{requestId:"stale-release",kind:"approval",message:"Release reviewed code",detail:{tool:"publish_bot",arguments:{bot:sharedBot}},audience:[USERS.ana.id]});
  const listed=await tool("pending_bot_inputs",{bot:sharedBot},asAna);assert.ok(listed.value.inputs.some((item:{id:string})=>item.id===input.id));
  await db.query("update app_bots set saved_hash='changed-after-review' where bot=$1",[sharedBot]);
  try {
    const execute=await tool("publish_bot",{bot:sharedBot},{...teamIdentity("ana"),approval:{input:input.id,at:Date.now(),by:{from:USERS.ana.id}}} as Identity);
    assert.equal(execute.error,true);assert.match(execute.value,/saved code changed/);
    const response=(await (await mcp(await camelRun.runtime.request(tools,{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"answer_bot_input",arguments:{bot:sharedBot,input:input.id},inputResponses:{input_1:{action:"accept"}}}},asAna))).json()).result;
    assert.equal(response.isError,true);assert.equal(input.state,"declined");
  } finally {await db.query("update app_bots set saved_hash=$2 where bot=$1",[sharedBot,before]);}
});

test("migration detaches a legacy front whose mounted draft disagrees with its recorded focus",async()=>{
  const front=camelRun.agent(asAna.agent)!;
  front.mounts.push({volumeId:await draftVolume(sharedBot),path:"/bot",mode:"rw"});
  await db.query("update builder_agents set setup='legacy',open_bot=null where owner=$1",[USERS.ana.id]);
  const before=front.aborts??0;
  const requested=await tool("work_on_bot",{bot:sharedBot,task:"Review after migrating the old draft mount"},asAna,"legacy-stale-focus");
  assert.equal(requested.error,false,requested.value);
  assert.equal(front.mounts.some(m=>m.path==="/bot"),false);assert.equal(front.aborts,before+1);
  assert.equal((await db.query("select setup from builder_agents where owner=$1",[USERS.ana.id])).rows[0].setup,"needs-owner-agent-v1");
});

test("authoring activity names the implementation requester while another member queues work",async()=>{
  await tool("sender_context",{},{...teamIdentity("ana"),agent:implementation,parentAgentId:sharedOwner,context:{builder:"worker",bot:sharedBot,implementation:true}});
  const code=camelRun.agent(implementation)!;code.running=true;
  try {
    const queued=await tool("work_on_bot",{bot:sharedBot,task:"After the current request, update the greeting"},asBo,"queued-member");
    assert.equal(queued.error,false,queued.value);
    const activity=await api(bo,"GET",`/api/bots/${sharedBot}/authoring`);
    assert.equal(activity.status,200);assert.equal(activity.body.state,"running");assert.equal(activity.body.requesterId,USERS.ana.id);
  } finally {code.running=false;}
});

test("revoking a member retires old writers and rejects its stale signed actor",async()=>{
  const oldOwner=sharedOwner,oldImplementation=implementation,stale=teamIdentity("bo");
  const removed=await api(ana,"DELETE",`/api/teams/${teamId}/members/${USERS.bo.id}`);
  assert.equal(removed.status,204,JSON.stringify(removed.body));
  assert.equal(camelRun.agent(oldOwner),undefined);assert.equal(camelRun.agent(oldImplementation),undefined);
  const oldCall=await tool("sender_context",{},stale);assert.equal(oldCall.error,true);
  const next=await tool("work_on_bot",{bot:sharedBot,task:"Continue for a current member"},asAna,"after-revoke");
  assert.equal(next.error,false,next.value);sharedOwner=next.result._meta["camelrun/spawn"].agent;
  const forged=await tool("sender_context",{},teamIdentity("bo"));assert.equal(forged.error,true);
  const privateInput=await tool("pending_bot_inputs",{bot:sharedBot},asBo);assert.equal(privateInput.error,true);
});
