import type { App } from '../../app/app';
import type { GroupMember, Message } from '../../app/api';
import { icon } from '../../app/icons';
import { h } from '../../app/view';
import { t } from '../localization/i18n';
import { type Change, type RichMessage, interactions, REACTIONS, voteStamp } from './rich-message';

export function chooseMember(app: App, members: GroupMember[], select: (member: GroupMember) => void): void {
  app.openModal(close => h('div', { class: 'modal' },
    h('div', { class: 'modal-header' }, h('h2', { class: 'modal-title' }, t('rich.mention')),
      h('button', { class: 'btn btn-ghost', onClick: close }, t('common.close'))),
    h('div', { class: 'modal-body stack' }, ...members.filter(m => !m.is_self).map(m =>
      h('button', { class: 'btn btn-ghost', onClick: () => { close(); select(m); } }, m.name)))));
}

export function composeCard(app: App, kind: 'poll' | 'checklist', send: (card: RichMessage) => Promise<void>): void {
  app.openModal(close => {
    const title = h('input', { class: 'input', required: true, maxlength: 200 });
    const options = h('textarea', { class: 'input', required: true, rows: 5, maxlength: 4823 });
    const save = h('button', { class: 'btn', type: 'submit', disabled: true }, t('rich.create'));
    const error = h('div', { class: 'err', role: 'status' });
    const items = () => options.value.split('\n').map(s => s.trim()).filter(Boolean);
    const validate = () => {
      const v = items();
      save.disabled = !title.value.trim() || v.length < (kind === 'poll' ? 2 : 1) || v.length > 24 || v.some(s => s.length > 200);
    };
    title.oninput = validate; options.oninput = validate;
    return h('form', { class: 'modal', onSubmit: async (ev: Event) => {
      ev.preventDefault();
      if (save.disabled) return;
      save.disabled = true;
      try { await send({ kind, title: title.value.trim(), items: items() }); close(); }
      catch (e) { error.textContent = String(e); validate(); }
    } },
      h('div', { class: 'modal-header' }, h('h2', { class: 'modal-title' }, t(kind === 'poll' ? 'rich.poll' : 'rich.checklist'))),
      h('div', { class: 'modal-body stack' }, h('label', null, t('rich.title'), title),
        h('label', null, t('rich.options'), options), error),
      h('div', { class: 'modal-footer' }, h('button', { class: 'btn btn-ghost', type: 'button', onClick: close }, t('common.cancel')), save));
  });
}

function reactionPill(emoji: string, people: string[], mine: boolean, toggle: (ev: Event) => Promise<void>, app: App): HTMLButtonElement {
  let timer: number | undefined;
  let opened = false;
  const cancel = () => { window.clearTimeout(timer); timer = undefined; };
  const showPeople = () => {
    cancel();
    if (opened || !button.isConnected) return;
    opened = true;
    app.openModal(close => h('div', { class: 'modal' },
      h('div', { class: 'modal-header' }, h('h2', { class: 'modal-title' }, t('rich.reactions'))),
      h('div', { class: 'modal-body' }, ...people.map(name => h('div', null, emoji, ' ', name))),
      h('div', { class: 'modal-footer' }, h('button', { class: 'btn', onClick: close }, t('common.close')))));
  };
  let startX = 0, startY = 0;
  const button = h('button', { class: 'reaction-pill', type: 'button', title: people.join(', '), 'aria-pressed': String(mine),
    onClick: (ev: MouseEvent) => { if (!opened || ev.detail === 0) void toggle(ev); },
    onKeyDown: () => { opened = false; },
    onContextMenu: (ev: MouseEvent) => { ev.preventDefault(); ev.stopPropagation(); showPeople(); },
    onPointerDown: (ev: PointerEvent) => {
      cancel();
      opened = false;
      if (ev.pointerType !== 'touch') return;
      ev.stopPropagation();
      startX = ev.clientX; startY = ev.clientY;
      timer = window.setTimeout(showPeople, 480);
    },
    onPointerMove: (ev: PointerEvent) => {
      if (Math.abs(ev.clientX - startX) > 8 || Math.abs(ev.clientY - startY) > 8) cancel();
    },
    onPointerUp: cancel, onPointerLeave: cancel, onPointerCancel: cancel,
  }, mine && icon('check', 12), emoji, ' ', String(people.length));
  return button;
}

export function cardControls(m: Message, card: RichMessage | null, author: string, own: string, peer: string,
  display: (id: string) => string, apply: (change: Change, seq: number) => Promise<void>, app: App): HTMLElement {
  const state = interactions(card, m.changes ?? [], author, own, peer);
  const panel = h('div', { class: 'rich-controls' });
  const act = (change: Change) => async (ev: Event) => {
    const button = ev.currentTarget as HTMLButtonElement;
    button.disabled = true;
    try { await apply(change, state.seq + 1); }
    finally { button.disabled = false; }
  };
  if (card?.kind === 'poll' || card?.kind === 'checklist') {
    const poll = card.kind === 'poll';
    const options = h('div', { class: 'stack', role: 'group', 'aria-label': card.title });
    panel.append(h('div', { class: 'hint' }, t(poll ? 'rich.poll' : 'rich.checklist')), h('strong', null, card.title), options);
    for (const [i, label] of card.items.entries()) {
      const checked = poll ? state.votes.get(own)?.item === i : state.checks.get(i)?.enabled === true;
      const count = [...state.votes.values()].filter(v => v.item === i).length;
      options.append(h('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-pressed': String(checked),
        disabled: !own || (poll && state.closed), onClick: act(poll ? { kind: 'vote', item: i } : { kind: 'check', item: i, enabled: !checked }) },
        checked ? '✓ ' : '', label, poll ? ' · ' + count : ''));
    }
    if (poll && state.closed) panel.append(h('div', { class: 'hint' }, t('rich.closed')));
    if (poll && !state.closed && m.outgoing) panel.append(h('button', { class: 'btn btn-sm btn-ghost', onClick:
      act({ kind: 'close', votes: [...state.votes].map(([actor, vote]) => voteStamp(actor, vote)) }) }, t('rich.close_poll')));
  }
  if (!state.reactions.size) return panel;
  const row = h('div', { class: 'reaction-row' });
  for (const emoji of REACTIONS) {
    const reactions = state.reactions.get(emoji);
    if (!reactions) continue;
    const people = [...reactions].filter(([, op]) => op.enabled).map(([actor]) => display(actor));
    if (!people.length) continue;
    const mine = reactions.get(own)?.enabled === true;
    row.append(reactionPill(emoji, people, mine, act({ kind: 'reaction', emoji, enabled: !mine }), app));
  }
  if (row.childElementCount) panel.append(row);
  return panel;
}
