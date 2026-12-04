import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { Window } from 'happy-dom';

const dir = await mkdtemp(join(tmpdir(), 'gipny-message-controls-'));
await build({ configFile: false, logLevel: 'silent', build: {
  outDir: dir, emptyOutDir: false,
  lib: { entry: 'tests/message-controls-entry.ts', formats: ['es'], fileName: () => 'entry.mjs' },
} });
const win = new Window({ url: 'http://localhost/' });
for (const key of ['window', 'document', 'localStorage', 'navigator', 'Node', 'HTMLElement', 'requestAnimationFrame']) {
  Object.defineProperty(globalThis, key, { value: key === 'window' ? win : win[key], configurable: true });
}
const ui = await import(pathToFileURL(join(dir, 'entry.mjs')).href);
ui.configureBrowserBackend({ invoke: async command => command === 'message_files' ? {} : null, listen: async () => () => {} });
const style = document.createElement('style');
style.textContent = await readFile(new URL('../src/styles.css', import.meta.url), 'utf8');
document.head.append(style);
ui.setLang('en');
after(async () => { await win.happyDOM.abort(); await rm(dir, { recursive: true, force: true }); });

const message = { id: 1, group_id: 'team', outgoing: true, body: 'hello', sent_at: Date.now(), sent: false,
  delivered: false, read: false, contact_id: null, sender_sign_pk: null, expires_at: null, reply_to: null };
const own = 'aa'.repeat(32), peer = 'bb'.repeat(32);
const target = { kind: 'group', id: 'team' }, key = ui.targetKey(target);

function fixture(t) {
  const store = new ui.Store();
  store.identity.set({ card: { sign_pk: own } });
  store.groupMembers.set(new Map([['team', [{ sign_pk: peer, name: 'Alice' }]]]));
  store.selectedChat.set(target);
  const modals = [];
  const chat = new ui.ChatView(store, { openModal(build) { modals.push(build(() => {})); }, closeModals() {} }, target);
  document.body.replaceChildren(chat.el);
  t.after(() => chat.destroy());
  return { store, modals, show: rows => store.messages.set(new Map([[key, rows]])),
    row: id => chat.el.querySelector(`.msg[data-mid="${id}"]`) };
}

test('five delivery states expose their icon and accessible label in each locale', () => {
  try {
    for (const { id } of ui.LANGS) {
      ui.setLang(id);
      for (const [state, flags, mark, label] of [
        ['queued', { read: true }, 'clock', 'chat.queued'],
        ['sent', { sent: true }, 'check', 'chat.sent'],
        ['delivered', { sent: true, delivered: true }, 'checks', 'chat.delivered'],
        ['read', { sent: true, delivered: true, read: true }, 'checks', 'chat.read'],
        ['expired', { delivered: true, read: true, delivery_expired_at: 1 }, 'clock', 'chat.delivery_expired'],
      ]) {
        const el = ui.renderDeliveryState({ ...message, ...flags }, true);
        assert.equal(el.getAttribute('role'), 'img');
        assert.equal(el.dataset.state, state);
        assert.ok(ui.t(label));
        assert.equal(el.getAttribute('aria-label'), ui.t(label));
        assert.equal(el.querySelector('svg').innerHTML, ui.icon(mark).innerHTML);
        assert.equal(el.textContent, state === 'expired' ? ui.t(label) : '');
      }
    }
  } finally { ui.setLang('en'); }
});

test('a local read update redraws only its row and preserves the delivered fallback', t => {
  const { store, show, row } = fixture(t);
  const delivered = { ...message, sent: true, delivered: true };
  const incoming = { ...message, id: 2, outgoing: false };
  store.pinned.set(new Map([[key, [delivered]]]));
  show([delivered, incoming]);
  const before = row(1), neighbor = row(2);
  show([{ ...delivered, read: true }, incoming]);
  assert.notEqual(row(1), before);
  assert.equal(row(2), neighbor);
  const foot = row(1).querySelector('.msg-foot');
  assert.equal(foot.querySelector('.msg-state').dataset.state, 'delivered');
  assert.equal(foot.querySelector('.msg-pin-indicator svg').innerHTML, ui.icon('pin').innerHTML);
  assert.doesNotMatch(foot.textContent, /[✓\p{Extended_Pictographic}]/u);
  assert.equal(neighbor.querySelector('.msg-state'), null);
  show([{ ...delivered, deleted_at: 1, delivery_expired_at: 1 }]);
  assert.equal(row(1).querySelector('[data-state="expired"]').textContent, ui.t('chat.delivery_expired'));
  assert.ok(!row(1).textContent.includes(delivered.body));
});

