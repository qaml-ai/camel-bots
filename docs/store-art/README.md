# Discord store art

The images on camelBot's four Premium Apps SKUs (app 1556800379226951682), drawn on camelai.com's dither pipeline.
The founder approved them on 2026-10-29, and they're uploaded to the SKUs, which are still unpublished. The design is
in docs/paid-credits.md on the `claude/discord-credits` branch.

| SKU | Image | What it shows |
|---|---|---|
| 500 credits, `1565112043063746720` | `tokens/out/pack500.png`, 680 x 240 | the camel token over a small pile |
| 1,050 credits, `1565112331611021502` | `tokens/out/pack1000.png`, 680 x 240 | the same token over six stacks |
| 2,650 credits, `1565112515149570258` | `tokens/out/pack2500.png`, 680 x 240 | the same token over a vault that runs off the frame |
| camelBot Plus, `1565112639636373534` | `tokens/out/plan.png`, 250 x 250 | the camel under a full moon, the one piece in blue |

- `tokens/render.mjs` draws them, and `node docs/store-art/tokens/render.mjs` redraws them in under a second. It
  borrows `@napi-rs/canvas` and the fonts from the sales site checkout (`SALESSITE`, default
  `~/Projects/camelai-salessite`).
- `lib/dither.mjs` is the pipeline: the sales site's Bayer dither, its palettes, and the camelAI camel from
  `web/public/favicon.svg`. The packs and Plus draw the same camel, `camelMask(24)`, so the logo looks the same
  everywhere.
- `tokens/out/preview*.png` are mocks of Discord's store, at 2x, 1x and in the light theme, to judge the art where it
  lives. `lib/preview.mjs` draws them.
- `BRIEF.md` is the brief the art was made to, with the founder's brand rule: pixel/dither only, the site's palette
  and fonts, one sparing accent.

## What Discord asks for (Developer Portal, 2026-10-29)

- A consumable's **Product Image**: 680 x 240 (17:6), PNG, JPG or GIF, 10 MB at most. Items have no benefits list.
- A subscription's **Subscription Image**: 250 x 250 (1:1), PNG, JPG or GIF, 10 MB at most. The store shows it in a
  circle about 80 px across.
- Uploading opens a crop dialog. At its default zoom the image fills the frame exactly, so Apply it as it opens.
  Discord stores the PNG unchanged (checked pixel for pixel against the CDN copy).
- **Manage Store** only takes published SKUs: "You must publish SKUs before adding them to the storefront", and
  "Discord currently supports one published subscription group at a time."

## Launch day

The October 2026 launch followed these steps. Production now takes `CREDIT_SKUS` from
[`cloudflare-worker/wrangler.jsonc`](../../cloudflare-worker/wrangler.jsonc) via the [Deploy workflow](../../.github/workflows/deploy.yml).

1. Publish each of the four SKUs: Premium Apps → Manage SKUs → the SKU → Publish SKU → **Available via the Store
   and API**. "API only" would leave them off the store page.
2. Premium Apps → Manage Store → Add SKUs: add camelBot Plus and the three packs, with the packs in the order 500,
   1,050, 2,650.
3. Open https://discord.com/application-directory/1556800379226951682/store in Discord on desktop. Check that the
   four images show, that Plus's circle reads, that Plus's two benefits are listed, and that the prices are right.
4. In camelBot's DM, check that a used-up free day shows the four buy buttons (`style: 6`), which Discord refuses
   while a SKU is unpublished.
