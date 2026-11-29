/** The pinned report contact is a complete v3 card, not a bare I2P address.
 * Importing the whole card is what makes the bug tracker usable: a destination
 * on its own cannot establish a session or receive a reply. */
import { Api, type Contact } from '../../app/api';
import { errorText } from '../../app/error-text';
import { h } from '../../app/view';
import { icon } from '../../app/icons';
import type { App } from '../../app/app';
import type { Store } from '../../app/state';
import { t, getLocale } from '../localization/i18n';
import { ContactImport, parseContactImport } from '../contacts/contact-import';

export const BUGTRACKER_CARD = 'gipny:v3:AwZjN5KVFwO5s40WLLm0s2oP_EIukjZzOOlIz8lAScK21YYs7ixctfKjqWFxAsdOIaq_9Q_Zc5GpVE8MSIOZ_EeaH5UOGjm1rmMpfJD1hbL23gpP4T4TA4f0ApRPcwyKwHxuqW8jiMRP5wHiHVdZ4ilL5JrP8-DbmINqZgICOKrPBUdMdWNrBLbJJQ';

/** Open the report contact and a form that actually sends a report. No manual
 * card entry: the contact is imported from the built-in card when missing. */
export async function openBugtracker(store: Store, app: App): Promise<void> {
  const card = parseContactImport(BUGTRACKER_CARD);
  if (!card) { store.showToast(t('bugtracker.invalid_card'), true); return; }

  let contact = (await Api.listContacts()).find((c) => c.sign_pk.toLowerCase() === card.signPk.toLowerCase());
  if (!contact) {
    const importer = new ContactImport(store, () => {});
    try {
      await importer.add(card);
      contact = (await Api.listContacts()).find((c) => c.sign_pk.toLowerCase() === card.signPk.toLowerCase());
    } catch (error) {
      store.showToast(t('bugtracker.add_failed') + errorText(error), true);
      return;
    } finally {
      importer.close();
    }
  }
  if (!contact) { store.showToast(t('bugtracker.add_failed'), true); return; }

  const target = contact;
  store.selectChat({ kind: 'contact', id: target.id });
  app.openModal((close) => new BugReportModal(store, target, close).el);
}

export class BugReportModal {
  el: HTMLElement;
  constructor(store: Store, contact: Contact, close: () => void) {
    const description = h('textarea', {
      class: 'textarea', rows: '8', placeholder: t('bugtracker.description'),
      'aria-label': t('bugtracker.description'), maxlength: '8000',
    }) as HTMLTextAreaElement;
    const diagnostics = h('div', { class: 'card-block' }, '…');
    void Api.currentVersion().then((version) => {
      diagnostics.textContent = [
        `${t('bugtracker.version')}: ${version || t('identity.unavailable')}`,
        `${t('bugtracker.platform')}: ${navigator.userAgent}`,
        `${t('bugtracker.language')}: ${getLocale()}`,
        `${t('bugtracker.time')}: ${new Date().toISOString()}`,
      ].join('\n');
    }).catch(() => { diagnostics.textContent = t('identity.unavailable'); });

    const error = h('div', { class: 'err', style: { minHeight: '14px' } });
    const send = h('button', { class: 'btn' }, t('bugtracker.send')) as HTMLButtonElement;
    send.addEventListener('click', () => {
      const text = description.value.trim();
      if (!text) { error.textContent = t('bugtracker.description_required'); return; }
      send.disabled = true;
      void (async () => {
        try {
          await store.sendMessage({ kind: 'contact', id: contact.id }, `${text}\n\n---\n${diagnostics.textContent}`);
          store.showToast(t('bugtracker.sent'));
          close();
        } catch (e) {
          error.textContent = t('bugtracker.failed') + errorText(e);
          send.disabled = false;
        }
      })();
    });

    this.el = h('div', { class: 'modal' },
      h('div', { class: 'modal-header' },
        h('div', { class: 'modal-title' }, t('bugtracker.title')),
        h('button', { class: 'icon-btn', title: t('common.close'), onClick: close }, icon('close')),
      ),
      h('div', { class: 'modal-body' },
        h('div', { class: 'field' }, h('label', null, t('bugtracker.description')), description),
        h('div', { class: 'card-label' }, t('bugtracker.diagnostics')),
        diagnostics,
        error,
      ),
      h('div', { class: 'modal-footer' },
        h('button', { class: 'btn btn-ghost', onClick: close }, t('common.cancel')),
        send,
      ),
    );
  }
}
