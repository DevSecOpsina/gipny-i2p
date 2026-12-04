import { errorText } from '../../app/error-text';
import { t as tr } from '../localization/i18n';
import { save } from '@tauri-apps/plugin-dialog';
import { saveBrowserAttachment } from './browser-download';
import { Api, isTauri, type MediaItem } from '../../app/api';
import { sameTarget, type Store, type ChatTarget } from '../../app/state';
import { h, fmtDate, fmtTime, humanSize, mimeFromName } from '../../app/view';

import { icon } from '../../app/icons';

export interface MediaOptions {
  /** Asks before files are deleted. Without it the gallery only browses. */
  confirm?: (title: string, body: string) => Promise<boolean>;
  /** Start by picking files, biggest first: the storage screen. */
  manage?: boolean;
  /** Local copies were deleted; the opener refreshes what it shows. */
  onChanged?: () => void;
  /** The person jumps to the message: the opener closes whatever it stacked. */
  onOpenInChat?: () => void;
}

/** Who sent the message a file belongs to, named from this profile's contacts. */
function senderName(store: Store, target: ChatTarget, it: MediaItem): string {
  if (it.outgoing) return tr('chat.you');
  if (target.kind === 'contact') return store.contacts.get().find((c) => c.id === target.id)?.name ?? tr('chat.someone');
  const key = it.sender_sign_pk;
  const named = key
    ? store.groupMembers.get().get(target.id as string)?.find((m) => m.sign_pk === key)?.name
      ?? store.contacts.get().find((c) => c.sign_pk === key)?.name
    : undefined;
  return named ?? tr('chat.someone');
}

export class MediaModal {
  el: HTMLElement;
  private store: Store;
  private close: () => void;
  private target: ChatTarget;
  private options: MediaOptions;
  private grid: HTMLElement;
  private status: HTMLElement;
  private closed = false;
  private ownedUrls = new Set<string>();
  private urls = new Map<number, string>();
  private tiles = new Map<number, HTMLElement>();
  private items: MediaItem[] = [];
  private sort: 'date' | 'size';
  private selecting: boolean;
  private selected = new Set<number>();
  private sortDate: HTMLButtonElement;
  private sortSize: HTMLButtonElement;
  private selectBtn: HTMLButtonElement;
  private selectedLabel: HTMLElement;
  private removeBtn: HTMLButtonElement;
  private bar: HTMLElement;
  private loading = false;
  private reloadQueued = false;
  private reloadTimer: number | null = null;
  private expiryTimer: number | null = null;
  private unsubs: Array<() => void> = [];

  constructor(store: Store, target: ChatTarget, close: () => void, options: MediaOptions = {}) {
    this.store = store;
    this.close = close;
    this.target = target;
    this.options = options;
    this.sort = options.manage ? 'size' : 'date';
    this.selecting = !!options.manage && !!options.confirm;

    this.status = h('div', { class: 'hint' }, tr('media.loading'));
    this.grid = h('div', { class: 'media-grid' + (this.selecting ? ' is-selecting' : '') });
    this.sortDate = h('button', { class: 'btn btn-ghost btn-sm', onClick: () => this.setSort('date') }, tr('media.sort_date'));
    this.sortSize = h('button', { class: 'btn btn-ghost btn-sm', onClick: () => this.setSort('size') }, tr('media.sort_size'));
    this.selectBtn = h('button', {
      class: 'btn btn-ghost btn-sm' + (options.confirm ? '' : ' hidden'),
      onClick: () => this.setSelecting(!this.selecting),
    }, tr('media.select'));
    this.selectedLabel = h('span', { class: 'hint', role: 'status' });
    this.removeBtn = h('button', {
      class: 'btn btn-danger btn-sm', disabled: true, onClick: () => void this.removeSelected(),
    }, tr('media.remove_selected'));
    this.bar = h('div', { class: 'media-bar' }, this.selectedLabel, this.removeBtn);
    this.paintControls();

    this.el = h('div', { class: 'modal modal-wide' },
      h('div', { class: 'modal-header' },
        h('div', { class: 'modal-title' }, tr('chat.media_and_files')),
        h('button', { class: 'icon-btn', title: tr('common.close'), onClick: close }, icon('close')),
      ),
      h('div', { class: 'modal-body' },
        h('div', { class: 'media-toolbar' }, this.sortDate, this.sortSize, this.selectBtn),
        this.status,
        this.grid,
        this.bar,
      ),
    );

    // A deleted message takes its files with it, and so does the end of a
    // message's lifetime: re-read the list instead of trusting what was drawn.
    this.unsubs.push(
      store.messages.subscribe(() => this.scheduleReload(), false),
      store.fileArrived.subscribe(() => this.scheduleReload(), false),
    );
    this.el.addEventListener('gipny-modal-close', () => {
      this.closed = true;
      for (const unsubscribe of this.unsubs) unsubscribe();
      this.unsubs = [];
      if (this.reloadTimer !== null) window.clearTimeout(this.reloadTimer);
      if (this.expiryTimer !== null) window.clearTimeout(this.expiryTimer);
      this.reloadTimer = this.expiryTimer = null;
      for (const url of this.ownedUrls) URL.revokeObjectURL(url);
      this.ownedUrls.clear(); this.urls.clear(); this.tiles.clear();
      this.items = []; this.selected.clear();
      this.grid.replaceChildren(); this.status.textContent = '';
    }, { once: true });
    void this.load();
  }

