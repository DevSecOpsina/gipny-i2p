import { errorText } from '../../app/error-text';
import { t as tr } from '../localization/i18n';
import { Api, type ChatStorage } from '../../app/api';
import type { App } from '../../app/app';
import type { Store, ChatTarget } from '../../app/state';
import { h, humanSize } from '../../app/view';
import { icon } from '../../app/icons';
import { MediaModal } from './media';

/** How much room the files of each chat take on this device, biggest first.
 * A chat opens its files for picking, so local copies can go while the
 * messages and their text stay. */
export class StorageModal {
  el: HTMLElement;
  private store: Store;
  private app: App;
  private list: HTMLElement;
  private status: HTMLElement;
  private closed = false;

  constructor(store: Store, app: App, close: () => void) {
    this.store = store;
    this.app = app;
    this.status = h('div', { class: 'hint' }, tr('media.loading'));
    this.list = h('div', { class: 'storage-list' });
    this.el = h('div', { class: 'modal modal-wide' },
      h('div', { class: 'modal-header' },
        h('div', { class: 'modal-title' }, tr('storage.title')),
        h('button', { class: 'icon-btn', title: tr('common.close'), onClick: close }, icon('close')),
      ),
      h('div', { class: 'modal-body' },
        h('div', { class: 'hint' }, tr('storage.blurb')),
        this.status,
        this.list,
      ),
    );
    this.el.addEventListener('gipny-modal-close', () => {
      this.closed = true;
      this.list.replaceChildren(); this.status.textContent = '';
    }, { once: true });
    void this.load();
  }

  private chatName(row: ChatStorage): { name: string; target: ChatTarget } | null {
    if (row.contact_id !== null) {
      const contact = this.store.contacts.get().find((c) => c.id === row.contact_id);
      return { name: contact?.name ?? tr('auth.unknown'), target: { kind: 'contact', id: row.contact_id } };
    }
    if (row.group_id !== null) {
      const group = this.store.groups.get().find((g) => g.id === row.group_id);
      return { name: group?.name ?? tr('sidebar.group'), target: { kind: 'group', id: row.group_id } };
    }
    return null;
  }

  private async load(): Promise<void> {
    try {
      const rows = (await Api.chatStorage()) ?? [];
      if (this.closed) return;
      this.render(rows);
    } catch (e) {
      if (this.closed) return;
      this.status.textContent = tr('chat.load_failed_2') + errorText(e);
    }
  }

  private render(rows: ChatStorage[]): void {
    const files = rows.reduce((sum, row) => sum + row.files, 0);
    const bytes = rows.reduce((sum, row) => sum + row.bytes, 0);
    this.status.textContent = rows.length === 0 ? tr('storage.empty') : tr('media.total', { n: files, size: humanSize(bytes) });
    this.list.replaceChildren(...rows.flatMap((row) => {
      const chat = this.chatName(row);
      if (!chat) return [];
      return [h('button', {
        class: 'storage-row',
        onClick: () => this.openChat(chat.target),
      },
        h('span', { class: 'storage-name' }, chat.name),
        h('span', { class: 'storage-size' }, tr('media.total', { n: row.files, size: humanSize(row.bytes) })),
      )];
    }));
  }

  private openChat(target: ChatTarget): void {
    this.app.openModal((close) => new MediaModal(this.store, target, close, {
      manage: true,
      confirm: (title, body) => this.app.confirm(title, body, true),
      onChanged: () => { void this.load(); },
      onOpenInChat: () => this.app.closeModals(),
    }).el);
  }
}
