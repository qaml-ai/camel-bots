import { classifyRefusal, errorText, isBusy } from "../core/index.ts";

const fullQueue = /^(?:\w*Error: )?the Discord request queue is full \(\d+\)$/i;

/** Keep core's shorter backlog wait. A per-event cap also resets on the next run. */
export function discordWait(error: unknown): Error | undefined {
  const text = errorText(error);
  if (isBusy(error)) return new Error(text);
  if (fullQueue.test(text)) return new Error(`try it again later: ${text}`);
  if (classifyRefusal(text) === "busy") return new Error(`slow down: ${text}`);
}

/** A review POST can be repeated after the host refused it or Discord explicitly rate-limited it. */
export function postWasRefused(text: string): boolean {
  const reason = text.replace(/^Discord refused it in <#\d+>: /, "").replace(/^(?:\w*Error: )+/, "");
  if (fullQueue.test(reason) || /^slow down\b/i.test(reason)) return true;
  if (/^a handler can make at most \d+ Discord actions per event\b/i.test(reason)) return true;
  return /^(?:Discord (?:\w+ \/\S+ is (?:globally )?)?|You are being )?rate[ -]limited\b/i.test(reason);
}
