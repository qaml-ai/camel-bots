import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import sharp from "sharp";
import {
  IMAGE_RENDER_LIMITS,
  LocalWorkerdExec,
  bundleBot,
  encodeRgbaToPng,
  isSafeSvgRef,
  normalizePngName,
  renderSvgToPng,
  runEvent,
  sanitizeSvg,
  typecheck,
  workerdAvailable,
  type CodeExecutor,
} from "../src/runtime/index.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import type { Guest } from "../src/runtime/codemode.ts";
import { checkRenderOptions } from "../src/runtime/image-render.ts";
import type { WireMessage } from "../src/runtime/rpc.ts";
import { PRELUDE } from "../src/runtime/run.ts";
import type { BotEvent, BotHost, BotVersion, OutgoingFile } from "../src/types.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// A valid 1x1 red PNG as base64 for testing inline data:image/png;base64,... embedding.
const TINY_PNG_B64 = (await sharp({
  create: { width: 2, height: 2, channels: 4, background: { r: 220, g: 40, b: 40, alpha: 1 } },
}).png().toBuffer()).toString("base64");

test("PRELUDE still has no '<' characters (v8-exec TS-stripper invariant)", () => {
  assert.ok(!PRELUDE.includes("<"));
});

test("sanitizeSvg measures its byte limit in UTF-8 and accepts a host allowance", () => {
  const svg = `<svg><text>${"é".repeat(IMAGE_RENDER_LIMITS.svgBytes / 2)}</text></svg>`;
  const bytes = Buffer.byteLength(svg);
  assert.throws(() => sanitizeSvg(svg), /at most 262144 bytes \(256 KiB\)/);
  assert.throws(() => sanitizeSvg(svg, { maxBytes: bytes - 1 }), RangeError);
  assert.equal(sanitizeSvg(svg, { maxBytes: bytes }).toString(), svg);
  assert.throws(() => sanitizeSvg("<svg/>", { maxBytes: 0 }), RangeError);
});

const copiedElementsError = {
  name: "RangeError", message: "svg <use> elements copy more than 10,000 elements in all; copy smaller parts, or fewer.",
};
const copiedImageError = (id: string) => ({
  name: "TypeError", message: `svg <use href="#${id}"> copies an <image>: each copy decodes the picture again. Place an <image> for each spot instead.`,
});

