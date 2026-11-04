import { test } from "node:test";
import assert from "node:assert/strict";
import { withBotOwnerLock, lockBotOwner } from "../src/app/bot-owner-lock.ts";
import { testDatabase } from "./storage-helpers.ts";
import { transaction } from "../src/db.ts";

const {pool}=await testDatabase();
const db=pool();

test("nested authorization reuses the same bot lock while unrelated requests serialize",async()=>{
  let entered!:()=>void, release!:()=>void;
  const ready=new Promise<void>(resolve=>entered=resolve), leave=new Promise<void>(resolve=>release=resolve);
  const order:string[]=[];
  const first=withBotOwnerLock(db,"same-bot",async()=>{
    await withBotOwnerLock(db,"same-bot",async()=>{order.push("nested");});
    entered();await leave;order.push("first");
  });
  await ready;
  const second=withBotOwnerLock(db,"same-bot",async()=>{order.push("second");});
  await db.query("select 1");
  assert.deepEqual(order,["nested"]);
  release();await Promise.all([first,second]);
  assert.deepEqual(order,["nested","first","second"]);
});

test("contended admission releases its pool connection while another process owns the bot",async()=>{
  const other=pool();
  let entered!:()=>void, release!:()=>void;
  const ready=new Promise<void>(resolve=>entered=resolve), leave=new Promise<void>(resolve=>release=resolve);
  const external=transaction(other,async sql=>{await lockBotOwner(sql,"contended");entered();await leave;});
  await ready;
  let began=false;
  const admissions=Array.from({length:5},()=>withBotOwnerLock(db,"contended",async()=>{began=true;}));
  await db.query("select 1");
  assert.equal(began,false);
  release();await external;await Promise.all(admissions);
  await other.end();
});
