import { useMemo, useState, type KeyboardEvent } from "react";
import { count, countSteps, countryName, stepLabels, stepOf, type SignupCountries } from "@/lib/ops";
import { cn } from "@/lib/utils";
import { Legend, TableView, Tooltip, useWidth } from "./charts";
import { FOCUS } from "./parts";
import { WORLD_POINTS, WORLD_SHAPES, WORLD_VIEW } from "./world-map.gen";

/**
 * Sign-ups by country: a world map (Equal Earth, Antarctica left out; the shapes in world-map.gen.ts) shaded by how many,
 * and beside it (under it on a phone) the countries with the most, by name. A country too small to see gets a dot.
 */

/**
 * Blues from few to many: steps of the cohort tables' ramp (RAMP in charts.tsx, around --chart-1), one hue, each step
 * lighter, the dimmest still 2.8:1 on the dark card. The lightest stays blue: a near-white read as faded, not as most.
 */
const SHADES = ["#1c5cab", "#2a78d6", "#5598e7", "#6da7ec", "#86b6ef"];
/** A country with none: land a little lighter than the card. */
const NONE = "color-mix(in oklab, var(--foreground) 13%, var(--card))";
/** The shades of `steps` steps: the dimmest and the brightest and evenly between; a single step the middle one. */
const shadesFor = (steps: number) =>
  steps === 1 ? [SHADES[2]] : Array.from({ length: steps }, (_, index) => SHADES[Math.round((index * (SHADES.length - 1)) / (steps - 1))]);
/** Countries the list names; the rest are added up under them (one more is named instead). */
const LISTED = 10;
/** On screen (px): a country's size (the square root of its area) under which it gets a dot too, the dot's radius, and its hover target's. */
const SMALL = 5;
const DOT = 4;
const TARGET = 11;

/** Where a country's dot or tooltip goes on the map, in its units: its largest part's centre, or its point. */
const placeOf = (code: string): readonly [number, number] | null => {
  const shape = WORLD_SHAPES[code];
  return shape ? [shape[1], shape[2]] : (WORLD_POINTS[code] ?? null);
};

/**
 * The map and the list for one source's sign-ups (or all). Hovering a country (or a name in the list) outlines it and
 * says how many; with the keyboard, the map is one stop, and the arrow keys step through the countries, most first.
 * `name` is what the map shows, for its label: "Sign-ups by country, the last 30 days".
 */
