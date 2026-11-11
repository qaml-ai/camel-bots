/**
 * The dashboards window's art's one clock (dashboards-art.tsx): when each thing happens, in ms from the window opening.
 * Its own file, without React, so the screenshot spec (e2e/dashboards-window-screenshots.spec.ts) reads the same times.
 */
export const ART_TIMES = {
  you: 100,
  builder: 380,
  reply: 720,
  title: 780,
  stat: 840,
  count: 920,
  chart: 920,
  line: 1060,
  table: 1020,
  rows: 1080,
  rowGap: 90,
  land: 1780,
} as const;
/** The last move ends here: the trend tag's settle after the count lands. */
export const ART_END = ART_TIMES.land + 340;
