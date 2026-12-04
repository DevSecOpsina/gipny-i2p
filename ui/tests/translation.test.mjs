import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';

const dir = await mkdtemp(join(tmpdir(), 'gipny-translation-'));
after(() => rm(dir, { recursive: true, force: true }));
await build({ configFile: false, logLevel: 'silent', build: {
  outDir: dir, emptyOutDir: false,
  lib: { entry: 'tests/translation-entry.ts', formats: ['es'], fileName: () => 'entry.mjs' },
} });
const { TranslationError, TranslationRegistry, defaultRegistry, FakeTranslationEngine, LANGS, guessSourceLang,
  cardBody, ModelStore, MemoryModelStorage, parseManifest } = await import(pathToFileURL(join(dir, 'entry.mjs')).href);

const pair = { from: 'en', to: 'ru' };
const reverse = { from: 'ru', to: 'en' };
const files = ['first.bin', 'second.bin'].map((name, i) => {
  const bytes = Uint8Array.of(i, i + 1, i + 2);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { bytes, descriptor: { name, url: 'https://models.example/' + name, sha256, bytes: bytes.length } };
});
function catalogue() {
  return { version: 1, models: [{ pair: { ...pair }, engine: 'local', files: files.map(f => ({ ...f.descriptor })) }] };
}
const typed = code => error => error instanceof TranslationError && error.code === code;

test('manifest validates the shipped catalogue and copies validated fields', async () => {
  const empty = JSON.parse(await readFile('public/translation-models.json', 'utf8'));
  assert.deepEqual(parseManifest(empty), { version: 1, models: [] });
  const input = catalogue();
  input.models[0].files[0].sha256 = files[0].descriptor.sha256.toUpperCase();
  const parsed = parseManifest(input);
  input.models[0].files[0].name = '../outside';
  assert.deepEqual(parsed, catalogue());
});

test('manifest rejects malformed shapes, ambiguous storage paths and invalid file metadata', () => {
  for (const input of [null, [], {}, { version: '1', models: [] }, { version: 2, models: [] },
    { version: 1, models: {} }, { version: 1, models: [], extra: true }]) assert.throws(() => parseManifest(input));
  function rejects(change) {
    const input = catalogue(), model = input.models[0];
    change(input, model, model.files[0]);
    assert.throws(() => parseManifest(input));
  }
  for (const name of ['', '.', '..', 'one..bin', 'path/file', '/abs', 'dir\\file', 'file\0']) rejects((_, m, f) => { f.name = name; });
  for (const url of ['http://models.example/a', '//relative', '/path', 'https://', 'data:text/plain,abc', 'https://user@models.example/a'])
    rejects((_, m, f) => { f.url = url; });
  for (const bytes of [0, -1, 1.5, NaN, Infinity, '2', 2 ** 53]) rejects((_, m, f) => { f.bytes = bytes; });
  for (const hash of ['a'.repeat(63), 'a'.repeat(65), 'z'.repeat(64), null]) rejects((_, m, f) => { f.sha256 = hash; });
  for (const lang of ['', '../en', 'en/to', 12]) rejects((_, m) => { m.pair.from = lang; });
  for (const change of [
    (_, m) => { m.engine = ' '; }, (_, m) => { m.pair.extra = 1; }, (_, m) => { delete m.pair.to; },
    (_, m) => { m.files = []; }, (_, m, f) => { f.extra = 1; }, (_, m, f) => { delete f.url; },
    (_, m, f) => { m.files.push(f); }, (input, m) => { input.models.push({ ...m, engine: 'other' }); },
    (input, m) => { input.models = Array.from({ length: 257 }, (_, i) => ({ ...m, pair: { from: 'en-' + i, to: 'ru' } })); },
    (_, m, f) => { m.files = Array.from({ length: 65 }, (_, i) => ({ ...f, name: 'file' + i })); },
  ]) rejects(change);
});

