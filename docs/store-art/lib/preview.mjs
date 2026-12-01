// A mock of camelBot's store in Discord's dark theme, to judge the art where
// it will live. Discord's layout here is approximate: the item cards use the
// 17:6 product image the Developer Portal asks for, the plan its 1:1 image in a
// circle (docs.discord.com, Managing SKUs → Viewing your Store page). The mock
// may look like Discord; only the art is ours.

import { createCanvas } from "./dither.mjs";
import { CREDIT_OFFERS } from "../../../src/shared/paywall.ts";
import { TIER_LIMITS } from "../../../src/shared/tiers.ts";

export const SIZES = {
  item: { w: 680, h: 240 }, // Developer Portal: 680x240, 17:6, PNG/JPG/GIF, 10MB
  plan: { w: 250, h: 250 }, // Developer Portal: 250x250, 1:1, PNG/JPG/GIF, 10MB
};

const { free, plus, pro } = TIER_LIMITS;
const number = (n) => n.toLocaleString("en-US");
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const allowance = (plan) => `${number(plan.monthlyCredits)} credits a month, ${count(plan.maxLiveBots, "live bot", "live bots")}, ${count(plan.maxByobApps, "own Discord app", "own Discord apps")}, and unlimited servers`;
export const ITEMS = ["pack500", "pack1000", "pack2500"].map((key) => {
  const { credits, priceUsd } = CREDIT_OFFERS[key];
  return [key, `${number(credits)} credits`, `$${priceUsd}`];
});
export const DESC = (n) =>
  `${n} credits for AI past your free monthly amount, or to take "Made with camelAI" off a bot (100 a month). They never expire.`;
export const PLUS_NAME = plus.name;
export const PLUS_BUTTON = `Subscribe for $${plus.priceUsd} / Month`;
export const PLAN_DESC = `${allowance(plus)}. Plan credits are used first and end with the month.`;
export const PLUS_BRANDING = `No "Made with camelAI" line on up to ${plus.madeWithFreeBots} bots`;
const OTHER_PLANS = [
  [pro.name, `${allowance(pro)}. Public install links and no "Made with camelAI" line on any bot.`],
  [free.name, `${allowance(free)}. ${number(free.welcomeCredits)} welcome credits once.`],
];

function wrap(ctx, text, maxW) {
  const lines = [];
  let line = "";
  for (const w of text.split(" ")) {
    const t = line ? `${line} ${w}` : w;
    if (ctx.measureText(t).width > maxW && line) {
      lines.push(line);
      line = w;
    } else line = t;
  }
  if (line) lines.push(line);
  return lines;
}

export function drawOtherPlans(ctx, x, y, title, text) {
  OTHER_PLANS.forEach(([name, detail], i) => {
    const top = y + i * 100;
    ctx.fillStyle = title;
    ctx.font = "600 17px Figtree";
    ctx.fillText(name, x, top);
    ctx.fillStyle = text;
    ctx.font = "14px Figtree";
    wrap(ctx, detail, 328).forEach((line, j) => ctx.fillText(line, x, top + 23 + j * 19));
  });
}

function rr(ctx, x, y, w, h, r, fill) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.fillStyle = fill;
  ctx.fill();
}

function button(ctx, x, y, w, h, label) {
  rr(ctx, x, y, w, h, 4, "#5865f2");
  ctx.fillStyle = "#fff";
  ctx.font = "500 15px Figtree";
  ctx.fillText(label, x + w / 2 - ctx.measureText(label).width / 2, y + h / 2 + 5);
}

// art: { pack500, pack1000, pack2500, plan } canvases at their upload sizes.
// Drawn at `scale` (2 = a Retina screen); Discord scales the art smoothly.
export function storePreview(art, scale = 2) {
  const W = 1180;
  const H = 900;
  const c = createCanvas(W * scale, H * scale);
  const ctx = c.getContext("2d");
  ctx.scale(scale, scale);
  ctx.imageSmoothingEnabled = true;
  rr(ctx, 0, 0, W, H, 0, "#313338");

  ctx.fillStyle = "#f2f3f5";
  ctx.font = "700 20px Figtree";
  ctx.fillText("Subscriptions", 40, 50);

  // The plan's card.
  const px = 40;
  const py = 70;
  const pw = 360;
  rr(ctx, px, py, pw, 420, 8, "#2b2d31");
  ctx.fillStyle = "#f2f3f5";
  ctx.font = "600 18px Figtree";
  const t = PLUS_NAME;
  ctx.fillText(t, px + pw / 2 - ctx.measureText(t).width / 2, py + 36);
  const cr = 40;
  ctx.save();
  ctx.beginPath();
  ctx.arc(px + pw / 2, py + 96, cr, 0, Math.PI * 2);
  ctx.clip();
  ctx.drawImage(art.plan, px + pw / 2 - cr, py + 96 - cr, cr * 2, cr * 2);
  ctx.restore();
  button(ctx, px + 16, py + 152, pw - 32, 38, PLUS_BUTTON);
  ctx.fillStyle = "#dbdee1";
  ctx.font = "14px Figtree";
  wrap(ctx, PLAN_DESC, pw - 32).forEach((l, i) => ctx.fillText(l, px + 16, py + 222 + i * 19));
  ctx.fillStyle = "#b5bac1";
  ctx.font = "700 11px Figtree";
  ctx.fillText("BRANDING", px + 16, py + 300);
  ctx.font = "14px Figtree";
  ctx.fillStyle = "#dbdee1";
  ctx.fillText(PLUS_BRANDING, px + 16, py + 328);

  // The plan's picture larger, as a detail view might show it, and square.
  ctx.fillStyle = "#949ba4";
  ctx.font = "13px Figtree";
  ctx.fillText("The plan's picture at 125 px, in its circle and square:", 430, py + 18);
  ctx.save();
  ctx.beginPath();
  ctx.arc(430 + 62, py + 100, 62, 0, Math.PI * 2);
  ctx.clip();
  ctx.drawImage(art.plan, 430, py + 38, 125, 125);
  ctx.restore();
  ctx.drawImage(art.plan, 580, py + 38, 125, 125);
  drawOtherPlans(ctx, 430, py + 214, "#f2f3f5", "#dbdee1");

  // The items.
  ctx.fillStyle = "#f2f3f5";
  ctx.font = "700 20px Figtree";
  ctx.fillText("Items", 40, 540);
  const cw = 356;
  const ih = (cw * 240) / 680;
  ITEMS.forEach(([k, name, price], i) => {
    const x = 40 + i * (cw + 16);
    const y = 560;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x, y, cw, 310, 8);
    ctx.fillStyle = "#2b2d31";
    ctx.fill();
    ctx.clip();
    ctx.drawImage(art[k], x, y, cw, ih);
    ctx.restore();
    ctx.fillStyle = "#f2f3f5";
    ctx.font = "600 17px Figtree";
    ctx.fillText(name, x + 16, y + ih + 30);
    ctx.fillStyle = "#b5bac1";
    ctx.font = "13px Figtree";
    wrap(ctx, DESC(name.split(" ")[0]), cw - 32).forEach((l, j) => ctx.fillText(l, x + 16, y + ih + 54 + j * 18));
    button(ctx, x + cw - 136, y + 254, 120, 36, `Buy for ${price}`);
  });
  return c;
}
