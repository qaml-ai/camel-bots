import type { Api } from "../contract";
import { ApiError, isTransferProblem, type BotInvitation, type BotSharing, type BotTransfer, type LastTransfer, type TransferOutcome, type TransferProblem, type TransferProblemCode } from "../types";
import { ME } from "./db";

/**
 * Named, one-use editor invites, kept in this tab. `?mockShared=<bot id>` starts shared, with Sam and some activity
 * (`&mockEditors=2`: Mia too); with `&mockRole=collaborator` it's Sam's bot instead, and you and Leo are its editors.
 * `?mockInvites=pending` adds an invite for leo_builds there (or on mochi), `ended` one for kit_rolls that ran out two
 * days ago (`pending,ended` both). `?mockInvite=<status>` previews any of the six invitation states with mochi's
 * details, for any token (`not_for_you_nouser`: one whose Discord username isn't known); Join works for ok. As on the server, the last editor leaving unshares the bot, and links that
 * ran out stay listed (`ended`) for 7 days. `&mockEditors=3` adds Maximiliana too, whose display name is long.
 *
 * Transfers of ownership (src/api/bot-transfers.ts), shared bot_mochi (or `mockShared`'s) by themselves:
 * `?mockTransfer=outgoing` is yours (Rowan's), waiting for Sam to accept; `incoming` makes you Sam, and it's Rowan's,
 * waiting for you (Leo edits it too); `incoming-blocked` the same, with a problem that stops the accept
 * (`&mockTransferProblems=` any of TRANSFER_PROBLEMS, comma-separated: over_feeds by default; also on `outgoing`;
 * limits come with counts and this bot's share); `none` is shared, with nothing waiting. Before sending,
 * `&mockEditorProblems=<username>:<code>,…` is what would stop that editor accepting (`mia_draws:name_taken`): as on the
 * server, it doesn't stop the sending, and the transfer sent carries it. `&mockTransferSoon` has it changed owner
 * two days ago (`transferAvailableAt`, in 5 days), and `&mockMadeWithReturns` brings a hidden "Made with camelAI" line
 * back under the new owner (its owner sees only `madeWithHidden`; limits reach the owner without their counts). The facts a transfer carries: `&mockSecrets` (2 secrets, as db.ts gives mochi), its own
 * app's name, and its AI's last 7 days (`&mockTransferCredits=<n>`, 120 by default). `&mockTransferRefuse=<code>` has
 * the owner's send refused with that code (a problem, not_editor, transfer_exists, banned or rate_limited), and
 * `&mockTransferAccept=ended` (or a problem) the accept. `&mockLastTransfer=<outcome>` (accepted, declined, cancelled,
 * expired) is how its last transfer, yours to Sam, ended (accepted: it's Sam's, and you edit it); `incoming-<outcome>`
 * makes you Sam, and it was Rowan's to you. `&mockTransferScope=others`: the feeds and Twitch limits are those for
 * other people's servers and DMs. `&mockTransferDown`: transfers are off (503). `&mockTransferAcceptedIn=<ms>`: Sam
 * accepts yours elsewhere after that long; `&mockEditorLeavesIn=<ms>`: Sam stops being an editor. Before sending, the
 * owner never sees a limit (`transferCheck` gives the app's team and a name clash). The typed confirmation is the new owner's username (any case,
 * an @ before it), else the bot's name (400 confirm_mismatch). As on the server, an editor leaving or removed ends a
 * transfer to them, and so does turning editing off; accepting makes you the owner, the old owner an editor, and
 * cancels the links the old owner made.
 */
