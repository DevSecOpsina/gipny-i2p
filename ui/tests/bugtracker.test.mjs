import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { Window } from 'happy-dom';

const dir = await mkdtemp(join(tmpdir(), 'gipny-bugtracker-'));
await build({ configFile: false, logLevel: 'silent', build: {
  outDir: dir, emptyOutDir: false,
  lib: { entry: 'tests/entry.ts', formats: ['es'], fileName: () => 'entry.mjs' },
} });
const win = new Window({ url: 'http://localhost/' });
for (const key of ['window', 'document', 'localStorage', 'navigator', 'Node', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'File', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  Object.defineProperty(globalThis, key, { value: key === 'window' ? win : win[key], configurable: true });
}
win.__TAURI_INTERNALS__ = {};
const ui = await import(pathToFileURL(join(dir, 'entry.mjs')).href);
ui.setLang('en');
after(async () => { await win.happyDOM.abort(); await rm(dir, { recursive: true, force: true }); });

const tick = () => new Promise(resolve => setTimeout(resolve, 10));
const decoded = ui.decodeCard(ui.BUGTRACKER_CARD);

function harness(seed = []) {
  const contacts = seed.map((c, i) => ({ id: i + 1, sign_pk: c.signPk, dh_pk: c.dhPk, i2p_address: c.i2p_address,
    name: c.name, trust: 0, created_at: 0, last_seen: null, is_bot: false, pinned_at: null,
    last_message_at: null, relay: null, agent_granted: false, request: 'none' }));
  const sent = [];
  ui.mockIPC((cmd, args) => {
    if (cmd === 'list_contacts') return contacts;
    if (cmd === 'list_groups' || cmd === 'list_muted' || cmd === 'get_agent_mode' || cmd === 'list_messages' || cmd === 'list_pinned_contact') return [];
    if (cmd === 'unread_count' || cmd === 'group_unread_count') return 0;
    if (cmd === 'current_version') return '0.5.0-test';
    if (cmd === 'add_contact') {
      const contact = { id: contacts.length + 1, sign_pk: args.signPk, dh_pk: args.dhPk,
        i2p_address: args.i2pAddress, name: args.name, trust: 0, created_at: 0, last_seen: null,
        is_bot: false, pinned_at: null, last_message_at: null, relay: null, agent_granted: false, request: 'outgoing' };
      contacts.push(contact);
      return contact.id;
    }
    if (cmd === 'send_message_paths') { sent.push(args); return 1; }
    return null;
  });
  const store = new ui.Store();
  const app = new ui.App(store);
  return { contacts, sent, store, app };
}

test('the pinned bug tracker card is complete and usable as a contact', () => {
  assert.ok(decoded, 'the built-in card parses');
  assert.match(decoded.signPk, /^[0-9a-f]{64}$/);
  assert.match(decoded.dhPk, /^[0-9a-f]{64}$/);
  assert.equal(ui.validateContact(decoded), null);
});

test('report a bug imports the card and sends a report from a form', async () => {
  const { contacts, sent, store, app } = harness();
  await ui.openBugtracker(store, app);
  await tick();
  assert.equal(contacts.length, 1, 'the full card was imported without manual entry');
  assert.equal(contacts[0].sign_pk, decoded.signPk);
  assert.equal(store.selectedChat.get()?.id, 1);
  const modal = document.querySelector('.modal');
  assert.ok(modal, 'a report form opens instead of the add-contact dialog');
  assert.match(modal.textContent, new RegExp(ui.t('bugtracker.title')));
  const description = modal.querySelector('textarea');
  const send = [...modal.querySelectorAll('button')].find(b => b.textContent === ui.t('bugtracker.send'));
  assert.ok(send);
  send.click();
  await tick();
  assert.equal(sent.length, 0, 'an empty report is not sent');
  description.value = 'The app froze when opening a contact';
  description.dispatchEvent(new win.Event('input'));
  send.click();
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].contactId, 1);
  assert.match(sent[0].body, /The app froze when opening a contact/);
  assert.match(sent[0].body, new RegExp(ui.t('bugtracker.version')));
  app.el.remove();
});

test('an existing bug tracker contact opens the form without importing twice', async () => {
  const { contacts, store, app } = harness([decoded]);
  await ui.openBugtracker(store, app);
  await tick();
  assert.equal(contacts.length, 1);
  assert.equal(store.selectedChat.get()?.id, 1);
  assert.ok(document.querySelector('.modal textarea'));
  app.el.remove();
});
