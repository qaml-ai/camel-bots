/**
 * The dashboards window's art's one clock (dashboards-art.tsx): when each thing happens, in ms from the window opening.
 * The same at every width. Its own file, without React, so the screenshot spec reads the same times.
 */
export const ART_TIMES = {
  /** The person's message, with the window's own fade. */
  you: 0,
  youMs: 160,
  /** camel-builder's row, typing; the dots stay up while the page builds. */
  builder: 200,
  builderMs: 140,
  /** The page's heading with the stat card, then the chart card, then the rows card with its first row. */
  stat: 360,
  chart: 440,
  rows: 520,
  rowGap: 70,
  rowMs: 180,
  cardMs: 200,
  /**
   * The count and the line land together. Each starts as its card comes, so no card is ever seen empty: the stat card
   * counts as it rises, and the chart card's line draws as it rises.
   */
  count: 360,
  line: 440,
  land: 1120,
  /** As they land the trend tag pays off and the dots go; then camel-builder's answer comes. */
  tagMs: 220,
  dotsMs: 80,
  reply: 1200,
  replyMs: 150,
} as const;
/** The last move ends here: camel-builder's answer is in. */
export const ART_END = ART_TIMES.reply + ART_TIMES.replyMs;
