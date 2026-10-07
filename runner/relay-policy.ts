import { createHash } from "node:crypto";
import { z } from "zod";
import { Allowance } from "./broker.ts";
import { Event } from "../server/domain.ts";
export const RelayPolicy = Allowance.extend({
  expiresAt: z.string().datetime(),
  channelIds: z.array(z.string().regex(/^\d{17,20}$/)).length(1),
  sessionId: z.string().uuid(),
  armedAt: z.string().datetime(),
  marker: z.string().regex(/^aws-live-counter-[a-z0-9]{8,32}$/),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  authorId: z
    .string()
    .regex(/^\d{17,20}$/)
    .optional(),
})
  .strict()
  .refine(
    (p) =>
      Date.parse(p.expiresAt) > Date.parse(p.armedAt) &&
      Date.parse(p.expiresAt) - Date.parse(p.armedAt) <= 20 * 60 * 1000,
  );
export type RelayPolicy = z.infer<typeof RelayPolicy>;
export const RelayEvent = Event.extend({
  id: z.string().regex(/^\d{17,20}$/),
  author: z.literal("Synthetic"),
  mentioned: z.literal(true),
}).strict();
export const ReplyLease = z
  .object({
    replyId: z.string().regex(/^\d{17,20}-0$/),
    channelId: z.string().regex(/^\d{17,20}$/),
    text: z.literal("Synthetic count 1"),
    nonce: z.string().regex(/^\d{17,20}-0$/),
  })
  .strict();
export type ReplyLease = z.infer<typeof ReplyLease>;
export const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export function binding(policy: RelayPolicy, key: string) {
  if (!/^[a-f0-9]{64}$/.test(key))
    throw Error("Gateway session authentication invalid");
  return hash(JSON.stringify([policy, hash(key)]));
}
export function active(policy: RelayPolicy, now = Date.now()) {
  if (now < Date.parse(policy.armedAt) || now >= Date.parse(policy.expiresAt))
    throw Error("Gateway session expired");
}
export function allowance(policy: RelayPolicy) {
  return Allowance.extend({ expiresAt: z.string().datetime() }).parse({
    owner: policy.owner,
    bot: policy.bot,
    guildId: policy.guildId,
    channelIds: policy.channelIds,
    expiresAt: policy.expiresAt,
  });
}
