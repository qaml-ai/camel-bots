import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Tip, TooltipProvider } from "./tooltip";

it("draws its element as it was, with no browser title, inside a provider or not", () => {
  const button = <button type="button" aria-label="Dismiss">x</button>;
  const alone = renderToStaticMarkup(<Tip text="Dismiss">{button}</Tip>);
  expect(alone).toBe('<button type="button" aria-label="Dismiss" data-state="closed" data-slot="tooltip-trigger">x</button>');
  expect(renderToStaticMarkup(<TooltipProvider><Tip text="Dismiss">{button}</Tip></TooltipProvider>)).toBe(alone);
});

it("keeps the same element with no text, so a tip that comes and goes never remounts it", () => {
  const dot = (text: string | null) => renderToStaticMarkup(<Tip text={text}><button type="button" aria-label="Step 1">.</button></Tip>);
  expect(dot(null)).toBe(dot("Back to: What it does"));
});

it("puts the tip of a disabled element on a box around it, which takes the pointer", () => {
  const out = renderToStaticMarkup(<Tip text="mochi has 25 secrets, the most a bot can have"><button type="button" disabled>Add a secret</button></Tip>);
  expect(out).toMatch(/^<span class="inline-flex[^"]*" data-state="closed" data-slot="tooltip-trigger"><button type="button" disabled="">Add a secret<\/button><\/span>$/);
  // With nothing to say, no box: the element stays as it was.
  expect(renderToStaticMarkup(<Tip text={null}><button type="button" disabled>Add a secret</button></Tip>)).toBe('<button type="button" disabled="" data-state="closed" data-slot="tooltip-trigger">Add a secret</button>');
});

it("lazy: no tooltip until the first hover, the element as it is in a box that takes no room", () => {
  const out = renderToStaticMarkup(<Tip lazy text="Sunday, November 22, 2026 at 3:04 PM"><time>Today at 3:04 PM</time></Tip>);
  expect(out).toBe('<span class="contents"><time>Today at 3:04 PM</time></span>');
});

it("aloud: the words are said after an element that never takes the focus, where its tip is never heard", () => {
  const out = renderToStaticMarkup(<Tip lazy aloud text="camel-builder's working draft, not saved yet"><span>DRAFT</span></Tip>);
  expect(out).toBe('<span class="contents"><span>DRAFT</span></span><span class="sr-only">camel-builder&#x27;s working draft, not saved yet</span>');
  expect(renderToStaticMarkup(<Tip aloud text={null}><span>DRAFT</span></Tip>)).not.toContain("sr-only");
});