test("sanitizeSvg counts copies through nested <use> targets at four, six and eight levels", () => {
  for (const depth of [4, 6, 8]) {
    let defs = '<rect id="l0"/>';
    const leaves = '<use href="#l0"/>'.repeat(9);
    for (let level = 1; level <= depth; level++) {
      defs += `<g id="l${level}"><use href="#l${level - 1}"/>${leaves}</g>`;
    }
    const svg = `<svg><defs>${defs}</defs><use href="#l${depth}"/></svg>`;
    const start = performance.now();
    assert.doesNotThrow(() => sanitizeSvg(svg));
    const largerLeaf = `<g id="l0">${"<rect/>".repeat(100)}</g>`;
    assert.throws(() => sanitizeSvg(svg.replace('<rect id="l0"/>', largerLeaf)), copiedElementsError);
    assert.ok(performance.now() - start < 100);
  }
  // The security review's input (librsvg's CVE-2019-20446 shape): 1.6 KB, 10^8 draws once expanded, refused at once.
  for (const levels of [4, 6, 8]) {
    let defs = '<image id="l0" href="data:image/png;base64,iVBORw0KGgo=" width="2048" height="2048"/>';
    for (let i = 1; i <= levels; i++) defs += `<g id="l${i}">${`<use href="#l${i - 1}"/>`.repeat(10)}</g>`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><defs>${defs}</defs><use href="#l${levels}"/></svg>`;
    const start = performance.now();
    assert.throws(() => sanitizeSvg(svg), copiedElementsError);
    assert.ok(performance.now() - start < 100, `${Math.round(performance.now() - start)} ms`);
  }
});

test("sanitizeSvg checks self, ancestor and forward references across all matching ids", () => {
  const self = (id: string) => ({ name: "TypeError", message: `svg <use href="#${id}"> copies an element that holds it: a <use> can't copy itself.` });
  assert.throws(() => sanitizeSvg('<svg><use href="#u" id="u"/></svg>'), self("u"));
  assert.throws(() => sanitizeSvg('<svg><rect id="a"/><g id="a"><use href="#a"/></g></svg>'), self("a"));
  assert.doesNotThrow(() => sanitizeSvg('<svg><use href="#u"/><use id="u"/></svg>'));
  assert.throws(() => sanitizeSvg('<svg><use href="#i"/><image id="i"/></svg>'), copiedImageError("i"));
  const forward = '<svg xmlns:s="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">'
    + '<s:USE href="#r" xlink:href=" &#35;a "/><rect id="r"/><rect id="a"/><g xml:ID=" &#97; ">';
  assert.doesNotThrow(() => sanitizeSvg(forward + '<s:use/></g></svg>'));
  assert.throws(() => sanitizeSvg(forward + '<s:image/></g></svg>'), copiedImageError("a"));
  assert.doesNotThrow(() => sanitizeSvg(forward + '<path/></g></svg>'));
});

test("sanitizeSvg allows a ten by ten star grid and counts every level of nested copies", () => {
  const row = Array.from({ length: 10 }, (_, i) => `<use href="#star" x="${10 * i}"/>`).join("");
  const grid = Array.from({ length: 10 }, (_, i) => `<use href="#row" y="${10 * i}"/>`).join("");
  assert.doesNotThrow(() => sanitizeSvg(`<svg><defs><polygon id="star" points="0,0 2,5 4,0"/><g id="row">${row}</g></defs>${grid}</svg>`));

  let groups = '<rect id="l0"/>';
  for (let n = 1; n <= 4; n++) {
    groups += `<g id="l${n}">${`<use href="#l${n - 1}"/>`.repeat(10)}</g>`;
    const svg = `<svg><defs>${groups}</defs><use href="#l${n}"/></svg>`;
    if (n < 4) assert.doesNotThrow(() => sanitizeSvg(svg));
    else assert.throws(() => sanitizeSvg(svg), copiedElementsError);
  }
});

test("sanitizeSvg allows exactly 10,000 copied elements and counts the largest matching id once per use", () => {
  const group = '<g id="g"><g id="g">' + "<rect/>".repeat(98) + "</g></g>";
  const uses = '<use href="#g" xlink:href="#r"/>'.repeat(100);
  for (const targets of [group + '<g id="g"/>', '<g id="g"/>' + group]) {
    const head = `<svg><rect id="r"/>${targets}${uses}`;
    takeLimitHits();
    assert.doesNotThrow(() => sanitizeSvg(head + '</svg>'));
    assert.deepEqual(takeLimitHits(), []);
    assert.throws(() => sanitizeSvg(head + '<use href="#r"/></svg>'), copiedElementsError);
    assert.deepEqual(takeLimitHits(), [{ limit: "svg_use_copied_elements", bot: null, owner: null, value: 10_000, n: 1 }]);
  }
});

test("sanitizeSvg refuses an indirect <use> cycle and counts nested source bytes", () => {
  const cycle = '<svg><use href="#a"/><g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g></svg>';
  assert.throws(() => sanitizeSvg(cycle), {
    name: "TypeError", message: `svg <use href="#a"> copies itself through other <use> elements: a <use> can't copy itself.`,
  });
  const text = `<g id="text"><text>${"x".repeat(30_000)}</text></g>`;
  const trio = `<g id="trio">${'<use href="#text"/>'.repeat(3)}</g>`;
  assert.throws(() => sanitizeSvg(`<svg>${text}${trio}${'<use href="#trio"/>'.repeat(3)}</svg>`), {
    name: "RangeError", message: "svg <use> elements copy more than 256 KiB of SVG in all; copy smaller parts, or fewer.",
  });
});

test("sanitizeSvg caps flat <use> elements and their copied source length", () => {
  const use = '<use href="#r"/>';
  const flat = `<svg><rect id="r"/>${use.repeat(256)}`;
  assert.doesNotThrow(() => sanitizeSvg(flat + "</svg>"));
  assert.throws(() => sanitizeSvg(flat + use + "</svg>"), {
    name: "RangeError", message: "svg has more than 256 <use> elements; draw repeated parts directly, or fewer of them.",
  });

  // Each copy is exactly 1,024 UTF-16 code units, including the closing tag.
  const group = '<g id="r"><text>雪😀</text>'.padEnd(1024 - "</g>".length) + "</g>";
  const svg = flat + group + "</svg>";
  assert.doesNotThrow(() => sanitizeSvg(svg));
  assert.throws(() => sanitizeSvg(svg.replace("</g>", " </g>")), {
    name: "RangeError", message: "svg <use> elements copy more than 256 KiB of SVG in all; copy smaller parts, or fewer.",
  });
  const hits = takeLimitHits();
  for (const [limit, value] of [["svg_use_elements", 256], ["svg_use_copies", IMAGE_RENDER_LIMITS.svgBytes]] as const) {
    assert.ok(hits.some(hit => hit.limit === limit && hit.bot === null && hit.owner === null && hit.value === value));
  }
});

test("sanitizeSvg refuses marker and tref elements and marker properties while allowing marker selectors", () => {
  for (const name of ["marker", "svg:marker", "tref"]) {
    const hint = name === "tref" ? "write the text itself." : "draw dots and arrowheads as shapes.";
    assert.throws(() => sanitizeSvg(`<svg><${name}/></svg>`), {
      name: "TypeError", message: `svg element <${name}> is not allowed: ${hint}`,
    });
  }
  for (const name of ["marker", "marker-start", "marker-mid", "marker-end"]) {
    for (const raw of [name, "s:" + name.toUpperCase()]) {
      assert.throws(() => sanitizeSvg(`<svg><path ${raw}="none"/></svg>`), {
        name: "TypeError", message: `svg ${raw} is not allowed: draw dots and arrowheads as shapes.`,
      });
    }
    const declaration = name + " :none";
    for (const [where, svg] of [
      ["svg style attribute", `<svg style="${declaration}"/>`],
      ["svg <style>", `<svg><style>.line{fill:red; ${declaration}}</style></svg>`],
    ]) {
      assert.throws(() => sanitizeSvg(svg), {
        name: "TypeError", message: `${where} must not set marker properties: draw dots and arrowheads as shapes.`,
      });
    }
  }
  assert.throws(() => sanitizeSvg('<svg style="fill:red;MAR/**/K\\45 R-MID:none"/>'), /must not set marker properties/);
  assert.doesNotThrow(() => sanitizeSvg("<svg><style>.marker{fill:red} #marker:hover, ::marker{color:red}</style></svg>"));
});

test("sanitizeSvg checks where pictures are drawn and reports the nearest repeated container", () => {
  const image = `<image href="data:image/png;base64,${TINY_PNG_B64}" width="64" height="64"/>`;
  const pattern = `<pattern id="p" width="64" height="64" patternUnits="userSpaceOnUse">${image}</pattern>`;
  const fill = '<rect width="64" height="64" fill="url(#p)"/>';
  for (const [container, contents] of [
    ["pattern", `<defs>${pattern}</defs>${fill.repeat(32)}`],
    ["mask", `<mask id="m">${image}</mask><rect width="64" height="64" mask="url(#m)"/>`],
    ["symbol", `<pattern><svg:symbol><g>${image}</g></svg:symbol></pattern>`],
    ["mask", `<mask><symbol/><g>${image}</g></mask>`],
  ]) {
    assert.throws(() => sanitizeSvg(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">${contents}</svg>`), {
      name: "TypeError", message: `svg <image> can't be inside a <${container}>: each time it is drawn, the picture is decoded again. Place the <image> directly (clip-path="url(#…)" gives it a shape).`,
    });
  }
  const group = '<g id="g"><image href="data:image/png;base64,iVBORw0KGgo=" width="8" height="8"/></g>';
  assert.throws(() => sanitizeSvg(`<svg>${group}${'<use href="#g"/>'.repeat(256)}</svg>`), copiedImageError("g"));
  assert.doesNotThrow(() => sanitizeSvg(`<svg><symbol/><defs>${group}</defs>${image}</svg>`));
});

test("sanitizeSvg refuses the security review's marker and tref inputs", () => {
  // 42 KB: resvg cloned the marker's 50 rects at each of 8,000 vertices and grew by 152 MB.
  const points = Array.from({ length: 8000 }, (_, i) => ` L${1 + i % 6} ${1 + i % 5}`).join("");
  const shapes = '<rect x="-0.5" y="-0.5" width="1" height="1"/>'.repeat(50);
  const marker = `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><defs><marker id="m" markerUnits="userSpaceOnUse" markerWidth="2" markerHeight="2" overflow="visible">${shapes}</marker></defs>`
    + `<path d="M1 1${points}" fill="none" stroke="black" stroke-width="0.01" marker-mid="url(#m)"/></svg>`;
  assert.throws(() => sanitizeSvg(marker), { name: "TypeError", message: "svg element <marker> is not allowed: draw dots and arrowheads as shapes." });
  const text = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="8" height="8">`
    + `<text id="t">${"W".repeat(100_000)}</text><text>${'<tref href="#t"/>'.repeat(2000)}</text></svg>`;
  assert.throws(() => sanitizeSvg(text), { name: "TypeError", message: "svg element <tref> is not allowed: write the text itself." });
});

test("sanitizeSvg follows paint, href and copied groups inside patterns, masks and clip paths", () => {
  const pattern = '<pattern id="p"><rect/></pattern>';
  const mask = '<mask id="m"><rect/></mask>';
  const clip = '<clipPath id="c"><circle/></clipPath>';
  const cases = [
    ...['fill="url(#p)"', 'stroke="url(#p)"', 'style="fill:url(#p)"', 'style="stroke:url(#p)"'].map(attr =>
      ['pattern id="q"', `${pattern}<pattern id="q"><rect ${attr}/></pattern>`]),
    ...["href", "xlink:href"].map(attr => ['pattern id="q"', `<pattern id="q" ${attr}=" &#35;p "/>${pattern}`]),
    ['pattern id="q"', `${pattern}<pattern id="q" fill="url(#p)"><rect/></pattern>`],
    ["mask", `${pattern}<g fill="url(#p)"><g><mask><rect/></mask></g></g>`],
    ['pattern id="q"', `<pattern id="q"><use href="#painted"/></pattern><g id="painted"><rect fill="url(#p)"/></g>${pattern}`],
    ['pattern id="q"', `<pattern id="q"><rect mask="url(#m)"/></pattern>${mask}`],
    ['mask id="k1"', '<mask id="k0"><rect width="64" height="64" fill="white"/></mask>'
      + `<mask id="k1">${'<rect width="64" height="64" fill="white" mask="url(#k0)"/>'.repeat(10)}</mask>`],
    ['clipPath id="c1"', '<clipPath id="c0"><rect width="64" height="64"/></clipPath>'
      + `<clipPath id="c1">${'<rect width="64" height="64" clip-path="url(#c0)"/>'.repeat(10)}</clipPath>`],
    ['clipPath id="d"', `${clip}<clipPath id="d" clip-path="url(#c)"/>`],
    ['mask id="first"', `<mask id="first"><use href="#a"/></mask><g id="a"><use href="#b"/></g>
      <g id="b"><rect data-paint="url( '#p' )"/></g><pattern id="p"/><mask id="last" href="#p"/>`],
  ];
  for (const [resource, content] of cases) {
    assert.throws(() => sanitizeSvg(`<svg>${content}</svg>`), {
      name: "TypeError", message: `svg <${resource}> draws with a pattern, mask or clip path: they can't nest. Use plain shapes, colors and gradients inside it.`,
    });
  }
});