test('registry uses registration order and direction, independently of readiness', () => {
  const registry = new TranslationRegistry();
  const first = new FakeTranslationEngine({ id: 'first', pairs: [pair], ready: false });
  const second = new FakeTranslationEngine({ id: 'second', pairs: [reverse, pair] });
  registry.register(first); registry.register(second);
  assert.throws(() => registry.register(first));
  assert.equal(defaultRegistry.engineFor(pair), null);
  assert.equal(registry.engineFor(pair), first);
  assert.equal(registry.engineFor(reverse), second);
  assert.deepEqual(registry.allPairs(), [pair, reverse]);
  assert.deepEqual(registry.languages(), ['en', 'ru']);
  registry.unregister(first.id);
  registry.register(first);
  assert.equal(registry.engineFor(pair), second);
  registry.unregister(second.id);
  assert.equal(registry.engineFor(reverse), null);
});

test('source hint recognizes scripts and word evidence only within the candidates', () => {
  const all = LANGS.map(lang => lang.id);
  for (const [text, expected, candidates = all] of [
    ['Привет, как дела?', 'ru'], ['Українські ґудзики', 'uk'], ['Їдемо до Києва', 'uk'],
    ['नमस्ते दुनिया', 'hi'], ['សួស្តីពិភពលោក', 'km'], ['你好，世界！', 'zh'],
    ['Tôi yêu em', 'vi'], ['Tiếng Việt rất đẹp'.normalize('NFD'), 'vi'], ['¿Cómo están?', 'es'],
    ['La casa es grande', 'es'], ['Grüße aus Köln', 'de'], ['Das ist mein Buch', 'de'],
    ['Meet me at the station.', 'en'], ['go', null], ['你好！', null], ['🙋 1234', null],
    ['Привет hello', null], ['你好世界です', null], ['مرحبا بكم', null], ['Hello everyone', null, ['de']],
    ['Українські ґудзики', null, ['ru']], ['Guten Morgen für España', null], ['Hello everyone', null, []],
  ]) assert.equal(guessSourceLang(text, candidates), expected, text);
});

test('fake translation is local, directional and leaves service messages and cards intact', async () => {
  const engine = new FakeTranslationEngine({ ready: false });
  await assert.rejects(engine.translate('hello', pair), typed('not-ready'));
  await assert.rejects(engine.prepare({ from: 'en', to: 'de' }), typed('unsupported-pair'));
  const progress = [];
  await engine.prepare(pair, (...p) => progress.push(p));
  assert.deepEqual(progress, [[0, 1], [1, 1]]);
  assert.equal(engine.isReady(reverse), false);
  assert.equal(await engine.translate('hello', pair), '[en>ru] hello');
  for (const body of ['GIPNY/1! arbitrary body', cardBody({ kind: 'spoiler', text: 'hello' })]) {
    assert.equal(await engine.translate(body, pair), body);
  }
  engine.dispose();
  assert.equal(engine.isReady(pair), false);
  await assert.rejects(engine.prepare(pair), typed('not-ready'));
});

test('fake engine honors cancellation during preparation and translation', async () => {
  for (const method of ['prepare', 'translate']) {
    const ready = method === 'translate';
    const engine = new FakeTranslationEngine({ ready, latency: 50 });
    const controller = new AbortController();
    const run = () => ready ? engine.translate('hello', pair, controller.signal) : engine.prepare(pair, undefined, controller.signal);
    const pending = run();
    controller.abort();
    await assert.rejects(pending, typed('aborted'));
    await assert.rejects(run(), typed('aborted'));
    assert.equal(engine.isReady(pair), ready);
  }
});

function fixture(transport, manifest = catalogue(), storage = new MemoryModelStorage()) {
  const calls = [];
  const store = new ModelStore(manifest, storage, async (url, signal, onChunk) => {
    calls.push(url);
    const file = files.find(f => f.descriptor.url === url);
    assert.ok(file, 'only manifest URLs reach the transport');
    if (transport) return transport(file, signal, onChunk);
    onChunk(file.bytes.length);
    return file.bytes;
  });
  return { store, storage, calls };
}
const pathFor = (file, p = pair) => `${p.from}-${p.to}/${file.descriptor.name}`;

test('wrong size and SHA-256 fail before the bad file reaches storage and roll back earlier writes', async () => {
  for (const bad of [new Uint8Array(2), new Uint8Array(4), new Uint8Array(3)]) {
    const storage = new MemoryModelStorage(), writes = [];
    const write = storage.write.bind(storage);
    storage.write = (path, bytes) => { writes.push(path); return write(path, bytes); };
    const { store } = fixture(file => file === files[1] ? bad : file.bytes, catalogue(), storage);
    await assert.rejects(store.download(pair), typed('failed'));
    assert.deepEqual(writes, [pathFor(files[0])]);
    assert.deepEqual(await storage.list(), []);
    assert.equal(await store.has(pair), false);
  }
});

