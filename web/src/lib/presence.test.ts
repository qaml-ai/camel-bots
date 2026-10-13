import { describe, expect, it } from "vitest";
import { presenceForm, presenceLine, presencePatch, presenceProblem } from "./presence";

const app = { presenceStatus: "online" as const, activityType: "custom" as const, activity: "Rolling along", activityUrl: null };

describe("presencePatch", () => {
  it("is null while nothing changed (spaces around the text don't count)", () => {
    expect(presencePatch(app, { ...presenceForm(app), text: " Rolling along " })).toBeNull();
  });
  it("sends status, type and text together", () => {
    expect(presencePatch(app, { ...presenceForm(app), status: "dnd", type: "watching", text: "42 members" })).toEqual({
      presenceStatus: "dnd", activityType: "watching", activity: "42 members",
    });
  });
  it("sends the link for streaming only, and an empty text as none", () => {
    const form = { status: "online" as const, type: "streaming" as const, text: "Speedruns", url: " https://twitch.tv/kit " };
    expect(presencePatch(app, form)).toMatchObject({ activityType: "streaming", activityUrl: "https://twitch.tv/kit" });
    expect(presencePatch(app, { ...presenceForm(app), type: "playing", url: "https://twitch.tv/kit", text: "" })).toEqual({
      presenceStatus: "online", activityType: "playing", activity: null,
    });
  });
});

describe("presenceProblem", () => {
  it("asks streaming for an https link", () => {
    const form = { status: "online" as const, type: "streaming" as const, text: "Speedruns", url: "" };
    expect(presenceProblem(form)).toMatch(/needs/);
    expect(presenceProblem({ ...form, url: "http://twitch.tv/kit" })).toMatch(/https/);
    expect(presenceProblem({ ...form, url: "https://youtube.com/@kit" })).toBeNull();
    expect(presenceProblem({ ...form, type: "playing" })).toBeNull();
  });
});

describe("presenceLine", () => {
  it("reads as Discord shows it", () => {
    expect(presenceLine({ status: "online", type: "listening", text: "lofi", url: "" })).toBe("Listening to lofi");
    expect(presenceLine({ status: "online", type: "custom", text: "🎯 trivia", url: "" })).toBe("🎯 trivia");
    expect(presenceLine({ status: "idle", type: "playing", text: " ", url: "" })).toBe("");
  });
});
