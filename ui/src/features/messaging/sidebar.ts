import { errorText } from '../../app/error-text';
import { t as tr } from '../localization/i18n';
import type { Store, ChatTarget } from '../../app/state';
import { targetKey, sameTarget } from '../../app/state';
import { View, h, avatar, fmtTime } from '../../app/view';
import { Api, type Contact, type ContactFolder, type Group } from '../../app/api';
import { attachContextMenu, ContextMenu, type MenuItem } from './actions';
import type { App } from '../../app/app';
import { AddContactModal } from '../contacts/contact';
import { CreateGroupModal } from '../groups/group';
import { IdentityModal } from '../identity/identity';
import { SettingsModal } from '../settings/settings';
import { AboutModal } from '../settings/about';
import { SearchModal } from './search';
import { organizerPanel, reminderBanner } from './organizer';
import { broadcastModal } from './broadcast';
import { icon } from '../../app/icons';
import { loadAvatarChoices, onAvatarsChanged } from '../identity/avatars';
import { getLocale } from '../localization/i18n';
import { openBugtracker as openBugtrackerReport } from './bug-report';

/** Built-in sections that can be folded, remembered per device. */
type Section = 'groups' | 'requests' | 'contacts';
const FOLDED_KEY = 'gipny:folded-sections';

function loadFolded(): Set<Section> {
  try {
    const raw = localStorage.getItem(FOLDED_KEY);
    return new Set(raw ? JSON.parse(raw) as Section[] : []);
  } catch {
    return new Set();
  }
}

/** "14:02" today, "пн" this week, "12.09" before that. */
function fmtWhen(ts: number | null): string {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return fmtTime(ts);
  if (now.getTime() - ts < 6 * 24 * 3600 * 1000) return d.toLocaleDateString(getLocale(), { weekday: 'short' });
  return d.toLocaleDateString(getLocale(), { day: '2-digit', month: '2-digit' });
}

export class Sidebar extends View {
  el: HTMLElement;
  private listEl: HTMLElement;
  private filter = '';
  private unreadOnly = false;
  private folders: ContactFolder[] = [];
  private folded = loadFolded();

