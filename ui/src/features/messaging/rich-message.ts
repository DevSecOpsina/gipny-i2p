import type { Message } from '../../app/api';
import { t } from '../localization/i18n';

const CARD = 'GIPNY/1 ';
export const CHANGE = 'GIPNY/1! ';
export const REACTIONS = ['👍', '❤️', '😂', '🎉', '😮', '😢'] as const;
export type RichMessage =
  | { kind: 'poll' | 'checklist'; title: string; items: string[] }
  | { kind: 'mention'; text: string; person: string }
  | { kind: 'spoiler' | 'text'; text: string };
export type Change =
  | { kind: 'reaction'; emoji: string; enabled: boolean }
  | { kind: 'vote'; item: number }
  | { kind: 'check'; item: number; enabled: boolean }
  | { kind: 'close'; votes: string[] };
export type ChangeRecord = { body: string; outgoing: boolean; sender_sign_pk: string | null; sent_at: number; expires_at?: number | null };
type Stamp = { seq: number; nonce: string };
type Operation = Change & Stamp;
const nonce = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
const item = (v: unknown): v is number => Number.isInteger(v) && Number(v) >= 0 && Number(v) < 24;
const key = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

export function voteStamp(actor: string, vote: Stamp & { item: number }): string {
  return [actor, vote.nonce, vote.item, vote.seq].join('/');
}

export function isChangeLive(row: ChangeRecord): boolean {
  return row.expires_at == null || row.expires_at > Date.now();
}

export function cardBody(card: RichMessage): string {
  return CARD + JSON.stringify(card);
}
export function plainBody(body: string): string {
  return body.startsWith(CARD) || body.startsWith(CHANGE) ? cardBody({ kind: 'text', text: body }) : body;
}
export function readCard(body: string): RichMessage | null {
  if (!body.startsWith(CARD)) return null;
  try {
    const v = JSON.parse(body.slice(CARD.length));
    if ((v.kind === 'spoiler' || v.kind === 'text') && typeof v.text === 'string') return { kind: v.kind, text: v.text };
    if (v.kind === 'mention' && typeof v.text === 'string' && key(v.person)) return { kind: 'mention', text: v.text, person: v.person };
    if ((v.kind === 'poll' || v.kind === 'checklist') && typeof v.title === 'string' && v.title.trim() && v.title.length <= 200 &&
      Array.isArray(v.items) && v.items.length >= (v.kind === 'poll' ? 2 : 1) && v.items.length <= 24 &&
      v.items.every((s: unknown) => typeof s === 'string' && s.trim() && s.length <= 200)) {
      return { kind: v.kind, title: v.title, items: v.items };
    }
  } catch { /* Ordinary text can start with the marker. */ }
  return null;
}
export function changeBody(change: Change, seq: number): string {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  return CHANGE + JSON.stringify({ ...change, seq, nonce });
}
export function readChange(body: string): Operation | null {
  if (!body.startsWith(CHANGE) || body.length > 128 * 1024) return null;
  try {
    const v = JSON.parse(body.slice(CHANGE.length));
    if (!nonce(v.nonce) || !Number.isSafeInteger(v.seq) || v.seq <= 0 || v.seq >= Number.MAX_SAFE_INTEGER) return null;
    if (v.kind === 'reaction' && REACTIONS.some(e => e === v.emoji) && typeof v.enabled === 'boolean') return v;
    if (v.kind === 'vote' && item(v.item)) return v;
    if (v.kind === 'check' && item(v.item) && typeof v.enabled === 'boolean') return v;
    if (v.kind === 'close' && Array.isArray(v.votes) && v.votes.length <= 2048 && v.votes.every((stamp: unknown) => typeof stamp === 'string' && /^[0-9a-f]{64}\/[0-9a-f]{32}\/\d{1,2}\/\d{1,16}$/.test(stamp))) return v;
  } catch { /* An unsupported record has no effect on another message. */ }
  return null;
}
export function previewText(body: string): string {
  const card = readCard(body);
  if (card?.kind === 'spoiler') return t('rich.spoiler');
  if (card && 'text' in card) return card.text;
  if (card) return card.title;
  if (readChange(body)) return t('rich.activity');
  return body;
}
function later(a: Stamp, b: Stamp | undefined): boolean {
  return !b || a.seq > b.seq || (a.seq === b.seq && a.nonce > b.nonce);
}
export function messageAuthor(row: Pick<Message, 'outgoing' | 'sender_sign_pk'>, own: string, peer: string): string {
  return row.outgoing ? own : row.sender_sign_pk || peer;
}
/** Fold authenticated replies. Only the poll author's close record freezes the
 * exact vote operations the author saw. Later or out-of-order votes cannot change it. */
export function interactions(card: RichMessage | null, rows: ChangeRecord[], author: string, own: string, peer: string) {
  const events = rows.filter(isChangeLive).flatMap(row => {
    const actor = messageAuthor(row, own, peer), op = readChange(row.body);
    return key(actor) && op ? [{ actor, op }] : [];
  });
  let closed: Extract<Operation, { kind: 'close' }> | undefined;
  for (const { actor, op } of events) {
    if (card?.kind === 'poll' && actor === author && op.kind === 'close' &&
      (!closed || later(closed, op))) closed = op;
  }
  const accepted = closed && new Set(closed.votes);
  const reactions = new Map<string, Map<string, Extract<Operation, { kind: 'reaction' }>>>();
  const votes = new Map<string, Extract<Operation, { kind: 'vote' }>>();
  const checks = new Map<number, Extract<Operation, { kind: 'check' }>>();
  let seq = 0;
  for (const { actor, op } of events) {
    if (op.kind === 'reaction') {
      const people = reactions.get(op.emoji) ?? new Map();
      if (later(op, people.get(actor))) people.set(actor, op);
      reactions.set(op.emoji, people);
    } else if (op.kind === 'vote' && card?.kind === 'poll' && op.item < card.items.length && (!accepted || accepted.has(voteStamp(actor, op)))) {
      if (later(op, votes.get(actor))) votes.set(actor, op);
    } else if (op.kind === 'check' && card?.kind === 'checklist' && op.item < card.items.length) {
      if (later(op, checks.get(op.item))) checks.set(op.item, op);
    }
    if (actor === own || op.kind === 'check') seq = Math.max(seq, op.seq);
  }
  return { reactions, votes, checks, closed: Boolean(closed), seq };
}
