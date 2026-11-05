/**
 * Server-side JPEG downscale (@napi-rs/canvas): the email attachment
 * normalizer (email/pdf.ts normalizeImage, 1600px) and the Triage
 * thumbnail (thumbs.ts, 240px) are the same operation at different sizes.
 */

/** Decode any image @napi-rs/canvas reads (JPEG, PNG, WebP…), scale its
 * long edge down to `edge` (never up), flatten transparency onto white and
 * encode as JPEG at `quality` (0-100). Throws when the image can't be read. */
export async function downscaleJpeg(data: Buffer, edge: number, quality: number): Promise<Buffer> {
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const image = await loadImage(data);
  const scale = Math.min(1, edge / Math.max(image.width, image.height));
  const canvas = createCanvas(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)));
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff"; // a PNG's transparency would turn black
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.encode("jpeg", quality);
}
