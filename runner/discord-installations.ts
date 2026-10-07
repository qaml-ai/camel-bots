import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  OngoingInstallationPolicy,
  OngoingInstallationPolicies,
} from "../server/discord-installation-policy.ts";
import type { DiscordBinding } from "./discord-routing.ts";
import {
  RoutingIdentity,
  ProjectScope,
} from "../server/discord-capabilities.ts";
const Grant = z
  .object({
    id: z.string().uuid(),
    bindingId: z.string().uuid(),
    policy: OngoingInstallationPolicy,
    createdAt: z.number().int(),
    initialProofExpiresAt: z.number().int(),
    state: z.enum(["active", "revoked"]),
  })
  .strict();
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
function matches(
  policy: OngoingInstallationPolicy,
  binding: DiscordBinding,
  identity?: RoutingIdentity,
) {
  return (
    policy.scope.ownerId === binding.ownerId &&
    policy.scope.projectId === binding.projectId &&
    policy.identity.identityId === binding.identityId &&
    policy.identity.applicationId === binding.applicationId &&
    policy.identity.credentialGeneration === binding.credentialGeneration &&
    (!identity || same(policy.identity, RoutingIdentity.parse(identity))) &&
    policy.guildId === binding.guildId &&
    same([...policy.channelIds].sort(), [...binding.channelIds].sort()) &&
    policy.alias === binding.alias &&
    policy.defaultMessages === binding.defaultMessages &&
    same(policy.events, binding.events)
  );
}
// Durable authority is distinct from the short-lived OAuth challenge/proof.
// The caller must be the trusted binding transaction consuming that proof.
export class DiscordInstallations {
  constructor(
    private db: DatabaseSync,
    private policies: () => unknown,
    private now = Date.now,
  ) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS discord_installation_grants(id TEXT PRIMARY KEY,binding TEXT NOT NULL UNIQUE,policy TEXT NOT NULL UNIQUE,owner TEXT NOT NULL,project TEXT NOT NULL,json TEXT NOT NULL)",
    );
  }
  private currentPolicies() {
    return OngoingInstallationPolicies.parse(this.policies());
  }
  issue(
    binding: DiscordBinding,
    identity: RoutingIdentity,
    initialProofExpiresAt: number,
  ) {
    const matchesPolicy = this.currentPolicies().filter((p) =>
      matches(p, binding, identity),
    );
    if (!matchesPolicy.length) return undefined;
    if (
      matchesPolicy.length !== 1 ||
      !Number.isSafeInteger(initialProofExpiresAt) ||
      initialProofExpiresAt <= this.now() ||
      initialProofExpiresAt > this.now() + 300000
    )
      throw Error("Fresh initial human authorization required");
    const policy = matchesPolicy[0];
    if (
      this.db
        .prepare("SELECT 1 FROM discord_installation_grants WHERE policy=?")
        .get(policy.policyId)
    )
      throw Error(
        "Reviewed installation policy already consumed; new reviewed policy and human proof required",
      );
    const grant = Grant.parse({
      id: randomUUID(),
      bindingId: binding.bindingId,
      policy,
      createdAt: this.now(),
      initialProofExpiresAt,
      state: "active",
    });
    this.db
      .prepare("INSERT INTO discord_installation_grants VALUES(?,?,?,?,?,?)")
      .run(
        grant.id,
        binding.bindingId,
        policy.policyId,
        binding.ownerId,
        binding.projectId,
        JSON.stringify(grant),
      );
    return grant.id;
  }
  granted(binding: DiscordBinding, identity: RoutingIdentity) {
    if (!binding.installationId) return false;
    const row = this.db
      .prepare(
        "SELECT json FROM discord_installation_grants WHERE id=? AND binding=? AND owner=? AND project=?",
      )
      .get(
        binding.installationId,
        binding.bindingId,
        binding.ownerId,
        binding.projectId,
      ) as { json: string } | undefined;
    if (!row) return false;
    const grant = Grant.parse(JSON.parse(row.json));
    const current = this.currentPolicies().some((p) => same(p, grant.policy));
    if (!current && grant.state === "active") this.revoke(binding);
    return (
      current &&
      grant.id === binding.installationId &&
      grant.bindingId === binding.bindingId &&
      grant.state === "active" &&
      matches(grant.policy, binding, identity)
    );
  }
  revoke(binding: DiscordBinding) {
    this.db
      .prepare(
        "UPDATE discord_installation_grants SET json=json_set(json,'$.state','revoked') WHERE binding=? AND owner=? AND project=?",
      )
      .run(binding.bindingId, binding.ownerId, binding.projectId);
  }
  fence(scope: ProjectScope) {
    this.db
      .prepare(
        "UPDATE discord_installation_grants SET json=json_set(json,'$.state','revoked') WHERE owner=? AND project=?",
      )
      .run(scope.ownerId, scope.projectId);
  }
}