  private paintControls(): void {
    this.sortDate.setAttribute('aria-pressed', String(this.sort === 'date'));
    this.sortSize.setAttribute('aria-pressed', String(this.sort === 'size'));
    this.selectBtn.setAttribute('aria-pressed', String(this.selecting));
    this.selectBtn.textContent = this.selecting ? tr('media.done') : tr('media.select');
    this.grid.classList.toggle('is-selecting', this.selecting);
    this.bar.classList.toggle('hidden', !this.selecting);
    const size = this.items.filter((it) => this.selected.has(it.id)).reduce((sum, it) => sum + it.size, 0);
    this.selectedLabel.textContent = this.selected.size ? tr('media.selected', { n: this.selected.size, size: humanSize(size) }) : '';
    this.removeBtn.disabled = this.selected.size === 0;
  }

  private setSort(sort: 'date' | 'size'): void {
    if (this.sort === sort) return;
    this.sort = sort;
    this.paintControls();
    void this.load();
  }

  private setSelecting(on: boolean): void {
    this.selecting = on;
    if (!on) {
      this.selected.clear();
      for (const tile of this.tiles.values()) this.paintSelection(tile, false);
    }
    this.paintControls();
  }

  private paintSelection(tile: HTMLElement, on: boolean): void {
    tile.classList.toggle('is-selected', on);
    const box = tile.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (box) box.checked = on;
  }

  private toggle(id: number, on: boolean): void {
    if (on) this.selected.add(id); else this.selected.delete(id);
    const tile = this.tiles.get(id);
    if (tile) this.paintSelection(tile, on);
    this.paintControls();
  }

  private scheduleReload(): void {
    if (this.closed || this.reloadTimer !== null) return;
    this.reloadTimer = window.setTimeout(() => { this.reloadTimer = null; void this.load(); }, 250);
  }

  private async load(): Promise<void> {
    if (this.closed) return;
    if (this.loading) { this.reloadQueued = true; return; }
    this.loading = true;
    try {
      const bySize = this.sort === 'size';
      const items = this.target.kind === 'contact'
        ? await Api.listMediaContact(this.target.id as number, 500, bySize)
        : await Api.listMediaGroup(this.target.id as string, 500, bySize);
      if (this.closed) return;
      this.render(items ?? []);
    } catch (e) {
      if (this.closed) return;
      this.status.textContent = tr('chat.load_failed_2') + errorText(e);
    } finally {
      this.loading = false;
      if (this.reloadQueued && !this.closed) { this.reloadQueued = false; void this.load(); }
    }
  }

  /** Draw the list, keeping the tiles (and their decoded previews) of files
   * that are still there and dropping the rest with their picture. */
  private render(items: MediaItem[]): void {
    const previous = new Map(this.items.map(it => [it.id,it]));
    this.items = items.filter(it => !it.expires_at || it.expires_at > Date.now());
    items = this.items;
    const keep = new Set(items.filter(it => previous.get(it.id)?.spoiler === it.spoiler).map(it => it.id));
    for (const [id, tile] of [...this.tiles]) {
      if (keep.has(id)) continue;
      tile.remove(); this.tiles.delete(id); this.selected.delete(id);
      this.revokePreview(id);
    }
    const size = items.reduce((sum, it) => sum + it.size, 0);
    this.status.textContent = items.length === 0
      ? tr('media.no_files_in_this_chat')
      : tr('media.total', { n: items.length, size: humanSize(size) });
    for (const it of items) if (!this.tiles.has(it.id)) this.tiles.set(it.id, this.buildTile(it));
    this.grid.replaceChildren(...items.map((it) => this.tiles.get(it.id)!));
    this.paintControls();
    this.armExpiry();
  }

  /** The gallery must not show a file after its message has expired. */
  private armExpiry(): void {
    if (this.expiryTimer !== null) window.clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    const next = Math.min(...this.items.flatMap((it) => it.expires_at ? [it.expires_at] : []));
    if (!Number.isFinite(next)) return;
    this.expiryTimer = window.setTimeout(() => {
      this.expiryTimer = null;
      if (this.closed) return;
      this.render(this.items.filter((it) => !it.expires_at || it.expires_at > Date.now()));
      void this.load();
    }, Math.min(Math.max(next - Date.now(), 0) + 250, 0x7fffffff));
  }

