import { t as tr } from '../localization/i18n';
import { h } from '../../app/view';
import { avatarThumbnail } from './image-file';
import { avatarNames, avatarIndex, avatarPhoto, paintPersonAvatar, isPicked, onAvatarsChanged, paintAvatar, setAvatar } from './avatars';

export function avatarPicker(seed: string, note: string, onError: (e: unknown) => void): HTMLElement {
  const grid = h('div', { class: 'avatar-grid', role: 'listbox' });
  const reset = h('button', { class: 'btn btn-sm btn-ghost' }, tr('avatar_picker.random'));
  const upload = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', hidden: true });
  const choose = h('button', { type: 'button', class: 'btn btn-sm', onClick: () => upload.click() }, tr('avatar_picker.choose_photo'));
  const preview = h('span', { class: 'avatar', role: 'img', 'aria-label': tr('avatar_picker.choose_photo') });
  let edit = 0;
  const select = (index: number | null) => { edit++; void setAvatar(seed, index).catch(onError); };
  upload.addEventListener('change', async () => {
    const file = upload.files?.[0];
    upload.value = '';
    if (!file) return;
    const attempt = ++edit;
    try {
      const photo = await avatarThumbnail(file);
      if (attempt === edit && grid.isConnected) await setAvatar(seed, photo);
    } catch (error) {
      if (attempt === edit && grid.isConnected) onError(error);
    }
  });
  const paint = () => {
    paintPersonAvatar(preview, seed);
    const current = avatarPhoto(seed) ? -1 : avatarIndex(seed);
    grid.replaceChildren(...avatarNames().map((title, i) => {
      const tile = h('button', {
        class: 'avatar avatar-choice' + (i === current ? ' selected' : ''),
        title, 'aria-label': title, role: 'option', 'aria-selected': String(i === current),
        onClick: () => select(i),
      });
      paintAvatar(tile, i);
      return tile;
    }));
    reset.toggleAttribute('disabled', !isPicked(seed));
  };
  reset.addEventListener('click', () => select(null));
  const dispose = onAvatarsChanged(paint);
  queueMicrotask(() => {
    const modal = grid.closest('.modal');
    if (modal) modal.addEventListener('gipny-modal-close', dispose, { once: true });
    else dispose();
  });
  paint();
  return h('div', { class: 'avatar-picker' },
    h('div', { class: 'row avatar-upload' }, preview, choose, upload),
    grid,
    h('div', { class: 'row-between avatar-picker-foot' }, h('div', { class: 'hint' }, note), reset),
  );
}
