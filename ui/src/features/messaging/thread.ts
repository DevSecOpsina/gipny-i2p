import { Api, type Message } from '../../app/api';
import type { App } from '../../app/app';
import { errorText } from '../../app/error-text';
import { type ChatTarget, type Store, targetKey } from '../../app/state';
import { fmtDate, fmtTime, h } from '../../app/view';
import { t } from '../localization/i18n';
import { previewText } from './rich-message';

function belongsTo(row: Message, target: ChatTarget): boolean {
  return target.kind === 'contact' ? row.contact_id === target.id && row.group_id == null : row.group_id === target.id;
}

export function openThread(app: App, store: Store, target: ChatTarget, id: number, onReply: (m: Message) => void): void {
  app.openModal(close => {
    const list = h('div', { class: 'stack' }), status = h('div', { class: 'hint', role: 'status' });
    const more = h('button', { class: 'btn btn-ghost', type: 'button' }, t('rich.more'));
    const follow = h('button', { class: 'btn btn-ghost', type: 'button', disabled: true });
    const modal = h('div', { class: 'modal' },
      h('div', { class: 'modal-header' }, h('h2', { class: 'modal-title' }, t('rich.thread')),
        h('button', { class: 'btn btn-ghost', onClick: close }, t('common.close'))),
      h('div', { class: 'modal-body' }, status, follow, list, more));
    let closed = false, revision = 0, pages = 1, expiry: number | undefined, subscription = '', following = false, lastSeen = 0;
    const load = async () => {
      const token = ++revision;
      try {
        const rows: Message[] = [];
        let last = 0, full = false;
        for (let i = 0; i < pages; i++) {
          const batch = await Api.messageThread(id, last);
          if (closed || token !== revision) return;
          rows.push(...batch);
          full = batch.length === 100;
          if (!full) break;
          last = batch[batch.length - 1]!.id;
        }
        const live = rows.filter(m => belongsTo(m, target) && !m.console && m.deleted_at == null && (m.expires_at == null || m.expires_at > Date.now()));
        const root = live[0];
        const prefs = await Api.getChatPrefs();
        if (closed || token !== revision) return;
        subscription = root ? targetKey(target) + '/' + root.id : '';
        following = Boolean(subscription && prefs.followedThreads?.[subscription]);
        follow.textContent = t(following ? 'rich.unfollow' : 'rich.follow');
        follow.disabled = !subscription;
        more.hidden = !full;
        const checkpoint = prefs.threadRead?.[subscription] ?? 0;
        const unread = live.filter(m => m.reply_to != null && !m.outgoing && (following ? m.id > checkpoint : !m.read)).length;
        lastSeen = live[live.length - 1]?.id ?? 0;
        if (following && lastSeen > checkpoint) void Api.updateChatPrefs({ threadRead: { [subscription]: lastSeen } }).catch(() => {});
        status.textContent = !live.length ? t('chat.message_unavailable') : unread ? t('rich.unread', { count: unread }) : '';
        list.replaceChildren(...live.map(m => {
          const name = m.outgoing ? t('chat.you') : target.kind === 'contact' ?
            store.contacts.get().find(c => c.id === target.id)?.name :
            store.groupMembers.get().get(target.id)?.find(c => c.sign_pk === m.sender_sign_pk)?.name;
          return h('div', { class: 'card-block thread-message' },
            h('div', { class: 'hint' }, name ?? t('auth.unknown'), ' · ', fmtDate(m.sent_at), ' ', fmtTime(m.sent_at)),
            h('div', null, previewText(m.body) || t('chat.attachment')),
            h('button', { class: 'btn btn-sm btn-ghost', onClick: () => { close(); onReply(m); } }, t('rich.reply_in_thread')));
        }));
        clearTimeout(expiry);
        const ends = live.flatMap(m => m.expires_at != null ? [m.expires_at] : []);
        if (ends.length) expiry = window.setTimeout(() => { list.replaceChildren(); void load(); }, Math.min(2147483647, Math.max(1, Math.min(...ends) - Date.now())));
      } catch (e) {
        if (!closed && token === revision) { list.replaceChildren(); status.textContent = errorText(e); }
      }
    };
    more.hidden = true;
    more.onclick = () => { pages++; void load(); };
    follow.onclick = async () => {
      follow.disabled = true;
      try { await Api.updateChatPrefs({ followedThreads: { [subscription]: !following }, threadRead: { [subscription]: lastSeen } }); await load(); }
      catch (e) { if (!closed) { status.textContent = errorText(e); follow.disabled = false; } }
    };
    const off = store.messages.subscribe(() => void load(), true);
    modal.addEventListener('gipny-modal-close', () => { closed = true; off(); clearTimeout(expiry); list.replaceChildren(); });
    return modal;
  });
}

export function openFollowedThreads(app: App, store: Store, target: ChatTarget, onReply: (m: Message) => void): void {
  app.openModal(close => {
    const list = h('div', { class: 'modal-body stack', role: 'status' });
    const modal = h('div', { class: 'modal' },
      h('div', { class: 'modal-header' }, h('h2', { class: 'modal-title' }, t('rich.followed_threads')),
        h('button', { class: 'btn btn-ghost', onClick: close }, t('common.close'))), list);
    const prefix = targetKey(target) + '/';
    let generation = 0, closed = false, expiry: number | undefined;
    const load = async () => {
      const token = ++generation;
      try {
        const prefs = await Api.getChatPrefs();
        const buttons: HTMLElement[] = [];
        let expires = Infinity;
        for (const [key, enabled] of Object.entries(prefs.followedThreads ?? {})) {
          if (closed || token !== generation) return;
          if (!enabled || !key.startsWith(prefix)) continue;
          const id = Number(key.slice(prefix.length));
          const [root] = await Api.messageThread(id, 0, 1);
          if (closed || token !== generation) return;
          if (!root || !belongsTo(root, target)) continue;
          let count = 0, after = prefs.threadRead?.[key] ?? 0;
          for (;;) {
            const replies = await Api.messageThread(id, after);
            if (closed || token !== generation) return;
            for (const reply of replies) {
              if (!reply.outgoing && reply.reply_to != null) count++;
              if (reply.expires_at != null) expires = Math.min(expires, reply.expires_at);
            }
            if (replies.length < 100) break;
            after = replies[replies.length - 1]!.id;
          }
          if (root.expires_at != null) expires = Math.min(expires, root.expires_at);
          buttons.push(h('button', { class: 'btn btn-ghost', onClick: () => { close(); openThread(app, store, target, id, onReply); } },
            previewText(root.body) || t('chat.attachment'), count ? ' · ' + t('rich.unread', { count }) : ''));
        }
        if (closed || token !== generation) return;
        list.replaceChildren(...(buttons.length ? buttons : [t('rich.no_threads')]));
        clearTimeout(expiry);
        if (Number.isFinite(expires)) expiry = window.setTimeout(() => { list.replaceChildren(); void load(); },
          Math.min(2147483647, Math.max(1, expires - Date.now())));
      } catch (error) { if (!closed && token === generation) list.textContent = errorText(error); }
    };
    const off = store.messages.subscribe(() => void load(), true);
    modal.addEventListener('gipny-modal-close', () => { closed = true; off(); clearTimeout(expiry); list.replaceChildren(); });
    return modal;
  });
}
