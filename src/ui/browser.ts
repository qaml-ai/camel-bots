import { Confined, sandboxDir } from "../runtime/sandbox.ts";
import { browserError, checkBrowserInput, checkJson, UI_BROWSER_LIMITS, type BrowserResponse, type UiBrowserInput, type UiBrowserResult } from "./browser-protocol.ts";
export type { UiBrowserInput, UiBrowserResult, UiBrowserStep } from "./browser-protocol.ts";

/** One fresh, OS-confined browser per preview. The callback retains all caller and guild authorization in the host. */
export async function renderUi(input: UiBrowserInput, call: (method: string, args: unknown) => Promise<unknown>, options: { signal?: AbortSignal; testUnconfined?: boolean } = {}): Promise<UiBrowserResult> {
  checkBrowserInput(input);
  if (options.signal?.aborted) throw new Error("Browser preview cancelled");
  if (!sandboxDir() && !options.testUnconfined) throw new Error("Browser preview requires the isolated browser image");
  const child = new Confined("browser", {
    command: process.execPath,
    args: ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", new URL("./browser-worker.ts", import.meta.url).pathname, ...(options.testUnconfined ? ["--test-hooks"] : [])],
  });
  return new Promise((resolve, reject) => {
    let finished = false;
    const calls = new Set<number>();
    const finish = (error?: Error, result?: UiBrowserResult) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      child.kill(); // The launcher sweeps every descendant and its temporary profile before reusing the uid.
      if (error) reject(error); else resolve(result!);
    };
    const abort = () => finish(new Error("Browser preview cancelled"));
    const timer = setTimeout(() => finish(new Error("Browser preview exceeded 30 seconds; split it into shorter runs")), UI_BROWSER_LIMITS.wallMs);
    options.signal?.addEventListener("abort", abort, { once: true });
    child.listen(raw => {
      if (finished) return;
      const message = raw as BrowserResponse;
      if (message?.type === "done") {
        const result = message.result;
        if (!result || typeof result.screenshot !== "string" || result.screenshot.length > UI_BROWSER_LIMITS.screenshotBytes * 4 / 3 + 4 || !Array.isArray(result.console) || !Array.isArray(result.rpcErrors) || !Array.isArray(result.assertions)) return finish(new Error("Invalid browser result"));
        finish(undefined, result);
      } else if (message?.type === "error") finish(new Error(message.error?.message ?? "Browser preview failed"));
      else if (message?.type === "call") {
        if (!Number.isSafeInteger(message.id) || calls.has(message.id) || calls.size >= UI_BROWSER_LIMITS.calls || typeof message.method !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(message.method)) return finish(new Error("Invalid browser RPC request"));
        try { checkJson(message.args); } catch (error) { return finish(error as Error); }
        calls.add(message.id);
        void Promise.resolve().then(() => call(message.method, message.args)).then(result => {
          if (finished) return;
          try { checkJson(result); child.send({ type: "result", id: message.id, result }); }
          catch (error) { child.send({ type: "result", id: message.id, error: browserError(error, "invalid_result") }); }
        }, error => {
          if (!finished) child.send({ type: "result", id: message.id, error: browserError(error, "call_failed") });
        });
      } else finish(new Error("Invalid browser protocol message"));
    }, ended => finish(new Error(`Browser preview stopped (${ended.error ?? ended.signal ?? ended.code ?? "unknown"})`)));
    try { child.send({ type: "render", input }); }
    catch (error) { finish(error as Error); }
  });
}
