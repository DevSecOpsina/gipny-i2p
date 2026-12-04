// The recipient's rule for files that arrive in parts: take at once, or wait
// for a tap. Decided from the offer's name and size alone, before any part is
// stored. Same text format and category table as libcore
// (`libcore/src/files/policy.rs`). Legacy inline files are filtered before storage.

export const MAX_POLICY_BYTES = 2 * 1024 * 1024 * 1024;

export const FILE_CATEGORIES = ['image', 'audio', 'video', 'document', 'archive', 'other'] as const;
export type FileCategory = typeof FILE_CATEGORIES[number];
export type DownloadPolicy = Record<FileCategory, number>;

const EXTENSIONS: Record<Exclude<FileCategory, 'other'>, string[]> = {
  image: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'heic', 'heif', 'avif', 'tif', 'tiff', 'svg', 'ico'],
  audio: ['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac', 'weba', 'amr', 'mid', 'midi'],
  video: ['mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', '3gp', 'wmv', 'mpg', 'mpeg', 'ogv'],
  document: ['pdf', 'doc', 'docx', 'odt', 'rtf', 'txt', 'md', 'xls', 'xlsx', 'ods', 'csv', 'ppt', 'pptx', 'odp', 'epub'],
  archive: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst'],
};

/** By the file name's extension only: nothing is read from the file. */
export function fileCategory(name: string): FileCategory {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return 'other';
  const extension = name.slice(dot + 1).toLowerCase();
  for (const category of ['image', 'audio', 'video', 'document', 'archive'] as const) {
    if (EXTENSIONS[category].includes(extension)) return category;
  }
  return 'other';
}

/** Nothing stored: every offer is taken at once, as before the setting. */
export function defaultDownloadPolicy(): DownloadPolicy {
  return { image: MAX_POLICY_BYTES, audio: MAX_POLICY_BYTES, video: MAX_POLICY_BYTES, document: MAX_POLICY_BYTES, archive: MAX_POLICY_BYTES, other: MAX_POLICY_BYTES };
}

/** `image=1048576;audio=0;...`. Unknown keys and unreadable values are
 * ignored, leaving that category at its default. */
export function parseDownloadPolicy(text: string | null | undefined): DownloadPolicy {
  const policy = defaultDownloadPolicy();
  for (const part of (text ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    const key = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (!(FILE_CATEGORIES as readonly string[]).includes(key) || !/^\d+$/.test(value)) continue;
    policy[key as FileCategory] = Math.min(MAX_POLICY_BYTES, Number(value));
  }
  return policy;
}

export function encodeDownloadPolicy(policy: DownloadPolicy): string {
  return FILE_CATEGORIES.map(category => `${category}=${Math.min(MAX_POLICY_BYTES, Math.max(0, Math.floor(policy[category])))}`).join(';');
}

/** True when the offer may be fetched without asking. */
export function autoDownloads(policy: DownloadPolicy, name: string, size: number): boolean {
  const limit = policy[fileCategory(name)];
  return limit > 0 && size <= limit;
}

/** Presets shown in settings; custom values stay as the user left them. */
export const DOWNLOAD_PRESETS = {
  /** Every file waits for a tap. */
  ask: (): DownloadPolicy => ({ image: 0, audio: 0, video: 0, document: 0, archive: 0, other: 0 }),
  /** Small media and documents come by themselves; the rest waits. */
  balanced: (): DownloadPolicy => ({ image: 10 << 20, audio: 10 << 20, video: 0, document: 10 << 20, archive: 0, other: 0 }),
  /** Everything the protocol allows, at once. */
  auto: defaultDownloadPolicy,
} as const;