  constructor(private store: Store, private app: App) {
    super();
    this.listEl = h('div', { class: 'contact-list' });

    const me = h('button', { class: 'sidebar-me', title: tr('identity.my_card'), onClick: () => this.myIdentity() });
    const renderMe = () => {
      const name = store.displayName.get() || store.currentProfile.get() || 'gipny';
      me.replaceChildren(
        avatar(name, store.identity.get()?.card.sign_pk ?? name, 'avatar-sm'),
        h('span', { class: 'sidebar-me-name' }, name),
        h('span', { class: 'sidebar-me-qr', 'aria-hidden': 'true' }, icon('qr', 18)),
      );
    };
    renderMe();
    this.sub(store.displayName, renderMe, false);
    this.sub(store.identity, renderMe, false);

    const newBtn = h('button', { class: 'icon-btn icon-btn-accent', title: tr('sidebar.new_chat') }, icon('plus'));
    newBtn.addEventListener('click', () => {
      const r = newBtn.getBoundingClientRect();
      ContextMenu.open(r.left, r.bottom + 4, [
        { label: tr('sidebar.new_contact'), onClick: () => this.addContact() },
        ...([['notebook','organizer.notebook'],['scheduled','organizer.scheduled'],['reminder','organizer.reminders']] as const).map(([section,label]) => ({
          label: tr(label), onClick: () => this.app.openModal(close => organizerPanel(this.store,section,close)),
        })),
        { label: tr('organizer.broadcast'), onClick: () => this.app.openModal(close => broadcastModal(this.store, close)) },
        { label: tr('sidebar.new_group'), onClick: () => this.newGroup() },
        { label: tr('sidebar.new_folder'), onClick: () => void this.newFolder() },
      ]);
    });

    const panelId = 'i2phone-panel';
    const phone = h('button', {
      class: 'sidebar-calls sidebar-link', title: 'i2phone',
      'aria-haspopup': 'dialog', 'aria-expanded': 'false', 'aria-controls': panelId,
    }, icon('phone', 16), 'Calls');
    let handset: HTMLElement | undefined;
    const closePhone = () => {
      handset?.remove();
      handset = undefined;
      phone.setAttribute('aria-expanded', 'false');
      phone.focus();
    };
    phone.addEventListener('click', () => {
      if (handset) {
        handset.hidden = !handset.hidden;
        phone.setAttribute('aria-expanded', String(!handset.hidden));
        if (!handset.hidden) handset.querySelector('button')?.focus();
        return;
      }
      const close = h('button', { class: 'icon-btn', title: tr('common.close'), onClick: closePhone }, icon('close'));
      const minimize = h('button', { class: 'icon-btn', title: tr('sidebar.minimize_phone'), onClick: () => {
        if (handset) handset.hidden = true;
        phone.setAttribute('aria-expanded', 'false');
        phone.focus();
      } }, '−');
      const headingId = 'i2phone-panel-title';
      handset = h('section', {
        id: panelId, class: 'i2phone-panel',
        role: 'dialog', 'aria-modal': 'false', 'aria-labelledby': headingId, 'aria-label': 'i2phone',
      },
        h('header', {}, h('strong', { id: headingId }, 'i2phone'), h('div', { class: 'row' }, minimize, close)),
        h('iframe', { title: 'i2phone', src: 'https://gluckdev.github.io/i2phone/#main',
          allow: 'microphone', referrerpolicy: 'no-referrer' }),
      );
      document.body.appendChild(handset);
      phone.setAttribute('aria-expanded', 'true');
      close.focus();
    });
    this.subs.push(() => handset?.remove());

    const search = h('input', { class: 'sidebar-search', type: 'search', placeholder: tr('sidebar.search_placeholder'), 'aria-label': tr('sidebar.search_placeholder') });
    search.addEventListener('input', () => { this.filter = search.value.trim().toLowerCase(); this.renderList(); });

    const unreadFilter = h('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-pressed': 'false',
      onClick: () => {
        this.unreadOnly = !this.unreadOnly;
        unreadFilter.setAttribute('aria-pressed', String(this.unreadOnly));
        this.renderList();
      } }, tr('organizer.unread'));
    const reminders = reminderBanner(store);
    this.subs.push(reminders.dispose);
    this.el = h('nav', { class: 'sidebar', 'aria-label': tr('forward.contacts') },
      h('div', { class: 'sidebar-header' },
        me,
        h('div', { class: 'row sidebar-actions' },
          newBtn,
          h('button', { class: 'icon-btn', title: tr('sidebar.search_messages'), onClick: () => this.search() }, icon('search')),
          h('button', { class: 'icon-btn', title: tr('sidebar.settings'), onClick: () => this.settings() }, icon('settings')),
        ),
      ),
      h('div', { class: 'sidebar-search-wrap' }, search, unreadFilter),
      phone,
      reminders.el,
      this.listEl,
      h('button', { type: 'button', class: 'bugtracker-contact', onClick: () => this.openBugtracker() },
        h('span', { class: 'bugtracker-icon', 'aria-hidden': 'true' }, icon('bug', 24)),
        h('span', { class: 'bugtracker-info' },
          h('span', { class: 'bugtracker-title' }, tr('sidebar.bugtracker')),
          h('span', { class: 'bugtracker-sub' }, tr('sidebar.report_bug')),
        ),
      ),
      h('div', { class: 'sidebar-footer' },
        h('button', { class: 'sidebar-link', onClick: () => this.about() }, icon('shield', 16), tr('sidebar.about')),
        h('button', { class: 'icon-btn', title: tr('sidebar.lock'), onClick: () => this.store.lock() }, icon('lock', 18)),
      ),
    );
    this.sub(store.contacts, () => this.renderList());
    this.sub(store.groups, () => this.renderList(), false);
    this.sub(store.groupMembers, () => {
      if (store.contacts.get().some(c => c.request === 'incoming' && c.trust !== 2)) this.renderList();
    }, false);
    this.sub(store.selectedChat, () => this.renderList(), false);
    this.sub(store.peerOnline, () => this.renderList(), false);
    this.sub(store.unread, () => this.renderList(), false);
    this.sub(store.muted, () => this.renderList(), false);
    void Api.getContactFolders().then((f) => { this.folders = f; this.renderList(); });
    this.subs.push(onAvatarsChanged(() => { renderMe(); this.renderList(); }));
    this.subs.push(loadAvatarChoices());
  }

  // ── list ────────────────────────────────────────────────────────────────

  private matches(name: string): boolean {
    return !this.filter || name.toLowerCase().includes(this.filter);
  }

  focusItem(key: string): void {
    const item = Array.from(this.listEl.querySelectorAll<HTMLElement>('[data-list-key]')).find(el => el.dataset.listKey === key);
    (item ?? this.el.querySelector<HTMLElement>('.sidebar-me'))?.focus({ preventScroll: true });
  }

  private renderList(): void {
    const previous = document.activeElement;
    const focusKey = previous instanceof HTMLElement && this.listEl.contains(previous) ? previous.dataset.listKey : undefined;
    this.listEl.replaceChildren();
    const contacts = this.store.contacts.get();
    const groups = this.store.groups.get().filter((g) => this.matches(g.name));

    if (this.unreadOnly) {
      const unread = this.store.unread.get();
      for (const g of groups) if (unread.get('group:' + g.id)) this.listEl.append(this.groupRow(g));
      for (const c of contacts) {
        if (c.request !== 'incoming' && this.matches(c.name) && unread.get('contact:' + c.id)) this.listEl.append(this.contactRow(c));
      }
      if (!this.listEl.childElementCount) this.listEl.append(h('div', { class: 'list-empty', role: 'status' }, tr('sidebar.nothing_found')));
      if (focusKey) this.focusItem(focusKey);
      return;
    }

    if (groups.length > 0) {
      this.section('groups', tr('forward.groups'), groups.length, groups.map((g) => this.groupRow(g)));
    }

    const requests = contacts.filter((c) => c.request === 'incoming' && c.trust !== 2 && this.matches(c.name));
    if (requests.length > 0) {
      this.section('requests', tr('sidebar.requests'), requests.length, requests.map((c) => this.requestRow(c)));
    }

    const known = contacts.filter((c) => c.request !== 'incoming');
    const byId = new Map(known.map((c) => [c.id, c]));
    const inFolder = new Set<number>();
    for (const f of this.folders) {
      const members = f.contacts.map((id) => byId.get(id)).filter((c): c is Contact => !!c);
      members.forEach((c) => inFolder.add(c.id));
      const shown = members.filter((c) => this.matches(c.name));
      if (this.filter && shown.length === 0) continue;
      this.folderBlock(f, shown);
    }

    const rest = known.filter((c) => !inFolder.has(c.id) && this.matches(c.name));
    if (known.length === 0 && !this.filter) {
      this.listEl.appendChild(h('div', { class: 'list-empty' },
        h('div', { class: 'list-empty-title' }, tr('sidebar.no_contacts_yet')),
        h('div', { class: 'list-empty-sub' }, tr('sidebar.ask_for_someone_s_contact_card_and_add')),
        h('button', { class: 'btn btn-sm', 'data-list-key': 'add', onClick: () => this.addContact() }, tr('contact.add_contact')),
      ));
    } else if (rest.length > 0 || !this.filter) {
      const title = this.folders.length > 0 ? tr('sidebar.unfiled') : tr('forward.contacts');
      this.section('contacts', title, rest.length, rest.map((c) => this.contactRow(c)));
    }
    if (this.filter && this.listEl.childElementCount === 0) {
      this.listEl.appendChild(h('div', { class: 'list-empty', role: 'status' }, h('div', { class: 'list-empty-title' }, tr('sidebar.nothing_found'))));
    }
    if (focusKey) this.focusItem(focusKey);
  }

  private header(key: string, title: string, count: number, folded: boolean, onToggle: () => void, menu?: () => MenuItem[]): HTMLElement {
    const toggle = h('button', { class: 'section-toggle', type: 'button', 'data-list-key': key,
      'aria-expanded': String(!folded), disabled: !!this.filter, onClick: onToggle },
      h('span', { class: 'section-chevron', 'aria-hidden': 'true' }, '▾'),
      h('span', { class: 'section-title', title }, title),
      h('span', { class: 'section-count' }, String(count)),
    );
    const el = h('div', { class: 'section-label' + (folded ? ' folded' : '') }, toggle);
    if (menu) {
      const more = h('button', { class: 'icon-btn section-more', 'data-list-key': key + '-menu', title: tr('sidebar.folder_actions') }, icon('more', 16));
      more.addEventListener('click', (e) => {
        e.stopPropagation();
        const r = more.getBoundingClientRect();
        ContextMenu.open(r.left, r.bottom + 4, menu());
      });
      el.appendChild(more);
      attachContextMenu(el, () => menu());
    }
    return el;
  }

  private section(key: Section, title: string, count: number, rows: HTMLElement[]): void {
    // A search shows everything it found, folded or not.
    const folded = this.folded.has(key) && !this.filter;
    this.listEl.appendChild(this.header(key, title, count, folded, () => {
      if (this.folded.has(key)) this.folded.delete(key); else this.folded.add(key);
      try { localStorage.setItem(FOLDED_KEY, JSON.stringify([...this.folded])); } catch { /* per-device nicety */ }
      this.renderList();
    }));
    if (!folded) rows.forEach((r) => this.listEl.appendChild(r));
  }

  private folderBlock(f: ContactFolder, members: Contact[]): void {
    const folded = f.collapsed && !this.filter;
    this.listEl.appendChild(this.header('folder-' + f.id, f.name, members.length, folded, () => {
      f.collapsed = !f.collapsed;
      this.saveFolders();
    }, () => [
      { label: tr('sidebar.rename'), onClick: () => void this.renameFolder(f) },
      { label: tr('sidebar.delete_folder'), danger: true, onClick: () => void this.deleteFolder(f) },
    ]));
    if (folded) return;
    if (members.length === 0) {
      this.listEl.appendChild(h('div', { class: 'folder-empty' }, tr('sidebar.empty_move_a_contact_here_using_their_menu')));
    }
    members.forEach((c) => this.listEl.appendChild(this.contactRow(c)));
  }

  private rowShell(target: ChatTarget, pinned: boolean, pic: HTMLElement, name: string, sub: string, when: number | null): HTMLElement {
    const key = targetKey(target);
    const u = this.store.unread.get().get(key) ?? 0;
    const muted = this.store.muted.get().has(key);
    const active = sameTarget(this.store.selectedChat.get(), target);
    pic.setAttribute('aria-hidden', 'true');
    return h('button', {
      type: 'button', 'data-list-key': key, 'aria-current': active ? 'true' : undefined,
      class: 'contact' + (active ? ' active' : '') + (pinned ? ' pinned' : '') + (u > 0 ? ' has-unread' : '') + (muted ? ' muted' : ''),
      onClick: () => this.store.selectChat(target).catch(error => this.store.showToast(errorText(error), true)),
    },
      pic,
      h('span', { class: 'contact-info' },
        h('span', { class: 'contact-top' },
          h('span', { class: 'contact-name', title: name }, name),
          h('span', { class: 'contact-when' },
            muted && h('span', { role: 'img', 'aria-label': tr('sidebar.muted'), title: tr('sidebar.muted') }, icon('bell-off', 14)),
            fmtWhen(when),
          ),
        ),
        h('span', { class: 'contact-bottom' },
          h('span', { class: 'contact-sub', title: sub }, sub),
          u > 0 && h('span', { class: 'contact-badge' }, u > 99 ? '99+' : String(u)),
          pinned && h('span', { class: 'contact-pin', role: 'img', 'aria-label': tr('sidebar.pinned'), title: tr('sidebar.pinned') }, icon('pin', 14)),
        ),
      ),
    );
  }

  private groupRow(g: Group): HTMLElement {
    const target: ChatTarget = { kind: 'group', id: g.id };
    const pinned = g.pinned_at != null;
    const row = this.rowShell(target, pinned, avatar(g.name, g.id, 'avatar-group', false), g.name, tr('sidebar.group'), g.last_message_at ?? null);
    attachContextMenu(row, () => this.chatMenu(target, pinned));
    return row;
  }

  private contactRow(c: Contact): HTMLElement {
    const target: ChatTarget = { kind: 'contact', id: c.id };
    const pinned = c.pinned_at != null;
    const online = this.store.peerOnline.get().has(c.id);
    const lost = this.store.lostForDays(c);
    const sub = c.request === 'outgoing' ? tr('sidebar.awaiting_approval')
      : online ? tr('sidebar.online')
      : lost != null ? tr('sidebar.unreachable_for_days', { p0: (lost) })
      : c.is_bot ? tr('sidebar.bot')
      : c.trust === 1 ? tr('sidebar.verified_contact')
      : tr('sidebar.offline');
    const pic = h('span', { class: 'avatar-wrap' }, avatar(c.name, c.sign_pk), online && h('span', { class: 'presence' }));
    const row = this.rowShell(target, pinned, pic, c.name, sub, c.last_message_at);
    if (online) row.querySelector('.contact-sub')?.classList.add('online');
    attachContextMenu(row, () => [...this.chatMenu(target, pinned), ...this.folderMenu(c)]);
    return row;
  }

  private requestRow(c: Contact): HTMLElement {
    const members = this.store.groupMembers.get();
    const groups = this.store.groups.get()
      .filter(g => members.get(g.id)?.some(member => !member.is_self && member.sign_pk === c.sign_pk))
      .map(g => g.name);
    const act = (op: () => Promise<void>, done: string) => (ev: Event) => {
      ev.stopPropagation();
      op().then(() => {
        this.store.showToast(done);
        return this.store.refreshContacts();
      }).catch((e: unknown) => this.store.showToast(errorText(e), true));
    };
    return h('div', { class: 'contact request' },
      avatar(c.name, c.sign_pk),
      h('div', { class: 'contact-info' },
        h('div', { class: 'contact-name' }, c.name),
        h('div', { class: 'contact-sub' }, tr('sidebar.wants_to_add_you_as_a_contact')),
        groups.length > 0 && h('div', { class: 'contact-sub request-groups' },
          tr('sidebar.groups_in_common', { groups: groups.join(', ') })),
        h('div', { class: 'request-actions' },
          h('button', { class: 'btn btn-sm', 'data-list-key': 'accept-' + c.id, onClick: act(() => Api.acceptContactRequest(c.id), tr('sidebar.added', { p0: (c.name) })) }, tr('sidebar.accept')),
          h('button', { class: 'btn btn-sm btn-ghost', 'data-list-key': 'decline-' + c.id, onClick: act(() => Api.declineContactRequest(c.id), tr('sidebar.request_declined')) }, tr('sidebar.decline')),
          h('button', {
            class: 'icon-btn', 'data-list-key': 'block-' + c.id, title: tr('sidebar.block_contact'),
            onClick: act(() => Api.updateContact(c.id, c.name, 2), tr('sidebar.blocked', { p0: (c.name) })),
          }, icon('block', 16)),
        ),
      ),
    );
  }

  private chatMenu(target: ChatTarget, pinned: boolean): MenuItem[] {
    const muted = this.store.muted.get().has(targetKey(target));
    return [{
      label: tr('organizer.mark_unread'), onClick: async () => {
        const version = this.store.contentVersion;
        try {
          await Api.markUnread(target.kind === 'contact' ? target.id : null, target.kind === 'group' ? target.id : null);
          if (this.store.contentVersion !== version) return;
          const key = targetKey(target);
          this.store.unread.update(m => new Map(m).set(key, Math.max(1, m.get(key) ?? 0)));
        } catch (error) { this.store.showToast(errorText(error), true); }
      },
    }, {
      label: muted ? tr('sidebar.unmute') : tr('sidebar.mute'),
      onClick: () => this.store.toggleMute(target, !muted).catch((e) => this.store.showToast(errorText(e), true)),
    }, {
      label: pinned ? tr('chat.unpin') : tr('sidebar.pin_to_top'),
      onClick: () => {
        const op = pinned ? this.store.unpinChat(target) : this.store.pinChat(target);
        op.catch((e: unknown) => this.store.showToast(errorText(e), true));
      },
    }];
  }

  // ── folders ─────────────────────────────────────────────────────────────

  private folderMenu(c: Contact): MenuItem[] {
    const current = this.folders.find((f) => f.contacts.includes(c.id));
    const items: MenuItem[] = this.folders
      .filter((f) => f !== current)
      .map((f) => ({ label: tr('sidebar.move_to', { p0: (f.name) }), onClick: () => this.moveTo(c.id, f) }));
    items.push({ label: tr('sidebar.new_folder_2'), onClick: () => void this.newFolder(c.id) });
    if (current) items.push({ label: tr('sidebar.remove_from', { p0: (current.name) }), onClick: () => this.moveTo(c.id, null) });
    return items;
  }

  private moveTo(contactId: number, folder: ContactFolder | null): void {
    for (const f of this.folders) f.contacts = f.contacts.filter((id) => id !== contactId);
    if (folder) {
      folder.contacts.push(contactId);
      folder.collapsed = false;
    }
    this.saveFolders();
  }

  private async newFolder(withContact?: number): Promise<void> {
    const name = await this.app.prompt(tr('sidebar.new_folder'), tr('sidebar.name'), '', tr('group.create'));
    if (!name) return;
    const folder: ContactFolder = { id: `f-${Date.now().toString(36)}`, name, collapsed: false, contacts: [] };
    this.folders.push(folder);
    if (withContact != null) this.moveTo(withContact, folder); else this.saveFolders();
  }

  private async renameFolder(f: ContactFolder): Promise<void> {
    const name = await this.app.prompt(tr('sidebar.rename_folder'), tr('sidebar.name'), f.name);
    if (!name) return;
    f.name = name;
    this.saveFolders();
  }

  private async deleteFolder(f: ContactFolder): Promise<void> {
    if (!await this.app.confirm(tr('sidebar.delete_folder'), tr('sidebar.folder_will_be_removed_contacts_stay_in_your', { p0: (f.name) }), true)) return;
    this.folders = this.folders.filter((x) => x !== f);
    this.saveFolders();
  }

  private saveFolders(): void {
    this.renderList();
    Api.setContactFolders(this.folders).catch((e: unknown) => this.store.showToast(errorText(e), true));
  }

  // ── modals ──────────────────────────────────────────────────────────────

  private addContact(): void {
    this.app.openModal((close) => new AddContactModal(this.store, close).el);
  }

  private newGroup(): void {
    if (this.store.contacts.get().length === 0) {
      this.store.showToast(tr('sidebar.need_contact_for_folder'), true);
      return;
    }
    this.app.openModal((close) => new CreateGroupModal(this.store, close).el);
  }

  private myIdentity(): void {
    this.app.openModal((close) => new IdentityModal(this.store, close).el);
  }

  private settings(): void {
    this.app.openModal((close) => new SettingsModal(this.store, this.app, close).el);
  }

  private about(): void {
    this.app.openModal((close) => new AboutModal(close).el);
  }

  private openBugtracker(): void {
    void openBugtrackerReport(this.store, this.app);
  }

  private search(): void {
    this.app.openModal((close) => new SearchModal(this.store, close).el);
  }
}
