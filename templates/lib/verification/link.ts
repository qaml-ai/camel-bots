// The link steps of a check. Roblox: the roblox module's `check` (camel's link page, Roblox's sign-in), which replaces
// the emoji. Minecraft (GAME = "minecraft"): a name, looked up for Java and taken as typed for Bedrock, only ever
// claimed, so the emoji follows it.
import type { Ctx, InteractionEvent } from "camel-bots";
import { privately, userMention } from "../core/index.ts";
import { DONE_COOLDOWN_MS, MOJANG, TEXT } from "./config.ts";
import { advance, reachable, resume, show, type Flow, type Plan } from "./check.ts";
import { linkedTo, newAttempt, saveLink } from "./store.ts";
import { buttons, privateCard } from "./views.ts";
import { linkUrl, robloxApi } from "./roblox.ts";
import type { VerificationCore } from "./settings.ts";

/** The Roblox gate: linked and fine is the challenge passed; not linked, the link card; the rest go to staff or are told. */
export async function robloxStep(flow: Flow, plan: Plan, again = false): Promise<void> {
  const result = await robloxApi(flow.core)!.check(flow.guild, flow.person.id);
  if (result.ok) {
    plan.roblox = result.account.name;
    return advance(flow, plan);
  }
  if (result.why === "unlinked" || result.why === "busy") {
    // Busy is never a miss. Not linked yet: they link on camel's page and press Done.
    const id = await newAttempt(flow.ctx, flow.guild, flow.person.id, "roblox", plan);
    const url = await linkUrl(flow.ctx);
    return show(flow, privateCard(TEXT.linkTitle, [TEXT.linkText, result.why === "busy" ? TEXT.robloxBusy : again ? TEXT.notLinkedYet : null], [buttons(
      url ? { type: "button", style: "link", url, label: TEXT.linkRoblox } : null,
      { type: "button", customId: `verification:rbx:done:${id}`, label: TEXT.done, style: "primary" },
    )]));
  }
  if (!reachable(flow.settings)) return show(flow, privateCard(null, [result.text]));
  plan.staff.push(result.staffText);
  await advance(flow, plan);
}

/** Done on the link card: check again (5 seconds apart). */
export async function robloxDone(event: InteractionEvent, ctx: Ctx, core: VerificationCore, id: string): Promise<void> {
  if (await core.cooldown(event.guild!, event.user.id, "done", DONE_COOLDOWN_MS)) {
    await ctx.reply(privately(TEXT.doneCooldown));
    return;
  }
  const step = await resume(event, ctx, core, id);
  if (step) await robloxStep(step.flow, step.plan, true);
}

/** The Minecraft step's card: Enter my Minecraft name opens the form verification-minecraft. */
export async function minecraftCard(flow: Flow, plan: Plan, note: string | null = null): Promise<void> {
  const id = await newAttempt(flow.ctx, flow.guild, flow.person.id, "minecraft", plan);
  await show(flow, privateCard(TEXT.mcTitle, [TEXT.mcText, note], [
    buttons({ type: "button", customId: `verification:mc:name:${id}`, label: TEXT.mcEnter, style: "primary", modal: "verification-minecraft" }),
  ]));
}

/** The Minecraft step's form (`name`) and its Is this you? buttons (`yes`, `no`). */
export async function minecraftStep(event: InteractionEvent, ctx: Ctx, core: VerificationCore, step: string, id: string): Promise<void> {
  const resumed = await resume(event, ctx, core, id);
  if (!resumed) return;
  const { flow, plan } = resumed;
  if (step === "no") return minecraftCard(flow, plan);
  if (step === "yes") return claimed(flow, plan);
  const name = (event.fields?.name ?? "").trim();
  if (event.fields?.edition === "bedrock") {
    // No lookup: the public gamertag lookups only know players who joined certain servers, so they'd turn real ones away.
    plan.minecraft = { id: `bedrock:${name.toLowerCase()}`, name, edition: "Bedrock" };
    return claimed(flow, plan);
  }
  const found = await javaProfile(ctx, name);
  if (typeof found === "string") return minecraftCard(flow, plan, found === "busy" ? TEXT.mcBusy : TEXT.mcNotFound(name));
  plan.minecraft = { id: found.id, name: found.name, edition: "Java" };
  const next = await newAttempt(ctx, flow.guild, flow.person.id, "minecraft", plan);
  await show(flow, privateCard(TEXT.mcTitle, [TEXT.mcIsThisYou(found.name)], [buttons(
    { type: "button", customId: `verification:mc:yes:${next}`, label: TEXT.yes, style: "success" },
    { type: "button", customId: `verification:mc:no:${next}`, label: TEXT.tryAgain, style: "secondary" },
  )]));
}

/** A Java name's account (its id and exact name), "none", or "busy" (Mojang didn't answer). One call, under a second. */
async function javaProfile(ctx: Ctx, name: string): Promise<{ id: string; name: string } | "none" | "busy"> {
  if (!/^\w{3,16}$/.test(name)) return "none";
  try {
    const response = await ctx.fetch(MOJANG + name);
    if (response.status === 204 || response.status === 404) return "none";
    const profile = response.status === 200 ? (JSON.parse(response.body || "{}") as { id?: unknown; name?: unknown }) : null;
    if (!profile) return "busy";
    return typeof profile.id === "string" && typeof profile.name === "string" ? { id: profile.id, name: profile.name } : "none";
  } catch {
    return "busy";
  }
}

/** A name they say is theirs: one account per member, staff confirm (when set), then the rest of the check. */
async function claimed(flow: Flow, plan: Plan): Promise<void> {
  const account = plan.minecraft!;
  const other = flow.settings.minecraftOnePer ? await linkedTo(flow.ctx, flow.guild, account.id, flow.person.id) : null;
  if (other && (plan.relink || !reachable(flow.settings))) return show(flow, privateCard(null, [TEXT.mcShared]));
  if (plan.relink) {
    await saveLink(flow.ctx, flow.guild, flow.person.id, account);
    return show(flow, privateCard(null, [TEXT.mcLinked(account.name)]));
  }
  if (other) plan.staff.push(TEXT.reasons.mcShared(userMention(other)));
  if (flow.settings.minecraftNames === "staff") plan.staff.push(TEXT.reasons.minecraft(account.name));
  await advance(flow, plan);
}
