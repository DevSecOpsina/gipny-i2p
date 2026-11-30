import { messageLifetimeSeconds } from '../../app/message-lifetime';
import { allocate, visible, type BrowserState, type StoredBlob } from '../profiles/model';

export type PersonalRecord = {
  id: number; kind: 'note' | 'file' | 'bookmark' | 'scheduled' | 'reminder'; body: string; createdAt: number;
  contactId?: number; groupId?: string; messageId?: number; dueAt?: number; ttlSecs?: number; fileName?: string; storage?: StoredBlob;
};

function future(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= Date.now() || value > 8.64e15) throw new Error('Invalid date');
  return value;
}

function body(value: unknown): string {
  if (typeof value !== 'string' || new TextEncoder().encode(value).length > 128 * 1024) throw new Error('Message size limit');
  return value;
}

export function saveNote(state: BrowserState, text: unknown, name?: string, storage?: StoredBlob): number {
  const value = body(text);
  if ((!value.trim() && !storage) || (!!name !== !!storage) || (name && new TextEncoder().encode(name).length > 1024)) throw new Error('Invalid note');
  const id = allocate(state);
  (state.personalItems ??= []).push({ id, kind: storage ? 'file' : 'note', body: value, createdAt: Date.now(), fileName: name, storage });
  return id;
}

export function saveReference(state: BrowserState, messageId: unknown, when: unknown): void {
  const message = state.messages.find(row => row.id === messageId && visible(row));
  if (!message) throw new Error('Message unavailable');
  const kind = when == null ? 'bookmark' : 'reminder', dueAt = when == null ? undefined : future(when);
  const items = state.personalItems ??= [];
  const existing = items.find(row => row.kind === kind && row.messageId === messageId);
  if (existing) { existing.dueAt = dueAt; return; }
  items.push({ id: allocate(state), kind, body: '', createdAt: Date.now(), dueAt, messageId: message.id,
    contactId: message.contact_id ?? undefined, groupId: message.group_id ?? undefined });
}

export function sendable(state: BrowserState, contactId?: number, groupId?: string): boolean {
  if (groupId) {
    const group = state.groups.find(g => g.id === groupId);
    return !contactId && !!group?.members.some(m => !m.is_self && !state.outbox.some(item => item.peer === m.sign_pk && item.wipeRoute)
      && !state.contacts.some(c => c.sign_pk === m.sign_pk && (c.trust === 2 || c.request === 'incoming')));
  }
  return state.contacts.some(c => c.id === contactId && c.trust !== 2 && c.request !== 'incoming');
}

export function scheduleText(state: BrowserState, args: Record<string,unknown>): void {
  const text = body(args.body), dueAt = future(args.dueAt), ttlSecs = messageLifetimeSeconds(args.ttlSecs);
  const contactId = args.contactId == null ? undefined : Number(args.contactId);
  const groupId = args.groupId == null ? undefined : String(args.groupId);
  if (!text.trim() || !sendable(state, contactId, groupId)) throw new Error('Invalid scheduled message');
  (state.personalItems ??= []).push({ id: allocate(state), kind: 'scheduled', body: text, createdAt: Date.now(), contactId, groupId, dueAt, ttlSecs });
}

export function prunePersonalItems(state: BrowserState): void {
  if (!state.personalItems?.length) return;
  const live = new Set(state.messages.filter(visible).map(m => m.id));
  state.personalItems = state.personalItems.filter(p =>
    (p.messageId == null || live.has(p.messageId)) && (!p.contactId || state.contacts.some(c => c.id === p.contactId))
    && (!p.groupId || state.groups.some(g => g.id === p.groupId)));
}

export function dueScheduled(state: BrowserState, now: number): PersonalRecord[] {
  return (state.personalItems ?? []).filter(p => p.kind === 'scheduled' && p.dueAt! <= now && sendable(state, p.contactId, p.groupId))
    .sort((a,b) => a.dueAt! - b.dueAt! || a.id - b.id).slice(0,64);
}

export function listPersonal(state: BrowserState, section: string) {
  if (!['notebook','scheduled','reminder'].includes(section)) throw new Error('Invalid list');
  const live = new Map(state.messages.filter(visible).map(m => [m.id,m]));
  return (state.personalItems ?? []).filter(p => (section === p.kind || (section === 'notebook' && ['note','file','bookmark'].includes(p.kind)))
    && (p.messageId == null || live.has(p.messageId))).sort((a,b) => (a.dueAt ?? -a.createdAt) - (b.dueAt ?? -b.createdAt) || b.id - a.id)
    .map(({ storage, body, ...p }) => ({ ...p, body: live.get(p.messageId!)?.body ?? body, size: storage?.size ?? 0 }));
}
