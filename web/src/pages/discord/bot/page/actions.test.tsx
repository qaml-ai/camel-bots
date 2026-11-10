import { describe, expect, it } from "vitest";
import { fieldsOf, formArgs } from "./actions";
import { fieldProblem } from "./actions";
import { lit } from "./test-host";
import type { PageNode } from "@shared/pages";

const field = (p: Record<string, unknown>): PageNode => ({ t: "Field", p: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, lit(v)])) });
const form: PageNode = { t: "Form", c: [
  field({ name: "reason", label: "Reason", type: "text" }),
  field({ name: "n", label: "N", type: "number", default: 3 }),
  field({ name: "on", label: "On", type: "boolean", default: true }),
  field({ name: "kind", label: "Kind", type: "select", choices: [{ label: "One", value: 1 }, { label: "Two", value: 2 }] }),
] };

describe("what stops a field from being sent", () => {
  const say = (source: string, values: Record<string, string | number> = {}) => source.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key]));
  const spec = (p: Record<string, unknown>) => fieldsOf({ t: "Form", c: [field({ name: "f", label: "F", ...p })] }, {})[0]!;
  it("asks for a required text or number, and lets an empty one that isn't required go", () => {
    expect(fieldProblem(spec({ type: "text", required: true }), "  ", say)).toBe("This field is required.");
    expect(fieldProblem(spec({ type: "number", required: true }), "", say)).toBe("This field is required.");
    expect(fieldProblem(spec({ type: "text" }), "", say)).toBeUndefined();
    expect(fieldProblem(spec({ type: "text", required: true }), "dupe", say)).toBeUndefined();
  });
  it("holds a number to its smallest and largest", () => {
    const count = spec({ type: "number", min: 1, max: 9 });
    expect(fieldProblem(count, "0", say)).toBe("Enter 1 or more.");
    expect(fieldProblem(count, "10", say)).toBe("Enter 9 or less.");
    expect(fieldProblem(count, "9", say)).toBeUndefined();
  });
  it("says so when what was typed is not a number", () => {
    expect(fieldProblem(spec({ type: "number" }), "", say, true)).toBe("Enter a number.");
    expect(fieldProblem(spec({ type: "number" }), "abc", say)).toBe("Enter a number.");
  });
  it("never stops a switch", () => {
    expect(fieldProblem(spec({ type: "boolean", required: true }), false, say)).toBeUndefined();
  });
});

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
