# Store art brief

camelBot (bots.camelai.com) is camelAI's AI Discord bot builder. It is about to sell AI credits through Discord's
Premium Apps store. This folder makes the store's art.

## What is sold

| Product | Price | What it gives |
|---|---|---|
| 500 credits | $4.99 | a one-off pack |
| 1,050 credits | $9.99 | a one-off pack |
| 2,650 credits | $24.99 | a one-off pack |
| camelBot Plus | $9.99 a month | 1,000 credits every month, up to 5 live bots, up to 5 custom Discord apps, and no "Made with camelAI" line on up to 5 of your bots |
| camelBot Pro | $19.99 a month | 2,200 credits every month, up to 15 live bots, up to 15 custom Discord apps, and no "Made with camelAI" line on any of your bots |

Credits pay for AI past the free AI (100 credits a month on Free, shared by camel-builder and the bots). They can also
take the "Made with camelAI" line off a bot's About me (100 credits a month). Pack credits never expire. Plan credits
end with the month. The prices date from 2026-11-29. [Paid credits](../paid-credits.md) lists the current plan limits.
The art was made for the first four products in October 2026, when the packs were 500, 1,000 and 2,500 and Plus gave
1,250 credits and covered 3 bots.

## What Discord wants (read from the Developer Portal, 2026-10-29)

- **A pack's product image: 680 x 240 px (17:6)**, PNG, JPG or GIF, at most 10 MB. It sits at the top of an item
  card, with the name, description and a "Buy for $4.99" button under it. Discord shows the name and price itself.
- **Plus's subscription image: 250 x 250 px (1:1)**, PNG, JPG or GIF. The store shows it **in a circle, about 80 px
  across**, above the "Subscribe for $9.99 / Month" button. It may show larger elsewhere (checkout, a detail view).
- The cards sit on Discord's dark grey (#2b2d31 on #313338) or, in light theme, on white. The art keeps its own
  ground, so it must hold on both.
- Display size: an item card is about 340–360 CSS px wide, so the 680 px image is shown at about half size on a 1x
  screen and 1:1 on a Retina one. Detail of one 4 px cell turns to mush at half size: anything that must read needs
  to be a few cells big. The 80 px circle shows Plus at about a third of its size: it reads by its big shapes alone.

## FOUNDER BRAND RULE (hard rule)

Every visual outside a Discord mock stays in camelAI's pixel/dither brand: **pixel/dither drawings rather than
realistic objects, the site's fonts, and the site's palette, with at most one sparing accent colour**. Critique and
revision tend to push objects toward realism (vector-smooth shapes, glossy lighting, 3D renders, photographic
gradients). Don't. Every pixel goes through the dither pipeline in `lib/dither.mjs` (a low-res brightness field,
8x8 Bayer ordering into a 5-step palette, nearest-neighbour upscale), the same one camelai.com's art uses. Square
corners. Match the craft of camelai.com's dithered heroes.

- Palette: `MONO` (ground #0b0b0c, #2c2c31, #6e6e77, #b3b1aa, ink #f4f2ea) for everything; `BLUE` (the same ramp run
  through signal blue #5aa7ff, the site's one accent) sparingly. Plus is the premium piece: it is where blue lives.
- Fonts, only if there is text: CamelCool (display), Silkscreen (pixel labels), Figtree (body). They are registered
  in `lib/dither.mjs`. Text drawn with them must still look pixel-crisp (draw it into the Field or at whole-cell
  sizes with no smoothing), not anti-aliased vector type over the art.
- The camelAI camel mark is `camelMask(h)` in `lib/dither.mjs` (from the favicon; `flip` faces it right). Keep its
  silhouette recognisable if you use it.
- Sources for the look: `/Users/illiana/Projects/camelai-salessite/app/components/dither/` (the site's live dither
  art), `.../public/og/*.png` (still images on the same pipeline), `.../plans/009-dither-design-key.md`.
- Don't copy another page's art: the sales site's economy-bot page has spinning gold coins
  (`app/components/discord-economy-bot/coin-art.tsx`); this set must look like its own thing.

## What good looks like

- **The three packs read at a glance as a small / medium / large set**: the same camera, scale and ground in all
  three, with clearly more credit in each. Someone scanning the store should feel 2,500 is a lot more than 500.
- **Plus feels like the premium one**: it stands apart from the packs (the blue, more light, a richer idea) yet
  belongs to the same family.
- Text in the images: minimal and correct, or none. If a number is drawn it must match the pack exactly (500,
  1,000, 2,500) and be legible at 340 px wide. No prices, no product names spelled differently from Discord's.
- It looks native and polished in Discord's store, and on brand for camelAI.

## How to work

- Your folder is your own: `docs/store-art/<direction>/`. Write `render.mjs` there; it writes
  `out/pack500.png`, `out/pack1000.png`, `out/pack2500.png` (680 x 240) and `out/plan.png` (250 x 250), and
  `out/preview.png` (`storePreview(art)` from `lib/preview.mjs`, a mock of Discord's store at 2x) and
  `out/preview-1x.png` (`storePreview(art, 1)`, how a 1x screen sees it).
- Run it with `node docs/store-art/<direction>/render.mjs` from the repo root. It takes under a second.
- Look at your own output with the Read tool (preview.png, preview-1x.png and each image) after every render, and
  judge it as a demanding art director would. Iterate until you are proud of it (expect 5–10 renders).
- Don't edit `lib/` or another direction's folder: put any helper you need in your own folder. Don't run git.
- Keep the machine light: the founder runs the iOS Simulator on this Mac. One render at a time, no watch loops,
  no dev servers, no busy loops.
- When done, report: the concept in a few sentences, what each image shows, and its known weaknesses.