  private buildTile(it: MediaItem): HTMLElement {
    if (it.spoiler) {
      const label = tr('rich.spoiler');
      const check = h('input', {type:'checkbox',class:'media-check','aria-label':tr('media.select_file',{name:label}),
        onClick:(event: Event) => event.stopPropagation(), onChange:() => this.toggle(it.id,check.checked)});
      return h('div',{class:'media-tile'},check,h('button',{class:'btn btn-ghost',onClick:() => this.openInChat(it)},label));
    }
    const mime = mimeFromName(it.name);
    const isImage = mime.startsWith('image/') && (isTauri || it.size <= 32 * 1024 * 1024);
    const from = senderName(this.store, this.target, it);
    const tile = h('div', {
      class: 'media-tile' + (isImage ? ' is-image' : ''),
      title: `${it.name}\n${from}\n${humanSize(it.size)}\n${fmtDate(it.sent_at)} ${fmtTime(it.sent_at)}`,
    });
    const preview = h('div', { class: 'media-preview' });
    const box = h('input', {
      type: 'checkbox', class: 'media-check', 'aria-label': tr('media.select_file', { name: it.name }),
      onClick: (ev: Event) => ev.stopPropagation(),
      onChange: () => this.toggle(it.id, box.checked),
    }) as HTMLInputElement;
    tile.appendChild(box);
    tile.appendChild(preview);
    tile.appendChild(h('div', { class: 'media-name' }, it.name));
    tile.appendChild(h('div', { class: 'media-from' }, from));
    tile.appendChild(h('div', { class: 'media-sub' },
      h('span', null, humanSize(it.size)),
      h('span', null, fmtDate(it.sent_at)),
    ));
    tile.appendChild(h('div', { class: 'media-actions' },
      h('button', {
        class: 'btn btn-ghost btn-sm',
        onClick: (ev: Event) => { ev.stopPropagation(); this.openInChat(it); },
      }, tr('media.show_in_chat')),
      h('button', {
        class: 'btn btn-ghost btn-sm',
        onClick: async (ev: Event) => {
          ev.stopPropagation();
          try {
            if (!isTauri) {
              if (!this.closed) await saveBrowserAttachment(it.id);
              return;
            }
            const dest = await save({ defaultPath: it.name });
            if (!dest || this.closed) return;
            await Api.saveAttachment(it.id, dest as string);
            this.store.showToast(tr('contact.saved'));
          } catch (e) {
            this.store.showToast(tr('media.save_failed') + errorText(e), true);
          }
        },
      }, tr('common.save')),
    ));
    tile.addEventListener('click', () => {
      if (this.selecting) this.toggle(it.id, !this.selected.has(it.id));
      else this.openInChat(it);
    });
    if (isImage) void this.fillPreview(preview, it.id, mime);
    return tile;
  }

  private async fillPreview(into: HTMLElement, attId: number, mime: string): Promise<void> {
    try {
      const b64 = await Api.loadAttachment(attId);
      if (this.closed || !into.isConnected) return;
      const bytes = Uint8Array.from(atob(b64), (character) => character.charCodeAt(0));
      const blob = new Blob([bytes], { type: mime }); bytes.fill(0);
      const url = URL.createObjectURL(blob); this.ownedUrls.add(url);
      this.urls.set(attId, url);
      const img = h('img', { src: url });
      into.replaceChildren(img);
    } catch {
      if (this.closed) return;
      into.textContent = '⨯';
    }
  }

  private revokePreview(attId: number): void {
    const url = this.urls.get(attId);
    if (!url) return;
    URL.revokeObjectURL(url);
    this.ownedUrls.delete(url); this.urls.delete(attId);
  }

  private async removeSelected(): Promise<void> {
    const ids = [...this.selected];
    const confirm = this.options.confirm;
    if (!ids.length || !confirm) return;
    const size = this.items.filter((it) => this.selected.has(it.id)).reduce((sum, it) => sum + it.size, 0);
    if (!await confirm(tr('media.remove_selected'), tr('media.remove_confirm', { n: ids.length, size: humanSize(size) }))) return;
    if (this.closed) return;
    this.removeBtn.disabled = true;
    try {
      const result = await Api.removeAttachments(ids);
      // Open chats redraw even if this window was closed meanwhile.
      this.store.attachmentsRemoved(result.message_ids);
      this.options.onChanged?.();
      const parts: string[] = [];
      if (result.removed) parts.push(tr('media.removed', { n: result.removed, size: humanSize(result.freed) }));
      if (result.skipped) parts.push(tr('media.not_removed', { n: result.skipped }));
      if (parts.length) this.store.showToast(parts.join(' · '), result.removed === 0);
      if (this.closed) return;
      this.selected.clear();
      await this.load();
    } catch (e) {
      this.store.showToast(tr('media.remove_failed') + errorText(e), true);
    } finally {
      if (!this.closed) this.paintControls();
    }
  }

  private openInChat(it: MediaItem): void {
    const target = this.target;
    if (sameTarget(this.store.selectedChat.get(), target)) {
      this.close();
      this.options.onOpenInChat?.();
      this.store.requestScrollTo(target, it.message_id);
      return;
    }
    // Opened from the storage list: show that chat first, then the message.
    const selecting = this.store.selectChat(target);
    const version = this.store.contentVersion;
    this.close();
    this.options.onOpenInChat?.();
    void selecting.then(() => {
      if (version !== this.store.contentVersion || this.store.view.get() !== 'main') return;
      this.store.requestScrollTo(target, it.message_id);
    }).catch(() => {});
  }
}
