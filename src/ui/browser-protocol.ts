import type { UiContext } from "../shared/bot-ui.ts";
import { MAX_FRAME_BYTES } from "../runtime/sandbox-wire.ts";

/** The browser preview is a fixed page, not a browser or shell exposed to the builder. */
export type UiViewport = { width: number; height: number };
export type UiBrowserStep =
  | { type: "click"; selector: string }
  | { type: "type"; selector: string; text: string }
  | { type: "viewport"; width: number; height: number }
  | { type: "assert"; selector: string; text?: string; visible?: boolean };

export interface UiBrowserInput {
  html: string;
  csp: string;
  context: UiContext;
  nonce: string;
  /** Trusted application configuration, never a URL taken from a tool's arguments. */
  appOrigin: string;
  assetOrigin: string;
  steps?: UiBrowserStep[];
  viewport?: UiViewport;
}
export type UiBrowserError = { code: string; message: string };
export interface UiBrowserResult {
  screenshot: string;
  console: Array<{ type: string; text: string }>;
  rpcErrors: Array<UiBrowserError & { method: string }>;
  assertions: Array<{ index: number; selector: string; passed: boolean; actual?: string; error?: string }>;
}
export type BrowserRequest = { type: "render"; input: UiBrowserInput } | { type: "result"; id: number; result?: unknown; error?: UiBrowserError };
export type BrowserResponse = { type: "call"; id: number; method: string; args: unknown }
  | { type: "done"; result: UiBrowserResult } | { type: "error"; error: UiBrowserError };

// These bounds cover browser CPU, screenshots and IPC. A failed bound tells the builder how to simplify the run.
export const UI_BROWSER_LIMITS = Object.freeze({ wallMs: 30_000, steps: 20, calls: 100, jsonBytes: 32 * 1024, screenshotBytes: 600 * 1024, resultBytes: 1024 * 1024 - 32 * 1024 });

/** Leave space in the framed request for context, actions and fixed metadata. Used by both compiler and runner. */
export function uiBrowserArtifactProblem(html: string, csp: string): string | null {
  if (typeof html !== "string" || Buffer.byteLength(html) > 2 * 1024 * 1024) return "The browser page must fit within 2 MiB; simplify its assets";
  if (typeof csp !== "string" || csp.length > 16_384 || /[\r\n]/.test(csp)) return "Invalid browser content policy";
  if (Buffer.byteLength(JSON.stringify({ html, csp })) > MAX_FRAME_BYTES - 256 * 1024) return "The encoded browser page is too large for the preview transport; simplify its assets";
  return null;
}

export function checkJson(value: unknown): void {
  const json = JSON.stringify(value);
  if (json === undefined || Buffer.byteLength(json) > UI_BROWSER_LIMITS.jsonBytes) throw new Error("The browser call must contain JSON within 32 KiB; request fewer fields");
}

export function checkBrowserInput(input: UiBrowserInput): void {
  if (!input) throw new Error("Invalid browser preview");
  const artifactProblem = uiBrowserArtifactProblem(input.html, input.csp);
  if (artifactProblem) throw new Error(artifactProblem);
  if (typeof input.nonce !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(input.nonce)) throw new Error("Invalid browser nonce");
  for (const origin of [input.appOrigin, input.assetOrigin]) {
    const url = new URL(origin);
    const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((!local && url.protocol !== "https:") || url.origin !== origin) throw new Error("Browser origins must be configured HTTPS origins (HTTP loopback is allowed for development)");
  }
  if (input.appOrigin === input.assetOrigin) throw new Error("The browser asset origin must differ from the application origin");
  checkJson(input.context);
  const viewport = (value: UiViewport) => {
    if (!Number.isInteger(value.width) || !Number.isInteger(value.height) || value.width < 160 || value.width > 1600 || value.height < 160 || value.height > 1200) throw new Error("Use a viewport between 160×160 and 1600×1200");
  };
  if (input.viewport) viewport(input.viewport);
  if (input.steps !== undefined && (!Array.isArray(input.steps) || input.steps.length > UI_BROWSER_LIMITS.steps)) throw new Error("A browser preview accepts at most 20 steps; split the test into shorter runs");
  for (const step of input.steps ?? []) {
    if (step.type === "viewport") viewport(step);
    else {
      if (!["click", "type", "assert"].includes(step.type) || typeof step.selector !== "string" || step.selector.length > 500) throw new Error("Use a click, type, viewport or assert step with a selector within 500 characters");
      if (step.type === "type" && (typeof step.text !== "string" || step.text.length > 8192)) throw new Error("A typing step accepts at most 8192 characters");
      if (step.type === "assert" && ((step.text !== undefined && (typeof step.text !== "string" || step.text.length > 8192)) || (step.visible !== undefined && typeof step.visible !== "boolean"))) throw new Error("Invalid browser assertion");
    }
  }
  if (Buffer.byteLength(JSON.stringify({ type: "render", input })) > MAX_FRAME_BYTES) throw new Error("The browser preview exceeds the transport limit; use fewer steps or smaller assets");
}

export function browserError(error: unknown, code = "preview_failed"): UiBrowserError {
  return { code, message: (error instanceof Error ? error.message : String(error)).slice(0, 2000) };
}
