import { appPage, type AppPage } from "@shared/app-start";
import type { AppErrorReport } from "@/api/types";
import { isStaleBuild } from "./stale-build";

/**
 * What the app tells the server about starting, for operations (src/shared/app-start.ts): where a new account stops
 * after signing up. Neither is ever waited for, and a failure is ignored.
 */

type Store = Pick<Storage, "getItem" | "setItem">;
const BOOTED = (user: string) => `camel-bots:booted:${user}`;
const told = new Set<string>();

function local(): Store | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * The app started for `user`, signed in: told once a page load, and once a browser per person (kept after the server
 * took it), so someone coming back doesn't send it every visit. The server keeps the first time an account's app
 * started (POST /api/me/booted). Whether it was sent.
 */
export function tellBooted(user: string, send: (page: AppPage) => Promise<void>, at: { pathname: string } = window.location, storage: Store | null = local()): boolean {
  if (told.has(user)) return false;
  told.add(user);
  try {
    if (storage?.getItem(BOOTED(user))) return false;
  } catch {
    // Storage off: send it; the server keeps the first one only.
  }
  send(appPage(at.pathname)).then(
    () => {
      try {
        storage?.setItem(BOOTED(user), "1");
      } catch {
        // Storage off.
      }
    },
    () => {},
  );
  return true;
}

const reported = new Set<string>();
/** How many page errors a page load tells at most. */
const MAX_PAGE_ERRORS = 3;

/**
 * A page showed its error instead (PageError): told once per message, a few a page load at most. The message only,
 * cut to 200 characters; a page's code from another build is `stale`. Whether it was sent.
 */
export function tellPageError(error: unknown, send: (report: AppErrorReport) => Promise<void>, at: { pathname: string } = window.location): boolean {
  const message = (error instanceof Error ? error.message : String(error ?? "")).slice(0, 200);
  if (reported.has(message) || reported.size >= MAX_PAGE_ERRORS) return false;
  reported.add(message);
  send({ stage: "render", reason: isStaleBuild(error) ? "stale" : "error", page: appPage(at.pathname), error: message || null }).catch(() => {});
  return true;
}