type Editor = Omit<BotSharing["collaborators"][number], "transferProblems">;
interface MockShare { shared: boolean; owner: BotSharing["owner"]; collaborators: Editor[] }
interface MockInvite { bot: string; invite: BotSharing["invites"][number]; revoked: boolean; used: boolean }
type Person = BotTransfer["from"];
/** `problems`: what stops its accept, as the editor it's for is told (with counts). */
interface MockTransfer { id: string; from: Person; to: Person; createdAt: string; expiresAt: string; problems: TransferProblem[] }
const DAY = 86_400_000;
const PEOPLE = [
  { id: "200000000000000002", name: "Sam", username: "sam_rolls", avatarUrl: null, joinedAt: new Date(Date.now() - DAY).toISOString() },
  { id: "200000000000000004", name: "Mia", username: "mia_draws", avatarUrl: null, joinedAt: new Date(Date.now() - 4 * DAY).toISOString() },
  { id: "200000000000000005", name: "Maximiliana Fernandes de Albuquerque", username: "maximiliana.fernandes.albuquerq", avatarUrl: null, joinedAt: new Date(Date.now() - 6 * DAY).toISOString() },
];
/** The server's words when a transfer is refused (src/api/bot-transfers.ts). */
const TRANSFER_REFUSALS: Record<string, string> = {
  name_taken: "The editor already owns a bot with this name. Rename one of the bots first.",
  over_feeds: "The editor's bots would have too many feeds. Remove some feeds first (100 in total, including up to 50 for other people).",
  over_twitch: "The editor's bots would follow too many Twitch channels. Unfollow some channels first (300 in total, including up to 150 for other people).",
  over_webhooks: "The editor's bots would have more than 100 webhooks. Remove some webhooks first.",
  not_on_app_team: "Add the editor to the app’s team as an admin or developer in the Discord Developer Portal. Make sure the app has a working token.",
  voice_live: "End the bot’s voice call before accepting the transfer.",
  made_with_renewing: "A payment for the bot’s Made with camelAI setting is in progress. Try again shortly.",
  over_apps: "The editor would have more than 25 Discord apps. Remove one first.",
  plan_live_bots: "The editor's plan has no room for another live bot. They can pause a bot or upgrade, then accept.",
  plan_apps: "The editor's plan has no room for another Discord app of their own. They can remove one or upgrade, then accept.",
  too_soon: "This bot changed owner less than 7 days ago. Try again later.",
  discord_unavailable: "Discord didn't answer. Try again shortly.",
  not_editor: "Add this account as an editor first.",
  transfer_exists: "Cancel the waiting transfer before sending another one.",
  banned: "A banned bot or account cannot take part in a transfer.",
  rate_limited: "This bot has sent five transfers in the last 24 hours. Try again tomorrow.",
};
/** How long a link that ran out stays listed, as the server's INVITE_DAYS.default. */
const ENDED_DAYS = 7;
const SAM = { id: PEOPLE[0]!.id, name: PEOPLE[0]!.name, username: PEOPLE[0]!.username, avatarUrl: null };
/** Rowan, the mock's own account, as someone else sees them: the owner sending, when you're Sam receiving. */
const ROWAN = { id: "200000000000000001", name: "Rowan", username: "rowan", avatarUrl: null };
/**
 * The counts a limit's problem carries: the new owner's total with this bot, the cap, and this bot's own share
 * (src/api/bot-transfers.ts). For plan limits, count excludes this bot.
 */
const LIMITS: Partial<Record<TransferProblemCode, Omit<TransferProblem, "code">>> = {
  over_feeds: { count: 112, limit: 100, adds: 12 }, over_twitch: { count: 312, limit: 300, adds: 20 },
  plan_live_bots: { tier: "plus", count: 5, limit: 5, adds: 1 },
  plan_apps: { tier: "free", count: 1, limit: 1, adds: 1 },
  over_webhooks: { count: 104, limit: 100, adds: 6 }, over_apps: { count: 26, limit: 25, adds: 1 },
};
/** `&mockTransferScope=others`: the feeds and Twitch limits are the ones for other people's servers and DMs. */
const OTHERS: Partial<Record<TransferProblemCode, { count: number; limit: number; adds: number }>> = {
  over_feeds: { count: 59, limit: 50, adds: 12 }, over_twitch: { count: 165, limit: 150, adds: 20 },
};
let scopeOthers = false;
const problemOf = (code: TransferProblemCode): TransferProblem =>
  scopeOthers && OTHERS[code] ? { code, ...OTHERS[code], scope: "others" } : { code, ...LIMITS[code], ...(code === "over_feeds" || code === "over_twitch" ? { scope: "all" as const } : {}) };
