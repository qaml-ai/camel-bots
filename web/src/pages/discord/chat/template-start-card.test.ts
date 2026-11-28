import { expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { templateStartCard, TEMPLATE_STARTS } from "@shared/template-starts";
import { templateAnswers } from "@/lib/template-starts";
import { TemplateStartActions } from "./template-start-card";

const mocks = vi.hoisted(() => ({ install: vi.fn(async () => "https://discord.test/install"), open: vi.fn(), navigate: vi.fn() }));
vi.mock("@/api", () => ({ api: { installUrl: mocks.install } }));
vi.mock("react", async original => ({ ...await original<typeof import("react")>(),
  useState: (initial: unknown) => [initial, vi.fn()], useRef: (initial: unknown) => ({ current: initial }),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate }));
vi.mock("@tanstack/react-query", () => ({ useMutation: (options: { mutationFn: () => Promise<string>; onSuccess: (url: string) => void }) => ({
  mutate: () => options.mutationFn().then(options.onSuccess), mutateAsync: () => options.mutationFn().then(options.onSuccess), isPending: false, isError: false,
}) }));
// Its bot, and no test settings to offer: the install link at once, as before.
vi.mock("@/api/queries", () => ({ errorText: String, useBot: () => ({ data: undefined }) }));
vi.mock("@/pages/discord/bot/test-settings", () => ({ useInstallOffer: () => ({ open: ({ go }: { go: (keys: string[]) => Promise<unknown> }) => void go([]), checking: false, dialog: null }) }));
const card = templateStartCard({ id: "s1", bot: "b1", slug: "dnd" }, "clatter");
const buttons = (element: ReactElement) => {
  const rows = (element.props as { children: ReactElement[] }).children;
  const options = (rows[0].props as { children: ReactElement[] }).children;
  const install = (rows[1].props as { children: ReactElement }).children;
  return { options: options.map(button => button.props as { disabled: boolean; onClick: () => void; children: string }), install: install.props as { onClick: () => void } };
};

it("a tap sends @name message once while sending, and busy buttons are disabled", async () => {
  let finish!: () => void;
  const send = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const view = buttons(TemplateStartActions({ card, answers: TEMPLATE_STARTS.dnd.answers, busy: false, send }));
  view.options[0].onClick();
  view.options[1].onClick();
  expect(send).toHaveBeenCalledExactlyOnceWith(`@clatter ${TEMPLATE_STARTS.dnd.answers[0].message}`);
  finish();
  const busy = buttons(TemplateStartActions({ card, answers: TEMPLATE_STARTS.dnd.answers, busy: true, send }));
  expect(busy.options.every(button => button.disabled)).toBe(true);
  busy.options[0].onClick();
  expect(send).toHaveBeenCalledTimes(1);
});

it("picked is the first clickable answer and Add it as it is opens the install URL", async () => {
  vi.stubGlobal("window", { open: mocks.open });
  const send = vi.fn(async () => {});
  const answers = templateAnswers("dnd", ["crits"]);
  const view = buttons(TemplateStartActions({ card, answers, busy: false, send }));
  view.options[0].onClick();
  expect(send).toHaveBeenCalledExactlyOnceWith(`@clatter ${answers[0].message}`);
  view.install.onClick();
  // No test settings to carry: the link as ever.
  expect(mocks.install).toHaveBeenCalledWith("b1", undefined, undefined);
  await vi.waitFor(() => expect(mocks.open).toHaveBeenCalledWith("https://discord.test/install", "_blank", "noopener"));
  vi.unstubAllGlobals();
});
