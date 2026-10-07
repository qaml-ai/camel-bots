import { z } from "zod";
import type { DiscordIdentity } from "./bot-identity.ts";

export const Snowflake = z.string().regex(/^\d{17,20}$/);
const credentialLike = (text: string) =>
  /(?:art_[A-Za-z0-9]{15,}|Bearer\s+[A-Za-z0-9._~-]{20,}|mfa\.[A-Za-z0-9_-]{20,}|[A-Za-z\d_-]{24,}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{25,})/.test(
    text,
  );
const credentialFree = (input: unknown) =>
  !credentialLike(JSON.stringify(input));
export const ProjectScope = z
  .object({
    ownerId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
    projectId: z.string().uuid(),
  })
  .strict();
export type ProjectScope = z.infer<typeof ProjectScope>;
// This projection deliberately cannot carry a vault reference or token.
export const RoutingIdentity = z
  .object({
    identityId: z.string().uuid(),
    kind: z.enum(["managed", "byob"]),
    applicationId: Snowflake,
    botUserId: Snowflake,
    status: z.enum(["pending", "ready", "revoked"]),
    credentialGeneration: z.number().int().positive(),
  })
  .strict();
export type RoutingIdentity = z.infer<typeof RoutingIdentity>;
export function routingIdentity(identity: DiscordIdentity): RoutingIdentity {
  return RoutingIdentity.parse({
    identityId: identity.identityId,
    kind: identity.kind,
    applicationId: identity.applicationId,
    botUserId: identity.botUserId,
    status: identity.status,
    credentialGeneration: identity.credentialGeneration,
  });
}
export const Name = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const PermissionBits = z
  .string()
  .regex(/^\d{1,20}$/)
  .refine((v) => BigInt(v) <= (1n << 53n) - 1n);
const Option = z
  .object({
    name: Name,
    description: z.string().min(1).max(100),
    type: z.enum([
      "string",
      "integer",
      "number",
      "boolean",
      "user",
      "channel",
      "role",
    ]),
    required: z.boolean().default(false),
  })
  .strict();
export const Command = z
  .object({
    name: Name,
    description: z.string().min(1).max(100),
    options: z.array(Option).max(8).default([]),
    memberPermissions: PermissionBits.default("0"),
    ephemeral: z.boolean().default(true),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (new Set(c.options.map((o) => o.name)).size !== c.options.length)
      ctx.addIssue({ code: "custom", message: "Duplicate option name" });
  });
export type Command = z.infer<typeof Command>;
export const CommandManifest = z
  .object({ version: z.literal(1), commands: z.array(Command).max(8) })
  .strict()
  .superRefine((m, ctx) => {
    if (new Set(m.commands.map((c) => c.name)).size !== m.commands.length)
      ctx.addIssue({ code: "custom", message: "Duplicate command name" });
  });
export type CommandManifest = z.infer<typeof CommandManifest>;
export const Arguments = z
  .record(
    Name,
    z.union([z.string().max(1000), z.number().finite(), z.boolean()]),
  )
  .refine((a) => Object.keys(a).length <= 8)
  .refine(credentialFree, "Credential-like data rejected");
export function commandArguments(command: Command, input: unknown) {
  const args = Arguments.parse(input);
  if (Object.keys(args).some((k) => !command.options.some((o) => o.name === k)))
    throw Error("Unknown command option");
  for (const option of command.options) {
    const value = args[option.name];
    if (value === undefined) {
      if (option.required) throw Error("Required command option missing");
      continue;
    }
    const valid =
      option.type === "string"
        ? typeof value === "string"
        : option.type === "boolean"
          ? typeof value === "boolean"
          : option.type === "integer"
            ? typeof value === "number" && Number.isSafeInteger(value)
            : option.type === "number"
              ? typeof value === "number" &&
                Number.isFinite(value) &&
                Math.abs(value) <= Number.MAX_SAFE_INTEGER
              : typeof value === "string" && Snowflake.safeParse(value).success;
    if (!valid) throw Error("Command option type differs");
  }
  return args;
}
const Envelope = {
  version: z.literal(2),
  id: z.union([Snowflake, z.string().regex(/^e-[a-f0-9]{64}$/)]),
  identityId: z.string().uuid(),
  applicationId: Snowflake,
  credentialGeneration: z.number().int().positive(),
  bindingId: z.string().uuid(),
  releaseHash: z.string().regex(/^[a-f0-9]{64}$/),
  guildId: Snowflake,
  channelId: Snowflake,
  authorId: Snowflake,
  author: z.string().max(80),
};
export const MessageEvent = z
  .object({
    ...Envelope,
    kind: z.literal("discord.message"),
    text: z
      .string()
      .max(4000)
      .refine((text) => !credentialLike(text), "Credential-like data rejected"),
    mentioned: z.boolean(),
  })
  .strict();