test('read ticks meet 4.5:1 against the outgoing bubble in both themes', t => {
  const { show, row } = fixture(t);
  const read = { ...message, sent: true, delivered: true, read: true };
  show([read]);
  const bubble = row(1).querySelector('.msg-body'), state = ui.renderDeliveryState(read, true);
  bubble.querySelector('.msg-state').replaceWith(state);
  const luminance = hex => {
    assert.match(hex, /^#[0-9a-f]{6}$/i);
    const [r, g, b] = hex.slice(1).match(/../g).map(channel => {
      const value = parseInt(channel, 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  t.after(() => document.documentElement.removeAttribute('data-theme'));
  for (const theme of ['light', 'dark']) {
    document.documentElement.dataset.theme = theme;
    const fg = luminance(win.getComputedStyle(state).color);
    const bg = luminance(win.getComputedStyle(bubble).backgroundColor);
    assert.ok((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05) >= 4.5, theme);
  }
});

test('six reaction pills share a wrapping row and taps add and remove only my reaction', async t => {
  const { store, show, row, modals } = fixture(t);
  const changes = ui.REACTIONS.map(emoji => ({ outgoing: false, sender_sign_pk: peer, sent_at: Date.now(),
    body: ui.changeBody({ kind: 'reaction', emoji, enabled: true }, 1) }));
  const refresh = () => show([{ ...message, changes: [...changes] }]);
  store.sendMessage = async (_target, body, _paths, _ttl, parent, silent) => {
    assert.equal(parent, message.id);
    assert.equal(silent, true);
    changes.push({ body, outgoing: true, sent_at: Date.now(), sender_sign_pk: null });
  };
  store.refreshInteractionParent = refresh;
  refresh();
  const pills = () => row(1).querySelectorAll('.reaction-row > button.reaction-pill');
  assert.equal(pills().length, 6);
  const rowStyle = win.getComputedStyle(pills()[0].parentElement);
  assert.equal(rowStyle.display, 'flex');
  assert.equal(rowStyle.flexWrap, 'wrap');
  const emoji = ui.REACTIONS[0];
  for (const [index, pressed] of ['false', 'true', 'false'].entries()) {
    const pill = pills()[0];
    assert.equal(pill.getAttribute('aria-pressed'), pressed);
    assert.equal(pill.textContent.trim(), emoji + (pressed === 'true' ? ' 2' : ' 1'));
    assert.equal(!!pill.querySelector('svg'), pressed === 'true');
    if (index === 2) break;
    pill.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    const change = ui.readChange(changes.at(-1).body);
    assert.equal(change.emoji, emoji);
    assert.equal(change.enabled, pressed === 'false');
    assert.equal(change.seq, index + 1);
  }
  assert.equal(modals.length, 0);
});

test('right-click and touch hold open the people list once per gesture without toggling', async t => {
  const { store, show, row, modals } = fixture(t);
  const emoji = ui.REACTIONS[0];
  show([{ ...message, changes: [{ outgoing: false, sender_sign_pk: peer, sent_at: Date.now(),
    body: ui.changeBody({ kind: 'reaction', emoji, enabled: true }, 1) }] }]);
  let toggles = 0;
  store.sendMessage = async () => { toggles++; };
  const pill = row(1).querySelector('.reaction-pill');
  const context = () => pill.dispatchEvent(new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  assert.equal(context(), false);
  assert.equal(modals.length, 1);
  pill.dispatchEvent(new win.PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }));
  await new Promise(resolve => setTimeout(resolve, 510));
  assert.equal(modals.length, 2);
  context();
  pill.dispatchEvent(new win.PointerEvent('pointerup', { bubbles: true, pointerType: 'touch' }));
  pill.dispatchEvent(new win.MouseEvent('click', { bubbles: true, detail: 1 }));
  assert.equal(modals.length, 2);
  assert.equal(modals[1].querySelector('.modal-body').textContent, emoji + ' Alice');
  assert.equal(document.querySelector('.ctx-menu'), null);
  assert.equal(toggles, 0);
});
