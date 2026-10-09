import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".woff": "font/woff", ".txt": "text/plain; charset=utf-8", ".map": "application/json",
};
/** Paths the app answers itself: never the web app's index.html. */
const SERVER_PATHS = /^\/(api|auth|builder|interactions|internal|healthz)(\/|$)/;

/**
 * The web app (`web/`, built to dist/web): its files under /, and index.html for any other GET a browser navigates to
 * (the app routes on the client). Hashed files under /assets are cached for good; index.html never is.
 */
export function serveWeb(dir: string): (request: Request) => Promise<Response | null> {
  const root = normalize(dir);
  const send = async (file: string, method: string) => {
    const body = method === "HEAD" ? null : await readFile(file);
    const immutable = file.startsWith(join(root, "assets") + sep);
    return new Response(body, {
      headers: {
        "content-type": TYPES[extname(file)] ?? "application/octet-stream",
        "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
        "x-content-type-options": "nosniff",
        "referrer-policy": "strict-origin-when-cross-origin",
        "x-frame-options": "DENY",
      },
    });
  };
  const isFile = async (file: string) => (await stat(file).catch(() => null))?.isFile() ?? false;

  return async request => {
    if (request.method !== "GET" && request.method !== "HEAD") return null;
    const path = decodeURIComponent(new URL(request.url).pathname);
    if (SERVER_PATHS.test(path)) return null;
    const file = normalize(join(root, path));
    if (!file.startsWith(root + sep) && file !== root) return null;
    if (await isFile(file)) return send(file, request.method);
    // A missing asset is a 404, not the app. Never cached (Cloudflare keeps 404s of files for minutes by default):
    // during a rolling deploy a node of the other build may answer for a moment, and the next ask should find it.
    if (extname(path)) return new Response("not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    const index = join(root, "index.html");
    return (await isFile(index)) ? send(index, request.method) : null;
  };
}
