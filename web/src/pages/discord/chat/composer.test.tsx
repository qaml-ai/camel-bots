import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Composer } from "./composer";

vi.mock("@/api", () => ({ api: { uploadBuilderFile: () => Promise.reject(new Error("unused")) } }));
vi.mock("@/i18n", async original => {
  const actual = await original<typeof import("@/i18n")>();
  return { ...actual, useI18n: () => ({ t: actual.translate, number: (n: number) => String(n), locale: "en" }) };
});

it("renders an always-visible Send button that enables when text is entered", () => {
  const emptyHtml = renderToStaticMarkup(
    <Composer bots={[]} value="" onChange={() => {}} onSend={() => {}} cue={{ tick: 0, caret: null, glow: false }} />,
  );
  const emptyButton = /<button[^>]*aria-label="Send"[^>]*>/.exec(emptyHtml)?.[0] ?? "";
  expect(emptyButton).not.toBe("");
  expect(emptyButton).not.toContain("md:hidden");
  expect(emptyButton).toMatch(/\sdisabled(?:=|>|\s)/);

  const readyHtml = renderToStaticMarkup(
    <Composer bots={[]} value="hello builder" onChange={() => {}} onSend={() => {}} cue={{ tick: 0, caret: null, glow: false }} />,
  );
  const readyButton = /<button[^>]*aria-label="Send"[^>]*>/.exec(readyHtml)?.[0] ?? "";
  expect(readyButton).not.toBe("");
  expect(readyButton).not.toContain("md:hidden");
  expect(readyButton).not.toMatch(/\sdisabled(?:=|>|\s)/);
  expect(readyButton).toContain("bg-brand");
});