export const CommandEvent = z
  .object({
    ...Envelope,
    kind: z.literal("discord.command"),
    command: Name,
    arguments: Arguments,
    mentioned: z.literal(false).optional(),
  })
  .strict();
// New events are narrow projections; raw Gateway objects/tokens never cross here.
export const EventSubscriptions = z
  .object({
    buttons: z.boolean().default(false),
    memberJoins: z.boolean().default(false),
    directMessages: z.boolean().default(false),
    reactions: z.boolean().default(false),
    nonMentionMessages: z.boolean().default(false),
  })
  .strict();
export type EventSubscriptions = z.infer<typeof EventSubscriptions>;
export const BotAlias = z
  .string()
  .regex(/^[a-z][a-z0-9-]{1,23}$/)
  .refine(
    (v) => !/^(?:camel|everyone|here|p-[a-f0-9]{20})$/.test(v),
    "Reserved alias",
  );
export const ButtonEvent = z
  .object({
    ...Envelope,
    kind: z.literal("discord.button"),
    componentId: z.string().regex(/^camel:[a-f0-9-]{36}$/),
    button: Name,
    mentioned: z.literal(false).optional(),
  })
  .strict();
export const MemberJoinEvent = z
  .object({
    ...Envelope,
    kind: z.literal("discord.member-join"),
    joinedAt: z.number().int().nonnegative(),
    mentioned: z.literal(false).optional(),
  })
  .strict();
export const DirectMessageEvent = z
  .object({
    ...Envelope,
    kind: z.literal("discord.dm"),
    text: MessageEvent.shape.text,
    mentioned: z.literal(false).optional(),
  })
  .strict();
export const ReactionEvent = z
  .object({
    ...Envelope,
    kind: z.literal("discord.reaction"),
    messageId: Snowflake,
    emoji: z
      .string()
      .min(1)
      .max(100)
      .refine((v) => !credentialLike(v)),
    operation: z.literal("add"),
    mentioned: z.literal(false).optional(),
  })
  .strict();
export const CapabilityEvent = z.discriminatedUnion("kind", [
  MessageEvent,
  CommandEvent,
  ButtonEvent,
  MemberJoinEvent,
  DirectMessageEvent,
  ReactionEvent,
]);
export type CapabilityEvent = z.infer<typeof CapabilityEvent>;
export const Embed = z
  .object({
    title: z.string().min(1).max(256).optional(),
    description: z.string().min(1).max(2000).optional(),
    color: z.number().int().min(0).max(0xffffff).optional(),
    fields: z
      .array(
        z
          .object({
            name: z.string().min(1).max(100),
            value: z.string().min(1).max(500),
            inline: z.boolean().optional(),
          })
          .strict(),
      )
      .min(1)
      .max(5)
      .optional(),
  })
  .strict()
  .refine(
    (e) => !!(e.title || e.description || e.fields?.length),
    "Empty embed",
  );
export const ResponseButton = z
  .object({ key: Name, label: z.string().min(1).max(80) })
  .strict();
export const ResponsePayload = z
  .object({
    text: z.string().min(1).max(1900).optional(),
    embeds: z.array(Embed).min(1).max(2).optional(),
    buttons: z.array(ResponseButton).min(1).max(5).optional(),
  })
  .strict()
  .refine((p) => !!(p.text || p.embeds?.length), "Empty response")
  .refine(
    (p) =>
      !p.buttons ||
      new Set(p.buttons.map((b) => b.key)).size === p.buttons.length,
    "Duplicate button key",
  )
  .refine(
    (p) => new TextEncoder().encode(JSON.stringify(p)).length <= 6000,
    "Response exceeds bound",
  )
  .refine(credentialFree, "Credential-like data rejected");
export type ResponsePayload = z.infer<typeof ResponsePayload>;
export const CapabilityAction = z
  .object({ type: z.enum(["reply", "followup"]), response: ResponsePayload })
  .strict();
export const CapabilityProposal = z
  .object({ actions: z.array(CapabilityAction).max(2) })
  .strict()
  .refine(
    (p) => new TextEncoder().encode(JSON.stringify(p)).length <= 12000,
    "Proposal exceeds bound",
  );
export type CapabilityProposal = z.infer<typeof CapabilityProposal>;
export const DiscordPermissions = Object.freeze({
  view: 1024n,
  send: 2048n,
  embed: 16384n,
  useCommands: 2147483648n,
});
export function hasPermissions(actual: string, required: bigint) {
  return (
    PermissionBits.safeParse(actual).success &&
    (BigInt(actual) & required) === required
  );
}
