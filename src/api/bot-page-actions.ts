import type { TierGates } from "../app/tier-gates.ts";
import { createHash } from "node:crypto";
import { LocalTokenVault } from "../discord/vault.ts";
import { unboundSecret } from "../shared/secret-hosts.ts";
import type { Auth } from "./auth.ts";
import { botPageUrl, type BotPageDeps } from "./bot-page-view.ts";
import { ApiError, notFound } from "./http.ts";
import type { PublicLinks } from "./public-links.ts";
import { Sharing } from "./sharing.ts";

export type BotPageActionDeps = Pick<BotPageDeps, "bots" | "publicUrl"> & {
  publicLinks?: Pick<PublicLinks, "turnOff">;
};
type Target = { person: string; bot: { id: string; name: string } };

export const EDITOR_INVITE_MESSAGE = "The card shows the link; don't repeat it.";

export async function inviteEditor(deps: BotPageDeps & { tierGates?: TierGates }, { person, bot, username }: Target & { username: string }) {
  const made = await new Sharing(deps).invite(person, bot.id, { username });
  const handle = made.invite.username;
  // The invite is already made. If listing fails, still return it with the Secrets link.
  const secrets = await deps.bots.secrets(person, bot.id).then(view => view.secrets).catch(() => null);
  const unbound = secrets?.filter(unboundSecret).map(secret => secret.name) ?? [];
  return { bot, inviteId: made.invite.id, username: handle, link: made.url, expiresAt: made.expiresAt,
    whatHappened: EDITOR_INVITE_MESSAGE, hasSecrets: secrets === null ? null : secrets.length > 0, unboundSecrets: unbound,
    ...(unbound.length || secrets === null ? { secretsLink: botPageUrl(deps.publicUrl, bot.id, "secrets") } : {}),
    editorsLink: botPageUrl(deps.publicUrl, bot.id, "editors") };
}

type Invite = Awaited<ReturnType<typeof inviteEditor>>;

// Sharing keeps only the token hash. Keep the URL encrypted in Builder.once's replay row too.
export function editorInviteReplay(auth: Pick<Auth, "seal">, call: string) {
  const vault = new LocalTokenVault(createHash("sha256").update(auth.seal("camel-bots/editor-invite-replay/v1")).digest());
  return {
    async keep({ link, whatHappened: _, ...invite }: Invite) { return { ...invite, sealedLink: await vault.seal(call, link) }; },
    open: (sealedLink: string) => vault.open(call, sealedLink),
    async answer({ sealedLink: _, inviteId: _inviteId, ...invite }: Omit<Invite, "link" | "whatHappened"> & { sealedLink: string }) {
      return { ...invite, card: call, link: "shown on the card", whatHappened: EDITOR_INVITE_MESSAGE };
    },
  };
}

export async function removeBotSecret(deps: BotPageDeps, { person, bot, name, approvedAt }: Target & { name: string; approvedAt: number }) {
  const link = botPageUrl(deps.publicUrl, bot.id, "secrets");
  // removeSecret's missing-row error includes the input, which could itself be a pasted key.
  try { await deps.bots.removeSecret(person, bot.id, name, new Date(approvedAt)); }
  catch (error) {
    if (error instanceof ApiError && error.code === "not_found") throw notFound("Couldn't find that bot or secret.");
    if (error instanceof ApiError) throw error;
    throw new Error("Couldn't confirm the change. Check Secrets on the bot's page.");
  }
  // A failed listing after a successful deletion must not make a retry delete a newly added key.
  const list = await deps.bots.secrets(person, bot.id).catch(() => null);
  const remaining = list?.secrets.map(secret => secret.name) ?? null;
  const left = remaining === null ? "Open Secrets to see what's left." : remaining.length
    ? `${remaining.join(", ")} ${remaining.length === 1 ? "is" : "are"} still saved.` : list?.mine ? "You have no secrets left on this bot." : "No secrets are left.";
  return { bot, name, remaining, link, whatHappened: left };
}

export async function turnOffPublicLink(deps: BotPageActionDeps, { person, bot, leaveServers }: Target & { leaveServers?: boolean }) {
  // PublicLinks relies on its caller for authorization, just as the PUT and DELETE routes do.
  await deps.bots.owned(person, bot.id);
  const links = deps.publicLinks;
  if (!links) throw new ApiError(404, "public_links_off", "Public links are off.");
  const info = await links.turnOff(bot.id, person, { remove: leaveServers === true, camelAppOnly: true, requireOn: true }).catch(error => {
    if (leaveServers && error instanceof ApiError && error.code === "link_already_off") {
      throw new ApiError(error.status, error.code, `The public link is already off. To remove the bot from those servers, open Share: ${botPageUrl(deps.publicUrl, bot.id, "share")}`);
    }
    throw error;
  });
  const servers = info.servers;
  const off = `${bot.name}'s link is off`;
  const count = leaveServers ? info.removedServers : servers;
  const others = count === 1 ? "other server" : `${count} other servers`;
  let whatHappened = `${off}.`;
  if (count) whatHappened = leaveServers ? `${off}, and ${bot.name} left the ${others}.`
    : `${off}. The ${others} ${count === 1 ? "keeps" : "keep"} ${bot.name}.`;
  return { on: false, servers, whatHappened,
    link: botPageUrl(deps.publicUrl, bot.id, info.available ? "public-link" : "share") };
}
