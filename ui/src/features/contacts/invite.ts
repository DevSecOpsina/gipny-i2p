import { parseContactImport } from './contact-import';

const PREFIX = '#add=';

/** Takes a contact card from `#add=` in the page address and removes it from the address bar and history. */
export function takeInviteCard(loc?: Location, hist?: History): string | null {
  try {
    loc ??= location;
    if (!loc.hash.startsWith(PREFIX)) return null;
    const card = loc.hash.slice(PREFIX.length);
    try { (hist ?? history).replaceState(null, '', loc.pathname + loc.search); } catch { /* the hash simply stays */ }
    return parseContactImport(card) ? card : null;
  } catch {
    return null; // no page address to read (tests, workers) or it cannot be rewritten
  }
}
