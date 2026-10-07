// Native WebMCP is experimental. No shim, global replacement, or secret grants.
// Current browser API: https://developer.chrome.com/docs/ai/webmcp/imperative-api
export type BuilderWebTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
};
type NativeContext = {
  registerTool: (
    tool: {
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
      annotations: {
        readOnlyHint: boolean;
        consequentialHint: boolean;
        untrustedContentHint: boolean;
      };
      execute: (
        input: unknown,
        context?: { signal?: AbortSignal },
      ) => Promise<string>;
    },
    options: { signal: AbortSignal },
  ) => Promise<void> | void;
};
export type BuilderToolOutput = {
  content: { type: string; text: string }[];
  structuredContent?: { result: unknown };
};
export function nativeModelContext(
  doc: Document = document,
): NativeContext | undefined {
  const context = (doc as Document & { modelContext?: NativeContext })
    .modelContext;
  return context && typeof context.registerTool === "function"
    ? context
    : undefined;
}
export function registerBuilderWebMcp(options: {
  context?: NativeContext;
  tools: BuilderWebTool[];
  call: (
    name: string,
    input: unknown,
    signal: AbortSignal,
  ) => Promise<BuilderToolOutput>;
  onResult: (result: unknown) => void | Promise<void>;
  onActivity: (name: string) => void;
  onError: (message: string) => void;
}) {
  const controller = new AbortController();
  const context = options.context;
  let disposed = false;
  const ready = (async () => {
    if (!context) return false;
    try {
      for (const tool of options.tools) {
        if (disposed) break;
        await context.registerTool(
          {
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: {
              readOnlyHint: tool.annotations.readOnlyHint,
              consequentialHint:
                !tool.annotations.readOnlyHint &&
                (tool.annotations.destructiveHint ||
                  tool.annotations.openWorldHint),
              untrustedContentHint: true,
            },
            execute: async (input, execution) => {
              if (disposed)
                throw Error("Builder session changed; reopen the page");
              const signal = execution?.signal
                ? AbortSignal.any([controller.signal, execution.signal])
                : controller.signal;
              signal.throwIfAborted();
              options.onActivity(tool.name);
              try {
                const result = await options.call(tool.name, input, signal);
                signal.throwIfAborted();
                if (disposed) throw Error("Builder session changed");
                await options.onResult(result.structuredContent?.result);
                return result.content.map((c) => c.text).join("\n");
              } catch (error) {
                if (!disposed) options.onError((error as Error).message);
                throw error;
              }
            },
          },
          { signal: controller.signal },
        );
      }
      return !disposed;
    } catch (error) {
      controller.abort();
      if (!disposed)
        options.onError(
          "Browser tool registration unavailable. Use the builder controls.",
        );
      return false;
    }
  })();
  return {
    ready,
    dispose: () => {
      disposed = true;
      controller.abort();
    },
  };
}