test('abort in a later stream chunk leaves no files, including after a verified write', async () => {
  const controller = new AbortController();
  const { store, storage, calls } = fixture((file, signal, chunk) => {
    assert.equal(signal, controller.signal);
    chunk(1); chunk(file.bytes.length - 1);
    return file.bytes;
  });
  const progress = [];
  await assert.rejects(store.download(pair, (done, total) => {
    progress.push([done, total]);
    if (done === 4) controller.abort();
  }, controller.signal), typed('aborted'));
  assert.deepEqual(calls, files.map(f => f.descriptor.url));
  assert.ok(progress.every(([done, total]) => total === 6 && done <= 4));
  assert.deepEqual(await storage.list(), []);
  await assert.rejects(store.download(pair, undefined, controller.signal), typed('aborted'));
  assert.equal(calls.length, 2);
});

test('retry skips hash-valid cached files, replaces corruption and reports total progress', async () => {
  const { store, storage, calls } = fixture();
  await storage.write(pathFor(files[0]), files[0].bytes);
  await storage.write(pathFor(files[1]), new Uint8Array(3));
  assert.equal(await store.has(pair), false);
  const failed = fixture(() => { throw new Error('offline'); }, catalogue(), storage);
  await assert.rejects(failed.store.download(pair), typed('failed'));
  assert.deepEqual(await storage.read(pathFor(files[0])), files[0].bytes);
  const progress = [];
  await store.download(pair, (...p) => progress.push(p));
  assert.deepEqual(progress[0], [0, 6]);
  assert.deepEqual(progress.at(-1), [6, 6]);
  assert.ok(progress.every(([done], i) => !i || done >= progress[i - 1][0]));
  assert.equal(await store.has(pair), true);
  await store.download(pair);
  assert.deepEqual(calls, [files[1].descriptor.url]);
  assert.equal(await store.usedBytes(), 6);
});

test('overlapping download, remove and usage operations see whole models and preserve other pairs', async () => {
  const manifest = catalogue();
  manifest.models.push({ ...manifest.models[0], pair: reverse });
  const { store, calls } = fixture(undefined, manifest);
  await Promise.all([store.download(pair), store.download(pair), store.download(reverse)]);
  assert.equal(calls.length, 4);
  assert.equal(await store.usedBytes(), 12);
  const [, used] = await Promise.all([store.remove(pair), store.usedBytes()]);
  assert.equal(used, 6);
  assert.equal(await store.has(pair), false);
  assert.equal(await store.has(reverse), true);
  await store.remove(pair); await store.remove(reverse);
  assert.equal(await store.usedBytes(), 0);
  await assert.rejects(store.download({ from: 'xx', to: 'yy' }), typed('unsupported-pair'));
});

test('rollback also cleans up a write that failed after creating the destination', async () => {
  const { store, storage } = fixture();
  const write = storage.write.bind(storage);
  storage.write = async (path, bytes) => {
    await write(path, bytes);
    if (path === pathFor(files[1])) throw new Error('quota exhausted');
  };
  await assert.rejects(store.download(pair), typed('failed'));
  assert.deepEqual(await storage.list(), []);
});

test('default transport streams only catalogue URLs and cancels an oversized response', async t => {
  const requests = [];
  let oversized = false, cancelled = false;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    requests.push(url);
    assert.equal(options.body, undefined);
    assert.equal(options.credentials, 'omit');
    const file = files.find(f => f.descriptor.url === url);
    assert.ok(file);
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(file.bytes.slice(0, 1));
        controller.enqueue(file.bytes.slice(1));
        if (oversized) controller.enqueue(Uint8Array.of(0));
        else controller.close();
      },
      cancel() { cancelled = true; },
    }));
  });
  const store = new ModelStore(catalogue(), new MemoryModelStorage());
  await store.download(pair);
  assert.deepEqual(requests, files.map(f => f.descriptor.url));
  assert.equal(await store.has(pair), true);
  await store.remove(pair);
  oversized = true;
  await assert.rejects(store.download(pair), typed('failed'));
  assert.equal(cancelled, true);
  assert.equal(await store.usedBytes(), 0);
});
