/** Serve a fetch-style handler (`Request → Response`) from node:http, streaming the response body. */

import type { IncomingMessage, ServerResponse } from "node:http";
import { SCAN_LOGIN_PATH } from "../api/scan-login-shared.ts";

/**
 * `closing`: while it says so (a draining node), every response says `Connection: close`, so the load balancer opens no
 * more requests on that socket, and the node closes it once the response is written rather than resetting it later.
 */
export function nodeListener(handler: (request: Request) => Promise<Response>, { maxBodyBytes = 1 << 20, bodyTooLarge, closing }: { maxBodyBytes?: number | ((url: string, headers: Headers) => number); bodyTooLarge?: (url: string, headers: Headers, method: string) => Response | undefined | Promise<Response | undefined>; closing?: () => boolean } = {}) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
      const chunks: Buffer[] = [];
      let size = 0;
      // A route that takes files may take more.
      const limit = typeof maxBodyBytes === "function" ? maxBodyBytes(req.url ?? "/", headers) : maxBodyBytes;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > limit) {
          const response = await bodyTooLarge?.(req.url ?? "/", headers, req.method ?? "GET");
          if (response) res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
          else res.writeHead(413).end("too large");
          req.destroy();
          return;
        }
        chunks.push(chunk as Buffer);
      }
      const method = req.method ?? "GET";
      // Aborted when the client goes away, so a stream (server-sent events) stops.
      const closed = new AbortController();
      const request = new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
        method,
        headers,
        body: method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks),
        signal: closed.signal,
      });
      // Node can disconnect a Request's inherited signal if the Request is collected while streaming.
      res.once("close", () => { if (!request.signal.aborted) closed.abort(); });
      const response = await handler(request);
      // Each Set-Cookie on a line of its own (a sign-in's session and its start cookie): as one object's key, all but
      // the last would be lost.
      const cookies = response.headers.getSetCookie();
      res.writeHead(response.status, {
        ...Object.fromEntries(response.headers), ...(cookies.length > 1 ? { "set-cookie": cookies } : {}), ...(closing?.() ? { connection: "close" } : {}),
      });
      if (!response.body) return void res.end();
      // Written as it comes: a stream's parts reach the client at once.
      // A reader slower than the stream holds it back (a large download isn't gathered in memory here).
      for await (const chunk of response.body) {
        if (res.destroyed) break;
        if (!res.write(chunk)) await new Promise<void>(resolve => {
          const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
          res.once("drain", done); res.once("close", done);
        });
      }
      res.end();
    } catch (error) {
      // A malformed request can fail before routing, and URL parsing errors can include the input URL.
      if (req.url?.split("?", 1)[0] === SCAN_LOGIN_PATH) console.error("http handler: scan login request failed");
      else console.error("http handler:", error);
      // A stream that broke part-way: cut the connection, so what arrived isn't taken for the whole of it.
      if (res.headersSent) return void res.destroy();
      res.writeHead(500);
      res.end();
    }
  };
}
