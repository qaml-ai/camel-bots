type ShutdownRuntime = {
  beginDrain(): void;
  stopControl(): Promise<void>;
  disconnect(): Promise<void>;
  closeRelay(): Promise<void>;
  closePlatform(): Promise<void>;
  closeBroker(): Promise<void>;
};

// Keep persistence open while admitted transports settle their effects. Every
// phase runs even if a previous phase fails; repeated signals share one drain.
export function runtimeShutdown(runtime: ShutdownRuntime) {
  let closing: Promise<void> | undefined;
  return () => {
    if (closing) return closing;
    runtime.beginDrain();
    return (closing = (async () => {
      let failed = false;
      const step = async (work: () => Promise<void>) => {
        try {
          await work();
        } catch {
          failed = true;
        }
      };
      const control = step(() => runtime.stopControl());
      await step(() => runtime.disconnect());
      await step(() => runtime.closeRelay());
      await step(() => runtime.closePlatform());
      await control;
      await step(() => runtime.closeBroker());
      if (failed)
        throw Error("Runner shutdown failed; inspect persistence securely");
    })());
  };
}