test("sanitizeSvg reports the first resource that draws another across six levels", () => {
  for (const [tag, property] of [["pattern", "fill"], ["mask", "mask"], ["clipPath", "clip-path"]]) {
    let defs = `<${tag} id="r0"><rect/></${tag}>`;
    for (let i = 1; i <= 6; i++) {
      defs += `<${tag} id="r${i}"><rect ${property}="url(#r${i - 1})"/></${tag}>`;
    }
    assert.throws(() => sanitizeSvg(`<svg><defs>${defs}</defs><rect ${property}="url(#r6)"/></svg>`), {
      name: "TypeError", message: `svg <${tag} id="r1"> draws with a pattern, mask or clip path: they can't nest. Use plain shapes, colors and gradients inside it.`,
    });
  }
});

test("sanitizeSvg allows plain pattern fills, gradients and clipped pictures together", () => {
  const clip = '<clipPath id="avatar"><circle r="4"/></clipPath>';
  const gradient = '<linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient>';
  const pattern = '<pattern id="p"><rect width="1" height="1" fill="url(#g)"/></pattern>';
  const background = '<rect width="8" height="8" fill="url(#p)"/>'.repeat(1000);
  const image = `<image href="data:image/png;base64,${TINY_PNG_B64}" clip-path="url(#avatar)"/>`;
  assert.doesNotThrow(() => sanitizeSvg(`<svg><defs>${clip}${gradient}${pattern}</defs>${background}${image}</svg>`));
});

test("sanitizeSvg checks stylesheet fragments against the number of resource elements", () => {
  const css = '<style>rect{fill:url( &quot;&#35;p&quot; )}</style>';
  const pattern = '<pattern id="p"><rect/></pattern>';
  assert.doesNotThrow(() => sanitizeSvg(`<svg>${css}${pattern}<rect/></svg>`));
  const error = { name: "TypeError", message: "svg <style> can point at a pattern, mask or clip path only when the SVG has just one; with more, set fill, mask or clip-path on the elements." };
  for (const resource of ['<mask id="p"/>', '<clipPath id="p"/>', pattern]) {
    assert.throws(() => sanitizeSvg(`<svg>${css}${resource}<mask/></svg>`), error);
    assert.doesNotThrow(() => sanitizeSvg(`<svg>${css.replace("#35;p", "#35;gradient")}${resource}<mask/><linearGradient id="gradient"/></svg>`));
  }
});

test("sanitizeSvg checks a 256 KiB document with deep groups and overlapping paint references within one second", () => {
  const groups = Array.from({ length: 8000 }, (_, i) => `<g id="${i}" href="#${i + 1}"${i % 20 === 0 ? ' fill="url(#p)"' : ""}>`).join("");
  const svg = (`<svg><pattern id="p"/><pattern id="q"/>${groups}<mask/>${"</g>".repeat(8000)}</svg>`).padEnd(256 * 1024);
  assert.equal(svg.length, IMAGE_RENDER_LIMITS.svgBytes);
  const start = performance.now();
  assert.throws(() => sanitizeSvg(svg), { name: "TypeError", message: /svg <mask> draws with a pattern, mask or clip path/ });
  assert.ok(performance.now() - start < 1000, `${Math.round(performance.now() - start)} ms`);
});

test("sanitizeSvg checks closing tags and measures unfinished elements to the end", () => {
  assert.throws(() => sanitizeSvg("<svg><g></svg>"), { name: "TypeError", message: "svg closes <svg> while <g> is open" });
  assert.throws(() => sanitizeSvg("<svg><style></g></svg>"), { name: "TypeError", message: "svg closes <g> while <style> is open" });
  const group = '<g id="a">'.padEnd(IMAGE_RENDER_LIMITS.svgBytes / 2);
  const svg = '<svg><use href="#a"/><use href="#a"/>' + group;
  assert.doesNotThrow(() => sanitizeSvg(svg));
  assert.throws(() => sanitizeSvg(svg + " "), /copy more than 256 KiB/);
});

