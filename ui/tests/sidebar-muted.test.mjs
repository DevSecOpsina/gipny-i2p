import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { Window } from 'happy-dom';

const dir = await mkdtemp(join(tmpdir(), 'gipny-sidebar-muted-'));
await build({ configFile: false, logLevel: 'silent', build: {
  outDir: dir, emptyOutDir: false,
  lib: { entry: 'tests/sidebar-muted-entry.ts', formats: ['es'], fileName: () => 'entry.mjs' },
} });
const win = new Window({ url: 'http://localhost/' });
for (const key of ['window', 'document', 'localStorage', 'navigator', 'Node', 'HTMLElement']) {
  Object.defineProperty(globalThis, key, { value: key === 'window' ? win : win[key], configurable: true });
}
const ui = await import(pathToFileURL(join(dir, 'entry.mjs')).href);
ui.setLang('en');
after(async () => { await win.happyDOM.abort(); await rm(dir, { recursive: true, force: true }); });

function fixture(t) {
  const writes = [];
  ui.configureBrowserBackend({ listen: async () => () => {}, invoke: async (command, args) => {
    if (command === 'set_muted') writes.push(args);
    return null;
  } });
  const store = new ui.Store();
  store.contacts.set([{ id: 1, name: 'Alice', sign_pk: 'ab'.repeat(32), dh_pk: 'cd'.repeat(32),
    pinned_at: 1, last_message_at: Date.now(), request: 'none', trust: 0 }]);
  store.groups.set([{ id: 'team', name: 'Team', pinned_at: null }]);
  store.unread.set(new Map([['contact:1', 100], ['group:team', 99]]));
  store.muted.set(new Set(['contact:1']));
  const sidebar = new ui.Sidebar(store, {});
  document.body.replaceChildren(sidebar.el);
  t.after(() => { sidebar.destroy(); ui.configureBrowserBackend(null); });
  const row = key => sidebar.el.querySelector(`[data-list-key="${key}"]`);
  return { store, writes, row };
}

test('muted rows update live and show the capped unread count before the pin', t => {
  const { store, row } = fixture(t);
  const contact = row('contact:1');
  assert.ok(contact.classList.contains('muted'));
  assert.ok(contact.querySelector('.contact-when [aria-label="Muted"] svg'));
  assert.ok(contact.querySelector('.contact-when').textContent.trim());
  assert.equal(contact.querySelector('.contact-badge').textContent, '99+');
  assert.ok(contact.querySelector('.contact-badge + .contact-pin svg'));
  assert.equal(row('group:team').querySelector('.contact-badge').textContent, '99');
  assert.equal(row('group:team').querySelector('.contact-pin'), null);
  const bug = document.querySelector('.bugtracker-contact');
  assert.ok(bug.querySelector('.bugtracker-icon svg'));
  assert.doesNotMatch(contact.textContent + bug.textContent, /\p{Extended_Pictographic}/u);

  store.muted.set(new Set(['group:team']));
  assert.equal(row('contact:1').classList.contains('muted'), false);
  assert.equal(row('contact:1').querySelector('.contact-when svg'), null);
  assert.ok(row('group:team').classList.contains('muted'));
  assert.ok(row('group:team').querySelector('.contact-when svg'));
});

test('row menus persist mute changes for contacts and groups, and contact details updates the row', async t => {
  const { store, writes, row } = fixture(t);
  const tick = () => new Promise(resolve => setImmediate(resolve));
  async function choose(key, label) {
    row(key).dispatchEvent(new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    const item = [...document.querySelectorAll('[role="menuitem"]')].find(button => button.textContent === label);
    assert.ok(item, label);
    item.click();
    await tick();
  }

  await choose('group:team', 'Mute');
  assert.ok(row('group:team').classList.contains('muted'));
  await choose('contact:1', 'Unmute');
  assert.equal(row('contact:1').classList.contains('muted'), false);

  store.refreshContacts = async () => {};
  const modal = new ui.ContactModal(store, {}, 1, () => modal.el.remove());
  document.body.append(modal.el);
  const mute = [...modal.el.querySelectorAll('label')].find(label => label.textContent === 'Mute notifications').querySelector('input');
  assert.equal(mute.checked, false);
  mute.click();
  [...modal.el.querySelectorAll('button')].find(button => button.textContent === 'Save').click();
  await tick();
  assert.ok(row('contact:1').classList.contains('muted'));
  assert.deepEqual(writes, [
    { targetKey: 'group:team', muted: true },
    { targetKey: 'contact:1', muted: false },
    { targetKey: 'contact:1', muted: true },
  ]);
});
