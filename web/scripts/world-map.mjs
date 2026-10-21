// The ops dashboard's world map (web/src/pages/ops/world-map.gen.ts): each country's shape as an SVG path, already
// projected (Equal Earth, Antarctica left out), keyed by ISO 3166-1 alpha-2 as Cloudflare's CF-IPCountry says it; and
// a point for each country or territory too small to have a shape at this scale.
//
// The shapes are Natural Earth's 1:110m Admin 0 countries, the points the centres of its 1:10m ones (public domain,
// naturalearthdata.com), from the world-atlas package. ISO numeric to alpha-2 is i18n-iso-countries'. None of these is
// a dependency of the app: install them anywhere else and pass that folder.
//
//   mkdir -p /tmp/world-map && npm install --prefix /tmp/world-map world-atlas@2.0.2 topojson-client@3.1.0 d3-geo@3.1.1 i18n-iso-countries@7.14.0
//   node web/scripts/world-map.mjs /tmp/world-map > web/src/pages/ops/world-map.gen.ts
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const folder = process.argv[2];
if (!folder) {
  console.error("Usage: node web/scripts/world-map.mjs <folder with world-atlas, topojson-client, d3-geo and i18n-iso-countries installed>");
  process.exit(1);
}
const require = createRequire(join(folder, "package.json"));
const load = (name) => import(pathToFileURL(require.resolve(name)).href);
const { geoEqualEarth, geoPath, geoArea } = await load("d3-geo");
const { feature } = await load("topojson-client");
const countries = require("i18n-iso-countries");
const atlas = (scale) => JSON.parse(readFileSync(require.resolve(`world-atlas/countries-${scale}.json`), "utf8"));

/** The map's width in its own units; the height follows. Coordinates are kept to a tenth of a unit. */
const WIDTH = 1000;

/**
 * Natural Earth's parts with no ISO number, by name: Kosovo is XK (as Cloudflare says it), Northern Cyprus and Somaliland
 * join their country's shape, and Australia's Indian Ocean Territories are Christmas Island's point.
 */
const BY_NAME = { Kosovo: "XK", "N. Cyprus": "CY", Somaliland: "SO", "Indian Ocean Ter.": "CX" };
/**
 * Not a country of its own in Natural Earth (inside another's shape), but one of its own to Cloudflare; or one whose
 * 1:10m centre is off (the Maldives' falls in the sea toward Sri Lanka): [longitude, latitude].
 */
const EXTRA_POINTS = {
  MV: [73.5, 4.2], GF: [-53.2, 3.9], GP: [-61.55, 16.25], MQ: [-61.02, 14.65], RE: [55.53, -21.13], YT: [45.14, -12.82], BQ: [-68.26, 12.18], SJ: [16, 78.5], CC: [96.87, -12.17],
};
const SKIP = new Set(["AQ"]);

const codeOf = (geometry) => (geometry.id === undefined ? BY_NAME[geometry.properties.name] : countries.numericToAlpha2(geometry.id));
function features(scale) {
  const topology = atlas(scale);
  return feature(topology, topology.objects.countries).features.map((entry) => ({ ...entry, code: codeOf(entry) }));
}

const shapes = features("110m").filter((entry) => {
  if (!entry.code) console.error(`No code for ${entry.id} ${entry.properties.name}: left out`);
  return entry.code && !SKIP.has(entry.code);
});
const projection = geoEqualEarth().fitWidth(WIDTH - 2, { type: "FeatureCollection", features: shapes });
const [tx, ty] = projection.translate();
projection.translate([tx + 1, ty + 1]);
const path = geoPath(projection);
const height = Math.ceil(path.bounds({ type: "FeatureCollection", features: shapes })[1][1] + 1);

const tenth = (value) => Math.round(value * 10) / 10;
/** A number as short as SVG takes it: "0.5" is ".5", "-0.5" "-.5". */
const short = (value) => String(tenth(value)).replace(/^(-?)0\./, "$1.");
/** Numbers in a path, a space only where one is needed: none before a minus, or before ".5" after a number with a point. */
function numbers(list) {
  let out = "", before = "";
  for (const text of list) {
    if (before && !text.startsWith("-") && !(text.startsWith(".") && before.includes("."))) out += " ";
    out += text;
    before = text;
  }
  return out;
}