/** What the owner may see before sending: never a limit (that would tell them the editor's totals). */
const preview = ({ code }: TransferProblem) => !code.startsWith("over_") && !code.startsWith("plan_");
/** What the owner is told of a problem: yes or no, a limit's counts left out (they're the editor's own). */
const yesNo = ({ code }: TransferProblem): TransferProblem => ({ code });
/** A refusal with its counts, as the server's error body has them. */
const refused = (problem: TransferProblem, message: string) => new ApiError(409, problem.code, message, undefined, undefined, undefined, problem);
const me = () => ({ id: ME.id, name: ME.name, username: ME.username, avatarUrl: ME.avatarUrl ?? null });
const shares = new Map<string, MockShare>();
/**
 * The bots' secrets live with the bots (./index): how many of a bot's an editor set, and dropping them when the editor
 * goes (removed or leaving), as the server does.
 */
let secretsOf: { count: (bot: string, user: string) => number | null; drop: (bot: string, user: string) => void } = { count: () => null, drop: () => {} };
export const mockEditorSecrets = (hooks: typeof secretsOf) => { secretsOf = hooks; };
/** The waiting transfer of each bot, at most one (the server's partial unique index). */
const transfers = new Map<string, MockTransfer>();
/** How each bot's latest transfer ended (the server keeps 7 days of them). */
const lastTransfers = new Map<string, LastTransfer>();
/** What stops an accept now: `mockTransferProblems`, worked out as the page loaded. */
let transferProblems: TransferProblem[] = [];
/** What it carries, as the page loaded: its secrets, a "Made with camelAI" line that comes back, its AI's last 7 days. */
let transferFacts = { secrets: 0, madeWithReturns: false, credits7d: 120 };
/** Its own app's name, for its facts. */
let appNameOf: (id: string) => string | null = () => null;
const person = (who: Person): Person => ({ id: who.id, name: who.name, username: who.username, avatarUrl: who.avatarUrl });
/** A transfer over: it's gone, and how it ended is kept for both of them. */
const endTransfer = (id: string, outcome: TransferOutcome) => {
  const transfer = transfers.get(id);
  if (!transfer) return;
  transfers.delete(id);
  lastTransfers.set(id, { outcome, from: person(transfer.from), to: person(transfer.to), endedAt: outcome === "expired" ? transfer.expiresAt : new Date().toISOString() });
};
/** Who it's waiting on, as each side sees it: its owner's outgoing, the editor's incoming, nobody else's. */
const transferFor = (id: string) => {
  const transfer = transfers.get(id);
  if (transfer && Date.parse(transfer.expiresAt) <= Date.now()) endTransfer(id, "expired");
  if (!transfer || Date.parse(transfer.expiresAt) <= Date.now()) return null;
  return transfer.from.id === ME.id ? { direction: "outgoing" as const, transfer } : transfer.to.id === ME.id ? { direction: "incoming" as const, transfer } : null;
};
const transferView = (id: string): BotTransfer | null => {
  const found = transferFor(id);
  return found ? {
    id: found.transfer.id, direction: found.direction, from: person(found.transfer.from), to: person(found.transfer.to), createdAt: found.transfer.createdAt, expiresAt: found.transfer.expiresAt,
    // As the server: the owner gets problems without counts and isn't told whether the line comes back.
    problems: found.direction === "outgoing" ? found.transfer.problems.map(yesNo) : [...found.transfer.problems],
    facts: {
      ...transferFacts, appName: appNameOf(id), madeWithReturns: found.direction === "incoming" && transferFacts.madeWithReturns,
      // The ones its sender set (the bot's secrets live in ./index; without them, all).
      senderSecrets: Math.min(transferFacts.secrets, secretsOf.count(id, found.transfer.from.id) ?? transferFacts.secrets),
    },
  } : null;
};

/** A bot's sharing in the bot list; pending invites alone do not share it. */
export const mockSharingOf = (id: string) => {
  const share = shares.get(id);
  if (!share?.shared) return undefined;
  const found = transferFor(id);
  const other = found ? (found.direction === "outgoing" ? found.transfer.to : found.transfer.from) : null;
  return {
    role: share.owner.id === ME.id ? "owner" as const : "collaborator" as const, owner: share.owner.id, ownerName: share.owner.name,
    transfer: found && other ? { direction: found.direction, person: { id: other.id, name: other.name }, expiresAt: found.transfer.expiresAt } : null,
  };
};

type MockBot = { id: string; name: string; avatarEmoji: string; avatarColor?: string | null; picture?: string | null; app?: { name: string } | null };
/** A bot as the invite shows it to the named person. */
const card = (found: MockBot) => ({ id: found.id, name: found.name, avatarEmoji: found.avatarEmoji, avatarColor: found.avatarColor ?? null, picture: found.picture ?? null });

