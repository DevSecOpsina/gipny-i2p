import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { Window } from 'happy-dom';

const dir = await mkdtemp(join(tmpdir(), 'gipny-startup-'));
await build({ configFile: false, logLevel: 'silent', resolve: { alias: {
  // Native CI has no generated WASM package. Exercise the real entry point
  // with WorkerFixture and without mounting the unrelated application views.
  './worker.ts?worker&url': 'data:text/javascript,export default "/assets/fixture-worker.js"',
  './main': 'data:text/javascript,export {}',
  './features/native-handoff': 'data:text/javascript,export function installNativeHandoff() {}',
} }, build: {
  outDir: dir, emptyOutDir: false,
  lib: { entry: { entry: 'tests/startup-entry.ts', page: 'src/browser-main.ts' }, formats: ['es'], fileName: (_, name) => `${name}.mjs` },
} });
const win = new Window({ url: 'https://app.example.test/browser.html' });
for (const key of ['window', 'document', 'navigator', 'Event', 'CustomEvent']) {
  Object.defineProperty(globalThis, key, { value: key === 'window' ? win : win[key], configurable: true });
}
const { BrowserCoreClient, createTorClient, createTorSockets, isPublicEndpoint, scriptURL, PublicPrewarm, availableCarriers, startCarriers, validateNetworkConfiguration, loadNetworkConfiguration, initializeWorkerWasm, ToastLayer, toastLifetime } = await import(pathToFileURL(join(dir, 'entry.mjs')));
const originalFetch = globalThis.fetch;
const config = { snapshot_url: 'https://seeds.example.test/current.tar.gz', snapshot_sha256: 'a'.repeat(64), forwarder_url: 'wss://bridge.example.test/stream', capability: 'b'.repeat(43) };
const deferred = () => { let resolve, reject; const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

class WorkerFixture {
  static all = [];
  static error = null;
  messages = []; stopped = false; hosted = 'unconfigured';
  constructor() { this.error = WorkerFixture.error; WorkerFixture.all.push(this); }
  postMessage(message) {
    this.messages.push(message);
    let result = {};
    if (message.command === 'list_profiles') result = ['Alice', 'Bob'];
    if (message.command === 'get_relay_info') result = { hosted: { state: this.hosted } };
    queueMicrotask(() => this.onmessage?.({ data: { id: message.id, ...(this.error ? { error: this.error } : { result }) } }));
  }
  terminate() { this.stopped = true; }
}
globalThis.Worker = WorkerFixture;
after(async () => { globalThis.fetch = originalFetch; await win.happyDOM.abort(); await rm(dir, { recursive: true, force: true }); });

test('script URLs pass through without Trusted Types', () => {
  const url = new URL('assets/worker.js', document.baseURI);
  assert.equal(scriptURL(url), url);
});

test('browser entry point', async t => {
  let creations = 0;
  class TrustedURL {
    constructor(value) { this.value = value; }
  }
  win.trustedTypes = {
    createPolicy(name, rules) {
      assert.equal(name, 'gipny-script-urls');
      assert.equal(++creations, 1);
      return { createScriptURL: value => new TrustedURL(rules.createScriptURL(value)) };
    },
  };
  t.after(() => { delete win.trustedTypes; });
  const worker = t.mock.method(globalThis, 'Worker', WorkerFixture);
  const register = t.mock.fn();
  t.mock.getter(navigator, 'userAgent', () => 'Chromium');
  Object.defineProperty(navigator, 'serviceWorker', { value: { register }, configurable: true });
  t.after(() => { delete navigator.serviceWorker; });
  globalThis.fetch = async () => new Response(null, { status: 404 });
  await import(pathToFileURL(join(dir, 'page.mjs')));
  await globalThis.__gipnyClient.configure();

  await t.test('one same-origin policy supplies trusted objects to the worker and service worker', () => {
    for (const input of ['https://other.test/worker.js', 'https://app.example.test:444/worker.js', 'data:text/javascript,1']) {
      assert.throws(() => scriptURL(new URL(input)), TypeError);
    }
    assert.deepEqual(worker.mock.calls.map(call => call.arguments), [
      [new TrustedURL('https://app.example.test/assets/fixture-worker.js'), { type: 'module', name: 'gipny-core' }],
    ]);
    assert.deepEqual(register.mock.calls.map(call => call.arguments), [
      [new TrustedURL('https://app.example.test/browser-sw.js'), { scope: './' }],
    ]);
    assert.equal(creations, 1);
  });

  await t.test('visible, online and persisted pageshow share a two-second reconnect interval', t => {
    const reconnect = t.mock.method(globalThis.__gipnyClient, 'reconnect', async () => {});
    const reload = t.mock.method(win.location, 'reload', () => {});
    let now = 0, visible = false;
    t.mock.method(performance, 'now', () => now);
    t.mock.getter(document, 'visibilityState', () => visible ? 'visible' : 'hidden');
    const visibility = () => document.dispatchEvent(new win.Event('visibilitychange'));
    const online = () => win.dispatchEvent(new win.Event('online'));
    const show = persisted => win.dispatchEvent(Object.assign(new win.Event('pageshow'), { persisted }));
    visibility(); online(); show(true);
    assert.equal(reconnect.mock.callCount(), 0);
    visible = true;
    show(false);
    assert.equal(reconnect.mock.callCount(), 0);
    visibility(); show(true); online();
    assert.equal(reconnect.mock.callCount(), 1);
    now = 1999; visibility();
    assert.equal(reconnect.mock.callCount(), 1);
    now = 2000; show(true);
    assert.equal(reconnect.mock.callCount(), 2);
    now = 4000; online();
    assert.equal(reconnect.mock.callCount(), 3);
    assert.equal(reload.mock.callCount(), 3);
  });
});

test('profile list and worker initialization proceed while config waits; unlock waits for the config barrier', async () => {
  const request = deferred(); globalThis.fetch = () => request.promise;
  const client = new BrowserCoreClient();
  try {
    const preparation = client.prepare();
    assert.deepEqual(await client.invoke('list_profiles'), ['Alice', 'Bob']);
    const worker = WorkerFixture.all.at(-1);
    const opening = client.invoke('vault_unlock', { profile: 'Alice', pass: 'test' });
    await tick();
    assert.ok(!worker.messages.some(row => row.command === 'vault_unlock'));
    request.resolve(new Response(JSON.stringify(config)));
    await Promise.all([preparation, opening]);
    const configured = worker.messages.findIndex(row => row.command === 'init' && row.args?.config?.capability);
    assert.ok(configured >= 0);
    assert.ok(configured < worker.messages.findIndex(row => row.command === 'vault_unlock'));
    const stats = await client.invoke('browser_diagnostics');
    assert.ok(stats.page_startup_ms.config_loaded >= 0 && stats.page_startup_ms.worker_wasm_ready >= 0);
  } finally { client.terminate(); }
});

test('an online event reloads missing settings once and leaves a live router connected', async () => {
  const client = new BrowserCoreClient();
  let fetches = 0;
  const published = deferred();
  globalThis.fetch = async () => ++fetches === 1 ? new Response(null, { status: 404 }) : published.promise;
  try {
    await client.invoke('vault_unlock', { profile: 'Alice', pass: 'test' });
    const worker = WorkerFixture.all.at(-1);
    const first = client.reconnect(), second = client.reconnect();
    await tick();
    assert.equal(fetches, 2);
    published.resolve(new Response(JSON.stringify(config)));
    await Promise.all([first, second]);
    const configured = worker.messages.findIndex(row => row.command === 'init' && row.args?.config?.capability);
    assert.ok(configured >= 0 && worker.messages.findIndex(row => row.command === 'retry_network') > configured);
    worker.hosted = 'ready';
    const count = worker.messages.length;
    await client.reconnect();
    assert.equal(fetches, 2);
    assert.deepEqual(worker.messages.slice(count).map(row => row.command), ['get_relay_info']);
  } finally { client.terminate(); }
});

test('an online event during sign-in recovers a missing configuration after unlock', async () => {
  const client = new BrowserCoreClient();
  const offline = deferred();
  let fetches = 0;
  globalThis.fetch = async () => ++fetches === 1 ? offline.promise : new Response(JSON.stringify(config));
  try {
    const opening = client.invoke('vault_unlock', { profile: 'Alice', pass: 'test' });
    await tick();
    await client.reconnect();
    await client.reconnect();
    assert.equal(fetches, 1);
    offline.resolve(new Response(null, { status: 404 }));
    await opening;
    await tick();
    const messages = WorkerFixture.all.at(-1).messages;
    assert.equal(fetches, 2);
    const unlock = messages.findIndex(row => row.command === 'vault_unlock');
    const configured = messages.findIndex(row => row.command === 'init' && row.args?.config?.capability);
    assert.ok(configured > unlock && messages.findIndex(row => row.command === 'retry_network') > configured);
    assert.equal(messages.filter(row => row.command === 'retry_network').length, 1);
  } finally { client.terminate(); }
});

test('hiding the page during a configuration refresh suppresses the network retry', async t => {
  const client = new BrowserCoreClient();
  const refresh = deferred();
  let hidden = false;
  t.mock.getter(document, 'hidden', () => hidden);
  globalThis.fetch = async () => new Response(null, { status: 404 });
  try {
    await client.invoke('vault_unlock', { profile: 'Alice', pass: 'test' });
    const loading = deferred();
    globalThis.fetch = () => { loading.resolve(); return refresh.promise; };
    const retry = client.reconnect();
    await loading.promise;
    hidden = true;
    refresh.resolve(new Response(JSON.stringify(config)));
    await retry;
    const messages = WorkerFixture.all.at(-1).messages;
    assert.ok(!messages.some(row => row.command === 'retry_network'));
    hidden = false;
    globalThis.fetch = async () => new Response(JSON.stringify(config));
    await client.reconnect();
    assert.equal(messages.at(-1).command, 'retry_network');
  } finally { client.terminate(); }
});

test('lock cancels pending configuration and an old unlock cannot initialize or terminate the next profile worker', async () => {
  const requests = [];
  globalThis.fetch = (_url, options) => { const request = deferred(); requests.push({ ...request, signal: options.signal }); return request.promise; };
  const client = new BrowserCoreClient();
  try {
    const preparing = client.prepare().catch(error => error);
    const opening = client.invoke('vault_unlock', { profile: 'Alice', pass: 'old' }).catch(error => error);
    await tick();
    const first = WorkerFixture.all.at(-1);
    await client.invoke('vault_lock');
    assert.ok(first.stopped && requests[0].signal.aborted);
    const secondPreparation = client.prepare();
    const secondOpening = client.invoke('vault_unlock', { profile: 'Bob', pass: 'new' });
    await tick();
    const second = WorkerFixture.all.at(-1); assert.notEqual(first, second);
    requests[0].resolve(new Response(JSON.stringify({ ...config, capability: 'c'.repeat(43) })));
    assert.match(String(await preparing), /cancelled/); assert.match(String(await opening), /cancelled/);
    assert.equal(second.stopped, false, 'stale open failure must not terminate the new worker');
    requests[1].resolve(new Response(JSON.stringify(config)));
    await Promise.all([secondPreparation, secondOpening]);
    assert.equal(second.messages.filter(row => row.command === 'vault_unlock').length, 1);
    assert.equal(second.messages.find(row => row.command === 'vault_unlock').args.profile, 'Bob');
    assert.ok(!second.messages.some(row => row.args?.config?.capability === 'c'.repeat(43)));
  } finally { client.terminate(); }
});

test('freeze/pagehide termination cancels a pending preparation without recreating a worker', async () => {
  const request = deferred(); globalThis.fetch = () => request.promise;
  const client = new BrowserCoreClient();
  const preparing = client.prepare().catch(error => error);
  await tick(); const count = WorkerFixture.all.length;
  client.dispose();
  request.resolve(new Response(JSON.stringify(config)));
  assert.match(String(await preparing), /cancelled/);
  await assert.rejects(client.invoke('list_profiles'), /page closed/);
  await assert.rejects(client.prepare(), /page closed/);
  assert.equal(WorkerFixture.all.length, count);
  assert.equal(WorkerFixture.all.at(-1).stopped, true);
});

test('public prewarm is idempotent, bounded to one job and never claims ready tunnels', async () => {
  const calls = [];
  const prewarm = new PublicPrewarm((url, digest) => {
    const result = deferred(); const job = { ...result, url, digest, closed: 0, freed: 0, ready() { return result.promise; }, close() { this.closed++; result.reject(Error('cancelled')); }, free() { this.freed++; } };
    calls.push(job); return job;
  });
  await prewarm.start(null, 'Alice'); assert.equal(calls.length, 0, 'hosting disabled cannot fetch seeds');
  const first = prewarm.start(config);
  assert.equal(first, prewarm.start(config, 'Alice'));
  assert.equal(first, prewarm.start(config, 'Alice')); assert.equal(calls.length, 1);
  assert.equal(prewarm.status(), 'building');
  calls[0].resolve(JSON.stringify({ elapsed_ms: 12, snapshot: { source: 'learned-cache' } }));
  await first;
  assert.equal(prewarm.status(), 'off'); assert.equal(prewarm.diagnostics().state, 'ready');
  assert.equal(prewarm.start(config, 'Alice'), first, 'finished public work also coalesces');
  assert.deepEqual([calls[0].url, calls[0].digest], [config.snapshot_url, config.snapshot_sha256]);
  prewarm.cancel(); assert.equal(prewarm.diagnostics().state, 'off');
});

test('profile/config switch and lock abort public prewarm and discard late completion', async () => {
  const jobs = [];
  const prewarm = new PublicPrewarm(() => {
    const result = deferred(); const job = { ...result, closed: 0, freed: 0, ready: () => result.promise, close() { this.closed++; }, free() { this.freed++; } }; jobs.push(job); return job;
  });
  const alice = prewarm.start(config, 'Alice');
  const bob = prewarm.start(config, 'Bob');
  assert.equal(jobs[0].closed, 1); assert.equal(jobs[0].freed, 1);
  jobs[0].resolve('{"snapshot":{"source":"old"}}'); await alice;
  assert.equal(prewarm.status(), 'building'); assert.equal(prewarm.diagnostics().receipt, null);
  const changed = prewarm.start({ ...config, snapshot_sha256: 'd'.repeat(64) }, 'Bob');
  assert.equal(jobs[1].closed, 1);
  jobs[1].resolve('{}'); await bob;
  prewarm.cancel(); assert.equal(jobs[2].closed, 1);
  jobs[2].resolve('{}'); await changed;
  assert.deepEqual(prewarm.diagnostics(), { state: 'off', receipt: null });
  assert.ok(jobs.every(job => job.freed === 1));
});

test('aborting config never falls back to an old capability', async () => {
  const abort = new AbortController(); let matches = 0;
  const result = loadNetworkConfiguration(new URL('https://app.example.test/browser-config.json'), async (_url, options) => {
    await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true })); throw Error('aborted');
  }, { async open() { return { async match() { matches++; return new Response(JSON.stringify(config)); } }; } }, abort.signal);
  await tick(); abort.abort(); await assert.rejects(result, /cancelled/);
  assert.equal(matches, 0);
});

