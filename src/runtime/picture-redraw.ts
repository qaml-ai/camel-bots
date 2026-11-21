import sharp from "sharp";
import { checkPictureInput, PICTURE_LIMITS, PictureError, type RedrawnPicture } from "./picture.ts";

// Native work is serialized too. Do not retain decoded pixels between jobs.
sharp.concurrency(1);
sharp.cache(false);

/** Only the worker imports this module. Never decode a stranger's file in the app process. */
export async function redrawPicture(input: Uint8Array): Promise<RedrawnPicture> {
  checkPictureInput(input);
  const bytes = Buffer.from(input);
  const options = { limitInputPixels: PICTURE_LIMITS.pixels, sequentialRead: true, failOn: "error" as const, page: 0, pages: 1 };
  try {
    const metadata = await sharp(bytes, options).metadata();
    if (!metadata.width || !metadata.height) throw new PictureError("corrupt");
    if (metadata.width * (metadata.pageHeight ?? metadata.height) > PICTURE_LIMITS.pixels) throw new PictureError("pixels");
    for (const side of [2048, 1600, 1280]) {
      const image = sharp(bytes, options).rotate().resize({ width: side, height: side, fit: "inside", withoutEnlargement: true })
        .flatten({ background: "#2b2d31" });
      // sharp strips EXIF, XMP, ICC and other metadata unless explicitly told to keep it.
      const { data, info } = await image.jpeg({ quality: 86, mozjpeg: true }).toBuffer({ resolveWithObject: true });
      if (data.length <= PICTURE_LIMITS.outputBytes) return { bytes: data, width: info.width, height: info.height, format: "jpg" };
    }
    throw new PictureError("output");
  } catch (error) {
    if (error instanceof PictureError) throw error;
    if (/pixel limit/i.test((error as Error).message)) throw new PictureError("pixels");
    throw new PictureError("corrupt");
  }
}
