// One resumable walk per server. It never puts roles in the shared moderation queue.
import type { Ctx } from "camel-bots";
import { MIN_CALLS_LEFT, MIN_TIME_LEFT_MS, RAID_WAIT_MS, RESET_BATCH, RESET_BATCHES_A_RUN, TEXT, WALK_MS, WALK_READS_A_RUN, WALK_ROLES_A_RUN, WALK_START_MS, say } from "./config.ts";
import type { LevelingCore } from "./settings.ts";
import { cleanBatch, countXp, listRewards, setLeft, walkPage, zeroBatch } from "./store.ts";
import { applyRoles, leftGuild, roleRun, ROLE_PROBLEM, saysWait } from "./rewards.ts";

export type Walk = { phase: "zero" | "walk" | "clean"; reset: boolean; from: number; take: string[]; after: string };
const key = (guild: string) => `leveling:walk:${guild}`;
const arm = (core: LevelingCore, guild: string, when: number) => core.timers.set({ guild, kind: "walk", key: guild, when });
const hasRoom = (core: LevelingCore) => core.callsLeft() >= MIN_CALLS_LEFT && core.timeLeft() >= MIN_TIME_LEFT_MS;

export async function startWalk(ctx: Ctx, core: LevelingCore, guild: string, options: { from: number; take: string[]; reset?: boolean }): Promise<void> {
  const before = await ctx.kv.get<Walk>(key(guild));
  const reset = options.reset || before?.reset || false;
  const zero = options.reset ? await countXp(ctx, guild) > 0 : before?.phase === "zero";
  const take = [...new Set([...(before?.take ?? []), ...options.take])];
  await ctx.kv.set(key(guild), {
    phase: zero ? "zero" : options.reset && !take.length ? "clean" : "walk", reset,
    from: Math.min(options.from, before?.from ?? options.from), take, after: "",
  } satisfies Walk);
  await arm(core, guild, WALK_START_MS);
}

/** /settings changed some of leveling's settings (or the page's settings method did): a new reward mode walks. */
export async function settingsChanged(guild: string, changed: readonly string[], ctx: Ctx, core: LevelingCore): Promise<void> {
  if (!changed.includes("rewardMode")) return;
  const rewards = await listRewards(ctx, guild);
  if (rewards.length) await startWalk(ctx, core, guild, { from: rewards[0]!.level, take: [] });
}

/**
 * Recheck on the Reward roles problem (/settings', or the page's Check reward roles): clear the problem, and walk
 * everyone. It clears no refused role's mark (rewards.ts's roleRun), so staff pressing it in a loop never ask Discord
 * for a role it refused more than once in 10 minutes: the walk waits for that role's mark to run out, then asks again.
 * The words say so while a reward role is marked.
 */
export async function recheck(guild: string, purpose: string, ctx: Ctx, core: LevelingCore): Promise<string> {
  if (purpose !== ROLE_PROBLEM && purpose !== "timer:walk") return TEXT.recheckPost;
  const rewards = await listRewards(ctx, guild);
  const stopped = await ctx.kv.get<Walk>(key(guild));
  await ctx.kv.delete(`leveling:role-problem:${guild}`);
  if (!rewards.length && !stopped) return TEXT.recheckPost;
  await startWalk(ctx, core, guild, { from: rewards[0]?.level ?? stopped!.from, take: [] });
  const { marks } = await roleRun(ctx, guild);
  const marked = [...rewards.map(reward => reward.role_id), ...(stopped?.take ?? [])].some(role => marks.has(role));
  return say(TEXT.recheckWalk, { rate: WALK_ROLES_A_RUN }) + (marked ? ` ${TEXT.recheckMarked}` : "");
}

async function save(ctx: Ctx, core: LevelingCore, guild: string, state: Walk, when = WALK_MS): Promise<void> {
  await ctx.kv.set(key(guild), state);
  await arm(core, guild, when);
}

export async function walk(ctx: Ctx, core: LevelingCore, guild: string): Promise<void> {
  const state = await ctx.kv.get<Walk>(key(guild));
  if (!state) return;
  if (state.phase === "zero" || state.phase === "clean") {
    for (let batch = 0; batch < RESET_BATCHES_A_RUN && hasRoom(core); batch++) {
      const count = state.phase === "zero" ? await zeroBatch(ctx, guild) : await cleanBatch(ctx, guild);
      if (count === RESET_BATCH) continue;
      if (state.phase === "clean") {
        await ctx.kv.delete(key(guild));
        return;
      }
      state.phase = (await listRewards(ctx, guild)).length || state.take.length ? "walk" : "clean";
      break;
    }
    // Keep the zero, walk and clean budgets in separate events.
    await save(ctx, core, guild, state, WALK_START_MS);
    return;
  }

  if (await core.raid.get(guild)) {
    await arm(core, guild, RAID_WAIT_MS);
    return;
  }
  const rewards = await listRewards(ctx, guild);
  const settings = await core.settings(guild);
  const verified = await core.module("verification")?.verifiedRole(guild);
  // The roles Discord refused lately, read once for the run: a member who needs one holds the walk without asking
  // again until that role's mark runs out.
  const run = await roleRun(ctx, guild);
  let reads = 0, changes = 0;
  while (reads < WALK_READS_A_RUN && changes < WALK_ROLES_A_RUN && hasRoom(core)) {
    const rows = await walkPage(ctx, guild, state.after, state.from, WALK_READS_A_RUN - reads);
    if (!rows.length) {
      if (state.reset) {
        state.phase = "clean";
        await save(ctx, core, guild, state, WALK_START_MS);
      } else await ctx.kv.delete(key(guild));
      return;
    }
    for (const row of rows) {
      if (reads >= WALK_READS_A_RUN || changes >= WALK_ROLES_A_RUN || !hasRoom(core)) {
        await save(ctx, core, guild, state);
        return;
      }
      try {
        const member = await core.member(guild, row.user_id);
        reads++;
        if (!member) await setLeft(ctx, guild, row.user_id, Date.now());
        else if (verified && !state.reset && !member.roles.includes(verified)) { /* A reward must not get round the gate. */ }
        else {
          const result = await applyRoles(ctx, core, guild, row.user_id, row.level, settings.rewardMode, rewards, member.roles, state.take, WALK_ROLES_A_RUN - changes, run);
          changes += result.changed;
          if (result.status === "refused") {
            // A role marked before this run (no request now): this member is read again once its mark runs out, and
            // the walk asks Discord for it then, once.
            if (result.until) {
              await save(ctx, core, guild, state, Math.max(WALK_START_MS, result.until - Date.now() + WALK_START_MS));
              return;
            }
            // Refused just now: leave the state for Recheck, but no timer that would repeat the refusal.
            await ctx.kv.set(key(guild), state);
            return;
          }
          if (result.status !== "done") {
            // `after` still names the last completed member. The failed member is read again next time.
            await save(ctx, core, guild, state);
            return;
          }
        }
      } catch (error) {
        if (leftGuild(error)) {
          await ctx.kv.delete(key(guild));
          return;
        }
        if (!saysWait(error)) throw error;
        await save(ctx, core, guild, state);
        return;
      }
      state.after = row.user_id;
    }
  }
  await save(ctx, core, guild, state);
}