test('a never-settling public cache cannot hold online config or a lock barrier', async () => {
  const unavailable = { open: () => new Promise(() => {}) };
  const source = new URL('https://app.example.test/browser-config.json');
  let requests = 0;
  const live = async () => { requests++; return new Response(JSON.stringify(config)); };
  assert.equal((await loadNetworkConfiguration(source, live, unavailable)).config.capability, config.capability);
  assert.equal(requests, 1);
  const abort = new AbortController();
  const pending = loadNetworkConfiguration(source, live, unavailable, abort.signal);
  abort.abort();
  await assert.rejects(pending, /cancelled/);
  await new Promise(resolve => setTimeout(resolve, 275));
  assert.equal(requests, 1, 'cancelled cache continuation must not start an online request');
});

test('both public cache readers stop streaming at 4 MiB without arrayBuffer allocation', async () => {
  const source = await readFile(new URL('../../browser-router/src/bootstrap-cache.js', import.meta.url), 'utf8');
  const cache = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  globalThis.location = { href: 'https://app.example.test/browser.html' };
  let cancelled = 0, read = 0;
  const oversized = () => ({ body: { getReader() { return {
    async read() { read++; return { done: false, value: new Uint8Array(1024 * 1024) }; },
    async cancel() { cancelled++; }, releaseLock() {},
  }; } }, arrayBuffer() { throw Error('unbounded allocation'); } });
  const previous = globalThis.caches;
  try {
    globalThis.caches = { async open() { return { async match() { return oversized(); } }; }, async match() { return oversized(); } };
    assert.equal(await cache.loadLiveNetDb(), null);
    assert.equal(await cache.loadBootstrap('a'.repeat(64)), null);
    assert.equal(read, 10); assert.equal(cancelled, 2);
    globalThis.caches = { async match() { return new Response(new Uint8Array([1, 2, 3])); } };
    assert.deepEqual([...await cache.loadLiveNetDb()], [1, 2, 3]);
  } finally { globalThis.caches = previous; }
});

