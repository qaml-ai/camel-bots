import { lstat, readFile, readdir, stat } from "node:fs/promises";
import { basename, extname, join, normalize, sep } from "node:path";
import type { ObjectStore } from "../storage/index.ts";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".woff": "font/woff", ".txt": "text/plain; charset=utf-8", ".map": "application/json",
};
/** Paths the app answers itself: never the web app's index.html. */
const SERVER_PATHS = /^\/(api|auth|builder|interactions|internal|healthz|mcp|oauth|\.well-known)(\/|$)/;
/** The icons a node that isn't production's answers with instead (blue, web/public/*-staging.*): its tabs aren't taken for production's. */
const STAGING_ICONS: Record<string, string> = {
  "/favicon.svg": "/favicon-staging.svg", "/favicon-32.png": "/favicon-32-staging.png", "/apple-touch-icon.png": "/apple-touch-icon-staging.png",
};

/** Where every build's /assets files are kept, by name (hashed names: one name, one content). */
const ASSETS = "web-assets/";
export const ACTIVITY_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://cdn.discordapp.com https://media.discordapp.net; connect-src 'self'; font-src 'self' data:; frame-ancestors https://discord.com https://*.discord.com https://discordsays.com https://*.discordsays.com";
const ASSET_NAME = /^[A-Za-z0-9._-]{1,200}$/;
/** Older builds' files are kept this long after their last deploy: an open page of one still loads its code. */
const ASSETS_KEEP_MS = 30 * 24 * 3600_000;

/**
 * Keep this build's /assets files in the object store, beside earlier builds': during a rolling deploy, and for pages
 * opened before one, a node answers for files of a build it doesn't have (servePage reads them from there). Files of
 * builds not deployed for ASSETS_KEEP_MS go. Run as a node starts; files there already are left alone.
 */
export async function publishAssets(dir: string, objects: ObjectStore, now = Date.now()): Promise<{ added: number; removed: number }> {
  const local = await readdir(join(normalize(dir), "assets")).catch(() => [] as string[]);
  const stored = new Map<string, Date>();
  for await (const object of objects.list(ASSETS)) stored.set(object.key.slice(ASSETS.length), object.modified);
  let added = 0, removed = 0;
  for (const name of local) {
    if (!ASSET_NAME.test(name)) continue;
    // Written again when old: its date says it's still deployed, so it is kept.
    const modified = stored.get(name);
    if (modified && now - modified.getTime() < ASSETS_KEEP_MS / 2) continue;
    await objects.put(ASSETS + name, await readFile(join(normalize(dir), "assets", name)));
    added++;
  }
  const mine = new Set(local);
  for (const [name, modified] of stored) {
    if (mine.has(name) || now - modified.getTime() < ASSETS_KEEP_MS) continue;
    await objects.delete(ASSETS + name);
    removed++;
  }
  return { added, removed };
}

/**
 * The web app (`web/`, built to dist/web): its files under /, and index.html for any other GET a browser navigates to
 * (the app routes on the client). Hashed files under /assets are cached for good; index.html never is. A hashed file
 * of another build comes from the object store (publishAssets), when it's there. `staging` (any node but production's):
 * the blue icons for the usual ones. `preview` can rewrite the index fallback's HTML for a GET.
 */
export function serveWeb(dir: string, options: {
  objects?: ObjectStore; staging?: boolean; preview?: (request: Request, path: string) => Promise<((html: string) => string) | null>;
} = {}): (request: Request) => Promise<Response | null> {
  const root = normalize(dir);
  const isFile = async (file: string) => (await stat(file).catch(() => null))?.isFile() ?? false;
  const activityPath = /^\/activity(?:\/|$)/;

  return async request => {
    if (request.method !== "GET" && request.method !== "HEAD") return null;
    let path = new URL(request.url).pathname;
    try { path = decodeURIComponent(path); }
    catch (error) { if (!activityPath.test(path)) throw error; } // A malformed Activity asset name fails ASSET_NAME below.
    // Discord's proxy maps / in its iframe to /activity here. Only Discord may frame it; the main app denies framing.
    const activity = activityPath.test(path);
    const send = (body: BodyInit | null, type: string, cache: string, status = 200) => new Response(request.method === "HEAD" ? null : body, {
      status, headers: {
        "content-type": type, "cache-control": cache, "x-content-type-options": "nosniff",
        // A shared bot's invite link (/join/<token>, src/api/sharing.ts): its token never goes on in a Referer.
        "referrer-policy": path.startsWith("/join/") ? "no-referrer" : "strict-origin-when-cross-origin",
        [activity ? "content-security-policy" : "x-frame-options"]: activity ? ACTIVITY_CSP : "DENY",
      },
    });
    const missing = () => send("not found", TYPES[".txt"], "no-store", 404);
    const immutable = "public, max-age=31536000, immutable";
    if (activity) {
      if (/^\/activity\/api(?:\/|$)/.test(path)) return null;
      if (path === "/activity" || path === "/activity/") path = "/activity.html";
      else {
        const prefix = "/activity/assets/";
        if (!path.startsWith(prefix)) return missing();
        const name = path.slice(prefix.length);
        if (!ASSET_NAME.test(name) || name === "." || name === "..") return missing();
        path = "/assets/" + name;
      }
    }
    if (SERVER_PATHS.test(path)) return null;
    const file = normalize(join(root, (options.staging && STAGING_ICONS[path]) || path));
    if (!file.startsWith(root + sep) && file !== root) return null;
    const asset = file.startsWith(join(root, "assets") + sep);
    // Activity files and their assets directory must be inside this build, including when a path is a symlink.
    const local = activity ? (await lstat(file).catch(() => null))?.isFile()
      && (!asset || (await lstat(join(root, "assets")).catch(() => null))?.isDirectory()) : await isFile(file);
    const type = TYPES[extname(file)] ?? "application/octet-stream";
    if (local) return send(request.method === "HEAD" ? null : await readFile(file), type, asset ? immutable : "no-cache");
    // Another build's file (a page from before a deploy, or of the node that answered a moment ago).
    if (options.objects && path.startsWith("/assets/") && ASSET_NAME.test(basename(path)) && basename(path) === path.slice("/assets/".length)) {
      const body = await options.objects.get(ASSETS + basename(path)).catch(() => undefined);
      if (body) return send(new Uint8Array(body), type, immutable);
    }
    // A missing asset is a 404, not the app. Never cached (Cloudflare keeps 404s of files for minutes by default):
    // during a rolling deploy a node of the other build may answer for a moment, and the next ask should find it.
    if (activity || extname(path)) return missing();
    const index = join(root, "index.html");
    if (!await isFile(index)) return null;
    const rewrite = request.method === "GET" ? await options.preview?.(request, path) : null;
    return send(request.method === "HEAD" ? null : rewrite ? rewrite(await readFile(index, "utf8")) : await readFile(index), TYPES[".html"], "no-cache");
  };
}
