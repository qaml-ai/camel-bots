import { test } from "node:test";
import assert from "node:assert/strict";
import { scanSvg, svgAttributes, svgHrefs } from "../src/runtime/svg-scan.ts";

test("scanSvg reports the source offsets of opening and closing tags", () => {
  const svg = '<svg title=">">雪😀<g /></svg>';
  const offsets = [];
  for (const token of scanSvg(svg)) {
    if (token.kind === "open") offsets.push([token.kind, token.start]);
    if (token.kind === "endOpen" || token.kind === "close") offsets.push([token.kind, token.end]);
  }
  assert.deepEqual(offsets, [
    ["open", 0], ["endOpen", svg.indexOf("雪")], ["open", svg.indexOf("<g")],
    ["endOpen", svg.indexOf("</svg>")], ["close", svg.length],
  ]);
});

test("svgAttributes preserves names, values, whitespace and offsets", () => {
  const svg = `< SVG:image flag   empty="" x="0"href="a>b" xlink:href = 'a&amp;b'
    href=asset:card href uppercase HREF='ignored' x:Href='ignored'/>`;
  const attrs = [...svgAttributes(svg)];
  assert.deepEqual(attrs.map(a => [a.name, a.value, a.quoted, a.spaced]), [
    ["flag", "", false, true],
    ["empty", "", true, true],
    ["x", "0", true, true],
    ["href", "a>b", true, false],
    ["xlink:href", "a&amp;b", true, true],
    ["href", "asset:card", false, true],
    ["href", "", false, true],
    ["uppercase", "", false, true],
    ["HREF", "ignored", true, true],
    ["x:Href", "ignored", true, true],
  ]);
  for (const attr of attrs) {
    assert.equal(attr.tag, "SVG:image");
    assert.equal(attr.local, "image");
    assert.equal(svg.slice(attr.start, attr.end), attr.value);
  }
  assert.equal(attrs[0].start, svg.indexOf("flag") + "flag".length);
  assert.equal(attrs[1].start, svg.indexOf('""') + 1);
  assert.deepEqual([...svgHrefs(svg)], attrs.slice(3, 7));
  const unquoted = [...svgHrefs("< image href=asset:card/>")];
  assert.equal(unquoted.length, 1);
  assert.deepEqual([unquoted[0].value, unquoted[0].quoted], ["asset:card", false]);
});

test("svgHrefs skips comments, CDATA, processing instructions, closing tags and style content", () => {
  const decoy = `<image href='ignored'/>`;
  const svg = `<?pi ${decoy}?>
    <svg>href='text'<!-- ${decoy} --><![CDATA[${decoy}]]>
      <style title="sheet"><style></style>${decoy} <![CDATA[${decoy}]]></style>
      <style/>< image href='first' title="${decoy}"/>
      </image href='ignored'><image href="second"/>
    </svg>`;
  assert.deepEqual([...svgHrefs(svg)].map(a => a.value), ["first", "second"]);
  assert.deepEqual([...svgAttributes(svg)].map(a => a.name), ["title", "href", "title", "href"]);
});

test("svgAttributes throws at the first markup error or declaration", () => {
  const image = '<image href="ok"/>';
  for (const [markup, message] of [
    ["< " + image, "svg contains malformed tag markup"],
    ['<g = ">" href="ignored"/>' + image, "svg tag <g> has malformed attributes"],
    ["<!--", "svg contains an unclosed XML comment"],
    ["<![CDATA[", "svg contains an unclosed CDATA section"],
    ["<?pi", "svg contains an unclosed processing instruction"],
    ["<!DOCTYPE svg [" + image, "svg must not contain DOCTYPE, ENTITY, or DTD declarations"],
    ["</tag", "svg contains an unclosed closing tag"],
    ["<image href='" + image, "svg attribute href has an unclosed quote"],
    ["<image href=", "svg attribute href is missing a value"],
  ]) {
    const attrs = svgAttributes(image + markup);
    assert.equal(attrs.next().value.value, "ok");
    assert.throws(() => attrs.next(), { name: "TypeError", message });
  }
});

test("svgAttributes scans a long unclosed value and 50,000 small tags within 500 ms each", () => {
  const unclosed = '<a b="'.padEnd(256 * 1024, "x");
  const tags = "<a b/>".repeat(50_000);
  const start = performance.now();
  assert.throws(() => svgAttributes(unclosed).next(), /unclosed quote/);
  assert.ok(performance.now() - start < 500);
  const tagsStart = performance.now();
  let count = 0;
  for (const _attr of svgAttributes(tags)) count++;
  assert.equal(count, 50_000);
  assert.ok(performance.now() - tagsStart < 500);
});
