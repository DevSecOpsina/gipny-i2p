// The command adapter is the unit under test. Storage and WASM transactions
// are observed here; browser-core-backup.test.mjs exercises their real APIs.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';

const dir = await mkdtemp(join(tmpdir(), 'gipny-browser-commands-'));
const declaration = await readFile('src/browser-core/wasm.d.ts', 'utf8');
const stubs = { application_tunnel_hops: 'return [2, 2]', envelope_is_initial: 'return false' };
const exports = [...declaration.matchAll(/export (class|function) (\w+)/g)].map(([, kind, name]) => {
  if (kind === 'class') return `export class ${name} {}`;
  return `export function ${name}() { ${stubs[name] ?? "throw Error('Unexpected WASM call')"} }`;
}).join('\n');
await build({ configFile: false, logLevel: 'silent', plugins: [{ name: 'test-wasm', enforce: 'pre',
  resolveId(id) { if (id.endsWith('/pkg/gipny_browser_router.js')) return '\0test-wasm'; },
  load(id) { if (id === '\0test-wasm') return exports; },
}], build: { outDir: dir, lib: { entry: 'tests/profile-state-entry.ts', formats: ['es'], fileName: () => 'entry.mjs' } } });
const { BrowserBackend, createTorClient, newState } = await import(pathToFileURL(join(dir, 'entry.mjs')));
after(() => rm(dir, { recursive: true, force: true }));

function setup(emit = () => {}, startTor) {
  const backend = new BrowserBackend(emit, startTor);
  const state = newState('example');
  const peer = { id: 1, name: 'peer', sign_pk: '11'.repeat(32), dh_pk: '22'.repeat(32),
    i2p_address: 'a'.repeat(52) + '.b32.i2p', request: 'none', trust: 1 };
  const own = { ...peer, sign_pk: '33'.repeat(32), dh_pk: '44'.repeat(32), is_self: true };
  const group = '99'.repeat(32);
  state.contacts.push(peer);
  state.groups.push({ id: group, name: 'group', members: [peer, own] });
  const makeRow = (id, group_id) => ({ id, contact_id: group_id ? null : peer.id, group_id, author: peer.sign_pk,
    origin: id + 100, sent_at: Date.now(), expires_at: null, outgoing: false, body: 'reply', buttons: [[{ callback_data: 'next' }]] });
  state.messages.push(makeRow(2, null), makeRow(3, group));
  backend.state = state; backend.identity = own;
  const forgotten = [];
  backend.engine = { begin() {}, commit() {}, rollback() {}, seal() { return Uint8Array.of(1); },
    pending_generation() { return '1'; }, forget_peer(key) { forgotten.push(key); },
    has_session() { return true; }, encrypt() { return Uint8Array.of(9); } };
  backend.storage = { persist: async () => {} };
  return { backend, peer, group, forgotten, rpc: (cmd, args) => backend.invoke(cmd, args) };
}

test('retry_network starts the relay and releases queued work only on the ready carrier', async () => {
  const statuses = [], configs = [], published = Promise.withResolvers(), second = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const { backend, rpc } = setup((event, payload) => {
    if (event === 'boot_status' && payload.stage === 'carrier') statuses.push([payload.detail, payload.state]);
    if (event === 'core_event' && payload === 'RelayConnected') published.resolve();
  });
  await rpc('send_typing', { contactId: 1, typing: true });
  const profile = structuredClone(backend.state);
  const config = { snapshot_url: 'https://seeds.example.org/snapshot', snapshot_sha256: 'a'.repeat(64),
    transports: ['webrtc', 'wss'], webrtc_url: 'wss://bridge.example.org/rtc', forwarder_url: 'wss://bridge.example.org/stream', capability: 'b'.repeat(43) };
  await rpc('init', { config, rtc_available: true });
  backend.prewarm.start = async () => {};
  backend.warmPeerRelays = async () => {};
  const scheduled = [];
  backend.schedule = () => scheduled.push(backend.network);
  backend.engine.start_network = async json => {
    configs.push(JSON.parse(json));
    if (configs.length === 1) throw Error('bridge down');
    second.resolve();
    return ready.promise;
  };
  backend.hosted = { state: 'failed', reason: 'retry' };
  await rpc('retry_network');
  await second.promise;
  assert.equal(backend.relay, null);
  assert.equal(backend.network, null);
  assert.deepEqual(scheduled, []);
  assert.deepEqual(configs.map(route => [route.transport, route.forwarder_url]),
    [['webrtc', config.webrtc_url], ['wss', config.forwarder_url]]);
  const network = { accept: () => new Promise(() => {}) };
  ready.resolve(network);
  await published.promise;
  assert.deepEqual(scheduled, [network]);
  assert.deepEqual(backend.state, profile);
  assert.deepEqual(statuses, [['webrtc', 'trying'], ['webrtc', 'failed'], ['wss', 'trying'], ['wss', 'up']]);
});