type SharingApi = "sharing" | "setShared" | "invite" | "editorInviteCard" | "cancelInvite" | "removeCollaborator" | "botActivity" | "invitation" | "joinBot";
type TransferApi = "transferCheck" | "sendTransfer" | "cancelTransfer" | "declineTransfer";
export function mockSharing(latency: () => Promise<unknown>, bots: () => MockBot[], search: string): Pick<Api, SharingApi | TransferApi> & { acceptTransfer(id: string, transfer: string): Promise<void> } {
  const params = new URLSearchParams(search);
  const transferMode = params.get("mockTransfer");
  const incoming = transferMode === "incoming" || transferMode === "incoming-blocked";
  const seeded = params.get("mockShared") ?? (transferMode ? "bot_mochi" : null);
  const screenshot = params.get("mockInvite");
  let screenshotJoined = false;
  const invites = new Map<string, MockInvite>();
  scopeOthers = params.get("mockTransferScope") === "others";
  const listedProblems = params.get("mockTransferProblems")?.split(",").filter(isTransferProblem);
  transferProblems = (listedProblems ?? (transferMode === "incoming-blocked" ? ["over_feeds" as const] : [])).map(problemOf);
  transferFacts = { secrets: params.has("mockSecrets") ? 2 : 0, madeWithReturns: params.has("mockMadeWithReturns"), credits7d: Number(params.get("mockTransferCredits") ?? 120) };
  appNameOf = (id) => bots().find(entry => entry.id === id)?.app?.name ?? null;
  // Per editor, before sending: `username:code`.
  const editorProblems = new Map<string, TransferProblem[]>();
  for (const pair of params.get("mockEditorProblems")?.split(",") ?? []) {
    const [username, code] = pair.split(":");
    if (username && code && isTransferProblem(code)) editorProblems.set(username, [...(editorProblems.get(username) ?? []), problemOf(code)]);
  }
  // As the server: after an owner change it can't move again for 7 days (the new owner's, after an accept here too).
  let availableAt = params.has("mockTransferSoon") ? new Date(Date.now() + 5 * DAY).toISOString() : null;
  // How its last transfer ended: yours to Sam, or (`incoming-`) Rowan's to you.
  const lastMode = params.get("mockLastTransfer");
  const lastIncoming = !!lastMode?.startsWith("incoming-");
  const lastOutcome = lastMode?.replace(/^incoming-/, "") as TransferOutcome | undefined;
  // Receiving, you're Sam, and Rowan sends it (the mock's own account is Rowan everywhere else).
  if (incoming || lastIncoming) Object.assign(ME, { id: SAM.id, name: SAM.name, username: SAM.username });
  const editorCount = Math.min(3, Math.max(1, Number(params.get("mockEditors")) || 1));
  // Accepted, Sam owns it and you edit it, as with `mockRole=collaborator`; or (incoming) you own it, Rowan and Leo edit it.
  const gaveAway = !lastIncoming && lastOutcome === "accepted";
  const tookIt = lastIncoming && lastOutcome === "accepted";
  if (tookIt) availableAt = new Date(Date.now() + 7 * DAY).toISOString();
  const lastSeeded = lastMode ? seeded ?? "bot_mochi" : null;
  if (lastSeeded && gaveAway) shares.set(lastSeeded, { shared: true, owner: { ...SAM }, collaborators: [{ ...me(), joinedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() }] });
  else if (lastSeeded && tookIt) shares.set(lastSeeded, {
    shared: true, owner: me(),
    collaborators: [
      { id: "200000000000000003", name: "Leo", username: "leo_builds", avatarUrl: null, joinedAt: new Date(Date.now() - 3 * DAY).toISOString() },
      { ...ROWAN, joinedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() },
    ],
  });
  else if ((seeded ?? lastSeeded) && (params.get("mockRole") === "collaborator" || incoming || lastIncoming)) shares.set((seeded ?? lastSeeded)!, {
    shared: true, owner: incoming || lastIncoming ? { ...ROWAN } : { ...SAM },
    collaborators: [
      { id: "200000000000000003", name: "Leo", username: "leo_builds", avatarUrl: null, joinedAt: new Date(Date.now() - 3 * DAY).toISOString() },
      { ...me(), joinedAt: new Date(Date.now() - 2 * DAY).toISOString() },
    ],
  });
  else if (seeded ?? lastSeeded) shares.set((seeded ?? lastSeeded)!, { shared: true, owner: me(), collaborators: PEOPLE.slice(0, editorCount).map(person => ({ ...person })) });
  // Sent an hour ago, so it ends on the day one sent now would: the same date on both sides and in every step.
  const sentAt = Date.now() - 3_600_000;
  const waiting = (from: Person, to: Person): MockTransfer => ({
    id: `tr_${crypto.randomUUID()}`, from: person(from), to: person(to), createdAt: new Date(sentAt).toISOString(), expiresAt: new Date(sentAt + 7 * DAY).toISOString(), problems: [...transferProblems],
  });
  // Elsewhere, meanwhile: Sam accepts yours (`mockTransferAcceptedIn=<ms>`), or Sam stops being an editor
  // (`mockEditorLeavesIn=<ms>`), as another tab or person would; a read after that sees it.
  const acceptedIn = Number(params.get("mockTransferAcceptedIn"));
  const leavesIn = Number(params.get("mockEditorLeavesIn"));
  if (seeded && transferMode === "outgoing") transfers.set(seeded, waiting(me(), PEOPLE[0]!));
  if (seeded && acceptedIn > 0) setTimeout(() => {
    const share = shares.get(seeded);
    if (!share || transfers.get(seeded)?.to.id !== SAM.id) return;
    share.owner = { ...SAM };
    share.collaborators = [{ ...me(), joinedAt: new Date().toISOString() }];
    endTransfer(seeded, "accepted");
  }, acceptedIn);
  if (seeded && leavesIn > 0) setTimeout(() => {
    const share = shares.get(seeded);
    if (!share) return;
    share.collaborators = share.collaborators.filter(person => person.id !== SAM.id);
    if (transfers.get(seeded)?.to.id === SAM.id) endTransfer(seeded, "cancelled");
    if (!share.collaborators.length) share.shared = false;
  }, leavesIn);
  if (seeded && incoming) transfers.set(seeded, waiting(ROWAN, me()));
  if (lastSeeded && lastOutcome) {
    const [from, to] = lastIncoming ? [ROWAN, me()] : gaveAway ? [ROWAN, SAM] : [me(), SAM];
    // Two hours ago; one that ran out did yesterday, 7 days after it was sent. On the hour, so a reload gives the same
    // one (and a notice put away stays away).
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const endedAt = new Date(hour - (lastOutcome === "expired" ? DAY : 2 * 3_600_000)).toISOString();
    lastTransfers.set(lastSeeded, { outcome: lastOutcome, from: person(from), to: person(to), endedAt });
  }
  const refuse = params.get("mockTransferRefuse");
  const refuseAccept = params.get("mockTransferAccept");
  // Transfers off (a 503 on send, cancel, accept and decline), as the server's kill switch.
  const down = params.has("mockTransferDown");
  const off = () => new ApiError(503, "transfers_unavailable", "Transfers aren't available right now. Try again later.");

  if (screenshot === "ok" || screenshot === "joined") shares.set("bot_mochi", {
    shared: screenshot === "joined", owner: { ...SAM },
    collaborators: screenshot === "joined" ? [{ ...me(), joinedAt: new Date().toISOString() }] : [],
  });
  const bot = (id: string) => {
    const found = bots().find(entry => entry.id === id);
    if (!found) throw new ApiError(404, "not_found", "No such bot");
    return found;
  };
  const state = (id: string): MockShare => {
    bot(id);
    let share = shares.get(id);
    if (!share) { share = { shared: false, owner: me(), collaborators: [] }; shares.set(id, share); }
    return share;
  };
  const pending = (entry: MockInvite) => !entry.used && !entry.revoked && Date.parse(entry.invite.expiresAt) > Date.now();
  /** Listed for its owner: unused and not canceled, live or ended within ENDED_DAYS. */
  const listed = (entry: MockInvite) => !entry.used && !entry.revoked && Date.parse(entry.invite.expiresAt) > Date.now() - ENDED_DAYS * DAY;
  const view = (id: string): BotSharing => {
    const share = state(id);
    const role = share.owner.id === ME.id ? "owner" : "collaborator";
    if (role === "collaborator" && !share.collaborators.some(person => person.id === ME.id)) throw new ApiError(404, "not_found", "No such bot");
    const transfer = transferView(id);
    const last = lastTransfers.get(id);
    return {
      bot: id, shared: share.shared, role, owner: { ...share.owner }, transfer,
      // As the server: for the two people in it only, and none while a new one waits.
      lastTransfer: !transfer && last && [last.from.id, last.to.id].includes(ME.id) ? { ...last } : null,
      transferAvailableAt: role === "owner" ? availableAt : null,
      // Its owner's: its "Made with camelAI" line is hidden now (`mockMadeWithReturns`).
      madeWithHidden: role === "owner" && transferFacts.madeWithReturns,
      // What stops a transfer to each editor, for its owner only (before sending).
      collaborators: share.collaborators.map(editor => ({
        ...editor,
        secrets: secretsOf.count(id, editor.id) ?? 0,
        // Before sending, never a limit: those come from the editor's own totals.
        transferProblems: role === "owner" ? [...(editorProblems.get(editor.username ?? "") ?? []).filter(preview), ...(availableAt ? [problemOf("too_soon")] : [])].map(yesNo) : [],
      })),
      invites: role === "owner" ? [...invites.values()].filter(entry => entry.bot === id && listed(entry)).map(entry => ({ ...entry.invite, ended: !pending(entry) }))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)) : [],
    };
  };
  const owner = (id: string, what: string) => {
    if (view(id).role !== "owner") throw new ApiError(403, "owner_only", `Only the bot's owner can ${what}`);
    return state(id);
  };
  const makeInvite = (id: string, username: string, at = Date.now()) => {
    const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const invite = { id: `inv_${crypto.randomUUID()}`, username, createdAt: new Date(at).toISOString(), expiresAt: new Date(at + 7 * DAY).toISOString(), ended: false };
    invites.set(token, { bot: id, invite, revoked: false, used: false });
    return { url: `${window.location.origin}/join/${token}`, expiresAt: invite.expiresAt, invite };
  };
  const seededInvites = params.get("mockInvites")?.split(",") ?? [];
  if (seededInvites.includes("ended")) makeInvite(seeded ?? "bot_mochi", "kit_rolls", Date.now() - 9 * DAY);
  if (seededInvites.includes("pending")) makeInvite(seeded ?? "bot_mochi", "leo_builds");
  const ended = () => new ApiError(404, "not_found", "This invite has ended. Ask whoever sent it for a new one.");
  const used = () => new ApiError(410, "invite_used", "This invite was already used. Each one works once.");
  return {
    async sharing(id) { await latency(); return view(id); },
    async setShared(id, shared) {
      await latency();
      const share = owner(id, shared ? "share it" : "unshare it");
      share.shared = shared;
      if (!shared) {
        for (const editor of share.collaborators) secretsOf.drop(id, editor.id);
        share.collaborators = [];
        endTransfer(id, "cancelled");
        for (const entry of invites.values()) if (entry.bot === id && !entry.used) entry.revoked = true;
      }
      return view(id);
    },
    async invite(id, input) {
      await latency();
      const share = owner(id, "add editors");
      const username = input.trim().replace(/^@/, "").toLowerCase();
      if (!/^(?!.*\.\.)[a-z0-9_.]{2,32}$/.test(username)) throw new ApiError(400, "invalid_username", "That doesn't look like a Discord username. It's the @name on their profile, with no spaces.");
      if (username === ME.username.toLowerCase()) throw new ApiError(400, "invalid_username", "That's your username. Type theirs.");
      if (share.collaborators.some(person => person.username?.toLowerCase() === username)) throw new ApiError(409, "already_editor", `@${username} is already an editor.`);
      for (const entry of invites.values()) if (entry.bot === id && entry.invite.username === username && !entry.used) entry.revoked = true;
      return makeInvite(id, username);
    },
    async editorInviteCard(id, card) {
      await latency();
      owner(id, "add editors");
      for (const [token, entry] of invites) {
        if (entry.bot === id && entry.invite.id === card && pending(entry))
          return { username: entry.invite.username, url: `${window.location.origin}/join/${token}` };
      }
      throw ended();
    },
    async cancelInvite(id, inviteId) {
      await latency();
      owner(id, "cancel invites");
      const entry = [...invites.values()].find(entry => entry.bot === id && entry.invite.id === inviteId && !entry.used && !entry.revoked);
      if (!entry) throw new ApiError(404, "not_found", "No such invite");
      entry.revoked = true;
      return view(id);
    },
    async removeCollaborator(id, user) {
      await latency();
      if (view(id).role !== "owner" && user !== ME.id) throw new ApiError(403, "owner_only", "Only the bot's owner can remove people from it");
      const share = state(id);
      if (!share.collaborators.some(person => person.id === user)) throw new ApiError(404, "not_found", "They aren't working on this bot");
      share.collaborators = share.collaborators.filter(person => person.id !== user);
      // Their secrets go with them.
      secretsOf.drop(id, user);
      // A transfer to someone who is no longer an editor ends with them.
      if (transfers.get(id)?.to.id === user) endTransfer(id, "cancelled");
      // The last one out unshares it; pending invites stay.
      if (!share.collaborators.length) share.shared = false;
    },
    async transferCheck(id, to) {
      await latency();
      const share = owner(id, "transfer it");
      const editor = share.collaborators.find(person => person.id === to);
      // As the server: someone who isn't an editor is not found.
      if (!editor) throw new ApiError(404, "not_found", "No such editor");
      // The individual check includes plan problems, but only the recipient sees counts and tier.
      return (editorProblems.get(editor.username ?? "") ?? []).filter(({ code }) => !code.startsWith("over_")).map(yesNo);
    },
    async sendTransfer(id, to, confirm) {
      await latency();
      const share = owner(id, "transfer it");
      const editor = share.collaborators.find(person => person.id === to);
      if (!editor) throw new ApiError(409, "not_editor", "Add this account as an editor first.");
      // Their username, any case, an @ before it; the bot's name for someone without one.
      const expected = (editor.username ?? bot(id).name).trim().toLowerCase();
      if (confirm.trim().replace(/^@/, "").toLowerCase() !== expected) throw new ApiError(400, "confirm_mismatch", "Type the new owner's Discord username to confirm.");
      if (down) throw off();
      if (refuse) throw new ApiError(409, refuse, TRANSFER_REFUSALS[refuse] ?? "This bot can't be transferred right now.");
      if (availableAt) throw new ApiError(409, "too_soon", TRANSFER_REFUSALS.too_soon!);
      if (transferFor(id)) throw new ApiError(409, "transfer_exists", "Cancel the waiting transfer before sending another one.");
      // What only the editor (or a rename) can fix goes with it, and stops the accept instead.
      const at = Date.now();
      transfers.set(id, {
        id: `tr_${crypto.randomUUID()}`, from: person(share.owner), to: person(editor), createdAt: new Date(at).toISOString(), expiresAt: new Date(at + 7 * DAY).toISOString(),
        problems: [...(editorProblems.get(editor.username ?? "") ?? [])],
      });
      return transferView(id)!;
    },
    async cancelTransfer(id) {
      await latency();
      if (down) throw off();
      owner(id, "cancel its transfer");
      if (transferFor(id)?.direction !== "outgoing") throw new ApiError(404, "not_found", "No transfer is waiting");
      endTransfer(id, "cancelled");
    },
    async acceptTransfer(id, transferId) {
      await latency();
      if (down) throw off();
      const found = transferFor(id);
      if (!found || found.direction !== "incoming" || found.transfer.id !== transferId || refuseAccept === "ended") {
        if (refuseAccept === "ended") endTransfer(id, "cancelled");
        throw new ApiError(409, "transfer_ended", "This transfer has ended or is for another account.");
      }
      const problem = found.transfer.problems[0]?.code ?? (refuseAccept && refuseAccept in TRANSFER_REFUSALS ? refuseAccept : null);
      if (problem) {
        const counted = found.transfer.problems.find((each) => each.code === problem) ?? (isTransferProblem(problem) ? problemOf(problem) : null);
        throw counted ? refused(counted, TRANSFER_REFUSALS[problem] ?? "This transfer can't be accepted right now.") : new ApiError(409, problem, TRANSFER_REFUSALS[problem] ?? "This transfer can't be accepted right now.");
      }
      const share = state(id);
      const old = share.owner;
      // As the server: you own it, the old owner stays an editor, and the links they made stop working.
      share.owner = me();
      share.collaborators = [...share.collaborators.filter(person => person.id !== ME.id), { ...old, joinedAt: new Date().toISOString() }];
      for (const entry of invites.values()) if (entry.bot === id && !entry.used) entry.revoked = true;
      endTransfer(id, "accepted");
      availableAt = new Date(Date.now() + 7 * DAY).toISOString();
    },
    async declineTransfer(id, transferId) {
      await latency();
      if (down) throw off();
      const found = transferFor(id);
      if (!found || found.direction !== "incoming" || found.transfer.id !== transferId) throw new ApiError(409, "transfer_ended", "This transfer has ended or is for another account.");
      endTransfer(id, "declined");
    },
    async botActivity(id) {
      await latency();
      if (!view(id).shared) return { objective: null, briefs: [] };
      const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
      return {
        objective: "A dice bot with a leaderboard",
        briefs: [
          // Someone else's change: Sam's, or (when you're Sam, receiving it) Rowan's, whoever owns it now.
          { id: "mb_2", status: "running", queuePosition: 1, requester: ME.id === SAM.id ? { id: ROWAN.id, name: ROWAN.name, avatarUrl: null } : { id: SAM.id, name: SAM.name, avatarUrl: null }, summary: null, saved: false, releasedVersion: null, createdAt: at(2), endedAt: null },
          { id: "mb_1", status: "done", queuePosition: null, requester: { id: ME.id, name: ME.name, avatarUrl: null }, summary: "Added /roll with any number of sides.", saved: true, releasedVersion: null, createdAt: at(30), endedAt: at(26) },
        ],
      };
    },
    async invitation(token): Promise<BotInvitation> {
      await latency();
      if (screenshot && ["ok", "joined", "yours", "not_for_you", "not_for_you_nouser", "used", "ended"].includes(screenshot)) {
        const found = card(bot("bot_mochi"));
        if (screenshot === "used" || screenshot === "ended") return { status: screenshot };
        if (screenshot === "not_for_you") return { status: "not_for_you", you: "kai_plays" };
        if (screenshot === "not_for_you_nouser") return { status: "not_for_you", you: null };
        if (screenshot === "yours") return { status: "yours", bot: found, username: "leo_builds" };
        if (screenshot === "joined" || screenshotJoined) {
          if (screenshotJoined && !state(found.id).collaborators.some(person => person.id === ME.id)) return { status: "used" };
          return { status: "joined", bot: found };
        }
        return { status: "ok", bot: found, owner: { name: "Sam" }, username: ME.username, expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString() };
      }
      const entry = invites.get(token);
      if (!entry) return { status: "ended" };
      const share = state(entry.bot);
      const found = card(bot(entry.bot));
      if (share.owner.id === ME.id) return { status: "yours", bot: found, username: entry.invite.username };
      if (share.collaborators.some(person => person.id === ME.id)) return { status: "joined", bot: found };
      // As the server: anyone but the named person learns only that it isn't theirs, not whether it was used or ended.
      if (ME.username.toLowerCase() !== entry.invite.username) return { status: "not_for_you", you: ME.username };
      if (entry.used) return { status: "used" };
      if (!pending(entry)) return { status: "ended" };
      return { status: "ok", bot: found, owner: { name: share.owner.name }, username: entry.invite.username, expiresAt: entry.invite.expiresAt };
    },
    async joinBot(token) {
      const invitation = await this.invitation(token);
      if (invitation.status === "ended") throw ended();
      if (invitation.status === "used") throw used();
      if (invitation.status === "not_for_you") throw new ApiError(403, "not_for_you", invitation.you
        ? `This invite is for a different Discord account. You're signed in as @${invitation.you}.`
        : "We couldn't check your Discord account. Sign out and back in, then open this link again.");
      if (invitation.status === "ok") {
        const share = state(invitation.bot.id);
        if (screenshot === "ok") { share.owner = { ...SAM }; screenshotJoined = true; }
        share.shared = true;
        share.collaborators.push({ ...me(), joinedAt: new Date().toISOString() });
        const entry = invites.get(token);
        if (entry) entry.used = true;
      }
      return view(invitation.bot.id);
    },
  };
}
