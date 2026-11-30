import { t as tr } from '../localization/i18n';

/** A picture as something drawable, with its EXIF orientation already applied.
 *
 * `createImageBitmap` reads the file without putting an element in the document
 * and can be told to honour the orientation; the `<img>` path is for webviews
 * that predate it. */
export async function loadBitmap(
  file: File,
): Promise<{ source: CanvasImageSource; width: number; height: number }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      if (bmp.width > 0 && bmp.height > 0) {
        return { source: bmp, width: bmp.width, height: bmp.height };
      }
    } catch { /* not a format it will take; try the DOM path */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error(tr('qr_scan.could_not_decode_image')));
      img.src = url;
    });
    return { source: img, width: img.naturalWidth, height: img.naturalHeight };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Strip original metadata and downsample to the square displayed in chat. */
export async function avatarThumbnail(file: File): Promise<string> {
  const invalid = () => new Error(tr('avatar_picker.invalid_photo'));
  if (!file.size || file.size > 16 * 1024 * 1024) throw invalid();
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const signature = (offset: number, ...bytes: number[]) => bytes.every((b, i) => head[i + offset] === b);
  if (!signature(0, 0xff, 0xd8, 0xff) && !signature(0, 137, 80, 78, 71, 13, 10, 26, 10)
      && !(signature(0, 82, 73, 70, 70) && signature(8, 87, 69, 66, 80))) throw invalid();
  const { source, width, height } = await loadBitmap(file).catch(() => { throw invalid(); });
  try {
    if (!width || !height) throw invalid();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 144;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw invalid();
    const edge = Math.min(width, height);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, (width - edge) / 2, (height - edge) / 2, edge, edge, 0, 0, canvas.width, canvas.height);
    const photo = canvas.toDataURL('image/jpeg', 0.8);
    if (!photo.startsWith('data:image/jpeg;base64,') || photo.length >= 64 * 1024) throw invalid();
    return photo;
  } finally {
    if ('close' in source && typeof source.close === 'function') source.close();
  }
}