function torSetup(order, load) {
  const statuses = [];
  const result = setup((event, status) => {
    if (event === 'boot_status' && status.stage === 'carrier') statuses.push([status.detail, status.state]);
  }, () => createTorClient(load));
  const { backend } = result;
  backend.configure({ snapshot_url: 'https://example.org/latest.json', snapshot_sha256: '', transports: order }, false);
  backend.prewarm.start = async () => {};
  backend.schedule = () => {};
  backend.warmPeerRelays = async () => {};
  backend.engine.close = backend.engine.free = backend.storage.close = () => {};
  return { ...result, statuses };
}

test('raw failure starts Tor once, and lock closes a working Tor socket', async t => {
  const gate = Promise.withResolvers(), booting = Promise.withResolvers();
  let direct = 0, freed = 0, stopped = 0;
  Object.defineProperty(globalThis, 'TCPSocket', { configurable: true, value: class { constructor() { direct++; } } });
  t.after(() => { delete globalThis.TCPSocket; });
  const { backend, rpc, statuses } = torSetup(['raw', 'tor'], async () => ({
    ready() { booting.resolve(); return gate.promise; }, close() { stopped++; },
    openPublic(host, port) {
      assert.deepEqual([host, port], ['8.8.8.8', 2345]);
      return { read: () => new Promise(() => {}), free() { freed++; } };
    },
  }));
  let socket;
  backend.engine.start_network = async json => {
    if (JSON.parse(json).transport === 'raw') throw Error('no peer');
    socket = backend.openRawSocket('8.8.8.8:2345');
    await new Promise(resolve => { socket.onopen = resolve; });
    return { close() {}, free() {}, accept: () => new Promise(() => {}) };
  };
  const started = backend.startNetwork(backend.generation);
  await booting.promise;
  assert.deepEqual(statuses, [['raw', 'trying'], ['raw', 'failed'], ['tor', 'trying']]);
  assert.throws(() => backend.openRawSocket('8.8.8.8:2345'), /unavailable/);
  gate.resolve();
  await started;
  assert.deepEqual(statuses.at(-1), ['tor', 'up']);
  assert.equal(backend.hosted.state, 'ready');
  await rpc('vault_lock');
  assert.equal(socket.readyState, 3);
  assert.deepEqual([freed, stopped, direct], [1, 1, 0]);
  assert.throws(() => backend.openRawSocket('8.8.8.8:2345'), /unavailable/);
});

