import { test } from "node:test";
import assert from "node:assert/strict";
import {
  registerBuilderWebMcp,
  nativeModelContext,
  type BuilderWebTool,
} from "../web/builder-webmcp.ts";
const tool: BuilderWebTool = {
  name: "camel_get_bot",
  description: "Read bot",
  inputSchema: { type: "object", additionalProperties: false },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};
test("native WebMCP registration uses document context, bounded server output and lifecycle abort", async () => {
  let registered: any,
    registrationSignal: AbortSignal | undefined,
    result: unknown,
    activity = "",
    calls = 0;
  const context = {
    registerTool: async (t: any, { signal }: { signal: AbortSignal }) => {
      registered = t;
      registrationSignal = signal;
    },
  };
  assert.equal(nativeModelContext({ modelContext: context } as any), context);
  assert.equal(nativeModelContext({} as any), undefined);
  const handle = registerBuilderWebMcp({
    context,
    tools: [tool],
    call: async (name, args, signal) => {
      calls++;
      assert.equal(name, tool.name);
      assert.deepEqual(args, {});
      assert(!signal.aborted);
      return {
        content: [{ type: "text", text: "bot data" }],
        structuredContent: { result: { id: "draft" } },
      };
    },
    onActivity: (name) => {
      activity = name;
    },
    onResult: (value) => {
      result = value;
    },
    onError: () => {},
  });
  assert(await handle.ready);
  assert.deepEqual(registered.annotations, {
    readOnlyHint: true,
    consequentialHint: false,
    untrustedContentHint: true,
  });
  assert.equal(await registered.execute({}), "bot data");
  assert.equal(activity, tool.name);
  assert.deepEqual(result, { id: "draft" });
  handle.dispose();
  assert(registrationSignal!.aborted);
  await assert.rejects(registered.execute({}), /session changed/);
  assert.equal(calls, 1);
});
test("WebMCP cancellation/logout suppresses stale output and consequential tools are annotated", async () => {
  let registered: any,
    release!: () => void,
    signal: AbortSignal | undefined,
    updates = 0;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const handle = registerBuilderWebMcp({
    context: {
      registerTool: async (t: any) => {
        registered = t;
      },
    },
    tools: [
      {
        ...tool,
        name: "camel_publish_bot",
        annotations: {
          ...tool.annotations,
          readOnlyHint: false,
          destructiveHint: true,
          openWorldHint: true,
        },
      },
    ],
    call: async (_name, _args, s) => {
      signal = s;
      await gate;
      return { content: [] };
    },
    onActivity: () => {},
    onResult: () => {
      updates++;
    },
    onError: () => {},
  });
  await handle.ready;
  assert(registered.annotations.consequentialHint);
  const pending = registered.execute({});
  handle.dispose();
  release();
  await assert.rejects(pending);
  assert(signal?.aborted);
  assert.equal(updates, 0);
  const unsupported = registerBuilderWebMcp({
    tools: [],
    call: async () => ({ content: [] }),
    onActivity: () => {},
    onResult: () => {},
    onError: () => {},
  });
  assert.equal(await unsupported.ready, false);
});
test("partial WebMCP registration failure aborts all registered tools", async () => {
  const signals: AbortSignal[] = [],
    errors: string[] = [];
  const handle = registerBuilderWebMcp({
    context: {
      registerTool: async (_t, options) => {
        signals.push(options.signal);
        if (signals.length === 2) throw Error("Native registration failed");
      },
    },
    tools: [tool, { ...tool, name: "second" }],
    call: async () => ({ content: [] }),
    onActivity: () => {},
    onResult: () => {},
    onError: (message) => errors.push(message),
  });
  assert.equal(await handle.ready, false);
  assert(signals.every((s) => s.aborted));
  assert.equal(errors.length, 1);
});