test("sanitizeSvg answers the security review's quadratic <style> inputs at once", () => {
  // Each tag nested in a <style> used to re-check all the style text before it: the first input took 110 s, the
  // second 53 s and the third 3 s of the control plane's CPU. Now the first nested tag is refused.
  const head = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><style>`, tail = "</style></svg>";
  for (const unit of ["<a>\\\\\\", "<a>&#1;", "<a>xxx", "<a/>x"]) {
    const svg = head + unit.repeat(Math.floor((IMAGE_RENDER_LIMITS.svgBytes - head.length - tail.length) / unit.length)) + tail;
    assert.ok(Buffer.byteLength(svg) > IMAGE_RENDER_LIMITS.svgBytes - unit.length);
    const start = performance.now();
    assert.throws(() => sanitizeSvg(svg), { name: "TypeError", message: "svg <style> must hold only CSS text: no elements inside it" });
    assert.ok(performance.now() - start < 1_000, `${unit}: ${Math.round(performance.now() - start)} ms`);
  }
});

test("sanitizeSvg refuses elements inside style and checks the CSS across comments and CDATA", () => {
  const error = { name: "TypeError", message: "svg <style> must hold only CSS text: no elements inside it" };
  for (const markup of ["<a>\\\\\\", "<a>&#1;", "<a>xxx", "<a/>x", "<script/>", "<svg:style/>"]) {
    const end = "</style></svg>";
    const svg = `<svg><style>${markup}`.padEnd(IMAGE_RENDER_LIMITS.svgBytes - end.length) + end;
    const start = performance.now();
    assert.throws(() => sanitizeSvg(svg), error);
    assert.ok(performance.now() - start < 2_000);
  }
  const css = "<svg><style>p{fill:u<!-- removed --><![CDATA[rl(#a)]]>}</style></svg>";
  assert.equal(sanitizeSvg(css).toString(), css.replace("<!-- removed -->", ""));
  assert.throws(() => sanitizeSvg("<svg><style>@im<!-- removed --><![CDATA[port 'x']]></style></svg>"), /@import/);
  assert.throws(() => sanitizeSvg("<svg><style>@import 'x'"), /@import/);
});

test("sanitizeSvg decodes style text once and keeps CDATA literal", () => {
  for (const css of [
    "<![CDATA[rect{fill:x(&#x61;url(http://evil.test/x.png))}]]>",
    "rect{fill:&#117;rl(http://evil.test/x.png)}",
    "<![CDATA[rect{fill:url(&#35;a)}]]>",
    "rect{fill:url(&amp;#35;a)}",
    "rect{fill:url(&#3<!-- split -->5;a)}",
  ]) {
    assert.throws(() => sanitizeSvg(`<svg><style>${css}</style></svg>`), /must not reference external resources/);
  }
  for (const css of ["<![CDATA[rect{fill:url(#a)}]]>", "rect{fill:url(&#35;a)}"]) {
    const svg = `<svg><style>${css}</style></svg>`;
    assert.equal(sanitizeSvg(svg).toString(), svg);
  }
  const split = '<svg><style>text{font-family:"a&am<!-- split -->p;b"}</style></svg>';
  assert.equal(sanitizeSvg(split).toString(), split.replace("&am<!-- split -->", "&amp;am"));
});

test("sanitizeSvg counts style text across elements and CDATA", () => {
  const half = "é".repeat(32_768);
  const over = { name: "RangeError", message: "svg <style> text is 65537 characters; at most 65536 (64 KiB) in one SVG" };
  const one = `<svg><style>${half}${half}</style></svg>`;
  assert.equal(sanitizeSvg(one).toString(), one);
  assert.throws(() => sanitizeSvg(one.replace("</style>", "x</style>")), over);

  const two = `<svg><style>${half}</style><style><!--skip--><![CDATA[${half}]]></style></svg>`;
  assert.equal(sanitizeSvg(two).toString(), two.replace("<!--skip-->", ""));
  assert.throws(() => sanitizeSvg(two.replace("]]>", "x]]>")), over);
});

test("style text, style attributes and presentation attributes use the same CSS URL rules", () => {
  const contexts = [
    (css: string) => `<svg><style>${css}</style></svg>`,
    (css: string) => `<svg style="${css.replaceAll('"', "&quot;")}"/>`,
    (css: string) => `<svg fill="${css.replaceAll('"', "&quot;")}"/>`,
  ];
  for (const context of contexts) {
    for (const css of ["url(#a)", 'url("#a")', "URL ( '#a' )", "url(#a", "curl(x) _url(x)", "/* url(x) */ url(#a)"]) {
      const svg = context(css);
      assert.equal(sanitizeSvg(svg).toString(), svg);
    }
    for (const css of ['url("#a" x)', 'url("#a)', "url(", "url(https://evil.example/x", "/* unclosed url(x)", "url(#a) url(x)"]) {
      assert.throws(() => sanitizeSvg(context(css)), /must not reference external resources/);
    }
  }
});

test("sanitizeSvg checks long CSS text and attributes within two seconds", () => {
  const limit = IMAGE_RENDER_LIMITS.styleCharacters;
  const urls = "url(#a) ";
  const longUrls = urls.repeat(200_000 / urls.length);
  const inputs = [
    `<svg><style>${"/*x*/".repeat(Math.floor(limit / 5))}</style></svg>`,
    `<svg><style>${"\\".repeat(limit)}</style></svg>`,
    `<svg><style>${urls.repeat(limit / urls.length)}</style></svg>`,
    `<svg style="${longUrls}"/>`,
    `<svg fill="${longUrls}"/>`,
  ];
  for (const svg of inputs) {
    const start = performance.now();
    assert.equal(sanitizeSvg(svg).toString(), svg);
    assert.ok(performance.now() - start < 2_000);
  }
  for (const open of ["url(", 'url("']) {
    const svg = `<svg><style>${open.padEnd(limit, "x")}</style></svg>`;
    const start = performance.now();
    assert.throws(() => sanitizeSvg(svg), /must not reference external resources/);
    assert.ok(performance.now() - start < 2_000);
  }
});

