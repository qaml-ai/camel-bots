import { randomUUID } from "node:crypto";
import { compileFiles } from "../../server/engine.ts";
import { digest, starter, type Version } from "../../server/domain.ts";
import { Broker } from "../../runner/broker.ts";
import type { Executor } from "../../runner/gvisor.ts";

export const owner = "recovery-fixture";
export const bot = "11111111-1111-4111-8111-111111111111";
export const guild = "1550000000000000001";
export const channel = "1550000000000000002";
export const image = "sha256:" + "a".repeat(64);
export const event = {
  version: 1 as const,
  kind: "discord.message" as const,
  guildId: guild,
  channelId: channel,
  id: "recovery-message",
  author: "Synthetic",
  text: "hi",
  mentioned: true,
};
export function brokerAt(root: string, execute: Executor["execute"]) {
  return new Broker(
    root,
    { kind: "test-only", image, execute },
    [
      {
        owner,
        bot,
        guildId: guild,
        channelIds: [channel],
        expiresAt: null,
      },
    ],
    { serviceMode: "ongoing" },
  );
}
export async function version(label = "first"): Promise<Version> {
  const files = starter("Synthetic recovery " + label, label + " {count}");
  const artifact = await compileFiles(files);
  return {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    hash: digest(files),
    files,
    artifact,
    runnerImage: image,
    tests: {
      hash: digest(files),
      artifact,
      engine: artifact.runtime,
      passed: true,
      cases: [],
      at: new Date().toISOString(),
    },
  };
}
