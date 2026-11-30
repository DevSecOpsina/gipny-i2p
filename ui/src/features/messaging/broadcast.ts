import { Api } from '../../app/api';
import { errorText } from '../../app/error-text';
import { DEFAULT_TTL_SECS } from '../../app/message-lifetime';
import type { Store } from '../../app/state';
import { h } from '../../app/view';
import { t } from '../localization/i18n';

export function broadcastModal(store: Store, close: () => void): HTMLElement {
  const profile = store.currentProfile.get();
  const list = h('div', { class: 'stack' });
  const recipients = store.contacts.get().filter(c => c.request !== 'incoming' && c.trust !== 2).map(contact => {
    const check = h('input', { type: 'checkbox', onChange: update });
    list.append(h('label', { class: 'chk' }, check, h('span', { class: 'box' }), h('span', null, contact.name)));
    return { contact, check };
  });
  const body = h('textarea', { class: 'input', placeholder: t('chat.message'), 'aria-label': t('chat.message'), rows: 4, onInput: update });
  const status = h('div', { role: 'status', class: 'hint' });
  const send = h('button', { class: 'btn', disabled: true, onClick: deliver }, t('chat.send'));
  let busy = false, closed = false;
  function update(): void {
    send.disabled = busy || !body.value.trim() || !recipients.some(row => row.check.checked);
  }
  async function deliver(): Promise<void> {
    if (busy || closed || send.disabled) return;
    busy = true;
    send.disabled = true;
    body.disabled = true;
    for (const row of recipients) row.check.disabled = true;
    const message = body.value.trim();
    const selected = recipients.filter(row => row.check.checked);
    const failures: string[] = [];
    try {
      const prefs = await Api.getChatPrefs();
      for (const { contact, check } of selected) {
        if (closed || store.currentProfile.get() !== profile || store.screenLocked.get()) return;
        const current = store.contacts.get().find(c => c.id === contact.id && c.sign_pk === contact.sign_pk);
        if (!current || current.request === 'incoming' || current.trust === 2) {
          failures.push(contact.name);
          continue;
        }
        try {
          await Api.sendMessage(contact.id, message, [], prefs.chatTtlSecs?.['contact:' + contact.id] ?? prefs.ttlSecs ?? DEFAULT_TTL_SECS);
          check.checked = false;
        } catch (error) {
          failures.push(contact.name + ' — ' + errorText(error));
        }
      }
      if (!closed && !failures.length) close();
      else if (!closed) status.textContent = failures.join('\n');
    } catch (error) {
      if (!closed) status.textContent = errorText(error);
    } finally {
      busy = false;
      body.disabled = false;
      for (const row of recipients) row.check.disabled = false;
      update();
    }
  }
  const el = h('div', { class: 'modal' },
    h('div', { class: 'modal-header' }, h('div', { class: 'modal-title' }, t('organizer.broadcast')),
      h('button', { class: 'icon-btn', title: t('common.close'), onClick: close }, '×')),
    h('div', { class: 'modal-body' }, body, list, !recipients.length && h('p', { class: 'hint' }, t('sidebar.no_contacts_yet')), status),
    h('div', { class: 'modal-footer' }, h('button', { class: 'btn btn-ghost', onClick: close }, t('common.cancel')), send));
  el.addEventListener('gipny-modal-close', () => { closed = true; body.value = ''; }, { once: true });
  return el;
}