test("sanitizeSvg accepts listed picture keys only as image hrefs", () => {
  const imageKeys = new Set(["img_0"]);
  for (const image of ['<image href="img_0"/>', '<image xlink:href="img_0"/>', '<svg:image href="img_0"/>', '<IMAGE X:HREF=" img&#95;0 "/>']) {
    const svg = `<svg>${image}</svg>`;
    assert.throws(() => sanitizeSvg(svg), /must only reference/);
    assert.equal(sanitizeSvg(svg, { imageKeys }).toString(), svg);
  }
  for (const element of ['<image href="img_1"/>', '<use href="img_0"/>', '<a href="img_0"/>', '<image src="img_0"/>']) {
    assert.throws(() => sanitizeSvg(`<svg>${element}</svg>`, { imageKeys }), /must only reference/);
  }
  for (const element of ['<feImage href="img_0"/>', '<filter><feImage href="#x"/></filter>', '<svg:FEIMAGE/>']) {
    assert.throws(() => sanitizeSvg(`<svg>${element}</svg>`, { imageKeys }), /<[^>]*feimage> is not allowed: place pictures with <image>/i);
  }
  for (const element of ['<image style="fill:url(img_0)"/>', '<image fill="url(img_0)"/>', '<style>p{fill:url(img_0)}</style>']) {
    assert.throws(() => sanitizeSvg(`<svg>${element}</svg>`, { imageKeys }), /must not reference external resources/);
  }
});

test("checkRenderOptions validates dimensions and trims background", () => {
  assert.deepEqual(checkRenderOptions({}), {});
  assert.deepEqual(checkRenderOptions({ width: 1, background: " red " }), { width: 1, background: "red" });
  assert.deepEqual(checkRenderOptions({ width: 2048, height: 2048 }), { width: 2048, height: 2048 });
  assert.deepEqual(checkRenderOptions({ height: 1, background: "a".repeat(64) }), { height: 1, background: "a".repeat(64) });
  for (const field of ["width", "height"]) {
    for (const value of [0, -1, 2049, 1.5, NaN, Infinity, null, "1"]) {
      assert.throws(() => checkRenderOptions({ [field]: value }), { name: "RangeError", message: `${field} must be an integer from 1 to 2048` });
    }
  }
  for (const background of ["", "   ", " ".repeat(64) + "x", 0, null]) {
    assert.throws(() => checkRenderOptions({ background }), { name: "TypeError", message: "background must be a CSS color string (up to 64 characters)" });
  }
});

