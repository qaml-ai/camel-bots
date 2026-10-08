/**
 * An image file, scaled down to fit `width`×`height` (never up) and encoded as a data: URI small enough for the
 * server (700 KB): PNG when it fits, else WebP. Animated GIFs come out still.
 */
export async function imageDataUri(file: File, width: number, height: number, maxBytes = 700 * 1024): Promise<string> {
  if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) throw new Error("Pick a PNG, JPEG, GIF or WebP image.");
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, width / bitmap.width, height / bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const bytes = (uri: string) => Math.floor(((uri.length - uri.indexOf(",") - 1) * 3) / 4);
  let uri = canvas.toDataURL("image/png");
  for (const quality of [0.92, 0.8, 0.65]) {
    if (bytes(uri) <= maxBytes) break;
    uri = canvas.toDataURL("image/webp", quality);
  }
  if (bytes(uri) > maxBytes) throw new Error("That image is too large even after shrinking it. Try a smaller one.");
  return uri;
}
