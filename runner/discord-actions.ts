import { createHash } from "node:crypto";
import {
  CapabilityEvent,
  CapabilityProposal,
  ProjectScope,
  type ResponsePayload,
} from "../server/discord-capabilities.ts";
import { DiscordRouting } from "./discord-routing.ts";

export type TransportResponse = ResponsePayload & {
  components?: { customId: string; label: string }[];
};
export interface ResponseTransport {
  // Trusted closure over discord.js objects. No token/ref accepted or stored here.
  defer?(ephemeral: boolean): Promise<void>;
  reply(response: TransportResponse, nonce: string): Promise<void>;
  followup?(response: TransportResponse, ephemeral: boolean): Promise<void>;
}
export class DiscordActions {
  constructor(readonly routing: DiscordRouting) {
    routing.db.exec(
      "CREATE TABLE IF NOT EXISTS discord_invocations(id TEXT PRIMARY KEY,hash TEXT NOT NULL,scope TEXT NOT NULL,phase TEXT NOT NULL,proposal TEXT); CREATE TABLE IF NOT EXISTS discord_effects(id TEXT PRIMARY KEY,status TEXT NOT NULL)",
    );
    // A transport is memory-only. After restart, never replay an unfinished effect.
    routing.db.exec(
      "UPDATE discord_invocations SET phase='uncertain' WHERE phase NOT IN ('completed','uncertain'); UPDATE discord_effects SET status='uncertain' WHERE status='sending'",
    );
  }
  async dispatch(
    scope: ProjectScope,
    input: unknown,
    execute: (event: CapabilityEvent) => Promise<unknown>,
    transport: ResponseTransport,
    options: { receivedAt: number },
  ) {
    scope = ProjectScope.parse(scope);
    const event = this.routing.assertEvent(scope, input),
      now = this.routing.now,
      command =
        event.kind === "discord.command" || event.kind === "discord.button";
    const receivedAt = options.receivedAt,
      ephemeral = this.routing.commandEphemeral(scope, event);
    if (
      !Number.isSafeInteger(receivedAt) ||
      receivedAt > now() ||
      now() - receivedAt > (command ? 2500 : 60000)
    )
      throw Error("Event admission deadline expired");
    const key =
        event.kind === "discord.message" || event.kind === "discord.command"
          ? event.identityId + ":" + event.id // Preserve existing persisted receipts.
          : event.identityId +
            ":" +
            event.bindingId +
            ":" +
            event.kind +
            ":" +
            event.id,
      hash = createHash("sha256")
        .update(JSON.stringify([scope, event, ephemeral]))
        .digest("hex");
    const db = this.routing.db,
      old = db
        .prepare("SELECT hash,phase FROM discord_invocations WHERE id=?")
        .get(key) as { hash: string; phase: string } | undefined;
    if (old) {
      if (old.hash !== hash) throw Error("Interaction/event ID conflict");
      if (old.phase !== "completed")
        throw Error("Invocation uncertain or in progress; no replay");
      return { duplicate: true };
    }
    if (
      Number(
        (
          db.prepare("SELECT count(*) n FROM discord_invocations").get() as {
            n: number;
          }
        ).n,
      ) >= 10000
    )
      throw Error("Invocation receipt quota");
    if (command && !transport.defer)
      throw Error("Trusted interaction acknowledgement required");
    this.routing.rate(scope, "events");
    db.prepare(
      "INSERT INTO discord_invocations(id,hash,scope,phase) VALUES(?,?,?,?)",
    ).run(
      key,
      hash,
      JSON.stringify(scope),
      command ? "defer-intent" : "executing",
    );
    const phase = (value: string) =>
      db
        .prepare("UPDATE discord_invocations SET phase=? WHERE id=?")
        .run(value, key);
    const live = () => {
      this.routing.assertEvent(scope, event);
      if (
        db.prepare("SELECT phase FROM discord_invocations WHERE id=?").get(key)!
          .phase === "uncertain"
      )
        throw Error("Invocation fenced");
      if (now() - receivedAt >= (command ? 14 * 60000 : 60000))
        throw Error("Response capability expired");
    };
    try {
      if (command) {
        await this.routing.checkDelivery(scope, event, false);
        live();
        if (now() - receivedAt >= 2500)
          throw Error("Interaction acknowledgement deadline expired");
        this.routing.rate(scope, "effects");
        live();
        await transport.defer!(ephemeral);
        live();
        phase("executing");
      }
      live();
      const proposal = CapabilityProposal.parse(await execute(event));
      live();
      if (
        proposal.actions.some(
          (a, i) => a.type !== (command && i > 0 ? "followup" : "reply"),
        )
      )
        throw Error("Response action order denied");
      if (!proposal.actions.length && command)
        proposal.actions.push({
          type: "reply",
          response: { text: "Command completed." },
        });
      db.prepare("UPDATE discord_invocations SET proposal=? WHERE id=?").run(
        JSON.stringify(proposal),
        key,
      );
      for (const [i, action] of proposal.actions.entries()) {
        live();
        await this.routing.checkDelivery(
          scope,
          event,
          !!action.response.embeds?.length,
        );
        live();
        if (action.type === "followup" && !transport.followup)
          throw Error("Followup transport unavailable");
        this.routing.rate(scope, "effects");
        const effect = key + ":" + i;
        db.prepare("INSERT INTO discord_effects VALUES(?,'sending')").run(
          effect,
        );
        phase("sending");
        live(); // Final synchronous generation/deletion/expiry fence before effect.
        try {
          const { buttons, ...response } = action.response;
          const delivery: TransportResponse = {
            ...response,
            ...(buttons
              ? {
                  components: this.routing.createButtons(scope, event, buttons),
                }
              : {}),
          };
          if (action.type === "followup")
            await transport.followup!(delivery, ephemeral);
          else
            await transport.reply(
              delivery,
              event.kind === "discord.message" ||
                event.kind === "discord.command"
                ? event.id + "-" + i
                : createHash("sha256")
                    .update(key + ":" + i)
                    .digest("hex")
                    .slice(0, 24),
            );
          db.prepare("UPDATE discord_effects SET status='sent' WHERE id=?").run(
            effect,
          );
        } catch {
          db.prepare(
            "UPDATE discord_effects SET status='uncertain' WHERE id=?",
          ).run(effect);
          throw Error("Discord response uncertain");
        }
        live();
      }
      phase("completed");
      return { duplicate: false };
    } catch {
      phase("uncertain");
      // Discord request errors may include tokens. Only a fixed safe error escapes.
      throw Error(
        "Discord invocation rejected or uncertain; no automatic replay",
      );
    }
  }
}