test("renderSvgToPng renders crisp PNGs with text, gradients, clipPaths, inline data URIs, resizing, and background flattening", async () => {
  const svg = `<?xml version="1.0" encoding="UTF-8"?>
    <!-- rank card -->
    <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="480" height="160" viewBox="0 0 480 160">
      <defs>
        <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#1e1f22"/>
          <stop offset="100%" stop-color="#2b2d31"/>
        </linearGradient>
        <clipPath id="av"><circle cx="80" cy="80" r="44"/></clipPath>
        <polygon id="star" points="0,-10 3,-3 10,-3 4,2 6,10 0,5 -6,10 -4,2 -10,-3 -3,-3" fill="#fee75c"/>
      </defs>
      <style><![CDATA[
        .title { font-family: sans-serif; font-weight: bold; font-size: 32px; fill: #ffffff; }
        .sub { font-family: monospace; font-size: 16px; fill: #b5bac1; }
      ]]></style>
      <rect width="480" height="160" rx="16" fill="url(#bg)"/>
      <image xlink:href="data:image/png;base64,${TINY_PNG_B64}" x="36" y="36" width="88" height="88" clip-path="url(#av)"/>
      <text x="150" y="72" class="title">Ana &amp; Friends</text>
      <text x="150" y="106" class="sub">Level 42 - 9,850 XP</text>
      <use href="#star" x="430" y="42"/>
    </svg>`;

  const png = await renderSvgToPng(svg);
  assert.equal(png.width, 480);
  assert.equal(png.height, 160);
  assert.ok(Buffer.from(png.data.subarray(0, 8)).equals(PNG_MAGIC), "valid PNG header");
  const meta = await sharp(png.data).metadata();
  assert.equal(meta.format, "png");
  assert.equal(meta.width, 480);
  assert.equal(meta.height, 160);

  // Confirm text & star actually drew bright pixels on top of the dark background.
  const raw = await sharp(png.data).ensureAlpha().raw().toBuffer();
  let bright = 0;
  for (let i = 0; i < raw.length; i += 4) if (raw[i]! > 200 && raw[i + 1]! > 200) bright++;
  assert.ok(bright > 500, `expected rendered text pixels, saw ${bright}`);

  // Explicit width + height resize.
  const resized = await renderSvgToPng(
    `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"><rect width="100" height="50" fill="#5865f2"/></svg>`,
    { width: 400, height: 200 },
  );
  assert.deepEqual([resized.width, resized.height], [400, 200]);

  // Width-only preserves aspect ratio.
  const aspect = await renderSvgToPng(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect width="200" height="100" fill="#57f287"/></svg>`,
    { width: 300 },
  );
  assert.deepEqual([aspect.width, aspect.height], [300, 150]);

  // Background option flattens alpha with the requested CSS color.
  const flattened = await renderSvgToPng(
    `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="8" fill="#ffffff"/></svg>`,
    { background: "#112233" },
  );
  const flatMeta = await sharp(flattened.data).metadata();
  assert.equal(flatMeta.channels, 3);
  const corner = await sharp(flattened.data).raw().toBuffer();
  assert.deepEqual([corner[0], corner[1], corner[2]], [0x11, 0x22, 0x33]);
});

test("encodeRgbaToPng encodes exact RGBA8 pixels to valid PNG and rejects invalid sizes or byte lengths", async () => {
  const width = 4, height = 3;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = (i * 19) & 255;
    rgba[i * 4 + 1] = (i * 37) & 255;
    rgba[i * 4 + 2] = (i * 73) & 255;
    rgba[i * 4 + 3] = i === 0 ? 128 : 255;
  }
  const png = await encodeRgbaToPng(rgba, width, height);
  assert.equal(png.width, width);
  assert.equal(png.height, height);
  assert.ok(Buffer.from(png.data.subarray(0, 8)).equals(PNG_MAGIC));
  const meta = await sharp(png.data).metadata();
  assert.equal(meta.format, "png");
  assert.equal(meta.width, width);
  assert.equal(meta.height, height);
  const decoded = await sharp(png.data).ensureAlpha().raw().toBuffer();
  assert.deepEqual(Buffer.from(decoded), Buffer.from(rgba));

  // Rejections
  await assert.rejects(() => encodeRgbaToPng(new Uint8Array(10), 2, 2), /expected 16/);
  await assert.rejects(() => encodeRgbaToPng(new Uint8Array(0), 0, 10), /1 to 2048/);
  await assert.rejects(() => encodeRgbaToPng(new Uint8Array(4), 1.5, 1), /1 to 2048/);
  await assert.rejects(() => encodeRgbaToPng(new Uint8Array(2049 * 4), 2049, 1), /1 to 2048/);
  await assert.rejects(() => encodeRgbaToPng(new Uint8Array(2049 * 4), 1, 2049), /1 to 2048/);
});

test("SVG security: rejects SSRF, LFI, XXE, CSS @import/url(), entity/escape obfuscation, forbidden elements, and oversized inputs", async () => {
  assert.equal(isSafeSvgRef("#grad-1"), true);
  assert.equal(isSafeSvgRef(`data:image/png;base64,${TINY_PNG_B64}`), true);
  assert.equal(isSafeSvgRef("http://169.254.169.254/latest/meta-data/"), false);
  assert.equal(isSafeSvgRef("file:///etc/passwd"), false);
  assert.equal(isSafeSvgRef("data:image/svg+xml;base64,PHN2Zy8+"), false);
  assert.equal(isSafeSvgRef("//169.254.169.254/a.png"), false);
  assert.equal(isSafeSvgRef("/etc/passwd"), false);

  const malicious: Array<[string, string, RegExp]> = [
    ["SSRF http href", `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="http://169.254.169.254/latest/meta-data/"/></svg>`, /href must only reference/],
    ["SSRF https xlink:href", `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="10" height="10"><image xlink:href="https://evil.example/x.png"/></svg>`, /href must only reference/],
    ["LFI file:// href", `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="file:///etc/passwd"/></svg>`, /href must only reference/],
    ["LFI custom namespace prefix", `<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink" width="10" height="10"><image x:href="file:///etc/passwd"/></svg>`, /href must only reference/],
    ["LFI relative path", `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="../package.json"/></svg>`, /href must only reference/],
    ["SSRF protocol-relative", `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="//169.254.169.254/a"/></svg>`, /href must only reference/],
    ["Entity-obfuscated file://", `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="&#x66;ile:///etc/passwd"/></svg>`, /href must only reference/],
    ["Entity-obfuscated http://", `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="&#104;ttp://169.254.169.254/"/></svg>`, /href must only reference/],
    ["Quote-sneak '>' inside attr", `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image data-x=">" href="file:///etc/passwd"/></svg>`, /href must only reference/],
    ["Nested SVG data URI", `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="data:image/svg+xml;base64,PHN2Zy8+"/></svg>`, /href must only reference/],
    ["CSS style url(https://)", `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><style>rect { fill: url(https://evil.example/a.svg#x); }</style><rect width="10" height="10"/></svg>`, /external resources/],
    ["CSS style CDATA @import", `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><style><![CDATA[@import "https://evil.example/x.css";]]></style><rect width="10" height="10"/></svg>`, /@import/],
    ["CSS escape obfuscated url()", `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect style="fill: u\\72l(https://evil.example/a)" width="10" height="10"/></svg>`, /external resources/],
    ["CSS escape obfuscated @import", `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><style>@\\69mport url(http://evil.example/a.css);</style><rect width="10" height="10"/></svg>`, /@import/],
    ["Presentation attr external url()", `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect fill="url(https://evil.example/g.svg#a)" width="10" height="10"/></svg>`, /external resources/],
    ["XXE DOCTYPE + ENTITY", `<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text>&xxe;</text></svg>`, /DOCTYPE, ENTITY/],
    ["Billion laughs ENTITY", `<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;">]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text>&lol2;</text></svg>`, /DOCTYPE, ENTITY/],
    ["xml-stylesheet PI", `<?xml-stylesheet type="text/css" href="https://evil.example/a.css"?><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>`, /processing instructions/],
    ["xml:base", `<svg xmlns="http://www.w3.org/2000/svg" xml:base="file:///etc/" width="10" height="10"/>`, /xml:base/],
    ["<script> element", `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>`, /not allowed/],
    ["<foreignObject> element", `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><foreignObject><img src="http://evil.example/a"/></foreignObject></svg>`, /not allowed/],
    ["XInclude element", `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xi="http://www.w3.org/2001/XInclude" width="10" height="10"><xi:include href="file:///etc/passwd"/></svg>`, /not allowed/],
    ["Null byte", `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">\0</svg>`, /null bytes/],
    ["Non-SVG markup", `<html><body>hi</body></html>`, /<svg> root/],
  ];

  for (const [label, payload, pattern] of malicious) {
    assert.throws(() => sanitizeSvg(payload), pattern, label);
    await assert.rejects(() => renderSvgToPng(payload), pattern, label);
  }

  // Oversized SVG (> 256 KiB)
  const oversizedSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text>${"a".repeat(IMAGE_RENDER_LIMITS.svgBytes)}</text></svg>`;
  await assert.rejects(() => renderSvgToPng(oversizedSvg), /256 KiB/);

  // Oversized dimensions (intrinsic and explicit)
  await assert.rejects(
    () => renderSvgToPng(`<svg xmlns="http://www.w3.org/2000/svg" width="10000" height="10000"><rect width="10000" height="10000" fill="red"/></svg>`),
    /pixel limit|2048x2048/,
  );
  await assert.rejects(
    () => renderSvgToPng(`<svg xmlns="http://www.w3.org/2000/svg" width="3000" height="100"><rect width="3000" height="100" fill="red"/></svg>`),
    /2048x2048/,
  );
  await assert.rejects(
    () => renderSvgToPng(`<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>`, { width: 2049 }),
    /1 to 2048/,
  );
  await assert.rejects(
    () => renderSvgToPng(`<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>`, { height: 0 }),
    /1 to 2048/,
  );
  await assert.rejects(
    () => renderSvgToPng(`<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>`, { background: "definitely-not-a-color" }),
    /Invalid background color/,
  );

  // Filename normalization & safety
  assert.equal(normalizePngName(undefined, "image-1.png"), "image-1.png");
  assert.equal(normalizePngName("rank-card.png", "image-1.png"), "rank-card.png");
  assert.equal(normalizePngName("rank-card", "image-1.png"), "rank-card.png");
  assert.throws(() => normalizePngName("../evil.png", "image-1.png"), /letters, digits/);
  assert.throws(() => normalizePngName("card.jpg", "image-1.png"), /\.png/);
});

test("SDK types for ctx.images.renderSvg and ctx.images.encodePng typecheck cleanly", async () => {
  const source = `
    import type { Bot, BotFile, EncodePngInput, Image, RenderSvgOptions } from "camel-bots";
    export default {
      async command(event, ctx) {
        const opts: RenderSvgOptions = { width: 600, height: 200, background: "#1e1f22", name: "card.png" };
        const card: Image = await ctx.images.renderSvg('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="200"/>', opts);
        const input: EncodePngInput = { width: 2, height: 2, rgba: new Uint8Array(16), name: "px.png" };
        const px: BotFile = await ctx.images.encodePng(input);
        const px2: Image = await ctx.images.encodePng({ width: 2, height: 2, rgba: new ArrayBuffer(16) });
        const bytes: Uint8Array = await ctx.files.read(card);
        const info = await ctx.files.info(card);
        await ctx.reply({ content: \`\${card.width}x\${card.height} (\${bytes.byteLength}B, \${info.image?.format})\`, files: [card, px, px2] });
      },
    } satisfies Bot;`;
  assert.deepEqual(await typecheck({ "bot.ts": source }), []);
});

/**
 * In-process CodeExecutor running `PRELUDE` + bot script over the exact Rpc/ToolBridge wire protocol,
 * so full prelude.js -> bridge -> EventFiles -> image-render.ts tests always run locally even without v8-exec.
 */
function vmPool(): CodeExecutor {
  return {
    open(): Guest {
      let onMessage: ((message: unknown) => void) | undefined;
      const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
      let seq = 0;
      return {
        dispatched: true,
        listen(msg) { onMessage = msg; },
        end() { pending.clear(); },
        send(message: WireMessage) {
          if (message.type === "response") {
            const entry = pending.get(message.id);
            if (!entry) return;
            pending.delete(message.id);
            if (message.error !== undefined) entry.reject(new Error(message.error));
            else entry.resolve(message.result);
            return;
          }
          if (message.type === "request" && message.method === "execute") {
            const { code, tools: toolNames } = message.params as { code: string; tools: string[] };
            const output: string[] = [];
            const context = vm.createContext({
              // Polyfill V8 13+ Uint8Array base64 methods used by prelude.js when running under Node 22.
              __toB64: (u8: Uint8Array) => Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString("base64"),
              __fromB64: (b64: string) => new Uint8Array(Buffer.from(b64, "base64")),
            });
            vm.runInContext(
              `Uint8Array.prototype.toBase64 ??= function() { return __toB64(this); };
               Uint8Array.fromBase64 ??= function(s) { const b = __fromB64(s); const out = new Uint8Array(b.length); out.set(b); return out; };`,
              context,
            );
            const tools: Record<string, (args: unknown) => Promise<unknown>> = {};
            for (const name of toolNames) {
              tools[name] = (args: unknown) => new Promise((resolve, reject) => {
                const id = `vm-${++seq}`;
                pending.set(id, {
                  resolve: json => resolve(JSON.parse(json as string)),
                  reject,
                });
                onMessage?.({ type: "request", id, method: "tool", params: { name, args } });
              });
            }
            const text = (line: string) => {
              output.push(line);
              onMessage?.({ type: "event", event: { type: "output", text: line } });
            };
            (context as Record<string, unknown>).tools = tools;
            (context as Record<string, unknown>).text = text;
            Promise.resolve()
              .then(() => vm.runInContext(`(async () => {\n${code}\n})()`, context))
              .then(result => {
                const json = JSON.stringify(result);
                const index = output.length;
                output.push(json);
                onMessage?.({ type: "response", id: message.id, result: { output, truncated: false, returned: { index, json: true, truncated: false }, cpuMs: 1 } });
              })
              .catch(err => {
                onMessage?.({ type: "response", id: message.id, error: (err as Error).message });
              });
          }
        },
      };
    },
  };
}

async function runE2eSandboxScenario(pool: CodeExecutor) {
  const replies: Array<{ files?: OutgoingFile[]; content?: string }> = [];
  const host: BotHost = {
    discord: new Proxy({} as BotHost["discord"], {
      get: (_target, prop) => prop === "reply"
        ? async (_event: BotEvent, message: unknown) => { replies.push(message as { files?: OutgoingFile[]; content?: string }); return { id: "r1" }; }
        : async () => { throw new Error(`unexpected discord.${String(prop)}`); },
    }),
    sql: { exec: async () => ({ changes: 0, lastInsertRowid: null }), query: async () => [], begin: async () => 1, commit: async () => {}, rollback: async () => {} },
    games: { status: async () => { throw new Error("unused"); } },
    fetch: async () => { throw new Error("unused"); },
    ai: async () => { throw new Error("unused"); },
    transcribe: async () => { throw new Error("unused"); },
    images: { generate: async () => { throw new Error("generate must not be called"); } },
    decide: async () => { throw new Error("unused"); },
    schedule: { every: async () => {}, at: async () => {}, cancel: async () => {} },
    agent: { send: async () => ({ turn: "t1" }), stop: async () => {}, reset: async () => {} },
    log: () => {},
  };

  const botCode = `
    import type { Bot, Manifest, Ui } from "camel-bots";
    export const manifest = { commands: [{ name: "card", description: "Render card" }] } satisfies Manifest;
    export const ui = {
      data: {
        probe: {
          access: "owner",
          async run(_args, ctx) {
            const results: string[] = [];
            for (const fn of [
              () => ctx.images.renderSvg('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>'),
              () => ctx.images.encodePng({ width: 1, height: 1, rgba: new Uint8Array(4) }),
            ]) {
              try { await fn(); results.push("UNEXPECTED_SUCCESS"); }
              catch (err) { results.push((err as Error).message); }
            }
            return { results };
          },
        },
      },
    } satisfies Ui;
    export default {
      async command(event, ctx) {
        // 1. Small SVG card with options
        const card = await ctx.images.renderSvg(
          '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="120"><rect width="320" height="120" fill="#1e1f22"/><text x="20" y="70" font-family="sans-serif" font-size="28" fill="#ffffff">Rank #1</text></svg>',
          { width: 640, height: 240, background: "#000000", name: "rank.png" },
        );
        const cardInfo = await ctx.files.info(card);
        const cardBytes = await ctx.files.read(card);

        // 2. Large SVG (>140 KiB, exceeds 128 KB bridge call cap -> exercises chunked uploadText)
        const pad = " ".repeat(145_000);
        const bigSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><rect width="64" height="32" fill="#5865f2"/>' + pad + '</svg>';
        const bigCard = await ctx.images.renderSvg(bigSvg, { name: "big-svg.png" });

        // 3. encodePng with Uint8Array (>150 KiB RGBA -> exercises chunked upload)
        const w = 200, h = 200;
        const rgba = new Uint8Array(w * h * 4);
        for (let i = 0; i < rgba.length; i += 4) { rgba[i] = 88; rgba[i + 1] = 101; rgba[i + 2] = 242; rgba[i + 3] = 255; }
        const encoded = await ctx.images.encodePng({ width: w, height: h, rgba, name: "solid.png" });

        // 4. encodePng with ArrayBuffer and default name
        const ab = new ArrayBuffer(2 * 2 * 4);
        new Uint8Array(ab).fill(255);
        const fromAb = await ctx.images.encodePng({ width: 2, height: 2, rgba: ab });

        // 5. Security & validation errors are catchable in bot code
        const errors: string[] = [];
        const expectFail = async (fn: () => Promise<unknown>) => {
          try { await fn(); errors.push("UNEXPECTED_SUCCESS"); }
          catch (err) { errors.push((err as Error).message); }
        };
        await expectFail(() => ctx.images.renderSvg('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="http://169.254.169.254/"/></svg>'));
        await expectFail(() => ctx.images.renderSvg('<!DOCTYPE svg [<!ENTITY x "y">]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'));
        await expectFail(() => ctx.images.encodePng({ width: 4, height: 4, rgba: new Uint8Array(4) }));
        await expectFail(() => ctx.images.encodePng({ width: 3000, height: 10, rgba: new Uint8Array(3000 * 10 * 4) }));

        ctx.log(JSON.stringify({
          card: { name: card.name, width: card.width, height: card.height, contentType: card.contentType, frozen: Object.isFrozen(card), readLen: cardBytes.byteLength, info: cardInfo.image },
          bigCard: { name: bigCard.name, width: bigCard.width, height: bigCard.height },
          encoded: { name: encoded.name, width: encoded.width, height: encoded.height },
          fromAb: { name: fromAb.name, width: fromAb.width, height: fromAb.height },
          errors,
        }));
        await ctx.reply({ content: "rendered", files: [card, bigCard, encoded, fromAb] });
      },
    } satisfies Bot;
  `;

  const bundled = await bundleBot({ "bot.ts": botCode }, "bot.ts", { pool });
  const version: BotVersion = { bot: "b1", version: 1, script: bundled.script, manifest: bundled.manifest, createdAt: 0 };
  const event: BotEvent = { kind: "command", bot: "b1", guild: "g1", channel: "c1", user: { id: "u1", name: "ada" }, at: 0, name: "card", options: {}, interaction: { id: "i1", token: "t" } };
  const outcome = await runEvent({ version, event, host, pool });
  assert.equal(outcome.ok, true, outcome.error);

  const summary = JSON.parse(outcome.logs[0]!.message);
  assert.deepEqual(summary.card, {
    name: "rank.png", width: 640, height: 240, contentType: "image/png", frozen: true,
    readLen: replies[0]!.files![0]!.data.byteLength,
    info: { format: "png", width: 640, height: 240 },
  });
  assert.deepEqual(summary.bigCard, { name: "big-svg.png", width: 64, height: 32 });
  assert.deepEqual(summary.encoded, { name: "solid.png", width: 200, height: 200 });
  assert.deepEqual(summary.fromAb, { name: "image-1.png", width: 2, height: 2 });
  assert.match(summary.errors[0], /renderSvg can't load pictures from 169\.254\.169\.254/);
  assert.match(summary.errors[1], /DOCTYPE, ENTITY/);
  assert.match(summary.errors[2], /expected 64/);
  assert.match(summary.errors[3], /1 to 2048/);

  // Verify every attached file is a real PNG with expected metadata.
  assert.equal(replies.length, 1);
  assert.equal(replies[0]!.files!.length, 4);
  for (const [idx, [expectedName, expectedW, expectedH]] of ([
    ["rank.png", 640, 240],
    ["big-svg.png", 64, 32],
    ["solid.png", 200, 200],
    ["image-1.png", 2, 2],
  ] as const).entries()) {
    const file = replies[0]!.files![idx]!;
    assert.equal(file.name, expectedName);
    assert.equal(file.contentType, "image/png");
    const meta = await sharp(file.data).metadata();
    assert.equal(meta.format, "png");
    assert.equal(meta.width, expectedW);
    assert.equal(meta.height, expectedH);
  }

  // Page data handlers (readOnly) refuse renderSvg and encodePng.
  const pageEvent: BotEvent = {
    kind: "page", bot: "b1", guild: "g1", channel: null, at: Date.now(), user: { id: "u1", name: "ada" }, op: "data", name: "probe", args: {},
    call: { id: "call-0001", user: { id: "u1", name: "ada" }, rights: "owner", guild: { id: "g1", name: "Cafe" }, channel: null, surface: "web", instance: null, preview: false },
  };
  const pageOutcome = await runEvent({ version, event: pageEvent, host, pool });
  assert.equal(pageOutcome.ok, true, pageOutcome.error);
  const pageResults = (pageOutcome.result as { results: string[] }).results;
  assert.match(pageResults[0]!, /ctx\.images\.renderSvg:.*data handlers only read/);
  assert.match(pageResults[1]!, /ctx\.images\.encodePng:.*data handlers only read/);

  // Per-event cap: 17th render in one event is refused.
  const capCode = `
    import type { Bot, Manifest } from "camel-bots";
    export const manifest = { commands: [{ name: "card", description: "Render card" }] } satisfies Manifest;
    export default {
      async command(_event, ctx) {
        const tiny = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#fff"/></svg>';
        try {
          await ctx.images.renderSvg('<svg><image href="asset:missing"/></svg>');
        } catch (err) {
          if (!(err as Error).message.includes("Saved images (asset:) aren't available here.")) throw err;
        }
        for (let i = 1; i < ${IMAGE_RENDER_LIMITS.perEvent}; i++) await ctx.images.renderSvg(tiny);
        try {
          await ctx.images.renderSvg(tiny);
          ctx.log("UNEXPECTED_SUCCESS");
        } catch (err) {
          ctx.log((err as Error).message);
        }
      },
    } satisfies Bot;
  `;
  const capBundled = await bundleBot({ "bot.ts": capCode }, "bot.ts", { pool });
  const capOutcome = await runEvent({
    version: { bot: "b1", version: 2, script: capBundled.script, manifest: capBundled.manifest, createdAt: 0 },
    event, host, pool,
  });
  assert.equal(capOutcome.ok, true, capOutcome.error);
  assert.match(capOutcome.logs[0]!.message, /at most 16 times per event/);
}

test("end-to-end prelude -> bridge -> EventFiles -> sharp rendering (in-process VM)", { timeout: 60_000 }, async () => {
  await runE2eSandboxScenario(vmPool());
});

test("end-to-end sandbox execution on real local workerd: ctx.images.renderSvg & ctx.images.encodePng", { skip, timeout: 60_000 }, async t => {
  const pool = new LocalWorkerdExec();
  t.after(() => pool.close());
  await runE2eSandboxScenario(pool);
});
