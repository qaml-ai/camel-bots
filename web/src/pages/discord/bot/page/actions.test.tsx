import { describe, expect, it } from "vitest";
import { fieldsOf, formArgs } from "./actions";
import { lit } from "./test-host";
import type { PageNode } from "@shared/pages";

const field = (p: Record<string, unknown>): PageNode => ({ t: "Field", p: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, lit(v)])) });
const form: PageNode = { t: "Form", c: [
  field({ name: "reason", label: "Reason", type: "text" }),
  field({ name: "n", label: "N", type: "number", default: 3 }),
  field({ name: "on", label: "On", type: "boolean", default: true }),
  field({ name: "kind", label: "Kind", type: "select", choices: [{ label: "One", value: 1 }, { label: "Two", value: 2 }] }),
] };

describe("a Form's call", () => {
  const fields = fieldsOf(form, {});
  it("starts from each field's default (a select, from its first choice)", () => {
    expect(fields.map(f => [f.name, f.initial])).toEqual([["reason", ""], ["n", "3"], ["on", true], ["kind", "1"]]);
  });
  it("merges the fields' values over args, typed, and leaves out empty ones", () => {
    const values = Object.fromEntries(fields.map(f => [f.name, f.initial]));
    expect(formArgs(fields, values, { id: "t-1", n: 99 })).toEqual({ id: "t-1", n: 3, on: true, kind: 1 });
    expect(formArgs(fields, { ...values, reason: "dupe", n: "", on: false, kind: "2" }, { id: "t-1" })).toEqual({ id: "t-1", reason: "dupe", on: false, kind: 2 });
  });
  it("ignores a field without a name", () => {
    expect(fieldsOf({ t: "Form", c: [{ t: "Field", p: { label: lit("x") } }] }, {})).toEqual([]);
  });
});