test('lock interrupts a pending Tor bootstrap without waiting for the SDK or switching routes', async () => {
  const booting = Promise.withResolvers(), late = Promise.withResolvers();
  let stopped = 0;
  const { backend, rpc, statuses } = torSetup(['tor', 'raw'], async signal => {
    booting.resolve(signal);
    return late.promise;
  });
  let starts = 0;
  backend.engine.start_network = () => { starts++; throw Error('Unexpected router start'); };
  const started = backend.startNetwork(backend.generation);
  const signal = await booting.promise;
  await rpc('vault_lock');
  await started;
  assert.equal(signal.aborted, true);
  late.resolve({ ready: assert.fail, close() { stopped++; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, 1);
  assert.equal(starts, 0);
  assert.deepEqual(statuses, [['tor', 'trying']]);
  assert.throws(() => backend.openRawSocket('8.8.8.8:2345'), /unavailable/);
});

test('unavailable Tor assets leave the backend offline with a fixed failure label', async () => {
  const { backend, statuses, rpc } = torSetup(['tor'], async () => {
    throw Error('Failed to import https://example.invalid/tor/module?token=private');
  });
  let starts = 0;
  backend.engine.start_network = () => { starts++; throw Error('Unexpected router start'); };
  await backend.startNetwork(backend.generation);
  assert.equal(starts, 0);
  assert.deepEqual(backend.hosted, { state: 'failed', reason: 'Tor carrier unavailable' });
  assert.deepEqual(statuses, [['tor', 'trying'], ['tor', 'failed']]);
  assert.throws(() => backend.openRawSocket('8.8.8.8:2345'), /unavailable/);
  await rpc('vault_lock');
});

test('failed Tor startup releases all streams before the next configured carrier starts', async t => {
  let stopped = false, freed = false;
  Object.defineProperty(globalThis, 'TCPSocket', { configurable: true, value: class {} });
  t.after(() => { delete globalThis.TCPSocket; });
  const { backend, rpc, statuses } = torSetup(['tor', 'raw'], async () => ({
    ready() {}, close() { stopped = true; },
    openPublic() { return { read: () => new Promise(() => {}), free() { freed = true; } }; },
  }));
  backend.engine.start_network = async json => {
    if (JSON.parse(json).transport === 'tor') {
      const socket = backend.openRawSocket('8.8.8.8:2345');
      await new Promise(resolve => { socket.onopen = resolve; });
      throw Error('router timed out');
    }
    assert.ok(stopped && freed);
    return { close() {}, free() {}, accept: () => new Promise(() => {}) };
  };
  await backend.startNetwork(backend.generation);
  assert.deepEqual(statuses, [['tor', 'trying'], ['tor', 'failed'], ['raw', 'trying'], ['raw', 'up']]);
  await rpc('vault_lock');
});

test('private notes use local profile storage and never enter a contact or outbox', async () => {
  const { backend, rpc, peer } = setup();
  const key = { id: peer.id, signPk: peer.sign_pk };
  assert.equal(await rpc('get_contact_note', key), '');
  assert.equal(await rpc('save_contact_note', { ...key, expected: '', note: 'private text' }), true);
  assert.equal(await rpc('save_contact_note', { ...key, expected: '', note: 'stale' }), false);
  assert.equal(await rpc('get_contact_note', key), 'private text');
  assert.equal(JSON.stringify(await rpc('list_contacts')).includes('private text'), false);
  assert.equal(backend.state.outbox.length, 0);
  await rpc('delete_contact', { id: peer.id });
  assert.equal(backend.state.contactNotes?.[peer.id], undefined);
});

test('callbacks use the original ID and send group responses only to the author', async () => {
  const { backend, rpc, peer, group } = setup();
  await rpc('press_button', { contactId: 1, messageId: 2, callbackData: 'next' });
  await rpc('press_group_button', { groupId: group, messageId: 3, callbackData: 'next' });
  const [direct, groupReply] = backend.state.outbox;
  assert.equal(direct.peer, peer.sign_pk); assert.equal(direct.payload.group, null);
  assert.equal(direct.payload.origin_msg_id, 102); assert.equal(direct.payload.callback_data, 'next');
  assert.equal(groupReply.peer, peer.sign_pk); assert.equal(groupReply.payload.origin_msg_id, 103);
  assert.equal(Buffer.from(groupReply.payload.group.id).toString('hex'), group);
  for (const args of [{ contactId: 1, messageId: 3, callbackData: 'next' }, { contactId: 1, messageId: 2, callbackData: 'forged' }]) {
    await assert.rejects(rpc('press_button', args), /Button is unavailable/);
  }
  backend.state.contacts[0].trust = 2;
  await assert.rejects(rpc('press_button', { contactId: 1, messageId: 2, callbackData: 'next' }), /sender is unavailable/);
  assert.equal(backend.state.outbox.length, 2);
});

test('direct and group typing coalesce separately and media respects scope, order and limit', async () => {
  const { backend, rpc, group } = setup();
  await rpc('send_typing', { contactId: 1, typing: true });
  await rpc('send_typing', { groupId: group, typing: true });
  await rpc('send_typing', { groupId: group, typing: false });
  assert.deepEqual(backend.state.outbox.map(row => [!!row.payload.group, row.payload.typing]), [[false, true], [true, false]]);
  backend.state.messages.push({ ...backend.state.messages[0], id: 6 });
  backend.state.attachments = [2, 3, 6].map(message_id => ({ id: message_id + 10, message_id, size: 4, name: 'test' }));
  assert.deepEqual((await rpc('list_media_contact', { contactId: 1, limit: 1 })).map(file => file.id), [16]);
  assert.deepEqual(await rpc('list_media_group', { groupId: group, limit: 0 }), []);
});

test('gallery names the sender, hides expired files, and local removal keeps text, siblings and moving files', async () => {
  const { backend, rpc, group, peer } = setup();
  const { state } = backend;
  state.messages.push({ ...state.messages[0], id: 7, expires_at: Date.now() - 1 });
  state.attachments = [
    { id: 21, message_id: 2, size: 10, name: 'small' },
    { id: 22, message_id: 2, size: 900, name: 'big' },
    { id: 23, message_id: 7, size: 5000, name: 'expired' },
    { id: 24, message_id: 3, size: 70, name: 'group file' },
  ];
  state.transfers.push({ peer: peer.sign_pk, message_id: 3, incoming: true, status: 'receiving', attachment_id: 24,
    file_id: Array(16).fill(5), name: 'group file', size: 70, sha256: Array(32).fill(0), chunk_size: 70, held: '',
    storage: null, final_index: 0, final_sent_at: 0 });
  const bySize = await rpc('list_media_contact', { contactId: 1, limit: 10, bySize: true });
  assert.deepEqual(bySize.map(file => file.id), [22, 21], 'an expired message lists no file');
  assert.equal(bySize[0].sender_sign_pk, peer.sign_pk); assert.equal(bySize[0].outgoing, false);
  assert.deepEqual((await rpc('list_media_contact', { contactId: 1, limit: 10 })).map(file => file.id), [22, 21]);
  assert.deepEqual((await rpc('chat_storage')).map(chat => [chat.contact_id, chat.group_id, chat.files, chat.bytes]),
    [[1, null, 2, 910], [null, group, 1, 70]]);
  const result = await rpc('remove_attachments', { attachmentIds: [22, 24, 99] });
  assert.deepEqual(result, { removed: 1, skipped: 2, freed: 900, message_ids: [2] });
  assert.deepEqual(state.attachments.map(file => file.id), [21, 24]);
  assert.equal(state.messages.find(row => row.id === 2).body, 'reply');
  assert.deepEqual((await rpc('list_media_contact', { contactId: 1, limit: 10 })).map(file => file.id), [21]);
  await assert.rejects(rpc('remove_attachments', { attachmentIds: [0] }), /Invalid attachment selection/);
});

test('deleting for both hides local history immediately and forgets the session after the wipe is deposited', async () => {
  const { backend, rpc, peer, forgotten } = setup();
  await rpc('delete_contact', { id: 1, forBoth: true });
  assert.deepEqual(await rpc('list_contacts'), []);
  assert.deepEqual(await rpc('list_messages', { contactId: 1 }), []);
  const [item] = backend.state.outbox;
  assert.equal(item.wipeRoute.dh_pk, peer.dh_pk);
  assert.deepEqual(backend.terminalCandidates(peer.sign_pk), [peer.i2p_address]);
  assert.equal(item.payload.wipe, true);
  assert.equal(forgotten.length, 0);
  const deposits = [];
  backend.relay = { async deposit(route, key, bytes) { deposits.push([route, key, [...bytes]]); } };
  await backend.sendItem(item, backend.generation);
  assert.deepEqual(deposits, [[peer.i2p_address, peer.sign_pk, [9]]]);
  assert.deepEqual(forgotten, [peer.sign_pk]); assert.deepEqual(backend.state.outbox, []);
  assert.deepEqual(backend.terminalCandidates(peer.sign_pk), []);
});

test('incoming requests are removed locally and an offline wipe expires', async () => {
  const first = setup();
  first.backend.state.contacts[0].request = 'incoming';
  await first.rpc('delete_contact', { id: 1, forBoth: true });
  assert.deepEqual(first.backend.state.outbox, []);
  assert.deepEqual(first.forgotten, [first.peer.sign_pk]);
  const second = setup();
  await second.rpc('delete_contact', { id: 1, forBoth: true });
  second.backend.state.outbox[0].send_until = Date.now() - 1;
  await second.rpc('set_display_name', { name: 'test' });
  assert.deepEqual(second.backend.state.outbox, []);
  assert.deepEqual(second.forgotten, [second.peer.sign_pk]);
});

test('link statistics reflect an authenticated message receipt and a returning peer', async () => {
  const { backend, rpc, peer } = setup();
  await rpc('send_typing', { contactId: 1, typing: true });
  const [item] = backend.state.outbox;
  const ack = { ...item.payload, typing: null, ack_for: 20 };
  backend.state.messages.push({ ...backend.state.messages[0], id: 20, outgoing: true, origin: 20 });
  item.row = 20; item.at = Date.now() - 123; item.deposited = true;
  backend.engine.decrypt = () => JSON.stringify({ sign_pk: peer.sign_pk, dh_pk: peer.dh_pk, payload: ack });
  backend.unreachable.add(1);
  assert.deepEqual(await rpc('list_unreachable_contacts'), [1]);
  backend.resumePeerRetries(peer.sign_pk, backend.generation);
  assert.deepEqual(await rpc('list_unreachable_contacts'), []);
  await backend.receive(peer.sign_pk, Uint8Array.of(123));
  const stats = await rpc('link_stats', { contactId: 1 });
  assert.ok(stats.rtt_ms >= 123 && stats.rtt_ms < 600000);
  assert.equal((await rpc('link_stats')).rtt_ms, null);
});

test('manual unread marks survive empty direct and group conversations and clear independently', async () => {
  const { backend, rpc, group } = setup();
  backend.state.messages = [];
  await rpc('mark_read', { contactId: 1, unread: true });
  await rpc('mark_group_read', { groupId: group, unread: true });
  assert.equal(await rpc('unread_count', { contactId: 1 }), 1);
  assert.equal(await rpc('group_unread_count', { groupId: group }), 1);
  await rpc('mark_read', { contactId: 1 });
  assert.equal(await rpc('unread_count', { contactId: 1 }), 0);
  assert.equal(await rpc('group_unread_count', { groupId: group }), 1);
});

test('silent send is encoded on each selected outgoing letter only', async () => {
  const { backend, rpc, group } = setup();
  backend.prepareFiles = async () => [];
  for (const [cmd, args, silent] of [
    ['send_message', { contactId: 1 }, true], ['send_group_message', { groupId: group }, true],
    ['send_message', { contactId: 1 }, false],
  ]) {
    await rpc(cmd, { ...args, body: 'text', silent });
    assert.equal(backend.state.outbox.at(-1).payload.notify_sound, silent ? 'silent' : null);
  }
});

test('history folds authenticated reply changes without consuming page slots or crossing chats', async () => {
  const { backend, rpc, peer, group } = setup();
  const parent = backend.state.messages[1], body = 'GIPNY/1! {"kind":"vote","item":0,"seq":1,"nonce":"00000000000000000000000000000001"}';
  backend.state.messages.push(
    { ...parent, id: 4, body: 'reply in thread', reply_to: parent.id },
    { ...parent, id: 5, sender_sign_pk: peer.sign_pk, body, reply_to: parent.id },
    { ...parent, id: 6, body, reply_to: parent.id, expires_at: Date.now() - 1 },
    { ...backend.state.messages[0], id: 7, body, reply_to: parent.id },
    { ...parent, id: 8, body, reply_to: parent.id, deleted_at: Date.now() },
  );
  const rows = await rpc('list_group_messages', { groupId: group, limit: 2 });
  assert.deepEqual(rows.map(row => row.id), [4, 3]);
  assert.deepEqual(rows[1].changes.map(row => row.sender_sign_pk), [peer.sign_pk]);
  assert.equal(await rpc('message_position', { groupId: group, messageId: parent.id }), 1);
  assert.deepEqual((await rpc('message_thread', { messageId: 4, afterId: 0, limit: 5 })).map(x => x.id), [3, 4]);
  parent.expires_at = Date.now() - 1;
  assert.deepEqual(await rpc('message_thread', { messageId: 3, afterId: 0, limit: 5 }), []);
});

test('private notes, bookmarks and reminders stay inside one profile and reflect deletion and expiry', async () => {
  const { backend, rpc } = setup(), profile = 'example';
  backend.storage.name = profile;
  backend.state.nextId = 10;
  const notebook = () => rpc('list_personal_items', { profile, section:'notebook' });
  const reminders = () => rpc('list_personal_items', { profile, section:'reminder' });
  const dueAt = Date.now() + 60000;
  await rpc('save_personal_note', { profile, body:'my private link' });
  for (const messageId of [2,3]) {
    await rpc('save_message_reference', {profile,messageId});
    await rpc('save_message_reference', {profile,messageId,dueAt});
    await rpc('save_message_reference', {profile,messageId,dueAt:dueAt+1});
  }
  assert.equal((await notebook()).length,3);
  assert.equal((await reminders()).length,2);
  assert.equal(backend.state.outbox.length,0);
  assert.ok(backend.state.personalItems.filter(i => i.messageId).every(i => i.body === ''));
  backend.state.messages[0].deleted_at = Date.now();
  backend.state.messages[1].expires_at = Date.now()-1;
  assert.equal((await notebook()).length,1);
  assert.deepEqual(await reminders(),[]);
  await assert.rejects(rpc('save_personal_note',{profile:'other',body:'unsafe'}),/profile changed/i);
});

test('late scheduled text is accepted once into the normal outbox and gets a fresh TTL', async () => {
  const { backend,rpc,group } = setup(), profile = 'example';
  backend.storage.name=profile;
  backend.state.nextId = 10;
  const starting = Date.now(), original = Date.now;
  let current = starting;
  Date.now = () => current;
  try {
    const dueAt = starting + 15000;
    await rpc('schedule_text',{profile,contactId:1,body:'scheduled DM',ttlSecs:60,dueAt});
    await rpc('schedule_text',{profile,groupId:group,body:'scheduled group',ttlSecs:90,dueAt});
    assert.equal(backend.state.outbox.length,0);
    assert.equal((await rpc('list_personal_items',{profile,section:'scheduled'})).length,2);
    current = dueAt + 65_000;
    await backend.transact(() => {});
    await backend.transact(() => {});
    assert.deepEqual(backend.state.outbox.map(row => row.payload.body),['scheduled DM','scheduled group']);
    assert.deepEqual(backend.state.messages.slice(-2).map(row => row.expires_at),[current+60_000,current+90_000]);
    assert.equal((await rpc('list_personal_items',{profile,section:'scheduled'})).length,0);
  } finally {Date.now=original;}
});

test('group activity arriving before its original resolves once and a duplicate envelope is harmless', async () => {
  const { backend, rpc, group, peer } = setup();
  backend.state.nextId = 50;
  await rpc('send_typing', { groupId: group, typing: true });
  const template = backend.state.outbox[0].payload;
  const receive = async (byte, origin, body, target) => {
    const payload = { ...template, origin_msg_id: origin, sent_at: Date.now(), typing: null, body, reply_to:
      target == null ? null : { origin_msg_id: target, sender_sign_pk: [...Buffer.from(peer.sign_pk, 'hex')] } };
    backend.engine.decrypt = () => JSON.stringify({ sign_pk: peer.sign_pk, dh_pk: peer.dh_pk, payload });
    await backend.receive(peer.sign_pk, Uint8Array.of(byte));
  };
  const change = 'GIPNY/1! {"kind":"reaction","seq":1,"nonce":"00000000000000000000000000000001","emoji":"👍","enabled":true}';
  await receive(70, 700, change, 500);
  await receive(80, 500, 'Original', null);
  await receive(70, 700, change, 500);
  await receive(81, 700, change, 500);
  backend.engine.decrypt = () => JSON.stringify({ sign_pk: peer.sign_pk, dh_pk: peer.dh_pk, payload:
    { ...template, origin_msg_id: 0, typing: null, edit_of: 700, body: 'replacement', sent_at: Date.now() } });
  await backend.receive(peer.sign_pk, Uint8Array.of(82));
  const rows = await rpc('list_group_messages', { groupId: group, limit: 10 });
  const root = rows.find(row => row.body === 'Original');
  assert.ok(root);
  assert.deepEqual(root.changes.map(item => [item.sender_sign_pk, item.body]), [[peer.sign_pk, change]]);
  assert.equal(rows.some(row => row.body === change), false);
  assert.equal(backend.state.messages.find(row => row.body === change).read, true);
});

test('download commands keep legacy bytes out of storage and accept one file from an incoming message', async () => {
  const { backend, rpc, peer } = setup();
  backend.state.nextId = 50;
  const allocations = [];
  backend.files = { async create(size, chunk_size) {
    allocations.push(size);
    return { id: 'aa'.repeat(32), key: '00'.repeat(72), size, chunk_size };
  } };
  await rpc('set_attachment_download_policy', { policy: 'image=0' });
  assert.match(await rpc('get_attachment_download_policy'), /image=0/);
  await rpc('send_typing', { contactId: peer.id, typing: true });
  const template = backend.state.outbox[0].payload;
  const offers = [1, 2].map(id => ({
    file_id: Array(16).fill(id), name: 'picture.png', size: 1, chunk_size: 196608, sha256: Array(32).fill(7),
  }));
  const receive = async (byte, payload) => {
    backend.engine.decrypt = () => JSON.stringify({ sign_pk: peer.sign_pk, dh_pk: peer.dh_pk, payload });
    await backend.receive(peer.sign_pk, Uint8Array.of(byte));
  };
  await receive(100, { ...template, typing: null, origin_msg_id: 500, sent_at: Date.now(), body: 'Pictures', files: offers,
    attachments: [{ name: 'legacy.png', data: [99] }] });
  const msg = backend.state.messages.find(row => row.body === 'Pictures');
  const files = async () => (await rpc('message_files', { messageIds: [msg.id] }))[msg.id];
  assert.deepEqual(allocations, []);
  assert.equal((await files()).attachments.length, 0);
  assert.deepEqual((await files()).progress.map(row => row.status), ['held', 'held', 'cancelled']);
  assert.deepEqual(msg.declined_inline, [{ name: 'legacy.png', size: 1 }]);
  await rpc('accept_incoming_files', { messageId: msg.id, fileId: '02'.repeat(16) });
  assert.deepEqual(allocations, [1]);
  await rpc('decline_incoming_files', { messageId: msg.id, fileId: '01'.repeat(16) });
  assert.equal((await files()).progress.find(file => file.file_id === '01'.repeat(16)).status, 'cancelled');
  assert.equal((await files()).progress.find(file => file.file_id === '02'.repeat(16)).status, 'receiving');
  assert.deepEqual(backend.state.outbox.filter(item => item.payload?.file_ack).map(item => item.payload.file_ack.file_id), [offers[1].file_id]);
});