test('our typed client patch applies the same explicit hop policy exported to LinkStats', async () => {
  const patch = await readFile(new URL('../../browser-router/patches/client-only-ntcp2.patch', import.meta.url), 'utf8');
  assert.match(patch, /\+        pub const INBOUND_HOPS: usize = 2;/);
  assert.match(patch, /\+        pub const OUTBOUND_HOPS: usize = 2;/);
  assert.match(patch, /\+            let config = TunnelPoolConfig \{[^\n]*num_inbound_hops: Self::INBOUND_HOPS, num_outbound_hops: Self::OUTBOUND_HOPS/);
  const backend = await readFile(new URL('../src/browser-core/backend.ts', import.meta.url), 'utf8');
  assert.match(backend, /const hops = application_tunnel_hops\(\)/);
});

test('missing Window.WebAssembly does not prevent an available worker from loading', async () => {
  const wasm = globalThis.WebAssembly;
  const client = new BrowserCoreClient();
  try {
    globalThis.WebAssembly = undefined;
    assert.deepEqual(await client.invoke('list_profiles'), ['Alice', 'Bob']);
    assert.equal(WorkerFixture.all.at(-1).stopped, false);
  } finally { globalThis.WebAssembly = wasm; client.terminate(); }
});

test('worker capability and initialization failures settle pending RPCs with neutral exact causes', async () => {
  const unhandled = [];
  const collect = error => unhandled.push(error);
  process.on('unhandledRejection', collect);
  let called = 0;
  try {
    const missing = await initializeWorkerWasm(async () => { called++; }, {});
    assert.equal(called, 0);
    assert.equal(missing.ok, false); assert.match(missing.error, /WASM_API_UNAVAILABLE/);
    assert.doesNotMatch(missing.error, /Lockdown|disabled|CSP/);
    const compile = new WebAssembly.CompileError('unsupported module instruction');
    const failure = initializeWorkerWasm(async () => { throw compile; });
    await tick(); // Initialization may finish before the first RPC subscribes.
    const rejected = await failure;
    assert.equal(rejected.ok, false); assert.match(rejected.error, /CompileError.*unsupported module instruction/);
    assert.doesNotMatch(rejected.error, /Lockdown|CSP/);
    for (const result of [missing, rejected]) {
      WorkerFixture.error = result.error;
      const client = new BrowserCoreClient();
      const first = client.invoke('list_profiles');
      const second = client.invoke('vault_status', { profile: 'Alice' });
      const settled = await Promise.allSettled([first, second]);
      assert.ok(settled.every(value => value.status === 'rejected' && value.reason.message === result.error));
      assert.equal(WorkerFixture.all.at(-1).stopped, true);
      client.terminate();
    }
    await tick(); assert.deepEqual(unhandled, []);
  } finally { process.off('unhandledRejection', collect); WorkerFixture.error = null; }
});

test('centered notices retain full multiline text and live-region semantics without interactive controls', () => {
  const layer = new ToastLayer();
  const text = 'Не удалось загрузить модуль.\n' + 'Длинная причина без сокращения. '.repeat(24) + '\nКонец сообщения.';
  try {
    layer.show({ text, err: true });
    assert.equal(layer.el.textContent, text);
    assert.equal(layer.el.getAttribute('aria-live'), 'assertive');
    assert.equal(layer.el.getAttribute('role'), 'status');
    assert.equal(layer.el.querySelectorAll('button,a,input,[tabindex]').length, 0);
    assert.ok(toastLifetime(text) > toastLifetime('Done'));
    layer.show({ text: 'Готово', err: false });
    assert.equal(layer.el.children.length, 1, 'messages never overlap in a fixed-height stack');
    assert.equal(layer.el.textContent, 'Готово');
    assert.equal(layer.el.getAttribute('aria-live'), 'polite');
    layer.show(null); assert.equal(layer.el.textContent, '');
  } finally { layer.destroy(); }
  assert.equal(layer.el.isConnected, false);
});

const directPeer = { ntcp2_address: '8.8.8.8:12345', signaling_url: 'wss://peer.example.test/signal' };
const directConfig = { snapshot_url: config.snapshot_url, snapshot_sha256: config.snapshot_sha256, transport: 'webrtc', webrtc_peers: [directPeer] };

test('direct WebRTC config round-trips through the public cache and rejects ambiguous routes', async () => {
  const source = new URL('https://app.example.test/browser-config.json');
  const load = value => loadNetworkConfiguration(source, async () => new Response(JSON.stringify(value)), {});
  const loaded = await load(directConfig);
  assert.equal(loaded.rtc.iceTransportPolicy, 'all');
  assert.deepEqual(loaded.config.webrtc_peers, [directPeer]);
  assert.deepEqual((await load(loaded.publicValue)).config, loaded.config);
  for (const extra of [
    { capability: config.capability }, { forwarder_url: config.forwarder_url }, { transport: 'raw' },
    { webrtc_peers: [] }, { webrtc_peers: [directPeer, directPeer] }, { transport: 'webrtc-direct', webrtc_peers: undefined },
    { webrtc_peers: [{ ...directPeer, signaling_url: 'ws://peer.example.test' }] },
    { webrtc_peers: [{ ...directPeer, ntcp2_address: 'peer.example.test:12345' }] },
  ]) assert.equal(await load({ ...directConfig, ...extra }), null);
});

const orderedConfig = { ...config, transports: ['raw', 'webrtc', 'wss'],
  webrtc_url: 'wss://bridge.example.test/rtc', rtc_ice_policy: 'all' };

test('ordered transports survive cache validation and reject duplicates, unknown names and ambiguity', () => {
  const parsed = validateNetworkConfiguration(orderedConfig);
  assert.deepEqual(parsed.config.transports, ['raw', 'webrtc', 'wss']);
  assert.deepEqual(validateNetworkConfiguration(parsed.publicValue), parsed);
  const { transport, ...fields } = directConfig;
  assert.deepEqual(availableCarriers(validateNetworkConfiguration({ ...fields, transports: [transport] }).config, true),
    availableCarriers(validateNetworkConfiguration(directConfig).config, true));
  for (const transports of [[], ['raw', 'raw'], ['raw', 'unknown'], [null], 'raw']) {
    assert.throws(() => validateNetworkConfiguration({ ...orderedConfig, transports }));
  }
  for (const extra of [{ transport: 'raw' }, { webrtc_url: 'https://bridge.example.test' },
    { webrtc_url: 'wss://bridge.example.test/rtc?token=secret' }, { capability: 'bad' }]) {
    assert.throws(() => validateNetworkConfiguration({ ...orderedConfig, ...extra }));
  }
});

test('the worker skips absent Direct Sockets and missing services and isolates each route', t => {
  const value = { ...orderedConfig, transports: ['raw', 'webrtc-direct', 'webrtc', 'wss'], webrtc_peers: [directPeer] };
  const routes = deployment => availableCarriers(validateNetworkConfiguration(deployment).config, true);
  const names = deployment => routes(deployment).map(route => route.transport);
  const snapshot = { snapshot_url: config.snapshot_url, snapshot_sha256: config.snapshot_sha256 };
  const original = Object.getOwnPropertyDescriptor(globalThis, 'TCPSocket');
  t.after(() => { if (original) Object.defineProperty(globalThis, 'TCPSocket', original); else delete globalThis.TCPSocket; });
  Object.defineProperty(globalThis, 'TCPSocket', { configurable: true, value: undefined });
  assert.deepEqual(names(value), ['webrtc-direct', 'webrtc', 'wss']);
  assert.deepEqual(availableCarriers(validateNetworkConfiguration(value).config, false).map(route => route.transport), ['wss']);
  assert.deepEqual(names({ ...value, webrtc_url: undefined }), ['webrtc-direct', 'wss']);
  assert.deepEqual(names({ ...value, forwarder_url: undefined }), ['webrtc-direct', 'webrtc']);
  assert.deepEqual(names({ ...snapshot, transports: value.transports }), []);
  assert.deepEqual(names({ ...snapshot, transport: 'raw' }), []);
  Object.defineProperty(globalThis, 'TCPSocket', { configurable: true, value: class {} });
  assert.deepEqual(routes(value), [
    { ...snapshot, transport: 'raw' },
    { ...snapshot, transport: 'webrtc-direct', webrtc_peers: [directPeer] },
    { ...snapshot, transport: 'webrtc', forwarder_url: value.webrtc_url, capability: config.capability },
    { ...snapshot, transport: 'wss', forwarder_url: config.forwarder_url, capability: config.capability },
  ]);
});

test('a timed-out carrier cannot report late readiness or displace the second carrier', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const carriers = availableCarriers(validateNetworkConfiguration(orderedConfig).config, true);
  const events = [], progress = [], second = deferred();
  const result = startCarriers(carriers, () => true, (carrier, current) => {
    if (carrier.transport === 'wss') return second.promise;
    return new Promise((resolve, reject) => {
      setTimeout(() => reject(Error('no connected NTCP2 peer before deadline')), 50);
      setTimeout(() => {
        if (current()) progress.push('late ready');
        resolve({ name: 'expired' });
      }, 100);
    });
  }, ({ detail, state }) => events.push([detail, state]));
  assert.deepEqual(events, [['webrtc', 'trying']]);
  t.mock.timers.tick(50);
  await Promise.resolve();
  assert.deepEqual(events, [['webrtc', 'trying'], ['webrtc', 'failed'], ['wss', 'trying']]);
  t.mock.timers.tick(50);
  second.resolve({ name: 'winner' });
  assert.equal((await result).name, 'winner');
  assert.deepEqual(progress, []);
  assert.deepEqual(events.at(-1), ['wss', 'up']);
});

