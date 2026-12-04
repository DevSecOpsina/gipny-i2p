import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { Window } from 'happy-dom';

const dir = await mkdtemp(join(tmpdir(), 'gipny-viewer-'));
await build({ configFile: false, logLevel: 'silent', build: {
  outDir: dir, emptyOutDir: false,
  lib: { entry: 'src/features/messaging/image-viewer.ts', formats: ['es'], fileName: () => 'viewer.mjs' },
} });
const win = new Window({ url: 'http://localhost/', settings: { disableCSSFileLoading: true } });
for (const key of ['window', 'document', 'Node', 'localStorage']) {
  Object.defineProperty(globalThis, key, { value: key === 'window' ? win : win[key], configurable: true });
}
localStorage.setItem('gipny.lang', 'en');
const { openImageViewer } = await import(pathToFileURL(join(dir, 'viewer.mjs')).href);
after(async () => { await win.happyDOM.abort(); await rm(dir, { recursive: true, force: true }); });

function fixture(t, start = 0, load = async image => 'blob:' + image.name) {
  const names = ['one.jpg', 'two.png', 'three.webp'];
  let panel, close;
  const saved = [];
  const app = { openModal(build, cleanup) {
    close = () => { if (panel.isConnected) { cleanup(); panel.remove(); } };
    panel = build(close);
    document.body.append(panel);
    return close;
  } };
  openImageViewer(app, names.map(name => ({ name })), start, load, image => saved.push(image.name));
  t.after(close);
  const stage = panel.querySelector('.zoom-stage'), img = stage.querySelector('img');
  stage.getBoundingClientRect = () => ({ left: 10, top: 20, width: 300, height: 200 });
  stage.setPointerCapture = () => {};
  Object.defineProperties(stage, { clientWidth: { value: 300 }, clientHeight: { value: 200 } });
  Object.defineProperties(img, { offsetWidth: { value: 300 }, offsetHeight: { value: 160 } });
  const pointer = (type, id, x, y, pointerType = 'touch') => stage.dispatchEvent(new win.PointerEvent(type,
    { pointerId: id, clientX: x, clientY: y, button: 0, pointerType, bubbles: true }));
  const swipe = (dx, dy) => {
    pointer('pointerdown', 1, 130, 80);
    pointer('pointermove', 1, 130 + dx, 80 + dy);
    pointer('pointerup', 1, 130 + dx, 80 + dy);
  };
  const key = key => panel.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  return { panel, stage, img, saved, pointer, swipe, key, close,
    counter: () => panel.querySelector('.zoom-count').textContent,
    transform: () => img.style.transform.match(/-?\d+(?:\.\d+)?/g).map(Number) };
}

test('pinch follows the midpoint and clamps at 1× and 6×, then a remaining finger pans within image bounds', t => {
  const { pointer, transform, counter, panel } = fixture(t);
  pointer('pointerdown', 1, 170, 120);
  pointer('pointerdown', 2, 190, 120);
  pointer('pointermove', 2, 210, 120);
  assert.deepEqual(transform(), [-10, 0, 2]);
  pointer('pointermove', 2, 330, 120);
  assert.deepEqual(transform(), [-30, 0, 6]);
  pointer('pointermove', 2, 172, 120);
  assert.deepEqual(transform(), [0, 0, 1]);
  pointer('pointermove', 2, 210, 120);
  pointer('pointerup', 2, 210, 120);
  pointer('pointermove', 1, -500, 900);
  assert.deepEqual(transform(), [-150, 60, 2]);
  pointer('pointermove', 1, 500, -900);
  assert.deepEqual(transform(), [150, -60, 2]);
  pointer('pointerup', 1, 500, -900);
  assert.equal(counter(), '1 / 3'); assert.ok(panel.isConnected);
});

test('double tap zooms at the tap point and toggles back, with bounded mouse wheel and drag', t => {
  const { swipe, transform, pointer, stage, counter } = fixture(t);
  swipe(0, 0); swipe(0, 0);
  assert.deepEqual(transform(), [45, 60, 2.5]);
  swipe(0, 0); swipe(0, 0);
  assert.deepEqual(transform(), [0, 0, 1]);
  const wheel = new win.WheelEvent('wheel', { deltaY: -100 });
  Object.assign(wheel, { clientX: 160, clientY: 120 });
  stage.dispatchEvent(wheel);
  assert.deepEqual(transform(), [0, 0, 1.18]);
  pointer('pointerdown', 3, 130, 80, 'mouse');
  pointer('pointermove', 3, 230, 180, 'mouse');
  assert.deepEqual(transform(), [27, 0, 1.18]);
  pointer('pointerup', 3, 230, 180, 'mouse');
  assert.equal(counter(), '1 / 3');
});

test('swipes and arrow keys stop at gallery boundaries and download tracks the selected image', async t => {
  const { panel, swipe, key, counter, saved } = fixture(t, 1);
  const prev = panel.querySelector('[aria-label="Previous image"]'), next = panel.querySelector('[aria-label="Next image"]');
  assert.equal(counter(), '2 / 3');
  swipe(63, 0); assert.equal(counter(), '2 / 3');
  swipe(-70, 0); assert.equal(counter(), '3 / 3');
  assert.ok(next.disabled); key('ArrowRight'); swipe(-70, 0); assert.equal(counter(), '3 / 3');
  assert.equal(panel.querySelector('.modal-title').title, 'three.webp');
  await Promise.resolve();
  panel.querySelector('.modal-header .btn').click();
  assert.deepEqual(saved, ['three.webp']);
  key('ArrowLeft'); assert.equal(counter(), '2 / 3');
  swipe(70, 0); assert.equal(counter(), '1 / 3');
  assert.ok(prev.disabled); key('ArrowLeft'); swipe(70, 0); assert.equal(counter(), '1 / 3');
  next.click(); assert.equal(counter(), '2 / 3');
});

test('only a downward swipe at 1× dismisses and closing clears the image source', async t => {
  const { img, panel, swipe, pointer } = fixture(t);
  await Promise.resolve();
  assert.equal(img.getAttribute('src'), 'blob:one.jpg');
  pointer('pointerdown', 1, 130, 80);
  pointer('pointercancel', 1, 130, 200);
  swipe(0, 79); swipe(0, -90); assert.ok(panel.isConnected);
  swipe(0, 0); swipe(0, 0);
  swipe(0, 100); assert.ok(panel.isConnected);
  panel.querySelector('.zoom-controls .btn').click();
  swipe(0, 80);
  assert.equal(panel.isConnected, false); assert.equal(img.hasAttribute('src'), false);
});

test('navigation and close abort pending loads, late replies cannot restore src', async t => {
  const requests = [];
  const { panel, img, key } = fixture(t, 0, (_, signal) => new Promise(resolve => requests.push({ signal, resolve })));
  key('ArrowRight');
  assert.ok(requests[0].signal.aborted);
  requests[1].resolve('blob:second'); await Promise.resolve();
  requests[0].resolve('blob:first'); await Promise.resolve();
  assert.equal(img.getAttribute('src'), 'blob:second');
  key('ArrowRight'); assert.ok(requests[1].signal.aborted); assert.equal(img.hasAttribute('src'), false);
  panel.querySelector('[aria-label="Close"]').click();
  assert.ok(requests[2].signal.aborted);
  requests[2].resolve('blob:third'); await Promise.resolve();
  assert.equal(img.hasAttribute('src'), false);
});
