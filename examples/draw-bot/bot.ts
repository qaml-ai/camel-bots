// A drawing bot: `/draw prompt:<text> [wide]` makes an image and posts it in an embed; a "Redo" button makes another;
// a message that mentions the bot with an image attached gets that image back, changed as the message asks.
// Images are billed to the bot's daily AI budget (about $0.01 each at medium quality).
import type { Bot, Manifest } from "camel-bots";

export const manifest = {
  commands: [
    {
      name: "draw", description: "Draw an image",
      options: [
        { name: "prompt", description: "What to draw", type: "string", required: true },
        { name: "wide", description: "Landscape instead of square", type: "boolean" },
      ],
    },
  ],
} satisfies Manifest;

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];

export default {
  async command(event, ctx) {
    if (event.name !== "draw") return;
    const prompt = String(event.options.prompt);
    const image = await ctx.images.generate({ prompt, size: event.options.wide ? "1536x1024" : "1024x1024" });
    // The prompt is kept for the Redo button, under the reply's interaction id.
    await ctx.kv.set(`prompt:${event.interaction.id}`, prompt);
    await ctx.reply({
      embeds: [{ title: prompt.slice(0, 256), image: { url: `attachment://${image.name}` }, footer: { text: `for ${event.user.name}` } }],
      files: [image],
      components: [{ type: "row", components: [{ type: "button", customId: `redo:${event.interaction.id}`, label: "Redo", style: "secondary" }] }],
    });
  },

  async interaction(event, ctx) {
    if (!event.customId.startsWith("redo:") || !event.message) return;
    const prompt = await ctx.kv.get<string>(`prompt:${event.customId.slice("redo:".length)}`);
    if (!prompt) return;
    const image = await ctx.images.generate({ prompt });
    await ctx.discord.edit(event.message.id, {
      embeds: [{ title: prompt.slice(0, 256), image: { url: `attachment://${image.name}` }, footer: { text: `redrawn for ${event.user.name}` } }],
      files: [image],
    });
  },

  async message(event, ctx) {
    const photo = event.message.attachments?.find(file => IMAGE_TYPES.includes(file.contentType ?? ""));
    if (!event.message.mentionsBot || !photo) return;
    const prompt = event.message.content.replace(/<@[!&]?\d+>/g, "").trim() || "Make it a watercolor painting";
    try {
      const image = await ctx.images.generate({ prompt, images: [photo] });
      await ctx.reply({ files: [{ ...image, name: "edited.png" }] });
    } catch (error) {
      await ctx.reply(`I couldn't draw that: ${(error as Error).message}`);
    }
  },
} satisfies Bot;
