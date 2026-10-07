import { z } from "zod";
import { createHash } from "node:crypto";
import type {
  EventSubscriptions,
  RoutingIdentity,
} from "./discord-capabilities.ts";

// Trusted platform metadata only. Approval and connected intents are separate.
export type DiscordEventSupport = {
  guildMembersApproved: boolean;
  messageContentApproved: boolean;
  guildMembersIntent: boolean;
  messageContentIntent: boolean;
  directMessagesIntent: boolean;
  reactionsIntent: boolean;
};
export const unavailableEventSupport: DiscordEventSupport = Object.freeze({
  guildMembersApproved: false,
  messageContentApproved: false,
  guildMembersIntent: false,
  messageContentIntent: false,
  directMessagesIntent: false,
  reactionsIntent: false,
});
export function eventCapabilityStatus(
  identity: RoutingIdentity,
  support: DiscordEventSupport,
) {
  return {
    buttons: {
      available: true,
      reason: "Buttons from this bot's authorized responses",
    },
    memberJoins: {
      available: support.guildMembersApproved && support.guildMembersIntent,
      reason: !support.guildMembersApproved
        ? "Requires Discord approval for Guild Members intent"
        : !support.guildMembersIntent
          ? "Guild Members intent is not connected"
          : "Opt-in fanout to each subscribed project",
    },
    directMessages: {
      available: identity.kind === "byob" && support.directMessagesIntent,
      reason:
        identity.kind !== "byob"
          ? "Shared bot DMs are not supported initially"
          : !support.directMessagesIntent
            ? "Direct Messages intent is not connected"
            : "Private bot only; exactly one subscribed project",
    },
    reactions: {
      available: support.reactionsIntent,
      reason: support.reactionsIntent
        ? "New reactions in authorized channels"
        : "Guild Message Reactions intent is not connected",
    },
    nonMentionMessages: {
      available: support.messageContentApproved && support.messageContentIntent,
      reason: !support.messageContentApproved
        ? "Requires Discord approval for Message Content intent"
        : !support.messageContentIntent
          ? "Message Content intent is not connected"
          : "Opt-in messages in authorized channels",
    },
  };
}
export function assertSubscriptions(
  identity: RoutingIdentity,
  subscriptions: EventSubscriptions,
  support: DiscordEventSupport,
) {
  const status = eventCapabilityStatus(identity, support);
  for (const key of Object.keys(subscriptions) as (keyof EventSubscriptions)[])
    if (subscriptions[key] && !status[key].available)
      throw Error(status[key].reason);
}
// Preserve existing message/command IDs. New Gateway occurrences have no global
// snowflake of their own: give native receipts a deterministic, separated ID.
export function discordOccurrenceId(
  kind: "discord.member-join" | "discord.reaction",
  parts: readonly (string | number)[],
) {
  return (
    "e-" +
    createHash("sha256")
      .update(JSON.stringify([kind, ...parts]))
      .digest("hex")
  );
}

const CapabilityStatus = z
  .object({ available: z.boolean(), reason: z.string().min(1).max(160) })
  .strict();
export const EventCapabilityView = z
  .object({
    buttons: CapabilityStatus,
    memberJoins: CapabilityStatus,
    directMessages: CapabilityStatus,
    reactions: CapabilityStatus,
    nonMentionMessages: CapabilityStatus,
  })
  .strict();
export type EventCapabilityView = z.infer<typeof EventCapabilityView>;

export const unavailableEventCapabilityView = EventCapabilityView.parse(
  Object.fromEntries(
    [
      "buttons",
      "memberJoins",
      "directMessages",
      "reactions",
      "nonMentionMessages",
    ].map((key) => [
      key,
      { available: false, reason: "Bot connection needs authorization" },
    ]),
  ),
);
