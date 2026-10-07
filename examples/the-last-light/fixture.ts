import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { compileFiles } from "../../server/engine.ts";
import type { CapabilityEvent } from "../../server/discord-capabilities.ts";

export const actors = {
  Miguel: "1556799758314635411",
  Nova: "1556799758314635412",
  Sol: "1556799758314635413",
} as const;
export type Actor = keyof typeof actors;
export function files() {
  return Object.fromEntries(
    ["bot.js", "bot.json", "migrations.json", "README.md"].map((name) => [
      name,
      readFileSync(new URL(`./source/${name}`, import.meta.url), "utf8"),
    ]),
  );
}
export async function artifact() {
  return compileFiles(files());
}
export function fixtureEvent(
  actor: Actor,
  releaseHash: string,
  input: string,
  button = false,
): CapabilityEvent {
  const envelope = {
    version: 2 as const,
    id: "e-" + randomUUID().replaceAll("-", "").repeat(2),
    identityId: "10000000-0000-4000-8000-000000000001",
    applicationId: "1556799758314635401",
    credentialGeneration: 1,
    bindingId: "10000000-0000-4000-8000-000000000002",
    releaseHash,
    guildId: "1556799757756661770",
    channelId: "1556799758314635402",
    authorId: actors[actor],
    author: actor,
  };
  return button
    ? {
        ...envelope,
        kind: "discord.button",
        button: input,
        componentId: "camel:" + randomUUID(),
      }
    : { ...envelope, kind: "discord.message", text: input, mentioned: true };
}
