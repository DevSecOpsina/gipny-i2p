import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { Window } from 'happy-dom';

const dir = await mkdtemp(join(tmpdir(), 'gipny-nav-'));
await build({ configFile: false, logLevel: 'silent', build: {
  outDir: dir, lib: { entry: 'tests/entry.ts', formats: ['es'], fileName: () => 'entry.mjs' },
} });
const win = new Window({ url: 'http://localhost/', width: 360, height: 740 });
for (const key of ['window', 'document', 'Event', 'Node', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'localStorage', 'navigator', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  Object.defineProperty(globalThis, key, { value: key === 'window' ? win : win[key], configurable: true });
}
win.__TAURI_INTERNALS__ = {};
const { App, Store, mockIPC } = await import(pathToFileURL(join(dir, 'entry.mjs')).href);
mockIPC(() => []);
localStorage.setItem('gipny.setup', 'done');
after(async () => { await win.happyDOM.abort(); await rm(dir, { recursive: true, force: true }); });

function fixture(ctx, width = 360) {
  win.happyDOM.setWindowSize({ width, height: 740 });
  const states = [null];
  let at = 0, pending = false;
  const history = {
    get state() { return states[at]; },
    pushState(state, title) {
      assert.equal(title, '');
      assert.equal(pending, false, 'push waits for pending back()');
      states.splice(++at, Infinity, state);
    },
    back() {
      assert.ok(at > 0 && !pending, 'back only once per owned entry');
      pending = true;
    },
    pop(delta = -1) {
      pending = false;
      at += delta;
      assert.ok(at >= 0 && at < states.length);
      win.dispatchEvent(new win.PopStateEvent('popstate', { state: this.state }));
    },
    settle() { while (pending) this.pop(); },
    get depth() { return at; },
    get pending() { return pending; },
  };
  Object.defineProperty(win, 'history', { configurable: true, value: history });
  const store = new Store();
  store.currentProfile.set('owner');
  store.view.set('main');
  const app = new App(store);
  document.body.append(app.el);
  ctx.after(() => { app.destroy(); history.settle(); });
  const select = (id = 1) => store.selectedChat.set({ kind: 'contact', id });
  const modal = () => app.openModal(() => document.createElement('section'));
  return { history, app, store, select, modal };
}

test('Back closes each dialog, then the chat, with one entry per visible layer', ctx => {
  const { history, app, store, select, modal } = fixture(ctx);
  select();
  const chat = history.state;
  assert.deepEqual(Object.keys(chat), ['gipny']);
  select();
  assert.equal(history.state, chat);
  modal();
  const first = document.activeElement;
  modal();
  assert.equal(history.depth, 3);
  history.pop();
  assert.equal(document.activeElement, first);
  history.pop();
  assert.equal(app.isModalActive(), false);
  assert.equal(history.state, chat);
  assert.equal(store.selectedChat.get().id, 1);
  history.pop();
  assert.equal(store.selectedChat.get(), null);
  assert.equal(history.depth, 0);
});

test('UI closes, immediate reopens and a chat switch consume only their own entries', ctx => {
  const { history, store, select, modal } = fixture(ctx);
  select();
  const closeLower = modal();
  const closeUpper = modal();
  closeLower();
  assert.equal(history.pending, false);
  closeUpper();
  closeUpper();
  const closeNew = modal();
  history.settle();
  assert.equal(history.depth, 2);
  closeNew();
  select(2);
  history.settle();
  assert.equal(history.depth, 1);
  assert.equal(store.selectedChat.get().id, 2);
  history.pop();
  assert.equal(store.selectedChat.get(), null);
});

test('lock and profile view changes drain history and discard obsolete forward entries', ctx => {
  const { history, app, store, select, modal } = fixture(ctx);
  select();
  modal();
  store.coverScreen();
  assert.equal(app.isModalActive(), false);
  history.settle();
  assert.equal(history.depth, 0);
  history.pop(1);
  history.settle();
  assert.equal(history.depth, 0);
  assert.ok(document.getElementById('screen-pass'));
  assert.equal(store.selectedChat.get().id, 1);
  store.screenLocked.set(false);
  assert.equal(history.depth, 1);
  modal();
  store.view.set('profile-select');
  history.settle();
  assert.equal(history.depth, 0);
  assert.equal(app.isModalActive(), false);
});

test('a chat needs history only on the one-pane side of the breakpoint', ctx => {
  const { history, select, modal } = fixture(ctx, 801);
  select();
  assert.equal(history.depth, 0);
  modal();
  assert.equal(history.depth, 1);
  win.happyDOM.setWindowSize({ width: 800, height: 740 });
  history.pop();
  assert.equal(history.depth, 1, 'the revealed chat now needs a Back entry');
  win.happyDOM.setWindowSize({ width: 801, height: 740 });
  history.settle();
  assert.equal(history.depth, 0);
});

test('a foreign current entry and sandbox history errors leave UI controls usable', ctx => {
  const { history, app, modal } = fixture(ctx);
  const close = modal();
  history.pushState({ foreign: true }, '');
  close();
  assert.equal(history.pending, false);
  history.pop();
  history.settle();
  assert.equal(history.depth, 0);
  Object.defineProperty(win, 'history', { configurable: true, get() { throw new Error('sandbox'); } });
  modal()();
  assert.equal(app.isModalActive(), false);
});
