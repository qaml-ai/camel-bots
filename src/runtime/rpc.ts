// vendored from qaml-ai/run@4e0f1fa5585d1ae9368dc4898f00cc5a3f6e709f, keep in sync
// (src/rpc.ts's Rpc, and WireMessage and errorText from src/protocol.ts)
import { randomUUID } from "node:crypto";

export type WireMessage =
  | { type: "request"; id: string; method: string; params: any }
  | { type: "response"; id: string; result?: any; error?: string }
  | { type: "event"; event: any };

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class Rpc {
  pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  handler?: (method: string, params: any) => Promise<any>;
  onEvent?: (event: any) => void;
  closed = false;
  readonly send: (message: WireMessage) => void;
  constructor(send: (message: WireMessage) => void) { this.send = send; }
  request(method: string, params: any = {}): Promise<any> {
    if (this.closed) return Promise.reject(new Error("Process disconnected"));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.send({ type: "request", id, method, params }); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
  }
  async receive(message: WireMessage) {
    if (message.type === "response") {
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error !== undefined) pending?.reject(new Error(message.error));
      else pending?.resolve(message.result);
    } else if (message.type === "event") {
      this.onEvent?.(message.event);
    } else if (message.type === "request") {
      let response: WireMessage;
      try {
        if (!this.handler) throw new Error("RPC handler unavailable");
        response = { type: "response", id: message.id, result: await this.handler(message.method, message.params) };
      } catch (error) { response = { type: "response", id: message.id, error: errorText(error) }; }
      if (!this.closed) this.send(response);
    }
  }
  close(reason = "Process disconnected") {
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(new Error(reason));
    this.pending.clear();
  }
}
