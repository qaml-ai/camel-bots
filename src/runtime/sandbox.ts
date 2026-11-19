// vendored from qaml-ai/run@4e0f1fa5585d1ae9368dc4898f00cc5a3f6e709f, keep in sync (changes marked "camel-bots:")
import { spawn } from "node:child_process";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { frames } from "./sandbox-wire.ts";

/**
 * Where agent-launcher (sandbox/launcher.c) takes requests for confined processes: AGENT_SANDBOX_DIR,
 * which it sets for the runtime it starts. Without it (macOS, tests, not root) this process starts
 * them itself, unconfined.
 */
export const sandboxDir = () => process.env.AGENT_SANDBOX_DIR || undefined;

/** camel-bots: v8-exec for bot code, parse for picture decoding. */
export type SandboxKind = "v8" | "parse";

/** How a process ended: its exit code or signal when known, or why it could not be started. */
export type Ended = { code: number | null; signal: string | null; error?: string };

/**
 * One process for one job, exchanging length-prefixed JSON frames (sandbox-wire.ts) on its stdin and
 * stdout. Under agent-launcher it is the launcher's child, reached over a connection to its socket
 * for `kind`, which is the process's stdin and stdout: its own uid, no environment, no_new_privs and
 * a seccomp filter. Closing the connection kills it, and the launcher sends how it ended as a last
 * frame. Without the launcher it is this process's child, started with `local`, with an empty
 * environment and only its pipes. Everything it sends is untrusted.
 */
export class Confined {
  /** The process's pid, for a process of this one's own. */
  readonly pid?: number;
  private ended?: Ended;
  private onMessage: (message: unknown) => void = () => {};
  private onClose?: (ended: Ended) => void;
  private readonly write: (message: unknown) => void;
  private readonly stop: () => void;

  // camel-bots: parse's base64 upload can exceed the default frame limit; v8 keeps its existing limit.
  constructor(kind: SandboxKind, local: { command: string; args: string[]; stderr?: "inherit" }, maxFrameBytes?: number) {
    const dir = sandboxDir();
    if (dir) {
      const socket = connect(join(dir, `${kind}.sock`));
      let exit: Ended | undefined;
      let failure: NodeJS.ErrnoException | undefined;
      let connected = false;
      socket.once("connect", () => { connected = true; });
      socket.on("error", error => { failure ??= error; });
      this.write = frames(socket, (message: any) => {
        // The launcher's, after the process's last: how it ended (the process could forge one too, which would only misreport it).
        if (message?.type === "exit") exit = { code: Number.isInteger(message.code) ? message.code : null, signal: typeof message.signal === "string" ? message.signal.slice(0, 16) : null };
        else this.onMessage(message);
      }, maxFrameBytes);
      socket.once("close", () => this.finish(failure && kind === "parse"
        ? { code: null, signal: null, error: failure.code ?? failure.message }
        : exit ?? { code: null, signal: null, ...(failure && !connected ? { error: failure.code ?? failure.message } : {}) }));
      // camel-bots: parse waits for the launcher to reap the child and close its end before another job starts.
      this.stop = () => {
        if (kind !== "parse") return void socket.destroy();
        // A child stuck before reading its input must still be killed. Its exit cannot then be confirmed.
        if (socket.writableLength) { failure ??= new Error("Parse input was not drained"); socket.destroy(); }
        else socket.end();
      };
      return;
    }
    const child = spawn(local.command, local.args, { stdio: ["pipe", "pipe", local.stderr ?? "ignore"], env: {} });
    this.pid = child.pid;
    child.stdin!.on("error", () => {});
    child.once("error", error => this.finish({ code: null, signal: null, error: (error as NodeJS.ErrnoException).code ?? error.message }));
    child.once("close", (code, signal) => this.finish({ code, signal }));
    // camel-bots: a malformed local frame must fail the job, not become an unhandled stream error.
    if (kind === "parse") child.stdout!.on("error", () => { child.kill("SIGKILL"); });
    this.write = frames(child.stdout as Socket, message => this.onMessage(message), maxFrameBytes, child.stdin as Socket);
    this.stop = () => { child.kill("SIGKILL"); };
  }

  /** Whether the process has ended (or could not be started). */
  get closed() { return this.ended !== undefined; }

  /** Take its messages, and how it ended, once: at once if it already has. */
  listen(onMessage: (message: unknown) => void, onClose: (ended: Ended) => void) {
    this.onMessage = onMessage;
    if (this.ended) onClose(this.ended);
    else this.onClose = onClose;
  }

  /** Send a frame; throws if it is over the frame limit. */
  send(message: unknown) { this.write(message); }

  kill() { this.stop(); }

  private finish(ended: Ended) {
    if (this.ended) return;
    this.ended = ended;
    this.onClose?.(ended);
  }
}