test('connection failure advances immediately and exhaustion reports each attempted carrier once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const carriers = availableCarriers(validateNetworkConfiguration(orderedConfig).config, true);
  const events = [];
  const result = startCarriers(carriers, () => true, carrier => {
    if (carrier.transport === 'webrtc') throw Error('connection refused');
    return new Promise((_, reject) => setTimeout(() => reject(Error('timeout')), 50));
  }, ({ detail, state }) => events.push([detail, state]));
  assert.deepEqual(events, [['webrtc', 'trying'], ['webrtc', 'failed'], ['wss', 'trying']]);
  t.mock.timers.tick(50);
  await assert.rejects(result, /All configured browser transports failed/);
  assert.deepEqual(events.at(-1), ['wss', 'failed']);
});

test('a profile lock releases a late network without starting the relay or another carrier', async () => {
  const first = deferred(), events = [];
  let active = true;
  const result = startCarriers(availableCarriers(validateNetworkConfiguration(orderedConfig).config, true),
    () => active, () => first.promise, ({ detail, state }) => events.push([detail, state]));
  active = false;
  first.resolve({ close() { events.push('closed'); }, free() { events.push('freed'); } });
  assert.equal(await result, null);
  assert.deepEqual(events, [['webrtc', 'trying'], 'closed', 'freed']);
});

