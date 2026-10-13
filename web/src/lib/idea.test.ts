import { describe, expect, it, vi } from "vitest";
import type { Bot, IdeaStarted } from "@/api";
import { ApiError } from "@/api/types";
import { ideaBot, startIdea, STARTING_TRIES } from "./idea";
import { KICKOFF_KEY } from "./kickoff";

const bot = (id: string, name: string) => ({ id, name, avatarEmoji: "🎲", app: null }) as unknown as Bot;

function memory() {
  const items = new Map<string, string>();
  return { items, setItem: (key: string, value: string) => void items.set(key, value) };
}

describe("ideaBot", () => {
  it("suggests what the create flow would, beside the person's bots", () => {
    expect(ideaBot("A dice bot that rolls d20s for our game night", [])).toEqual({ name: "mochi", description: "A dice bot that rolls d20s for our game night", avatarEmoji: "🎲", avatarColor: "#5865f2" });
    // Taken names and pictures are skipped.
    const taken = ideaBot("roll dice", [bot("b1", "mochi")]);
    expect(taken.name).toBe("clatter");
    expect(taken.avatarEmoji).not.toBe("🎲");
    // A long idea's description is cut to 100.
    expect(ideaBot("word ".repeat(400), []).description.length).toBeLessThanOrEqual(100);
  });
});

describe("startIdea", () => {
  const prompt = "A trivia bot <b>that</b> asks a question every morning";

  it("makes the bot once and leaves the whole idea, as plain text, for camel-builder", async () => {
    const storage = memory();
    const made: IdeaStarted = { bot: bot("b9", "quizzy"), created: true };
    const api = { idea: vi.fn(async () => ({ prompt, botId: null })), startIdea: vi.fn(async () => made) };
    expect(await startIdea(api, "i1", [], storage)).toBe(made);
    expect(api.startIdea).toHaveBeenCalledWith("i1", { name: "quizzy", description: prompt, avatarEmoji: "🧠", avatarColor: "#e67e22" });
    expect(storage.items.get(KICKOFF_KEY("b9"))).toBe(prompt);
  });

  it("sends nothing again for a bot an earlier visit made", async () => {
    const storage = memory();
    const api = { idea: async () => ({ prompt, botId: "b9" }), startIdea: async () => ({ bot: bot("b9", "quizzy"), created: false }) };
    expect((await startIdea(api, "i1", [], storage)).bot.id).toBe("b9");
    expect(storage.items.size).toBe(0);
  });

  it("waits for a start under way elsewhere, a few times", async () => {
    const wait = vi.fn(async () => {});
    let calls = 0;
    const api = {
      idea: async () => ({ prompt, botId: null }),
      startIdea: async () => {
        if (++calls < 3) throw new ApiError(409, "idea_starting", "still being made");
        return { bot: bot("b9", "quizzy"), created: false };
      },
    };
    expect((await startIdea(api, "i1", [], memory(), wait)).bot.id).toBe("b9");
    expect(wait).toHaveBeenCalledTimes(2);

    const stuck = { idea: api.idea, startIdea: vi.fn(async (): Promise<IdeaStarted> => { throw new ApiError(409, "idea_starting", "still being made"); }) };
    await expect(startIdea(stuck, "i1", [], memory(), async () => {})).rejects.toMatchObject({ code: "idea_starting" });
    expect(stuck.startIdea).toHaveBeenCalledTimes(STARTING_TRIES);
  });

  it("passes other failures on at once", async () => {
    const api = { idea: async () => { throw new ApiError(404, "not_found", "This idea expired. Open its link again."); }, startIdea: vi.fn() };
    await expect(startIdea(api, "i1", [], memory())).rejects.toMatchObject({ status: 404 });
    expect(api.startIdea).not.toHaveBeenCalled();
  });
});