/** A shape's path: each ring from its first point (absolute), then each step from the one before (relative), closed. */
function pathOf(geometry) {
  const rings = [];
  let ring = null;
  path.context({
    moveTo(x, y) {
      ring = [[tenth(x), tenth(y)]];
      rings.push(ring);
    },
    lineTo(x, y) {
      const point = [tenth(x), tenth(y)], last = ring.at(-1);
      if (point[0] !== last[0] || point[1] !== last[1]) ring.push(point);
    },
    closePath() {},
    arc() {},
  })(geometry);
  path.context(null);
  return rings
    .filter((points) => points.length > 2)
    .map((points) => {
      const steps = points.slice(1).flatMap(([x, y], index) => [short(x - points[index][0]), short(y - points[index][1])]);
      return `M${numbers([short(points[0][0]), short(points[0][1])])}l${numbers(steps)}z`;
    })
    .join("");
}

/** A geometry's parts, one polygon each. */
const polygons = (geometry) => (geometry.type === "MultiPolygon" ? geometry.coordinates.map((coordinates) => ({ type: "Polygon", coordinates })) : [geometry]);
/** The centre of a country's largest part, on the map: where its dot or tooltip goes (France's is France, not French Guiana). */
function centreOf(geometry) {
  const largest = polygons(geometry).sort((a, b) => geoArea(b) - geoArea(a))[0];
  return path.centroid(largest).map(tenth);
}

/** Every country's parts in one geometry (Somaliland with Somalia, Northern Cyprus with Cyprus). */
const byCode = new Map();
for (const entry of shapes) {
  const parts = byCode.get(entry.code) ?? [];
  parts.push(...polygons(entry.geometry).map((polygon) => polygon.coordinates));
  byCode.set(entry.code, parts);
}
const out = [...byCode]
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([code, parts]) => {
    const geometry = { type: "MultiPolygon", coordinates: parts };
    const [x, y] = centreOf(geometry);
    return [code, pathOf(geometry), x, y, tenth(Math.sqrt(path.area(geometry)))];
  });

const points = new Map();
for (const entry of features("10m")) {
  if (!entry.code || SKIP.has(entry.code) || byCode.has(entry.code) || points.has(entry.code) || entry.code in EXTRA_POINTS) continue;
  points.set(entry.code, centreOf(entry.geometry));
}
for (const [code, place] of Object.entries(EXTRA_POINTS)) if (!byCode.has(code)) points.set(code, projection(place).map(tenth));
// On the map, a dot's width from its edges (Tuvalu's centre falls just past 180°).
for (const [code, [x, y]] of points) points.set(code, [Math.min(WIDTH - 4, Math.max(4, x)), Math.min(height - 4, Math.max(4, y))]);

const lines = [
  "// Generated by web/scripts/world-map.mjs from Natural Earth (public domain): don't edit, run it again.",
  "",
  "/** The map's size in its own units: x from 0 to width, y from 0 to height (Equal Earth, Antarctica left out). */",
  `export const WORLD_VIEW = { width: ${WIDTH}, height: ${height} } as const;`,
  "",
  "/**",
  " * Each country's shape by ISO 3166-1 alpha-2: its SVG path, the centre of its largest part (x, y), and its size (the",
  " * square root of its area), in the map's units.",
  " */",
  "export const WORLD_SHAPES: Record<string, readonly [path: string, x: number, y: number, size: number]> = {",
  ...out.map(([code, d, x, y, size]) => `  ${code}: ["${d}", ${x}, ${y}, ${size}],`),
  "};",
  "",
  "/** Countries and territories too small for a shape at this scale (Singapore, Malta), by ISO 3166-1 alpha-2: where they are. */",
  "export const WORLD_POINTS: Record<string, readonly [x: number, y: number]> = {",
  ...[...points].sort(([a], [b]) => a.localeCompare(b)).map(([code, [x, y]]) => `  ${code}: [${x}, ${y}],`),
  "};",
  "",
];
process.stdout.write(lines.join("\n"));
console.error(`${out.length} shapes, ${points.size} points, ${WIDTH}×${height}`);
