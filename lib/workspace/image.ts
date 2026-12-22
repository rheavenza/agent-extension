/** Longest side kept. Providers scale larger images down anyway, and bigger ones cost more tokens. */
const MAX_EDGE = 1568;
const MAX_PNG_BYTES = 2_000_000;

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * Redraws an image at a size models accept, as base64. Redrawing also drops metadata such as the
 * place a photo was taken. PNG keeps screenshot text sharp; big photos become JPEG.
 */
export async function shrinkImage(
  bytes: Uint8Array,
  name: string,
): Promise<{ base64: string; mediaType: string; size: string; original: string }> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(new Blob([bytes as BlobPart]));
  } catch {
    throw new Error(`${name} couldn't be read as an image. It may be damaged.`);
  }
  const scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const original = `${bmp.width}x${bmp.height}`;
  const draw = async (type: string) => {
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d')!;
    if (type === 'image/jpeg') {
      ctx.fillStyle = '#fff'; // JPEG has no transparency
      ctx.fillRect(0, 0, w, h);
    }
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, 0, 0, w, h);
    return canvas.convertToBlob({ type, quality: 0.85 });
  };
  try {
    let blob = await draw('image/png');
    if (blob.size > MAX_PNG_BYTES) blob = await draw('image/jpeg');
    return { base64: toBase64(new Uint8Array(await blob.arrayBuffer())), mediaType: blob.type, size: `${w}x${h}`, original };
  } finally {
    bmp.close();
  }
}
