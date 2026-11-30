import sharp from "sharp";
import { ASSET_PICTURE, checkPictureInput, PAGE_PICTURE_SIDES, PICTURE_LIMITS, PictureError, pngHasAlpha, type RedrawnAsset, type RedrawnPicture } from "./picture.ts";

// Native work is serialized too. Do not retain decoded pixels between jobs.
sharp.concurrency(1);
sharp.cache(false);

/** Only the worker imports this module. Never decode a stranger's file in the app process. */
export async function redrawPicture(input: Uint8Array): Promise<RedrawnPicture> {
  checkPictureInput(input);
  return redraw(input, PAGE_PICTURE_SIDES, PICTURE_LIMITS.outputBytes, "jpg", image =>
    image.flatten({ background: "#2b2d31" }).jpeg({ quality: 86, mozjpeg: true }));
}

export async function redrawAsset(input: Uint8Array): Promise<RedrawnAsset> {
  checkPictureInput(input, "asset");
  const alpha = pngHasAlpha(input);
  return redraw(input, ASSET_PICTURE.sides, ASSET_PICTURE.outputBytes, alpha ? "png" : "jpg", image => alpha
    ? image.png({ compressionLevel: 9 })
    : image.jpeg({ quality: ASSET_PICTURE.jpegQuality, chromaSubsampling: "4:4:4", mozjpeg: true }));
}

async function redraw<F extends RedrawnAsset["format"]>(input: Uint8Array, sides: readonly number[], maxBytes: number,
  format: F, encode: (image: sharp.Sharp) => sharp.Sharp) {
  const bytes = Buffer.from(input);
  const options = { limitInputPixels: PICTURE_LIMITS.pixels, sequentialRead: true, failOn: "error" as const, page: 0, pages: 1 };
  try {
    const metadata = await sharp(bytes, options).metadata();
    if (!metadata.width || !metadata.height) throw new PictureError("corrupt");
    if (metadata.width * (metadata.pageHeight ?? metadata.height) > PICTURE_LIMITS.pixels) throw new PictureError("pixels");
    for (const side of sides) {
      const image = sharp(bytes, options).rotate().resize({ width: side, height: side, fit: "inside", withoutEnlargement: true });
      // sharp strips EXIF, XMP, ICC and other metadata unless explicitly told to keep it.
      const { data, info } = await encode(image).toBuffer({ resolveWithObject: true });
      if (data.length <= maxBytes) return { bytes: data, width: info.width, height: info.height, format };
    }
    throw new PictureError("output");
  } catch (error) {
    if (error instanceof PictureError) throw error;
    if (/pixel limit/i.test((error as Error).message)) throw new PictureError("pixels");
    throw new PictureError("corrupt");
  }
}
