import { readCard } from '../../features/messaging/rich-message';
import type { ChatStorage, MediaItem, MessageFiles, RemovedAttachments } from '../../app/api';
import { sameScope, visible, type BrowserState } from '../profiles/model';
import { browserFileProgress, movingAttachmentIds, releaseAttachmentTransfers } from './transfers';

/** Referenced encrypted blobs in a profile snapshot (attachments and transfers). */
export function fileIds(state: BrowserState): Set<string> {
  return new Set([...(state.personalItems ?? []).flatMap(item => item.storage ? [item.storage.id] : []), ...state.attachments.flatMap(file => file.storage ? [file.storage.id] : []), ...state.transfers.flatMap(file => file.storage ? [file.storage.id] : [])]);
}

/** Gallery of one chat. A deleted or expired message lists no file. */
export function mediaItems(state: BrowserState, contactId: number | null, groupId: string | null, limit: number, bySize: boolean): MediaItem[] {
  const rows = new Map(state.messages.filter(row => visible(row) && sameScope(row, contactId, groupId)).map(row => [row.id, row]));
  return state.attachments.filter(file => rows.has(file.message_id))
    .sort(bySize ? (a, b) => b.size - a.size || b.id - a.id : (a, b) => b.message_id - a.message_id || b.id - a.id)
    .slice(0, limit)
    .map(file => {
      const row = rows.get(file.message_id)!;
      return { spoiler: readCard(row.body)?.kind === 'spoiler', id: file.id, message_id: file.message_id, name: file.name, size: file.size, sent_at: row.sent_at, outgoing: row.outgoing, sender_sign_pk: row.sender_sign_pk ?? row.author, expires_at: row.expires_at };
    });
}

/** What the available files of each chat add up to, largest chat first. */
export function chatStorage(state: BrowserState): ChatStorage[] {
  const rows = new Map(state.messages.filter(visible).map(row => [row.id, row]));
  const totals = new Map<string, ChatStorage>();
  for (const file of state.attachments) {
    const row = rows.get(file.message_id);
    if (!row) continue;
    const key = row.group_id !== null ? `group:${row.group_id}` : `contact:${row.contact_id}`;
    const total = totals.get(key) ?? { contact_id: row.group_id !== null ? null : row.contact_id, group_id: row.group_id, files: 0, bytes: 0 };
    total.files++; total.bytes += file.size;
    totals.set(key, total);
  }
  return [...totals.values()].sort((a, b) => b.bytes - a.bytes || b.files - a.files);
}

/** Drop the local copy of chosen files; the messages keep their text and any
 * other file. A file still being sent or received stays. The encrypted blob is
 * unlinked by the transaction that commits this change. */
export function removeAttachmentContent(state: BrowserState, ids: number[]): RemovedAttachments {
  if (!Array.isArray(ids) || ids.length > 500 || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error('Invalid attachment selection');
  const moving = movingAttachmentIds(state);
  const live = new Set(state.messages.filter(visible).map(row => row.id));
  const gone = new Map<number, number>();
  let skipped = 0, freed = 0;
  for (const id of ids) {
    const file = state.attachments.find(value => value.id === id);
    if (!file || gone.has(id) || !live.has(file.message_id) || moving.has(id)) { skipped++; continue; }
    gone.set(id, file.message_id); freed += file.size;
  }
  state.attachments = state.attachments.filter(file => !gone.has(file.id));
  releaseAttachmentTransfers(state, new Set(gone.keys()));
  return { removed: gone.size, skipped, freed, message_ids: [...new Set(gone.values())].sort((a, b) => a - b) };
}

/** Public attachment/progress projections; never expose OPFS keys or blob ids. */
export function messageFiles(state: BrowserState, ids: number[]): Record<number, MessageFiles> {
  if (!Array.isArray(ids) || ids.length > 500 || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error('Invalid file history window');
  const result: Record<number, MessageFiles> = {};
  for (const id of ids) {
    const row = state.messages.find(message => message.id === id && visible(message));
    const attachments = row ? state.attachments.filter(file => file.message_id === id).map(file => ({ id: file.id, message_id: file.message_id, name: file.name, size: file.size })) : [];
    const transfers = row ? browserFileProgress(state, id) : [];
    const chunked = new Set(state.transfers.filter(file => file.message_id === id).map(file => file.attachment_id));
    // A forgotten (closed) outgoing transfer that failed must not look complete.
    const failed = state.closedFiles.some(file => file.message_id === id && !file.incoming && !file.ok);
    result[id] = { attachments, progress: [...transfers, ...(row?.outgoing ? attachments.filter(file => !chunked.has(file.id)).map(file => ({ name: file.name, size: file.size, done: row.delivered && !failed ? 1 : 0, total: 1, incoming: false, cancelable: false, status: failed ? 'failed' as const : row.delivered ? 'complete' as const : 'sending' as const })) : [])] };
  }
  return result;
}
