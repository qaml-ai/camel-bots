/**
 * The dashboards window's art's one clock (dashboards-art.tsx): when each thing happens, in ms from the window opening.
 * The same at every width. Its own file, without React, so the screenshot spec reads the same times.
 */
export const ART_TIMES = {
  /** The person's message, just after the window's own fade. */
  you: 80,
  youMs: 140,
  /** camel-builder's row, typing; the dots stay up while the page builds. */
  builder: 200,
  builderMs: 120,
  /** The page's heading with the stat card, then the chart card, then the rows (the rows card with the first). */
  stat: 280,
  chart: 340,
  cardMs: 140,
  rows: 400,
  rowGap: 60,
  rowMs: 160,
  /** The count starts once its card is most of the way in, the line once its card is; they land together. */
  count: 360,
  line: 440,
  land: 960,
  /** As they land: the trend tag's dot turns green with one pop, and the dots cross into camel-builder's answer. */
  tagMs: 200,
  popMs: 260,
  dotsMs: 120,
  reply: 980,
  replyMs: 160,
} as const;
/** The last move ends here: the tag's pop. */
export const ART_END = Math.max(ART_TIMES.land + ART_TIMES.popMs, ART_TIMES.reply + ART_TIMES.replyMs);