export function WorldMap({ data, name }: { data: SignupCountries; name: string }) {
  const [ref, width] = useWidth();
  const [active, setActive] = useState<{ code: string; x: number; y: number } | null>(null);
  // Shaded again only when the data changes, not at every move of the pointer.
  const { counts, max, steps, shades, fill, land } = useMemo(() => {
    const counts = new Map(data.countries.map((entry) => [entry.code, entry.count]));
    const max = data.countries[0]?.count ?? 0;
    const steps = countSteps(max);
    const shades = shadesFor(steps.length);
    const fill = (value: number) => (value > 0 ? shades[stepOf(steps, value)] : NONE);
    const land = Object.entries(WORLD_SHAPES).map(([code, [path]]) => (
      <path key={code} data-code={code} d={path} fill={fill(counts.get(code) ?? 0)} stroke="var(--card)" strokeWidth={0.6} vectorEffect="non-scaling-stroke" />
    ));
    return { counts, max, steps, shades, fill, land };
  }, [data]);
  const scale = width / WORLD_VIEW.width;
  // The countries with sign-ups that are dots: no shape at this scale, or one too small to see or hover.
  const dots = scale
    ? data.countries.flatMap(({ code, count: value }) => {
      const shape = WORLD_SHAPES[code];
      const at = shape ? (shape[3] * scale < SMALL ? placeOf(code) : null) : WORLD_POINTS[code];
      return at ? [{ code, value, x: at[0], y: at[1] }] : [];
    })
    : [];
  // The keyboard's order: every country on the map, most first.
  const placed = data.countries.filter((entry) => placeOf(entry.code));
  const show = (code: string) => {
    const at = placeOf(code);
    setActive(at ? { code, x: at[0] * scale, y: at[1] * scale } : null);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const index = placed.findIndex((entry) => entry.code === active?.code);
    const next = { ArrowRight: index + 1, ArrowDown: index + 1, ArrowLeft: index - 1, ArrowUp: index - 1, Home: 0, End: placed.length - 1 }[event.key];
    if (event.key === "Escape") setActive(null);
    // Alt+Left and the like stay the browser's.
    if (next === undefined || !placed.length || event.altKey || event.metaKey || event.ctrlKey) return;
    event.preventDefault();
    show(placed[Math.max(0, Math.min(placed.length - 1, next))].code);
  };

  const cut = data.countries.length === LISTED + 1 ? LISTED + 1 : LISTED;
  const listed = data.countries.slice(0, cut), rest = data.countries.slice(cut);
  const restSignups = rest.reduce((sum, entry) => sum + entry.count, 0);
  const more = (number: number) => `${count(number)} more ${number === 1 ? "country" : "countries"}`;
  const label = `${name}: ${data.countries.slice(0, 3).map((entry) => `${countryName(entry.code)} ${count(entry.count)}`).join(", ")}${data.countries.length > 3 ? `, and ${more(data.countries.length - 3)}` : ""}`;
  const activeValue = active ? (counts.get(active.code) ?? 0) : 0;
  const activeShape = active ? WORLD_SHAPES[active.code] : undefined;
  const activeDot = active ? dots.find((dot) => dot.code === active.code) : undefined;
  return (
    <>
      <div className="grid gap-x-6 gap-y-4 lg:grid-cols-[minmax(0,1fr)_14rem]">
        <div className="min-w-0">
          <Legend items={[{ label: "None", color: NONE }, ...stepLabels(steps, max).map((text, index) => ({ label: text, color: shades[index] }))]} />
          <div ref={ref} className="relative" onMouseLeave={() => setActive(null)}>
            {scale ? (
              <svg
                role="img"
                aria-label={label}
                tabIndex={0}
                viewBox={`0 0 ${WORLD_VIEW.width} ${WORLD_VIEW.height}`}
                width={width}
                height={WORLD_VIEW.height * scale}
                className={cn("block overflow-visible rounded-md", FOCUS)}
                onMouseMove={(event) => {
                  const code = (event.target as Element).getAttribute("data-code");
                  const box = ref.current!.getBoundingClientRect();
                  setActive(code ? { code, x: event.clientX - box.left, y: event.clientY - box.top } : null);
                }}
                onFocus={(event) => {
                  // From the keyboard only: a click's focus leaves it to the pointer.
                  if (event.currentTarget.matches(":focus-visible") && placed.length) show(placed[0].code);
                }}
                onBlur={() => setActive(null)}
                onKeyDown={onKeyDown}
              >
                {land}
                {activeShape ? (
                  <path d={activeShape[0]} fill={fill(activeValue)} stroke="var(--dc-strong)" strokeWidth={1.5} vectorEffect="non-scaling-stroke" pointerEvents="none" />
                ) : null}
                {dots.map((dot) => (
                  <g key={dot.code}>
                    <circle
                      cx={dot.x} cy={dot.y} r={DOT / scale} fill={fill(dot.value)} stroke={dot === activeDot ? "var(--dc-strong)" : "var(--card)"} strokeWidth={1.5}
                      vectorEffect="non-scaling-stroke" pointerEvents="none"
                    />
                    {/* The hover target, bigger than the dot. */}
                    <circle data-code={dot.code} cx={dot.x} cy={dot.y} r={TARGET / scale} fill="transparent" />
                  </g>
                ))}
              </svg>
            ) : (
              <div style={{ aspectRatio: `${WORLD_VIEW.width} / ${WORLD_VIEW.height}` }} />
            )}
            <Tooltip
              tip={active ? { x: active.x, y: active.y, title: countryName(active.code), lines: [{ label: "Sign-ups", value: count(activeValue), color: activeValue ? fill(activeValue) : undefined }] } : null}
              width={width}
            />
          </div>
        </div>
        <div className="text-[13px]">
          <ol aria-label="Countries, most sign-ups first" className="grid gap-0.5">
            {listed.map((entry) => (
              <li
                key={entry.code}
                className="flex items-center gap-2 rounded px-1.5 py-0.5 hover:bg-white/[0.04]"
                onMouseEnter={() => show(entry.code)}
                onMouseLeave={() => setActive(null)}
              >
                <span aria-hidden className="size-2.5 shrink-0 rounded-[2px]" style={{ background: fill(entry.count) }} />
                <span className="min-w-0 flex-1 truncate text-foreground">{countryName(entry.code)}</span>{" "}
                <span className="text-dc-strong tabular-nums">{count(entry.count)}</span>
              </li>
            ))}
          </ol>
          {rest.length || data.unknown ? (
            <dl className="mt-1.5 grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-0.5 border-t px-1.5 pt-1.5 text-muted-foreground tabular-nums">
              {rest.length ? (
                <>
                  <dt className="text-foreground">{more(rest.length)}</dt>
                  <dd className="text-right text-dc-strong">{count(restSignups)}</dd>
                </>
              ) : null}
              {data.unknown ? (
                <>
                  <dt>Not recorded</dt>
                  <dd className="text-right">{count(data.unknown)}</dd>
                </>
              ) : null}
            </dl>
          ) : null}
        </div>
      </div>
      {rest.length ? <TableView head={["Country", "Sign-ups"]} rows={data.countries.map((entry) => ({ key: entry.code, cells: [countryName(entry.code), entry.count] }))} /> : null}
    </>
  );
}