test('RTC dials enforce the configured endpoint and keep direct data independent of signaling', async () => {
  const sockets = [], peers = [];
  const originalPeer = globalThis.RTCPeerConnection, originalSocket = globalThis.WebSocket;
  const sdp = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=candidate:1 1 UDP 42 8.8.8.8 49152 typ host\r\n';
  globalThis.RTCPeerConnection = class {
    constructor() { peers.push(this); }
    iceGatheringState = 'complete';
    createDataChannel(label, options) {
      assert.equal(label, 'gipny-ntcp2-v1');
      assert.deepEqual(options, { ordered: true, protocol: label });
      this.channel = { bufferedAmount: 0, close() {}, send(bytes) { this.sent = [...bytes]; } };
      return this.channel;
    }
    async createOffer() { return { type: 'offer', sdp }; }
    async setLocalDescription(offer) { this.localDescription = offer; }
    async setRemoteDescription(answer) { this.remoteDescription = answer; }
    close() { this.closed = true; }
  };
  globalThis.WebSocket = class {
    constructor(...args) { this.args = args; this.protocol = args[1] ?? ''; sockets.push(this); }
    sent = [];
    send(text) { this.sent.push(JSON.parse(text)); }
    close() { this.closed = true; }
  };
  const fakePort = () => ({ packets: [], postMessage(packet) { this.packets.push(packet); }, close() { this.closed = true; } });
  try {
    for (const deployment of [directConfig, { ...config, transport: 'webrtc', rtc_ice_policy: 'all' },
      { ...orderedConfig, transports: ['webrtc-direct', 'webrtc', 'wss'], webrtc_peers: [directPeer] }]) {
      const direct = deployment === directConfig;
      globalThis.fetch = async () => new Response(JSON.stringify(deployment));
      const client = new BrowserCoreClient();
      try {
        await client.configure();
        const worker = WorkerFixture.all.at(-1);
        const connect = (endpoint, protocol) => {
          const port = fakePort();
          worker.onmessage({ data: { event: 'rtc_connect', endpoint, protocol }, ports: [port] });
          return port;
        };
        const endpoint = direct ? directPeer.signaling_url : (deployment.webrtc_url ?? config.forwarder_url) + '?target=8.8.8.8%3A12345';
        const protocol = direct ? '' : 'gipny.ntcp2.v1.' + config.capability;
        const status = (detail, state) => worker.onmessage({ data: { event: 'boot_status', payload: { stage: 'carrier', detail, state } } });
        if (deployment.transports) {
          status('webrtc-direct', 'trying');
          assert.equal(connect(endpoint, protocol).closed, true);
          const directPort = connect(directPeer.signaling_url, '');
          assert.ok(!directPort.closed);
          status('webrtc-direct', 'failed');
          assert.ok(directPort.closed);
          status('webrtc', 'trying');
          assert.equal(connect(directPeer.signaling_url, '').closed, true);
          assert.equal(connect(config.forwarder_url, protocol).closed, true);
        }
        assert.equal(connect(endpoint, direct ? 'wrong' : '').closed, true);
        assert.equal(connect('wss://other.example.test/signal', protocol).closed, true);
        if (direct) assert.equal(connect(endpoint + '?target=other', protocol).closed, true);
        const port = connect(endpoint, protocol);
        const peer = peers.at(-1), signal = sockets.at(-1);
        assert.deepEqual(signal.args, direct ? [endpoint] : [endpoint, protocol]);
        signal.onopen();
        await tick();
        assert.deepEqual(signal.sent, [{ type: 'offer', sdp }]);
        signal.onmessage({ data: JSON.stringify({ type: 'answer', sdp }) });
        assert.deepEqual(peer.remoteDescription, { type: 'answer', sdp });
        if (direct) {
          assert.ok(signal.closed);
          signal.onclose?.();
          assert.ok(!peer.closed);
        } else assert.ok(!signal.closed);

        peer.channel.readyState = 'open';
        peer.channel.onopen();
        port.onmessage({ data: { kind: 'write', data: Uint8Array.of(1, 2, 3).buffer } });
        await tick();
        assert.deepEqual(peer.channel.sent, [1, 2, 3]);
        const incoming = Uint8Array.of(4, 5).buffer;
        peer.channel.onmessage({ data: incoming });
        assert.deepEqual(port.packets, [{ kind: 'open' }, { kind: 'written', size: 3 }, { kind: 'data', data: incoming }]);
        assert.equal(signal.sent.length, 1);
        if (direct) peer.channel.onclose();
        else signal.onclose();
        assert.ok(port.closed && peer.closed);
      } finally { client.terminate(); }
    }
  } finally {
    globalThis.WebSocket = originalSocket;
    if (originalPeer === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = originalPeer;
  }
});

test('Tor accepts only canonical public IPv4 endpoints on NTCP2 ports', async () => {
  for (const host of ['::1', 'router.example', '0.0.0.0', '10.1.1.1', '127.0.0.1', '169.254.1.1', '172.31.1.1',
    '100.64.0.1', '192.168.1.1', '192.0.0.8', '192.0.2.1', '192.88.99.1', '198.19.1.1', '198.51.100.1',
    '203.0.113.1', '224.2.2.2', '255.255.255.255', '8.08.8.8', '8..8.8', '8.256.8.8', null]) {
    assert.equal(isPublicEndpoint(host, 1024), false, String(host));
  }
  for (const port of [0, 443, 1023, 65536, 1024.5, '1024']) assert.equal(isPublicEndpoint('8.8.8.8', port), false);
  for (const port of [1024, 65535]) assert.equal(isPublicEndpoint('8.8.8.8', port), true);
  const client = createTorClient(async () => ({ ready() {}, close() {}, openPublic: assert.fail }));
  const sockets = createTorSockets(client);
  try {
    await client.ready;
    for (const endpoint of ['localhost:2000', '[::1]:1024', '10.0.0.1:2345', '9.9.9.9:443', '9.9.9.9:01234']) {
      assert.throws(() => sockets.socket(endpoint), /Invalid public NTCP2 endpoint/);
    }
    await assert.rejects(client.openPublic('127.0.0.1', 5000), /Invalid public NTCP2 endpoint/);
  } finally { sockets.close(); }
});

test('an abandoned Arti dial occupies a stream slot until its late result is freed', async t => {
  const late = deferred(), never = new Promise(() => {});
  let dials = 0, freed = 0;
  const client = createTorClient(async () => ({
    ready() {}, close() {},
    openPublic() { dials++; return dials === 1 ? late.promise : never; },
  }));
  const sockets = createTorSockets(client);
  t.after(() => sockets.close());
  await client.ready;
  const pending = Array.from({ length: 64 }, () => sockets.socket('9.9.9.9:2345'));
  await tick();
  assert.equal(dials, 64);
  assert.throws(() => sockets.socket('9.9.9.9:3456'), /unavailable/);
  pending[0].close();
  await assert.rejects(client.openPublic('9.9.9.9', 3456), /unavailable/);
  late.resolve({ free() { freed++; } });
  await tick();
  assert.equal(freed, 1);
  sockets.socket('9.9.9.9:3456');
  await tick();
  assert.equal(dials, 65);
});

test('a full receive queue retries the same Tor frame before reading the next one or EOF', async () => {
  const frames = [Uint8Array.of(1, 2), Uint8Array.of(3), new Uint8Array()];
  let reads = 0, freed = 0, closed = 0;
  const client = createTorClient(async () => ({
    ready() {}, close() { closed++; },
    async openPublic() { return { read: async () => frames[reads++], free() { freed++; } }; },
  }));
  const sockets = createTorSockets(client);
  try {
    const socket = sockets.socket('8.8.8.8:1024');
    const received = [], attempts = [];
    socket.onmessage = event => {
      attempts.push(event);
      if (attempts.length <= 2) { assert.equal(reads, 1); return false; }
      received.push(...new Uint8Array(event.data));
      return true;
    };
    const close = await new Promise(resolve => { socket.onclose = resolve; });
    assert.equal(close.wasClean, true);
    assert.deepEqual(received, [1, 2, 3]);
    assert.equal(attempts.length, 4);
    assert.equal(attempts[0], attempts[1]);
    assert.equal(attempts[1], attempts[2]);
    assert.equal(reads, 3);
    assert.equal(freed, 1);
  } finally { sockets.close(); }
  assert.equal(closed, 1);
});

test('Tor sends owned 64 KiB frames in order with a 128 KiB budget', async () => {
  const gate = deferred(), writes = [];
  const client = createTorClient(async () => ({
    ready() {}, close() {},
    openPublic() { return { read: () => new Promise(() => {}), free() {},
      async write(bytes) { writes.push(bytes[0]); await gate.promise; } }; },
  }));
  const sockets = createTorSockets(client);
  try {
    const socket = sockets.socket('9.9.9.9:65535');
    await new Promise(resolve => { socket.onopen = resolve; });
    const frame = new Uint8Array(65536);
    assert.throws(() => socket.send(new Uint8Array(65537)));
    frame[0] = 1; socket.send(frame);
    frame[0] = 2; socket.send(frame);
    frame.fill(0);
    assert.throws(() => socket.send(frame));
    await tick();
    assert.deepEqual(writes, [1]);
    assert.equal(socket.bufferedAmount, 131072);
    gate.resolve();
    await tick();
    assert.deepEqual(writes, [1, 2]);
    assert.equal(socket.bufferedAmount, 0);
  } finally { sockets.close(); }
});

test('Tor config is independent of RTC, Direct Sockets and forwarder credentials', () => {
  const snapshot = { snapshot_url: config.snapshot_url, snapshot_sha256: config.snapshot_sha256 };
  for (const mode of [{ transport: 'tor' }, { transports: ['raw', 'tor'] }]) {
    const { config: parsed, rtc } = validateNetworkConfiguration({ ...snapshot, ...mode });
    assert.equal(rtc, null);
    assert.deepEqual(availableCarriers(parsed, false), [{ ...snapshot, transport: 'tor' }]);
    for (const field of ['forwarder_url', 'webrtc_url', 'capability']) {
      assert.throws(() => validateNetworkConfiguration({ ...snapshot, ...mode, [field]: config[field] ?? config.forwarder_url }));
    }
  }
  const { config: mixed } = validateNetworkConfiguration({ ...config, transports: ['tor', 'wss'] });
  assert.deepEqual(availableCarriers(mixed, false)[0], { ...snapshot, transport: 'tor' });
});
