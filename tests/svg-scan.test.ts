import { test } from "node:test";
import assert from "node:assert/strict";
import { svgAttributes, svgHrefs } from "../src/runtime/svg-scan.ts";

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

test("svgHrefs skips comments, CDATA, processing instructions, declarations, closing tags and style content", () => {
  const decoy = `<image href='ignored'/>`;
  const svg = `<?pi ${decoy}?> <!DOCTYPE svg [<!ENTITY x "${decoy}">]>
    <svg>href='text'<!-- ${decoy} --><![CDATA[${decoy}]]>
      <style title="sheet"><style></style>${decoy} <![CDATA[${decoy}]]></style>
      <style/>< image href='first' title="${decoy}"/>
      </image href='ignored'><image href="second"/>
    </svg>`;
  assert.deepEqual([...svgHrefs(svg)].map(a => a.value), ["first", "second"]);
  assert.deepEqual([...svgAttributes(svg)].map(a => a.name), ["title", "href", "title", "href"]);
});

test("svgAttributes resumes after malformed markup and stops at unclosed markup", () => {
  const image = '<image href="ok"/>';
  assert.deepEqual([...svgHrefs("< " + image)].map(a => a.value), ["ok"]);
  assert.deepEqual([...svgHrefs('<g = ">" href="ignored"/>' + image)].map(a => a.value), ["ok"]);
  for (const unfinished of ["<!--" + image, "<![CDATA[" + image, "<?pi" + image, "<!DOCTYPE svg [" + image,
    "</tag", "<image href='" + image, "<image href="]) {
    assert.deepEqual([...svgAttributes(image + unfinished)].map(a => a.value), ["ok"]);
  }
});

test("svgAttributes scans a long unclosed value and 50,000 small tags within 500 ms each", () => {
  const unclosed = '<a b="'.padEnd(256 * 1024, "x");
  const tags = "<a b/>".repeat(50_000);
  for (const [svg, expected] of [[unclosed, 0], [tags, 50_000]] as const) {
    const start = performance.now();
    let count = 0;
    for (const _attr of svgAttributes(svg)) count++;
    assert.equal(count, expected);
    assert.ok(performance.now() - start < 500);
  }
});
