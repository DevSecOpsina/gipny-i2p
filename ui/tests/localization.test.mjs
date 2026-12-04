import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { Window } from 'happy-dom';

// Bundle the real TS modules with the same compiler as production. No router,
// account, WebSocket connection or browser binary is needed by these tests.
const dir = await mkdtemp(join(tmpdir(), 'gipny-i18n-'));
await build({ configFile: false, logLevel: 'silent', build: {
  outDir: dir, emptyOutDir: false, rolldownOptions: { output: { banner: 'const Event = window.Event;' } }, lib: { entry: 'tests/entry.ts', formats: ['es'], fileName: () => 'entry.mjs' },
} });
const win = new Window({ url: 'http://localhost/' });
for (const key of ['window', 'document', 'localStorage', 'navigator', 'Node', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'File', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  Object.defineProperty(globalThis, key, { value: key === 'window' ? win : win[key], configurable: true });
}
win.__TAURI_INTERNALS__ = {};
const ui = await import(pathToFileURL(join(dir, 'entry.mjs')).href);
const cardFixtures = JSON.parse(await readFile(new URL('../../tests/fixtures/contact-cards-v3.json', import.meta.url), 'utf8'));
const { t, setLang, getLang, LANGS, translations, App, Store, Api } = ui;

const calls = [];
let logSettings = { available: true, enabled: false, path: '/tmp/example.log' };
ui.mockIPC((cmd, args) => {
  calls.push(cmd);
  if (cmd === 'message_files') return Object.fromEntries((args?.messageIds ?? []).map(id => [id, { attachments: [], progress: [] }]));
  if (cmd === 'log_settings' && logSettings instanceof Error) return Promise.reject(logSettings);
  const responses = {
    get_contact_note: '', get_contact_folders: [], get_avatar_choices: {}, get_chat_prefs: { ttlSecs: null, ttlChosen: true },
    list_attachments: [], files_progress: [], list_group_members: [], list_media_contact: [], list_media_group: [], chat_storage: [], list_personal_items: [],
    link_stats: { our_hops: 2, their_hops: 2, padded: true, route: 'relay', rtt_ms: null }, get_relay_info: null, get_relay_address: '', my_b32: '',
    update_configured: false, list_apk_artifacts: { version: '0.4.18', artifacts: [] },
    current_version: '0.4.18', get_attachment_privacy: true, get_attachment_download_policy: '', get_clear_on_lock: false,
    get_agent_mode: null, get_router_settings: { transit: 'balanced', upnp: 'on' },
    log_settings: logSettings,
    my_bundle: { sign_pk: 'a'.repeat(64), dh_pk: 'b'.repeat(64), signed_prekey: 'c'.repeat(64), signed_prekey_sig: 'd'.repeat(128), one_time_prekey: null },
  };
  return responses[cmd] ?? null;
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
after(async () => { await win.happyDOM.abort(); await rm(dir, { recursive: true, force: true }); });

test('the profile name is derived from the display name, unique on this device', () => {
  const { profileSlug, profileNameFor, PROFILE_NAME_MAX } = ui;
  assert.equal(profileSlug('Alice'), 'alice');
  assert.equal(profileSlug('Honor Test'), 'honor-test');
  assert.equal(profileSlug('  Анна  Щукина '), 'anna-shchukina');
  assert.equal(profileSlug('Zoë Müller-Weiß'), 'zoe-muller-wei');
  assert.equal(profileSlug('ខ្មែរ'), '', 'a script without transliteration leaves nothing');
  assert.equal(profileNameFor('ខ្មែរ', []), 'profile');
  assert.equal(profileNameFor('Alice', ['alice']), 'alice-2');
  assert.equal(profileNameFor('ALICE', ['alice', 'alice-2']), 'alice-3');
  const long = 'x'.repeat(40);
  assert.equal(profileNameFor(long, []).length, PROFILE_NAME_MAX);
  assert.equal(profileNameFor(long, ['x'.repeat(32)]).length, PROFILE_NAME_MAX, 'the suffix fits inside the limit');
  for (const name of [profileNameFor('Анна', []), profileNameFor('a b_c', []), profileNameFor(long, ['x'.repeat(32)])]) {
    assert.match(name, /^[A-Za-z0-9_-]{1,32}$/, 'what the core accepts as a profile name');
  }
});

test('v3 cards match Rust and Python vectors and reject malformed canonical encodings', () => {
  for (const vector of cardFixtures.valid) {
    const source = vector.input;
    const encoded = ui.encodeCard(source.i2p_address, source.sign_pk, source.dh_pk, source.name, source.relay);
    assert.equal(encoded, vector.encoded, vector.id);
    const decoded = ui.decodeCard(encoded);
    assert.deepEqual(decoded, {
      i2p_address: vector.decoded.i2p_address, signPk: source.sign_pk, dhPk: source.dh_pk,
      ...(source.relay ? { relay: vector.decoded.relay } : {}),
      ...(source.name ? { name: source.name } : {}),
    }, vector.id);
    assert.equal(ui.encodeCard(decoded.i2p_address, decoded.signPk, decoded.dhPk, decoded.name, decoded.relay), encoded);
  }
  for (const vector of cardFixtures.invalid) assert.equal(ui.decodeCard(vector.encoded), null, vector.id);
  const sample = cardFixtures.valid[0].input;
  assert.throws(() => ui.encodeCard(sample.i2p_address, sample.sign_pk, sample.dh_pk, 'я'.repeat(49), sample.relay));
  assert.throws(() => ui.encodeCard(sample.i2p_address, sample.sign_pk, sample.dh_pk, '\ud800', sample.relay));
  assert.throws(() => ui.encodeCard(sample.i2p_address, sample.sign_pk, sample.dh_pk, undefined, ''));
  assert.throws(() => ui.encodeCard(sample.i2p_address, sample.sign_pk.slice(1), sample.dh_pk));
  assert.throws(() => ui.encodeCard(sample.i2p_address, sample.sign_pk, sample.dh_pk + '00'));
  assert.throws(() => ui.encodeCard('a'.repeat(51) + 'b.b32.i2p', sample.sign_pk, sample.dh_pk));
});

test('valid legacy v1/v2 cards still import and exports migrate to v3', () => {
  const input = cardFixtures.valid[0].input;
  const v1 = `gipny:v1:${input.i2p_address}:${input.sign_pk}:${input.dh_pk}:Мурка`;
  const v2 = `gipny:v2:${input.i2p_address}:${input.sign_pk}:${input.dh_pk}:${input.relay}:${encodeURIComponent('Мурка:1')}`;
  assert.equal(ui.decodeCard(v1).name, 'Мурка');
  const decoded = ui.decodeCard(v2);
  assert.equal(decoded.name, 'Мурка:1');
  assert.match(ui.encodeCard(decoded.i2p_address, decoded.signPk, decoded.dhPk, decoded.name, decoded.relay), /^gipny:v3:/);
  assert.equal(ui.decodeCard(v2.replace(encodeURIComponent('Мурка:1'), '%FF')), null);
});

test('card export keeps copying disabled until ready and never copies an encoding error', async () => {
  const previousLang = getLang();
  const previous = { address: Api.getRelayAddress, info: Api.getRelayInfo, qr: Api.qrSvg,
    clipboard: Object.getOwnPropertyDescriptor(navigator, 'clipboard') };
  const source = cardFixtures.valid[0].input;
  const copied = [], qr = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { copied.push(text); } } });
  try {
    Api.qrSvg = async (card) => { qr.push(card); return '<svg></svg>'; };
    for (const lang of Object.keys(translations)) {
      setLang(lang);
      const relay = deferred();
      Api.getRelayAddress = () => relay.promise;
      Api.getRelayInfo = async () => null;
      const store = new Store();
      store.identity.set({ i2p_address: source.i2p_address, card: { sign_pk: source.sign_pk, dh_pk: source.dh_pk }, fingerprint: 'a'.repeat(64) });
      store.displayName.set('я'.repeat(49));
      const modal = new ui.IdentityModal(store, () => {});
      document.body.append(modal.el);
      const copy = [...modal.el.querySelectorAll('button')].find((button) => button.textContent === t('identity.copy_card'));
      assert.equal(copy.disabled, true, 'relay has not become available');
      const before = copied.length;
      copy.click(); await tick();
      assert.equal(copied.length, before);
      relay.resolve(source.relay); await tick();
      assert.equal(copy.disabled, true, 'overlong UTF-8 name cannot produce a card');
      assert.ok(modal.el.textContent.includes(t('card.encode_error')));
      copy.click(); await tick(); assert.equal(copied.length, before);
      const name = modal.el.querySelector('input.input');
      name.value = 'Мурка'; name.dispatchEvent(new win.Event('input'));
      assert.equal(copy.disabled, false);
      copy.click(); await tick();
      assert.equal(copied.length, before + 1);
      assert.equal(ui.decodeCard(copied.at(-1)).name, 'Мурка');
      assert.ok(qr.includes(ui.cardLink(copied.at(-1))), 'the QR carries the link to the copied card');
      modal.el.remove();
    }
  } finally {
    setLang(previousLang);
    Api.getRelayAddress = previous.address; Api.getRelayInfo = previous.info; Api.qrSvg = previous.qr;
    if (previous.clipboard) Object.defineProperty(navigator, 'clipboard', previous.clipboard);
    else delete navigator.clipboard;
  }
});

test('browser card export paints its QR when there is no hosted relay', async () => {
  const previous = { address: Api.getRelayAddress, info: Api.getRelayInfo, qr: Api.qrSvg,
    clipboard: Object.getOwnPropertyDescriptor(navigator, 'clipboard') };
  const source = cardFixtures.valid[0].input;
  const qr = [], copied = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { copied.push(text); } } });
  try {
    Api.qrSvg = async (card) => { qr.push(card); return '<svg></svg>'; };
    Api.getRelayAddress = async () => source.relay;
    // Browser core reports `unconfigured`: it hosts no relay, its own
    // destination from get_relay_address is the mailbox in the card.
    Api.getRelayInfo = async () => ({ hosted: { state: 'unconfigured', reason: 'offline' },
      dial: { attempts: 0, last_error: null, unreachable_checks: 0, unreachable_error: null } });
    const store = new ui.Store();
    store.identity.set({ i2p_address: source.i2p_address, card: { sign_pk: source.sign_pk, dh_pk: source.dh_pk }, fingerprint: 'a'.repeat(64) });
    const modal = new ui.IdentityModal(store, () => {});
    document.body.append(modal.el);
    const copy = [...modal.el.querySelectorAll('button')].find((button) => button.textContent === t('identity.copy_card'));
    await tick();
    assert.equal(copy.disabled, false, 'the browser destination is a writable relay');
    copy.click(); await tick();
    assert.equal(copied.length, 1);
    assert.ok(qr.includes(ui.cardLink(copied[0])), 'the QR carries the link to the copied browser card');
    assert.equal(ui.decodeCard(copied[0]).relay, source.relay);
    assert.ok(!modal.el.textContent.includes(t('identity.could_not_generate_qr_code')));
    modal.el.remove();
  } finally {
    Api.getRelayAddress = previous.address; Api.getRelayInfo = previous.info; Api.qrSvg = previous.qr;
    if (previous.clipboard) Object.defineProperty(navigator, 'clipboard', previous.clipboard);
    else delete navigator.clipboard;
  }
});

test('locale choice respects saved preferences and handles unavailable storage', () => {
  assert.equal(ui.detectLang('ru', ['en-US']), 'ru');
  assert.equal(ui.detectLang('en', ['ru-RU']), 'en');
  assert.equal(ui.detectLang('de', ['ru']), 'de');
  assert.equal(ui.detectLang(null, ['ru-RU']), 'ru');
  assert.equal(ui.detectLang(null, ['de-DE']), 'de');
  assert.equal(ui.detectLang(null, ['de-CH', 'ru']), 'ru');
  assert.equal(ui.detectLang(null, ['en-US', 'DE-at']), 'en');
  assert.equal(ui.detectLang(null, ['de']), 'de');
  assert.equal(ui.detectLang(null, ['deutsch', 'russian']), 'en', 'language tags must match a full prefix');
  assert.equal(ui.detectLang('invalid', []), 'en');
  assert.equal(ui.detectLang(null, ['en-US', 'ru-RU']), 'ru', 'any preferred Russian locale');
  assert.equal(ui.detectLang(null, ['uk-UA', 'be-BY']), 'uk', 'other Cyrillic locales are not Russian');
  assert.equal(ui.detectLang(null, ['en-US'], true), 'ru', 'a Russian keyboard layout');
  assert.equal(ui.detectLang('en', ['ru-RU'], true), 'en', 'an explicit choice wins');
  assert.equal(ui.detectLang(null, ['de-DE'], true), 'ru', 'a Russian keyboard takes priority over German');
  assert.equal(ui.detectLang('de', ['ru-RU'], true), 'de', 'saved German also wins over a Russian keyboard');
  assert.equal(ui.isRussianLayout('йцукенгшщзхъфывапролджэячсмитьбю'.split('')), true);
  assert.equal(ui.isRussianLayout('йцукенгшщзхїфівапролджєячсмитьбю'.split('')), false);
  const old = win.localStorage.setItem;
  win.localStorage.setItem = () => { throw new Error('storage disabled'); };
  try {
    for (const lang of Object.keys(translations)) {
      assert.doesNotThrow(() => setLang(lang));
      assert.equal(getLang(), lang);
      assert.equal(document.documentElement.lang, lang);
    }
  } finally { win.localStorage.setItem = old; }
  setLang('de');
  assert.equal(ui.getLocale(), 'de-DE');
  setLang('invalid');
  assert.equal(getLang(), 'de', 'invalid runtime choices are ignored');
  setLang('de');
  assert.equal(localStorage.getItem('gipny.lang'), 'de', 'an explicit detected language is saved');
  setLang('en');
  setLang('en');
  assert.equal(localStorage.getItem('gipny.lang'), 'en');
  assert.equal(ui.getLocale(), 'en-GB');
  setLang('ru');
  assert.equal(ui.getLocale(), 'ru-RU');
});

test('system languages collect unique navigator, Intl and keyboard languages in order', (ctx) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  ctx.after(() => Object.defineProperty(globalThis, 'navigator', original));
  ctx.mock.method(Intl, 'DateTimeFormat', () => ({ resolvedOptions: () => ({ locale: 'vi-VN' }) }));
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    languages: ['fr-FR', 'HI-in', 'hi', 'deutsch', 'DE-at'], language: 'uk',
  } });
  assert.deepEqual(ui.detectSystemLangs(undefined, ['ñ']), ['hi', 'de', 'uk', 'vi', 'es']);
  assert.deepEqual(ui.detectSystemLangs(undefined, ['ß']), ['hi', 'de', 'uk', 'vi']);
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
  assert.deepEqual(ui.detectSystemLangs(), ['vi']);
});

test('a delayed Russian keyboard detection respects both saved and newly chosen German', async () => {
  await build({ configFile: false, logLevel: 'silent', build: {
    outDir: dir, emptyOutDir: false, lib: { entry: 'src/features/localization/i18n.ts', formats: ['es'], fileName: () => 'i18n.mjs' },
  } });
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalDateTimeFormat = Intl.DateTimeFormat;
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const saved = localStorage.getItem('gipny.lang');
  const documentLang = document.documentElement.lang;
  let pending = deferred(), layoutRequests = 0;
  const russianKeys = new Map([['KeyS', 'ы'], ['BracketRight', 'ъ'], ['Quote', 'э']]);
  try {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
      languages: ['de-DE'], language: 'de-DE',
      keyboard: { getLayoutMap: () => { layoutRequests++; return pending.promise; } },
    } });
    Intl.DateTimeFormat = () => ({ resolvedOptions: () => ({ locale: 'de-DE' }) });
    const moduleUrl = pathToFileURL(join(dir, 'i18n.mjs')).href;
    localStorage.setItem('gipny.lang', 'de');
    const savedGerman = await import(`${moduleUrl}?saved`);
    assert.equal(savedGerman.getLang(), 'de');
    assert.equal(layoutRequests, 0, 'a saved language does not request keyboard detection');

    localStorage.removeItem('gipny.lang');
    const detectedGerman = await import(`${moduleUrl}?detected`);
    assert.equal(detectedGerman.getLang(), 'de');
    assert.equal(layoutRequests, 1);
    pending.resolve(russianKeys); await tick();
    assert.equal(detectedGerman.getLang(), 'ru', 'Russian layout overrides automatic German');
    assert.equal(detectedGerman.getDetectedLang(), 'ru');
    assert.equal(document.documentElement.lang, 'ru');
    assert.equal(localStorage.getItem('gipny.lang'), null, 'automatic detection is not persisted');
    detectedGerman.setLang('vi');
    assert.equal(detectedGerman.getDetectedLang(), 'ru', 'the original suggestion survives a manual switch');
    localStorage.removeItem('gipny.lang');

    pending = deferred();
    const chosenGerman = await import(`${moduleUrl}?chosen`);
    assert.equal(chosenGerman.getLang(), 'de');
    assert.equal(layoutRequests, 2);
    chosenGerman.setLang('de');
    pending.resolve(russianKeys); await tick();
    assert.equal(chosenGerman.getLang(), 'de', 'an explicit choice wins while detection is pending');
    assert.equal(document.documentElement.lang, 'de');
    assert.equal(localStorage.getItem('gipny.lang'), 'de');
    for (const [lang, keys] of Object.entries({ uk: ['і', 'ї', 'є'], de: ['ä', 'ö', 'ü'], km: ['ក'], vi: ['đ'], hi: ['क'], zh: ['中'] })) {
      localStorage.removeItem('gipny.lang');
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
        languages: ['en-US'], language: 'en-US', keyboard: { getLayoutMap: () => pending.promise },
      } });
      Intl.DateTimeFormat = () => ({ resolvedOptions: () => ({ locale: 'en-US' }) });
      pending = deferred();
      const automatic = await import(`${moduleUrl}?automatic-${lang}`);
      assert.equal(automatic.getLang(), 'en');
      pending.resolve(new Map(keys.map((key, i) => [String(i), key]))); await tick();
      assert.equal(automatic.getLang(), lang);
      assert.equal(localStorage.getItem('gipny.lang'), null);
      pending = deferred();
      const explicit = await import(`${moduleUrl}?explicit-${lang}`);
      explicit.setLang('hi');
      pending.resolve(russianKeys); await tick();
      assert.equal(explicit.getLang(), 'hi');
    }
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { search: '?lang=vi' } });
    localStorage.removeItem('gipny.lang');
    pending = deferred();
    const handoff = await import(`${moduleUrl}?handoff`);
    assert.equal(handoff.getLang(), 'vi');
    assert.equal(handoff.hasLanguagePreference(), false);
    pending.resolve(russianKeys); await tick();
    assert.equal(handoff.getLang(), 'vi', 'site hint is stable during delayed layout detection');
    assert.equal(localStorage.getItem('gipny.lang'), null);
    localStorage.setItem('gipny.lang', 'de');
    const existing = await import(`${moduleUrl}?existing-handoff`);
    assert.equal(existing.getLang(), 'de', 'site handoff never overrides a saved choice');
  } finally {
    pending.resolve(russianKeys); await tick();
    Object.defineProperty(globalThis, 'navigator', originalNavigator);
    Intl.DateTimeFormat = originalDateTimeFormat;
    if (originalLocation) Object.defineProperty(globalThis, 'location', originalLocation); else delete globalThis.location;
    if (saved === null) localStorage.removeItem('gipny.lang');
    else localStorage.setItem('gipny.lang', saved);
    document.documentElement.lang = documentLang;
  }
});

test('every dictionary contains the same nonempty messages and placeholders as English', () => {
  const keys = Object.keys(translations.en);
  assert.deepEqual(LANGS.map(({ id }) => id).sort(), Object.keys(translations).sort());
  const placeholders = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const [lang, messages] of Object.entries(translations)) {
    assert.deepEqual(Object.keys(messages).sort(), [...keys].sort(), `${lang}: keys`);
    if (lang === 'de') assert.deepEqual(Object.keys(messages), keys, 'German follows English key order');
    for (const key of keys) {
      assert.ok(messages[key].trim(), `${lang}: ${key}`);
      assert.deepEqual(placeholders(messages[key]), placeholders(translations.en[key]), `${lang}: ${key}`);
    }
  }
  for (const [key, en] of Object.entries(translations.en)) {
    if (key !== 'settings.lang_ru') assert.doesNotMatch(en, /[А-Яа-яЁё]/, key);
  }
});

test('interpolation preserves user data, replacement tokens and braces literally', () => {
  for (const lang of Object.keys(translations)) {
    setLang(lang);
    const name = '$& $` $\' $$ {error} <script>alert(1)</script>';
    const text = t('profile.wiped_toast', { name });
    assert.ok(text.includes(name));
    assert.ok(t('chat.send_failed', { error: '{name}' }).includes('{name}'));
  }
});

test('all auth callsite messages exist in every locale, including the onboarding wizard', async () => {
  const sources = ['profiles/create.ts', 'authorization/unlock.ts', 'authorization/boot.ts'];
  const source = (await Promise.all(sources.map(path =>
    readFile(new URL(`../src/features/${path}`, import.meta.url), 'utf8')))).join('\n');
  const keys = new Set([...source.matchAll(/['"](auth\.[a-z0-9_]+)['"]/g)].map(match => match[1]));
  for (const key of ['auth.create_step', 'auth.next', 'auth.local_data_hint', 'auth.duress_setup_hint',
    'auth.duress_unavailable_browser', 'auth.advanced_options', 'auth.invalid_max_attempts', 'auth.other_profiles']) {
    assert.ok(keys.has(key), `${key}: exercised by an auth view`);
  }
  for (const [lang, messages] of Object.entries(translations)) {
    for (const key of keys) assert.ok(messages[key]?.trim(), `${lang}: ${key}`);
  }
});

test('error presentation translates known native errors without changing filenames', () => {
  const error = 'файл слишком большой: Отчёт.pdf (20 МБ, лимит 16 МБ)';
  setLang('en');
  assert.equal(ui.errorText('unsupported: установка отменена'), 'Installation cancelled');
  assert.equal(ui.logText('(журнал пуст)'), '(log is empty)');
  assert.equal(ui.logText('Строка диагностики'), 'Строка диагностики');
  assert.equal(ui.errorText(error), 'File too large: Отчёт.pdf (20 MB; limit 16 MB)');
  assert.match(ui.errorText('приватность вложений: не удалось разобрать PDF (файл зашифрован) — подсказка'), /PDF \(the file is encrypted\)/);
  assert.equal(ui.errorText('unexpected diagnostic: Отчёт.pdf'), 'unexpected diagnostic: Отчёт.pdf');
  setLang('ru');
  assert.equal(ui.errorText(error), error);
});

test('device access errors have actionable localized text without changing unknown errors or password markers', () => {
  const cases = [
    ['OS credential provider unavailable: hardware Android Keystore operation failed; unlock or provision protected OS credentials before opening GIPNY', 'auth.os_credentials_unavailable'],
    ['OS credential provider unavailable: Linux Secret Service is locked or did not respond; unlock or provision protected OS credentials before opening GIPNY', 'auth.os_credentials_unavailable'],
    ['Android protected credential provider could not initialize', 'auth.os_credentials_unavailable'],
    ['Android credential initialization closed', 'auth.os_credentials_unavailable'],
    ['Android protected credential provider is not ready', 'auth.os_credentials_unavailable'],
    ['device credential missing or inaccessible; raw profile copies cannot be opened; use an explicitly encrypted export/import', 'auth.device_credentials_missing'],
    ['profile belongs to another OS credential provider; use an explicitly encrypted export/import', 'auth.profile_other_device'],
    ['legacy unbound profile is unsupported; data was not deleted', 'auth.profile_legacy_unsupported'],
    ['legacy plaintext headless database is unsupported; data was not deleted', 'auth.profile_legacy_unsupported'],
    ['invalid device-binding metadata', 'auth.profile_binding_invalid'],
    ['device credential does not authenticate this profile; data and password attempt counter were not changed', 'auth.profile_binding_invalid'],
  ];
  for (const lang of Object.keys(translations)) {
    setLang(lang);
    for (const [marker, key] of cases) {
      assert.equal(ui.errorText(marker), t(key), `${lang}: ${marker}`);
      assert.equal(ui.errorText(new Error(marker)), t(key), `${lang}: Error wrapper`);
    }
    const unavailable = ui.errorText(cases[0][0]);
    if (lang === 'en') assert.match(unavailable, /protected key store/);
    if (lang === 'ru') assert.match(unavailable, /хранилищу ключей/);
    if (lang === 'de') assert.match(unavailable, /geschützte Schlüsselspeicher/);
    assert.doesNotMatch(unavailable, /hardware|JNI|Secret Service/);
    assert.equal(ui.errorText('invalid passphrase'), 'invalid passphrase');
    assert.equal(ui.errorText('unexpected diagnostic: vault.bin'), 'unexpected diagnostic: vault.bin');
    assert.equal(ui.errorText('OS credential provider unavailable: unexpected diagnostic'), 'OS credential provider unavailable: unexpected diagnostic');
  }
});

test('first-launch setup follows App lifecycle, keeps layout choices, and completes once', () => {
  localStorage.setItem('gipny.setup', 'pending');
  const store = new Store();
  const app = new App(store); document.body.append(app.el);
  try {
    assert.ok(app.el.querySelector('.language-setup'));
    const boxes = app.el.querySelectorAll('input[type=checkbox]');
    assert.equal(boxes.length, LANGS.length);
    assert.ok(boxes[1].checked && boxes[1].disabled, 'English cannot be removed');
    boxes[3].checked = true; boxes[3].dispatchEvent(new win.Event('change'));
    boxes[0].checked = false; boxes[0].dispatchEvent(new win.Event('change'));
    const detected = LANGS.find(({ id }) => id === ui.getDetectedLang());
    for (const { id, label, flag } of LANGS) {
      const picker = app.el.querySelector('select');
      assert.equal(picker.querySelector(`option[value=${id}]`).textContent, `${flag} ${label}`);
      picker.value = id; picker.dispatchEvent(new win.Event('change'));
      assert.ok(app.el.textContent.includes(t('setup.title')));
      assert.ok(app.el.textContent.includes(t('setup.detected', { language: detected.label })));
      for (const layout of LANGS) {
        assert.equal(app.el.querySelector(`input[value=${layout.id}]`).closest('label').textContent, `${layout.flag} ${layout.label}`);
      }
      assert.equal(app.el.querySelectorAll('input')[3].checked, true);
      assert.equal(app.el.querySelectorAll('input')[0].checked, false);
    }
    store.view.set('auth-create'); // asynchronous bootstrap must not dismiss setup
    assert.ok(app.el.querySelector('.language-setup'));
    app.el.querySelector('button.btn').click();
    assert.equal(app.el.querySelector('.language-setup'), null);
    assert.ok(app.el.textContent.includes(t('auth.create_step', { p0: 1 })));
    assert.equal(localStorage.getItem('gipny.setup'), 'done');
    assert.ok(ui.savedLayouts().includes('en') && ui.savedLayouts().includes('de'));
    assert.ok(!ui.savedLayouts().includes('ru'));
    assert.equal(ui.needsLanguageSetup(), false);
    const reopened = new App(store);
    try { assert.equal(reopened.el.querySelector('.language-setup'), null, 'completion survives rebuilding App'); }
    finally { reopened.destroy(); }
    const persisted = localStorage.getItem('gipny.osk.base-layouts');
    setLang('ru');
    assert.equal(localStorage.getItem('gipny.osk.base-layouts'), persisted);
    localStorage.removeItem('gipny.setup');
    assert.equal(ui.needsLanguageSetup(), false, 'legacy explicit preferences skip setup');
  } finally { app.destroy(); localStorage.removeItem('gipny.setup'); localStorage.removeItem('gipny.osk.base-layouts'); }
});

test('setup merges keyboard detection resolved after App mounts without overriding checkbox choices', async () => {
  const navigatorProps = new Map(['languages', 'language', 'keyboard'].map(key => [key, Object.getOwnPropertyDescriptor(navigator, key)]));
  const originalDateTimeFormat = Intl.DateTimeFormat;
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const documentLang = document.documentElement.lang;
  const storage = new Map(['gipny.lang', 'gipny.setup', 'gipny.osk.base-layouts', 'gipny.osk.layouts']
    .map(key => [key, localStorage.getItem(key)]));
  let app, pending;
  try {
    Object.defineProperty(navigator, 'languages', { configurable: true, value: ['en-US'] });
    Object.defineProperty(navigator, 'language', { configurable: true, value: 'en-US' });
    Object.defineProperty(navigator, 'keyboard', { configurable: true, value: { getLayoutMap: () => pending.promise } });
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { search: '' } });
    Intl.DateTimeFormat = () => ({ resolvedOptions: () => ({ locale: 'en-US' }) });
    for (const scenario of ['untouched', 'ru-removed', 'other-choice']) {
      for (const key of storage.keys()) localStorage.removeItem(key);
      pending = deferred();
      // A fresh instance of the real bundled App also starts fresh automatic
      // locale detection. Keep its layout promise unresolved until after mount.
      const fresh = await import(`${pathToFileURL(join(dir, 'entry.mjs')).href}?late-setup-${scenario}`);
      const store = new fresh.Store(); store.view.set('auth-create');
      app = new fresh.App(store); document.body.append(app.el);
      assert.equal(fresh.getLang(), 'en');
      assert.deepEqual([...app.el.querySelectorAll('input:checked')].map(input => input.value), ['en']);
      const change = (id, checked) => {
        const input = app.el.querySelector(`input[value=${id}]`);
        input.checked = checked; input.dispatchEvent(new win.Event('change'));
      };
      if (scenario === 'ru-removed') {
        change('ru', true); change('ru', false);
      } else if (scenario === 'other-choice') {
        change('de', true);
      }
      pending.resolve(new Map([['KeyS', 'ы'], ['BracketRight', 'ъ'], ['Quote', 'э']]));
      await tick();
      assert.equal(fresh.getLang(), 'ru');
      assert.equal(app.el.querySelector('select').value, 'ru');
      assert.equal(app.el.querySelector('input[value=ru]').checked, scenario !== 'ru-removed');
      assert.equal(app.el.querySelector('input[value=de]').checked, scenario === 'other-choice');
      assert.equal(app.el.querySelector('input[value=en]').checked, true);
      assert.equal(app.el.querySelector('input[value=en]').disabled, true);
      assert.equal(localStorage.getItem('gipny.osk.base-layouts'), null, 'inference is not an explicit preference yet');
      // A manual language switch must not discard overrides or infer that
      // language as another keyboard choice.
      fresh.setLang('vi');
      assert.equal(app.el.querySelector('input[value=vi]').checked, false);
      assert.equal(app.el.querySelector('input[value=ru]').checked, scenario !== 'ru-removed');
      app.el.querySelector('button.btn').click();
      const expected = ['en', ...(scenario === 'ru-removed' ? [] : ['ru']), ...(scenario === 'other-choice' ? ['de'] : [])];
      assert.deepEqual([...fresh.savedLayouts()].sort(), expected.sort());
      assert.equal(localStorage.getItem('gipny.setup'), 'done');
      assert.equal(fresh.needsLanguageSetup(), false);
      app.destroy(); app = null;
    }
  } finally {
    app?.destroy();
    pending?.resolve(new Map()); await tick();
    for (const [key, descriptor] of navigatorProps) {
      if (descriptor) Object.defineProperty(navigator, key, descriptor);
      else delete navigator[key];
    }
    Intl.DateTimeFormat = originalDateTimeFormat;
    if (originalLocation) Object.defineProperty(globalThis, 'location', originalLocation);
    else delete globalThis.location;
    for (const [key, value] of storage) {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    }
    document.documentElement.lang = documentLang;
  }
});

test('site language hints accept only the supported locale IDs', () => {
  for (const { id } of LANGS) assert.equal(ui.languageHint(`?lang=${id}`), id);
  for (const query of ['', '?lang=xx', '?lang=EN', '?lang=en-US', '?lang=%3Cscript%3E']) {
    assert.equal(ui.languageHint(query), null);
  }
});

test('language is available before login and preserves the complete creation wizard in memory', () => {
  const store = new Store();
  store.view.set('auth-create');
  setLang('ru');
  const app = new App(store); document.body.append(app.el);
  const draft = { step: 3, displayName: 'Alice', password: 'private-passphrase', confirmation: 'private-passphrase',
    pin: '804063', pinConfirmation: '804063', quickMethod: 'pin',
    duressPassword: 'different-duress', wipeOnDuress: false, maxAttempts: '7', advancedOpen: true };
  app.current.restoreDraft(draft);
  assert.equal(app.el.querySelector('.auth-language option[value=de]').textContent, '🇩🇪 Deutsch');
  for (const lang of LANGS.map(({ id }) => id)) {
    const previous = app.current;
    const previousPassword = previous.el.querySelector('#create-password');
    const picker = app.el.querySelector('.auth-language select');
    assert.deepEqual([...picker.options].map((option) => ({ id: option.value, label: option.textContent })), LANGS.map(({ id, label, flag }) => ({ id, label: `${flag} ${label}` })));
    picker.value = lang; picker.dispatchEvent(new win.Event('change'));
    assert.equal(getLang(), lang);
    assert.equal(document.documentElement.lang, lang);
    assert.equal(app.el.querySelector('.auth-language select').value, lang);
    assert.equal(app.el.querySelector('.auth-language select').getAttribute('aria-label'), t('settings.language'));
    assert.ok(app.el.textContent.includes(t('auth.create_btn')));
    assert.deepEqual(app.current.captureDraft(), draft);
    assert.equal(app.el.querySelector('[data-step="3"]').hidden, false);
    assert.equal(app.el.querySelector('.auth-step').textContent, t('auth.create_step', { p0: 3 }));
    assert.equal(app.el.querySelector('.hint').textContent, t('auth.name_hint', { p0: 'alice' }));
    if (previous !== app.current) assert.equal(previousPassword.value, '', 'destroyed views clear password fields');
  }
  for (const step of [1, 2]) {
    const earlier = { ...draft, step };
    app.current.restoreDraft(earlier);
    setLang(step === 1 ? 'en' : 'uk');
    assert.deepEqual(app.current.captureDraft(), earlier);
    assert.equal(app.el.querySelector(`[data-step="${step}"]`).hidden, false);
    assert.equal(app.el.querySelector('.auth-actions .btn:not(.btn-ghost)').textContent, t('auth.next'));
  }
  assert.ok(!JSON.stringify(localStorage).includes('private-passphrase'));
  assert.ok(!JSON.stringify(localStorage).includes('different-duress'));
  setLang('de');
  const password = app.el.querySelector('#create-password');
  store.view.set('auth-booting');
  assert.equal(password.value, '', 'leaving the wizard clears credentials rather than retaining a draft');
  assert.match(app.el.textContent, /SYSTEMSTART/);
  setLang('en');
  assert.match(app.el.textContent, /SYSTEM INITIALIZATION/);
  setLang('ru'); assert.match(app.el.textContent, /ЗАПУСК СИСТЕМЫ/);
  app.destroy();
});

test('pending setup survives an interrupted language choice and English-only selection', () => {
  localStorage.setItem('gipny.setup', 'pending');
  const store = new Store();
  let app = new App(store);
  try {
    setLang('de');
    assert.equal(ui.needsLanguageSetup(), true, 'choosing a language is not completion');
    app.destroy();
    app = new App(store);
    assert.ok(app.el.querySelector('.language-setup'));
    for (const input of app.el.querySelectorAll('input[type=checkbox]')) {
      if (input.value === 'en') continue;
      input.checked = false; input.dispatchEvent(new win.Event('change'));
    }
    setLang('vi');
    const english = app.el.querySelector('input[value=en]');
    assert.equal(english.checked, true); assert.equal(english.disabled, true);
    assert.equal(app.el.querySelectorAll('input:checked').length, 1);
    app.el.querySelector('button.btn').click();
    assert.deepEqual(ui.savedLayouts(), ['en']);
    assert.equal(localStorage.getItem('gipny.setup'), 'done');
  } finally {
    app.destroy(); localStorage.removeItem('gipny.setup'); localStorage.removeItem('gipny.osk.base-layouts');
  }
});

test('root and locale refresh preserve unlock fields without automatically opening an unlocked profile', async () => {
  const original = Api.vaultStatus;
  Api.vaultStatus = async () => ({ exists: true, unlocked: true, totp_enabled: true, biometric_available: true });
  const store = new Store();
  store.profiles.set(['alice', 'bob']); store.currentProfile.set('alice'); store.view.set('auth-unlock');
  const before = calls.length;
  let opened = 0;
  store.onUnlocked = async () => { opened++; };
  const app = new App(store); document.body.append(app.el);
  try {
    await tick();
    app.el.querySelector('#unlock-password').value = 'unlock-draft';
    app.el.querySelector('#unlock-totp').value = '012345';
    for (const { id } of LANGS) {
      setLang(id); await tick();
      assert.equal(store.view.get(), 'auth-unlock');
      assert.equal(app.el.querySelector('#unlock-password').value, 'unlock-draft');
      assert.equal(app.el.querySelector('#unlock-totp').value, '012345');
      assert.equal(app.el.querySelector('.auth-other-profiles').textContent, t('auth.other_profiles', { p0: 1 }));
    }
    assert.equal(opened, 0);
    assert.ok(!calls.slice(before).some(cmd => /vault_unlock|vault_create/.test(cmd)));
    assert.ok(!JSON.stringify(localStorage).includes('unlock-draft'));
    const password = app.el.querySelector('#unlock-password');
    app.destroy(); assert.equal(password.value, '');
  } finally { app.destroy(); Api.vaultStatus = original; }
});

test('settings list language endonyms and switch to German without duplicating modals', async () => {
  setLang('en');
  const store = new Store();
  const app = new App(store); document.body.append(app.el);
  try {
    app.openModal((close) => new ui.SettingsModal(store, app, close).el);
    for (const lang of ['de', 'en', 'ru', 'de']) {
      const modal = document.querySelector('.modal');
      assert.equal(modal.querySelector('label[for=opt-lang-de] .opt-title').textContent, 'Deutsch');
      assert.deepEqual([...modal.querySelectorAll('input[name=language]')].map((radio) => ({
        id: radio.id.slice('opt-lang-'.length), label: radio.closest('label').querySelector('.opt-title').textContent,
      })), LANGS.map(({ id, label }) => ({ id, label })));
      const radio = modal.querySelector(`#opt-lang-${lang}`);
      radio.checked = true; radio.dispatchEvent(new win.Event('change')); await tick();
      assert.equal(getLang(), lang);
      assert.equal(document.documentElement.lang, lang);
      assert.equal(localStorage.getItem('gipny.lang'), lang);
      assert.equal(document.querySelectorAll('.modal-backdrop').length, 1);
      assert.equal(document.querySelector(`#opt-lang-${lang}`).checked, true);
      assert.ok(document.querySelector('.modal-title').textContent.includes(t('settings.title')));
    }
  } finally { app.destroy(); }
});

test('unlock requires the advertised TOTP code for both password and biometric requests', async () => {
  const original = { status: Api.vaultStatus, password: Api.vaultUnlock, biometric: Api.vaultUnlockBiometric, boot: Api.onBootStatus };
  const requests = [];
  Api.vaultStatus = async () => ({ exists: true, unlocked: false, totp_enabled: true, biometric_available: true });
  Api.vaultUnlock = async (...args) => { requests.push(['password', ...args]); return null; };
  Api.vaultUnlockBiometric = async (...args) => { requests.push(['biometric', ...args]); return null; };
  Api.onBootStatus = async () => () => {};
  try {
    for (const lang of Object.keys(translations)) for (const method of ['password', 'biometric']) {
      setLang(lang);
      const store = new Store(); store.currentProfile.set('alice'); store.view.set('auth-unlock');
      let opened = 0; store.onUnlocked = async () => { opened++; };
      const auth = new ui.AuthUnlock(store); document.body.append(auth.el);
      try {
        await tick();
        const password = auth.el.querySelector('input[type=password]');
        const code = auth.el.querySelector('input[autocomplete=one-time-code]');
        assert.equal(code.closest('.field').classList.contains('hidden'), false);
        assert.equal(code.inputMode, 'numeric');
        assert.equal(code.required, true);
        assert.ok(auth.el.textContent.includes(t('auth.biometric_unlock')));
        password.value = 'secret-password';
        for (const value of ['', '12345', '12a456', '1234567']) {
          const before = requests.length;
          code.value = value; await auth.unlock(method);
          assert.equal(requests.length, before, `${lang}/${method}: ${value} must not reach the backend`);
          assert.equal(store.view.get(), 'auth-unlock');
          assert.equal(auth.el.querySelector('.err').textContent, t('auth.totp_required'));
        }
        code.value = '012345'; await auth.unlock(method);
        assert.deepEqual(requests.at(-1), method === 'password'
          ? ['password', 'alice', 'secret-password', '012345'] : ['biometric', 'alice', '012345']);
        assert.equal(opened, 1);
      } finally { auth.destroy(); store.endBoot(); }
    }
  } finally { Api.vaultStatus = original.status; Api.vaultUnlock = original.password; Api.vaultUnlockBiometric = original.biometric; Api.onBootStatus = original.boot; }
});

test('unlock options are optional, failed capability checks retry, and competing unlock methods share one request', async () => {
  const original = { status: Api.vaultStatus, password: Api.vaultUnlock, biometric: Api.vaultUnlockBiometric, boot: Api.onBootStatus };
  const store = new Store(); store.currentProfile.set('alice'); store.view.set('auth-unlock');
  store.onUnlocked = async () => {};
  Api.onBootStatus = async () => () => {};
  let checks = 0, passwords = 0, biometrics = 0;
  Api.vaultStatus = async () => { if (++checks === 1) throw new Error('unavailable'); return { exists: true, unlocked: false }; };
  const pending = deferred();
  Api.vaultUnlock = async () => { passwords++; return pending.promise; };
  Api.vaultUnlockBiometric = async () => { biometrics++; return null; };
  const auth = new ui.AuthUnlock(store); document.body.append(auth.el);
  try {
    await tick();
    assert.equal(auth.el.querySelector('.err').textContent, t('auth.security_status_failed'));
    assert.equal(auth.el.querySelector('#unlock-totp').closest('.field').classList.contains('hidden'), true);
    assert.equal(auth.biometricBtn.classList.contains('hidden'), true);
    auth.el.querySelector('input[type=password]').value = 'secret-password';
    const opening = auth.unlock('password'); await tick();
    assert.equal(checks, 2, 'retry the failed capability request before unlocking');
    assert.equal(passwords, 1);
    await auth.unlock('biometric');
    await auth.unlock('password');
    assert.equal(biometrics, 0); assert.equal(passwords, 1);
    assert.equal(auth.openBtn.disabled, true);
    pending.resolve(null); await opening;
    auth.destroy();
    assert.equal(auth.passI.value, ''); assert.equal(auth.totpI.value, '');
  } finally { auth.destroy(); store.endBoot(); Api.vaultStatus = original.status; Api.vaultUnlock = original.password; Api.vaultUnlockBiometric = original.biometric; Api.onBootStatus = original.boot; }
});

test('resumed startup hides step rows and waits for profile data before reporting ready', async () => {
  const original = { boot: Api.onBootStatus, card: Api.myCard, i2p_address: Api.myI2pAddress, fingerprint: Api.myFingerprint, name: Api.getDisplayName, events: Api.onEvent,
    relayInfo: Api.getRelayInfo, relayAddress: Api.getRelayAddress,
    hidden: Object.getOwnPropertyDescriptor(document, 'hidden'), focus: document.hasFocus };
  const views = [], stores = [];
  let boot;
  Api.onBootStatus = async (handler) => { boot = handler; return () => {}; };
  Api.myCard = async () => ({ sign_pk: 'a', dh_pk: 'b' }); Api.myI2pAddress = async () => 'address';
  Api.myFingerprint = async () => 'fingerprint'; Api.getDisplayName = async () => 'Alice';
  Api.onEvent = async () => () => {};
  let hidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden }); document.hasFocus = () => !hidden;
  try {
    for (const fresh of [false, true]) {
      const store = new Store(); stores.push(store);
      const loaded = deferred(); store.refreshAll = () => loaded.promise;
      const relay = deferred(); Api.getRelayInfo = () => relay.promise; Api.getRelayAddress = async () => '';
      store.ensureNotifyPermission = async () => {}; store.startWatchdog = () => {};
      await store.beginBoot('alice', fresh);
      const view = new ui.AuthBooting(store); views.push(view); document.body.append(view.el);
      boot({ stage: 'vault', state: 'done', detail: 'opened' });
      // The router's offline verdict is a line of its own, not a failed step.
      const networkLine = view.el.querySelector('.boot-network');
      assert.equal(networkLine.classList.contains('hidden'), true);
      boot({ stage: 'network', state: 'none', detail: 'no router has answered in 30s' });
      assert.equal(networkLine.classList.contains('hidden'), false, 'an offline verdict is shown');
      assert.equal(networkLine.textContent, t('boot.no_network'));
      assert.equal(store.bootSteps.get().some((s) => s.state === 'failed'), false, 'and no step is marked failed by it');
      boot({ stage: 'network', state: 'ok', detail: '3 router(s) connected' });
      assert.equal(networkLine.classList.contains('hidden'), true, 'and withdrawn once a router answers');
      hidden = true; document.dispatchEvent(new win.Event('visibilitychange'));
      hidden = false; document.dispatchEvent(new win.Event('visibilitychange'));
      assert.equal(store.bootResuming.get(), !fresh);
      assert.equal(view.el.querySelector('.boot-details').classList.contains('hidden'), !fresh);
      boot({ stage: 'core', state: 'done', detail: 'core running' });
      boot({ stage: 'relay', state: 'done', detail: 'relay ready' });
      store.handleEvent('RelayConnected'); store.enterMain();
      assert.equal(store.view.get(), 'auth-booting', 'network readiness cannot bypass profile loading');
      assert.equal(store.bootCanEnter.get(), false);
      const opening = store.onUnlocked('alice'); await tick();
      assert.equal(store.view.get(), 'auth-booting');
      const before = store.bootSteps.get();
      await store.beginBoot('alice', fresh);
      assert.equal(store.bootSteps.get(), before, 'resuming an in-flight boot never resets progress');
      loaded.resolve(); await tick();
      assert.equal(store.view.get(), 'auth-booting', 'relay status is part of loading the profile');
      assert.equal(store.bootCanEnter.get(), false);
      relay.resolve(null); await opening;
      assert.equal(store.view.get(), 'main');
      assert.equal(store.displayName.get(), 'Alice');
      if (!fresh) assert.equal(view.el.querySelector('.boot-status').textContent, t('boot.ready'));
      view.destroy(); store.endBoot();
    }
  } finally {
    for (const view of views) view.destroy(); for (const store of stores) store.endBoot();
    Api.onBootStatus = original.boot; Api.myCard = original.card; Api.myI2pAddress = original.i2p_address; Api.myFingerprint = original.fingerprint; Api.getDisplayName = original.name; Api.onEvent = original.events;
    Api.getRelayInfo = original.relayInfo; Api.getRelayAddress = original.relayAddress;
    if (original.hidden) Object.defineProperty(document, 'hidden', original.hidden); else delete document.hidden;
    document.hasFocus = original.focus;
  }
});

test('a cancelled boot ignores and releases a late progress subscription', async () => {
  const original = Api.onBootStatus, subscription = deferred();
  let handler, released = 0;
  Api.onBootStatus = (next) => { handler = next; return subscription.promise; };
  const store = new Store();
  try {
    const opening = store.beginBoot('alice');
    store.endBoot(); store.view.set('profile-select');
    subscription.resolve(() => { released++; }); await opening;
    handler({ stage: 'relay', state: 'done', detail: 'stale' });
    assert.equal(released, 1);
    assert.ok(store.bootSteps.get().every(step => step.state === 'idle'));
    assert.equal(store.view.get(), 'profile-select');
  } finally { store.endBoot(); Api.onBootStatus = original; }
});

test('a cancelled profile refresh cannot restore contact or unread data', async () => {
  const original = { contacts: Api.listContacts, groups: Api.listGroups, muted: Api.listMuted, agent: Api.getAgentMode };
  const contacts = deferred(), store = new Store();
  Api.listContacts = () => contacts.promise; Api.listGroups = async () => [];
  Api.listMuted = async () => []; Api.getAgentMode = async () => null;
  try {
    const refreshing = store.refreshAll();
    store.endBoot();
    contacts.resolve([{ id: 1, name: 'private contact', request: 'none' }]);
    await refreshing;
    assert.deepEqual(store.contacts.get(), []);
    assert.equal(store.unread.get().size, 0);
  } finally { Api.listContacts = original.contacts; Api.listGroups = original.groups; Api.listMuted = original.muted; Api.getAgentMode = original.agent; }
});

test('a rejected TOTP code never loads the profile and reports a localized retry', async () => {
  const original = { status: Api.vaultStatus, password: Api.vaultUnlock, biometric: Api.vaultUnlockBiometric, boot: Api.onBootStatus };
  Api.vaultStatus = async () => ({ exists: true, unlocked: false, totp_enabled: true, biometric_available: true });
  Api.vaultUnlock = Api.vaultUnlockBiometric = async () => { throw new Error('invalid totp code'); };
  Api.onBootStatus = async () => () => {};
  try {
    for (const lang of Object.keys(translations)) for (const method of ['password', 'biometric']) {
      setLang(lang);
      const store = new Store(); store.currentProfile.set('alice'); store.view.set('auth-unlock');
      let opened = false; store.onUnlocked = async () => { opened = true; };
      const auth = new ui.AuthUnlock(store);
      try {
        await tick(); auth.passI.value = 'secret-password'; auth.totpI.value = '123456';
        await auth.unlock(method);
        assert.equal(opened, false); assert.equal(store.view.get(), 'auth-unlock');
        assert.equal(store.toast.get().text, t('auth.totp_invalid'));
      } finally { auth.destroy(); store.endBoot(); }
    }
  } finally { Api.vaultStatus = original.status; Api.vaultUnlock = original.password; Api.vaultUnlockBiometric = original.biometric; Api.onBootStatus = original.boot; }
});

function chatStore() {
  const store = new Store();
  store.currentProfile.set('alice');
  store.contacts.set([{ id: 1, name: 'Alice <script>', sign_pk: 'a'.repeat(64), dh_pk: 'b'.repeat(64), i2p_address: 'example.b32.i2p', trust: 1, request: 'none', created_at: Date.now(), last_seen: null, last_message_at: null, agent_granted: true }]);
  store.groups.set([{ id: 'team', name: 'Team', created_at: Date.now() }]);
  store.groupMembers.set(new Map([['team', []]]));
  store.selectedChat.set({ kind: 'contact', id: 1 });
  store.messages.set(new Map([['contact:1', [{ id: 7, body: 'Original', outgoing: true, sent_at: Date.now(), console: null }]]]));
  store.view.set('main');
  return store;
}

test('chat history distinguishes loading, a failed read and a confirmed empty conversation', async () => {
  const original = Api.listMessages;
  const store = chatStore(), target = { kind: 'contact', id: 1 };
  store.messages.set(new Map());
  const app = new App(store);
  document.body.append(app.el);
  const pending = deferred();
  try {
    Api.listMessages = async () => { await pending.promise; throw new Error('read failed'); };
    const selecting = store.selectChat(target);
    const status = () => app.el.querySelector('.chat-history-status').textContent;
    assert.equal(status(), t('media.loading'));
    pending.resolve();
    await assert.rejects(selecting, /read failed/);
    assert.equal(status(), t('chat.load_failed'));
    Api.listMessages = async () => [];
    await store.loadMessages(target);
    assert.equal(status(), t('chat.no_messages'));
    store.messages.set(new Map([['contact:1', [{ id: 7, outgoing: false, body: 'Hello', sent_at: Date.now() }]]]));
    assert.equal(status(), '');
  } finally { app.destroy(); Api.listMessages = original; }
});

test('a custom lifetime belongs to its chat and supports whole minutes up to ninety days', async () => {
  const before = { get: Api.getChatPrefs, update: Api.updateChatPrefs };
  const saved = {};
  Api.getChatPrefs = async () => ({ ttlSecs: null, ttlChosen: false, clearOnLock: false, chatTtlSecs: {...saved} });
  Api.updateChatPrefs = async patch => { Object.assign(saved, patch.chatTtlSecs); };
  const store = chatStore(), app = new App(store);
  document.body.append(app.el);
  try {
    await tick();
    const input = () => app.el.querySelector('.ttl-duration');
    const units = () => app.el.querySelector('.ttl-units');
    assert.equal(input(), null);
    app.el.querySelector('.history-chip').click();
    assert.equal(input().value, '30');
    assert.equal(units().value, '86400');
    units().value = '60'; units().dispatchEvent(new win.Event('change'));
    input().value = '37'; input().dispatchEvent(new win.Event('change'));
    assert.equal(saved['contact:1'], 37 * 60);
    input().value = '129601'; input().dispatchEvent(new win.Event('change'));
    assert.equal(saved['contact:1'], 37 * 60);
    store.selectedChat.set({kind: 'group', id: 'team'}); await tick();
    assert.equal(input(), null);
    app.el.querySelector('.history-chip').click();
    assert.equal(input().value, '30');
    input().value = '90'; input().dispatchEvent(new win.Event('change'));
    assert.equal(saved['group:team'], 90 * 86400);
    input().value = '0'; input().dispatchEvent(new win.Event('change'));
    assert.equal(saved['group:team'], 0);
    assert.equal(app.el.querySelector('.history-chip').textContent, t('chat.history_no_expiry'));
    store.selectedChat.set({kind: 'contact', id: 1}); await tick();
    app.el.querySelector('.history-chip').click();
    assert.equal(input().value, '37');
  } finally { app.destroy(); Api.getChatPrefs = before.get; Api.updateChatPrefs = before.update; }
});

test('send options precede Send and an empty rich draft takes up no space', async () => {
  const style = document.createElement('style');
  style.textContent = await readFile('src/styles.css', 'utf8');
  document.head.append(style);
  const app = new App(chatStore()); document.body.append(app.el);
  try {
    await tick();
    const draft = app.el.querySelector('.rich-draft'), row = app.el.querySelector('.chat-input-row');
    assert.equal(win.getComputedStyle(draft).display, 'none');
    assert.equal(draft.textContent, '');
    const field = row.querySelector('textarea');
    field.focus();
    await Api.setChatPrefs({ clearOnLock: true });
    const prompt = app.el.querySelector('.history-prompt');
    const css = win.getComputedStyle(prompt);
    assert.notEqual(css.display, 'none');
    assert.match(css.backgroundColor, /^(?:#922b35|rgb\(146, 43, 53\))$/i);
    assert.equal(document.activeElement, field);
    field.value = 'hello'; field.dispatchEvent(new win.Event('input'));
    const options = row.querySelector('.icon-btn[aria-label="' + t('organizer.send_options') + '"]');
    assert.equal(options.title, t('organizer.send_options'));
    assert.ok(options.querySelector('svg'));
    assert.equal(options.nextElementSibling, row.querySelector('.chat-send'));
    options.click();
    const menu = [...document.querySelectorAll('.ctx-menu-item')];
    for (const key of ['rich.spoiler', 'rich.followed_threads', 'organizer.schedule', 'organizer.send_quiet']) {
      assert.ok(menu.some(item => item.textContent === t(key)));
    }
    menu.find(item => item.textContent === t('rich.spoiler')).click();
    assert.notEqual(win.getComputedStyle(draft).display, 'none');
    draft.click();
    assert.equal(win.getComputedStyle(draft).display, 'none');
    assert.equal(draft.textContent, '');
  } finally { app.destroy(); style.remove(); }
});

test('stopping and resuming history preserves the saved lifetime and uses thirty days while unsaved', async () => {
  const before = { get: Api.getChatPrefs, update: Api.updateChatPrefs };
  let prefs = { ttlSecs: 600, clearOnLock: false, chatTtlSecs: { 'contact:1': 3600 } };
  Api.getChatPrefs = async () => prefs;
  Api.updateChatPrefs = async patch => { prefs = { ...prefs, ...patch }; await Api.setChatPrefs(prefs); };
  const store = chatStore(), sent = [];
  store.sendMessage = async (_target, _body, _files, ttl) => { sent.push(ttl); };
  const app = new App(store); document.body.append(app.el);
  try {
    await tick();
    const send = async () => {
      const input = app.el.querySelector('.chat-input textarea');
      input.value = 'hello'; input.dispatchEvent(new win.Event('input'));
      app.el.querySelector('.chat-send').click(); await tick();
    };
    const chip = app.el.querySelector('.history-chip');
    await send();
    chip.click();
    app.el.querySelector('.history-options button').click(); await tick();
    assert.equal(chip.textContent, t('chat.history_unsaved'));
    assert.equal(app.el.querySelector('.ttl-duration'), null);
    await send();
    chip.click();
    app.el.querySelector('.history-prompt button:last-child').click(); await tick();
    await send();
    assert.deepEqual(sent, [3600, 30 * 86400, 3600]);
    assert.equal(prefs.chatTtlSecs['contact:1'], 3600);
  } finally { app.destroy(); Api.getChatPrefs = before.get; Api.updateChatPrefs = before.update; }
});

test('closing the one-time reader discards a late result and never puts it in the chat', async () => {
  const before = { list: Api.listViewOnce, open: Api.openViewOnce };
  const notice = {id: 'ab'.repeat(16), contact_id: 1, sent_at: Date.now(), expires_at: Date.now() + 60000};
  let resolve, opened = 0;
  Api.listViewOnce = async () => opened ? [] : [notice];
  Api.openViewOnce = () => { opened++; return new Promise(done => { resolve = done; }); };
  const store = chatStore(), app = new App(store); document.body.append(app.el);
  try {
    await tick(); assert.equal(opened, 0);
    app.el.querySelector('.view-once-inbox button').click();
    assert.equal(opened, 1);
    app.closeModals();
    resolve('only-in-the-reader'); await tick();
    assert.equal(document.body.textContent.includes('only-in-the-reader'), false);
    assert.equal(JSON.stringify([...store.messages.get()]).includes('only-in-the-reader'), false);
    assert.equal(app.el.querySelector('.view-once-inbox button'), null);
  } finally { app.destroy(); Api.listViewOnce = before.list; Api.openViewOnce = before.open; }
});

test('history prompts persist explicit choices per direct chat and group in every language', async () => {
  const original = { get: Api.getChatPrefs, update: Api.updateChatPrefs };
  try {
    for (const lang of Object.keys(translations)) for (const target of [{ kind: 'contact', id: 1 }, { kind: 'group', id: 'team' }]) for (const save of [false, true]) {
      setLang(lang);
      const key = `${target.kind}:${target.id}`;
      let prefs = { ttlSecs: null, ttlChosen: true, clearOnLock: true, saveHistory: { 'contact:2': true } };
      Api.getChatPrefs = async () => prefs;
      Api.updateChatPrefs = async (patch) => {
        prefs = { ...prefs, ...patch, saveHistory: { ...prefs.saveHistory, ...patch.saveHistory } };
        await Api.setChatPrefs(prefs);
      };
      const store = chatStore(); store.selectedChat.set(target);
      const app = new App(store); document.body.append(app.el);
      try {
        await tick();
        const prompt = app.el.querySelector('.history-prompt');
        assert.equal(prompt.classList.contains('hidden'), false);
        assert.ok(prompt.textContent.includes(t('chat.save_history_prompt')));
        assert.equal(prompt.getAttribute('role'), 'alertdialog');
        assert.equal(prompt.querySelector('p').textContent, t('chat.history_description'));
        const chip = app.el.querySelector('.history-chip');
        assert.equal(chip.textContent, t('chat.history_unsaved'));
        assert.ok(chip.querySelector('svg'));
        assert.equal(app.el.querySelector('.ttl-duration'), null);
        const buttons = [...prompt.querySelectorAll('button')];
        assert.deepEqual(buttons.map(b => b.textContent), [t('chat.history_dont_save'), t('chat.history_save')]);
        buttons[save ? 1 : 0].click(); await tick();
        assert.equal(prefs.saveHistory[key], save);
        assert.equal(prefs.saveHistory['contact:2'], true);
        assert.equal(prompt.classList.contains('hidden'), true);
        if (save) {
          if (lang === 'ru') assert.equal(chip.textContent, 'Хранится 30 дн');
          else assert.ok(chip.textContent.includes('30'));
          chip.click();
          assert.equal(app.el.querySelector('.ttl-duration').value, '30');
        } else {
          chip.click();
          assert.equal(prompt.classList.contains('hidden'), false);
          buttons[0].click(); await tick();
          assert.equal(prompt.classList.contains('hidden'), true);
        }
        setLang(lang === 'en' ? 'ru' : 'en'); await tick();
        assert.equal(app.el.querySelector('.history-prompt').classList.contains('hidden'), true, 'both explicit answers survive a fresh chat render');
        store.selectedChat.set({ kind: 'contact', id: 3 }); await tick();
        assert.equal(app.el.querySelector('.history-prompt').classList.contains('hidden'), false, 'another chat still needs its own answer');
      } finally { app.destroy(); }
    }
  } finally { Api.getChatPrefs = original.get; Api.updateChatPrefs = original.update; }
});

test('history prompts stay hidden when clearing is disabled and retry failed preference writes', async () => {
  const original = { get: Api.getChatPrefs, update: Api.updateChatPrefs };
  const store = chatStore(); let app;
  try {
    Api.getChatPrefs = async () => ({ ttlSecs: null, ttlChosen: true, clearOnLock: false });
    app = new App(store); document.body.append(app.el); await tick();
    assert.equal(app.el.querySelector('.history-prompt').classList.contains('hidden'), true);
    app.destroy();
    Api.getChatPrefs = async () => ({ ttlSecs: null, ttlChosen: true, clearOnLock: true });
    Api.updateChatPrefs = async () => { throw new Error('write failed'); };
    app = new App(store); document.body.append(app.el); await tick();
    const prompt = app.el.querySelector('.history-prompt'), button = prompt.querySelector('button');
    button.click(); await tick();
    assert.equal(prompt.classList.contains('hidden'), false);
    assert.equal(button.disabled, false);
    assert.equal(store.toast.get().text, t('chat.history_save_failed'));
    Api.updateChatPrefs = async () => {};
    button.click(); await tick();
    assert.equal(prompt.classList.contains('hidden'), true);
  } finally { app?.destroy(); Api.getChatPrefs = original.get; Api.updateChatPrefs = original.update; }
});

test('history prompts react to saved settings while the chat stays open and release their subscription', async () => {
  const listeners = Api.chatPrefsListeners.size;
  const store = chatStore(), app = new App(store); document.body.append(app.el);
  const prefs = { ttlSecs: null, ttlChosen: true, clearOnLock: false };
  try {
    await tick();
    const prompt = app.el.querySelector('.history-prompt');
    await Api.setChatPrefs(prefs);
    assert.equal(prompt.classList.contains('hidden'), true);
    await Api.setChatPrefs({ ...prefs, clearOnLock: true });
    assert.equal(prompt.classList.contains('hidden'), false);
    await Api.setChatPrefs({ ...prefs, clearOnLock: true, saveHistory: { 'contact:1': false } });
    assert.equal(prompt.classList.contains('hidden'), true);
  } finally { app.destroy(); }
  assert.equal(Api.chatPrefsListeners.size, listeners);
});

test('peer history banners use explicit live preferences independently of message expiry', async () => {
  const store = chatStore(), app = new App(store); document.body.append(app.el);
  try {
    for (const lang of Object.keys(translations)) {
      setLang(lang); await tick();
      for (const choice of [true, false, null]) {
        store.handleEvent({ PeerHistorySaving: { contact_id: 1, save_history: choice } });
        for (const expires_at of [null, Date.now() + 3600_000]) {
          store.messages.set(new Map([['contact:1', [{ id: 9, outgoing: false, body: 'hello', sent_at: Date.now(), group_id: null, console: null, expires_at }]]]));
          const note = app.el.querySelector('.peer-history-note');
          if (choice == null) { assert.equal(note.classList.contains('hidden'), true, 'an unreported preference shows nothing'); continue; }
          assert.equal(note.textContent, t(choice ? 'chat.peer_saves_history' : 'chat.peer_doesnt_save_history'));
          assert.equal(note.classList.contains('hidden'), false);
        }
      }
      store.selectedChat.set({ kind: 'group', id: 'team' }); await tick();
      assert.equal(app.el.querySelector('.peer-history-note').classList.contains('hidden'), true);
      store.selectedChat.set({ kind: 'contact', id: 1 }); await tick();
    }
  } finally { app.destroy(); }
});

test('overlapping history, timer and clear-on-lock writes merge without losing another choice', async () => {
  const original = { get: Api.getChatPrefs, set: Api.setChatPrefs };
  let prefs = { ttlSecs: null, ttlChosen: false, clearOnLock: true, saveHistory: {} };
  Api.getChatPrefs = async () => ({ ...prefs });
  Api.setChatPrefs = async (value) => { await tick(); prefs = value; };
  try {
    await Promise.all([
      Api.updateChatPrefs({ saveHistory: { 'contact:1': true } }),
      Api.updateChatPrefs({ ttlSecs: 300, ttlChosen: true }),
      Api.updateChatPrefs({ saveHistory: { 'group:team': false } }),
      Api.updateChatPrefs({ clearOnLock: false }),
    ]);
    assert.deepEqual(prefs, { ttlSecs: 300, ttlChosen: true, clearOnLock: false, saveHistory: { 'contact:1': true, 'group:team': false } });
  } finally { Api.getChatPrefs = original.get; Api.setChatPrefs = original.set; }
});

test('translation preferences discard malformed stored fields and keep valid overrides', async (ctx) => {
  let raw;
  ctx.mock.method(win.__TAURI_INTERNALS__, 'invoke', async () => raw);
  raw = JSON.stringify({
    translateTarget: 'es-ES', translateAuto: 'true', ttlSecs: 600, unknown: true,
    translate: {
      'bad:1': { auto: true }, 'contact:': { source: 'de' }, 'group:null': null, 'contact:2': ['en'],
      'contact:3': { source: 'fr', target: 1, auto: 'false', extra: true },
      'contact:4': { source: 5, target: 'uk', auto: false, extra: true },
      'group:team': { source: '', target: 'UK', auto: 1 },
    },
  });
  const prefs = await Api.getChatPrefs();
  assert.equal(prefs.ttlSecs, 600);
  assert.equal(prefs.unknown, undefined);
  assert.equal(prefs.translateTarget, '');
  assert.equal(prefs.translateAuto, false);
  assert.deepEqual(prefs.translate, { 'contact:4': { target: 'uk', auto: false }, 'group:team': { source: '' } });

  const oversized = Object.fromEntries(Array.from({ length: 10000 }, (_, i) => ['contact:' + i, { target: 'de' }]));
  for (raw of [null, '{', 'null', '[]', '{"translateTarget":42,"translate":[]}', '{"translate":"en"}', JSON.stringify({ translate: oversized })]) {
    const defaults = await Api.getChatPrefs();
    assert.equal(defaults.translateTarget, '');
    assert.equal(defaults.translateAuto, false);
    assert.deepEqual(defaults.translate, {});
  }
});

test('translation defaults and partial chat overrides round trip and notify subscribers', async (ctx) => {
  let raw = JSON.stringify({ ttlSecs: 300, saveHistory: { 'contact:1': true } });
  ctx.mock.method(win.__TAURI_INTERNALS__, 'invoke', async (cmd, args) => {
    assert.equal(args.key, 'chat_prefs');
    if (cmd === 'get_ui_data') return raw;
    assert.equal(cmd, 'set_ui_data');
    raw = args.json;
  });
  const changes = [];
  ctx.after(Api.onChatPrefsChanged(prefs => changes.push(prefs)));
  await Promise.all([
    Api.updateChatPrefs({ translateTarget: 'es', translateAuto: true, translate: { 'contact:1': { source: 'de', target: 'vi' } } }),
    Api.updateChatPrefs({ translate: { 'group:team': { source: '', target: 'hi', auto: true } } }),
    Api.updateChatPrefs({ translate: { 'contact:1': { target: '', auto: false } } }),
  ]);
  const prefs = await Api.getChatPrefs();
  assert.equal(prefs.translateTarget, 'es');
  assert.equal(prefs.translateAuto, true);
  assert.deepEqual(prefs.translate, {
    'contact:1': { source: 'de', target: '', auto: false },
    'group:team': { source: '', target: 'hi', auto: true },
  });
  assert.equal(prefs.ttlSecs, 300);
  assert.deepEqual(prefs.saveHistory, { 'contact:1': true });
  assert.equal(changes.length, 3);
  assert.deepEqual(changes.at(-1), prefs);

  await Api.updateChatPrefs({ translateTarget: '', translateAuto: false });
  assert.deepEqual(await Api.getChatPrefs(), { ...prefs, translateTarget: '', translateAuto: false });
});

test('switching languages preserves unsent text, attachments, reply, editor and console history', async () => {
  const store = chatStore(); setLang('ru');
  const app = new App(store); document.body.append(app.el); await tick();
  // This is the same state captured for a locale refresh, including non-DOM
  // attachment references and replies which would otherwise silently vanish.
  const main = app.current;
  const draft = main.captureDraft();
  Object.assign(draft, { body: 'Черновик $& <b>unchanged</b>', pending: [{ name: 'Отчёт.pdf', path: '/tmp/report', size: 42 }],
    editingId: 7, editBody: 'Edited draft', replyTo: { id: 5, body: 'Original reply', outgoing: false }, history: ['uname -a'], consoleDraft: 'pwd', historyIndex: 0 });
  main.restoreDraft(draft);
  const search = app.el.querySelector('.sidebar-search');
  search.value = 'Alice'; search.dispatchEvent(new win.Event('input'));
  const before = main.captureDraft();
  const beforeCalls = calls.length;
  for (const lang of ['en', 'de']) {
    setLang(lang); await tick();
    assert.equal(document.documentElement.lang, lang);
    assert.equal(app.current.captureDraft().body, before.body);
    assert.equal(app.el.querySelector('.sidebar-search').value, 'Alice');
    assert.deepEqual(app.current.captureDraft().pending, before.pending);
    assert.deepEqual(app.current.captureDraft().replyTo, before.replyTo);
    assert.deepEqual(app.current.captureDraft().history, before.history);
    assert.equal(app.current.captureDraft().consoleDraft, 'pwd');
    assert.equal(app.current.captureDraft().editingId, 7);
    assert.equal(app.current.captureDraft().editBody, 'Edited draft');
    assert.ok(app.el.querySelector('.chat-send').textContent.startsWith(t('chat.send')));
    assert.ok(app.el.querySelector('.sidebar-footer').textContent.includes(t('sidebar.about')));
  }
  assert.equal(app.el.querySelectorAll('script').length, 0);
  assert.ok(!calls.slice(beforeCalls).some((cmd) => /vault_lock|send_message|send_console_command/.test(cmd)));
  setLang('ru'); await tick();
  assert.match(app.el.querySelector('.chat-send').textContent, /Отправить/);
  assert.equal(app.current.captureDraft().body, before.body);
  const messagesListeners = store.messages.subs.size;
  for (let i = 0; i < 2; i++) for (const lang of Object.keys(translations)) { setLang(lang); await tick(); }
  assert.equal(store.messages.subs.size, messagesListeners, 'chat subscriptions must not accumulate');
  app.destroy(); assert.equal(store.messages.subs.size, 0);
});

test('broadcast retries only failed recipients and uses each private chat lifetime', async () => {
  const store = chatStore(), alice = store.contacts.get()[0];
  store.contacts.set([alice, { ...alice, id: 2, sign_pk: 'b', name: 'Bob' }, { ...alice, id: 3, trust: 2 }]);
  const app = new App(store); document.body.append(app.el);
  const original = { sendMessage: Api.sendMessage, getChatPrefs: Api.getChatPrefs };
  const sent = [];
  Api.sendMessage = async (id, body, files, ttl) => { sent.push([id, body, ttl]); if (sent.length === 2) throw Error('retry'); return 1; };
  Api.getChatPrefs = async () => ({ ttlSecs: 80, chatTtlSecs: { 'contact:2': 60 } });
  try {
    app.el.querySelector('.sidebar-actions button').click();
    [...document.querySelectorAll('[role=menuitem]')].find(b => b.textContent === t('organizer.broadcast')).click();
    const dialog = document.querySelector('[role=dialog]'), field = dialog.querySelector('textarea');
    field.value = 'hello'; field.dispatchEvent(new win.Event('input'));
    const checks = [...dialog.querySelectorAll('input[type=checkbox]')];
    assert.equal(checks.length, 2);
    for (const check of checks) check.click();
    const send = dialog.querySelector('.modal-footer button:last-child');
    send.click(); await tick();
    assert.deepEqual(checks.map(c => c.checked), [false, true]);
    send.click(); await tick();
    assert.deepEqual(sent, [[1, 'hello', 80], [2, 'hello', 60], [2, 'hello', 60]]);
  } finally { Object.assign(Api, original); app.destroy(); }
});

test('unread sidebar filter combines groups and contacts across collapsed folders', async () => {
  const store = chatStore(), app = new App(store); document.body.append(app.el);
  try {
    store.unread.set(new Map([['group:team', 1], ['contact:1', 2]]));
    const toggle = app.el.querySelector('.sidebar-search-wrap button');
    toggle.click();
    assert.equal(toggle.getAttribute('aria-pressed'), 'true');
    assert.ok(app.el.querySelector('[data-list-key="group:team"]'));
    assert.ok(app.el.querySelector('[data-list-key="contact:1"]'));
    store.unread.set(new Map([['group:team', 1]]));
    assert.equal(app.el.querySelector('[data-list-key="contact:1"]'), null);
  } finally { app.destroy(); }
});

test('a private note can be edited in the contact card, and a conflict keeps the draft', async () => {
  const store = chatStore(), app = new App(store);
  document.body.append(app.el);
  const original = { getContactNote: Api.getContactNote, saveContactNote: Api.saveContactNote };
  Api.getContactNote = async () => 'from class';
  let args;
  Api.saveContactNote = async (...input) => { args = input; return false; };
  try {
    app.openModal(close => new ui.ContactModal(store, app, 1, close).el);
    await tick();
    const modal = document.querySelector('[role=dialog]');
    const field = modal.querySelector('textarea');
    assert.equal(field.value, 'from class');
    field.value = 'local draft';
    modal.querySelector('.modal-footer button:last-child').click();
    await tick();
    assert.deepEqual(args, [1, store.contacts.get()[0].sign_pk, 'from class', 'local draft']);
    assert.equal(field.value, 'local draft');
    assert.ok(modal.isConnected && modal.textContent.includes(t('contact.note_changed')));
    app.closeModals();
    assert.equal(field.value, '');
  } finally { Object.assign(Api, original); app.destroy(); }
});

test('requests show locally shared groups by signing key before acceptance', async () => {
  const store = chatStore();
  const request = { ...store.contacts.get()[0], request: 'incoming' };
  const groups = [{ id: 'team', name: '<Team>' }, { id: 'other', name: 'Other' }];
  const original = { listGroups: Api.listGroups, listContacts: Api.listContacts, listGroupMembers: Api.listGroupMembers };
  const read = [];
  const other = deferred();
  Api.listGroups = async () => groups;
  Api.listContacts = async () => [request];
  Api.listGroupMembers = async id => {
    read.push(id);
    return id === 'team' ? [{ ...request, name: 'Different name', is_self: false }] : other.promise;
  };
  store.groupMembers.set(new Map());
  const app = new App(store);
  document.body.append(app.el);
  try {
    await store.refreshAll();
    other.resolve([{ ...request, sign_pk: 'different-key', is_self: false }]);
    await tick();
    const row = app.el.querySelector('.contact.request');
    assert.deepEqual(read.sort(), ['other', 'team']);
    assert.equal(row.querySelector('.request-groups').textContent, t('sidebar.groups_in_common', { groups: '<Team>' }));
    assert.equal(row.querySelector('team'), null);
    assert.ok(row.querySelector('[data-list-key="accept-1"]'));
    store.groupMembers.set(new Map([['team', [{ ...request, is_self: true }]]]));
    assert.equal(app.el.querySelector('.request-groups'), null);
  } finally { other.resolve([]); Object.assign(Api, original); app.destroy(); }
});

test('a membership read from a locked profile cannot fill a later group cache', async () => {
  const store = chatStore();
  const original = { listGroupMembers: Api.listGroupMembers, listProfiles: Api.listProfiles }, late = deferred();
  Api.listGroupMembers = () => late.promise;
  Api.listProfiles = async () => [];
  try {
    store.groupMembers.set(new Map());
    const loading = store.loadRequestGroupMembers(store.groups.get());
    await store.lock();
    store.groups.set([{ id: 'team', name: 'New profile group' }]);
    late.resolve([{ sign_pk: 'previous-profile-key' }]);
    await loading;
    assert.equal(store.groupMembers.get().size, 0);
  } finally { Object.assign(Api, original); }
});

test('a new group from existing members includes only selected eligible contacts', async () => {
  const store = chatStore();
  const alice = store.contacts.get()[0];
  const bob = { ...alice, id: 2, sign_pk: 'bob', name: 'Bob' };
  const outsider = { ...bob, id: 3, sign_pk: 'outsider', name: 'Outsider' };
  const blocked = { ...bob, id: 4, sign_pk: 'blocked', trust: 2 };
  const incoming = { ...bob, id: 5, sign_pk: 'incoming', request: 'incoming' };
  store.contacts.set([alice, bob, outsider, blocked, incoming]);
  store.groupMembers.set(new Map([['team', [alice, bob, blocked, incoming].map(c => ({ ...c, is_self: false }))]]));
  const app = new App(store);
  document.body.append(app.el);
  try {
    app.openModal(close => new ui.GroupModal(store, app, 'team', close).el);
    const button = [...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent === t('group.new_from_members'));
    assert.ok(button && !button.disabled);
    button.click();
    const modal = document.querySelector('[role=dialog]');
    const checks = [...modal.querySelectorAll('input[type=checkbox]')];
    assert.equal(checks.length, 2);
    assert.ok(checks.every(c => !c.checked));
    checks[1].click();
    modal.querySelector('input.input').value = 'Android';
    let created, opened;
    store.createGroup = async (...args) => { created = args; return 'new-id'; };
    store.selectChat = async target => { opened = target; };
    modal.querySelector('.modal-footer button:last-child').click();
    await tick();
    assert.deepEqual(created, ['Android', [bob.id]]);
    assert.deepEqual(opened, { kind: 'group', id: 'new-id' });
  } finally { app.destroy(); }
});

test('all modal families render every language without translating user content', async () => {
  const store = chatStore(); const app = new App(store); document.body.append(app.el);
  const noop = () => {};
  for (const lang of Object.keys(translations)) {
    setLang(lang);
    const modals = [new ui.AboutModal(noop), new ui.ContactModal(store, app, 1, noop), new ui.AddContactModal(store, noop),
      new ui.GroupModal(store, app, 'team', noop), new ui.CreateGroupModal(store, noop), new ui.IdentityModal(store, noop), new ui.SettingsModal(store, app, noop),
      new ui.SearchModal(store, noop), new ui.ForwardModal(store, 1, noop), new ui.MediaModal(store, { kind: 'contact', id: 1 }, noop)];
    for (const modal of modals) {
      document.body.append(modal.el); await tick();
      assert.ok(modal.el.querySelector('.modal-title')?.textContent);
      if (lang !== 'ru' && lang !== 'uk') {
        const content = LANGS.reduce((text, { label }) => text.split(label).join(''), modal.el.textContent);
        assert.doesNotMatch(content, /[А-Яа-яЁё]/, modal.constructor.name);
        for (const el of modal.el.querySelectorAll('[title], [placeholder], [aria-label]')) {
          assert.doesNotMatch([el.title, el.getAttribute('placeholder'), el.getAttribute('aria-label')].join(' '), /[А-Яа-яЁё]/);
        }
      }
      modal.el.remove();
    }
    assert.equal(ui.avatarNames().length, 24);
    assert.equal(ui.fmtMs(123), t('view.ms', { p0: 123 }));
    assert.equal(ui.fmtAgo(Date.now()), t('view.just_now'));
  }
  app.destroy();
});

test('system installer handoff preserves retry and never offers an installed-version restart', async () => {
  for (const lang of Object.keys(translations)) {
    setLang(lang);
    const store = new Store();
    const app = new App(store); document.body.append(app.el);
    const info = { version: '0.4.20', notes: 'Release notes', size: 123 };
    store.handleEvent({ UpdateAvailable: info });
    const before = calls.length;
    store.handleEvent({ UpdateInstallerOpened: { version: info.version, path: '/cache/verified.apk' } });
    const modal = document.querySelector('.update-installer-handoff');
    assert.ok(modal, 'handoff has a visible status even without an existing update dialog');
    assert.ok(modal.textContent.includes(t('app.complete_update_in_system', { version: info.version })));
    assert.equal(store.updateStaged.get(), null);
    assert.equal(store.updateAvailable.get()?.version, info.version, 'cancelled install can be retried');
    assert.ok(![...modal.querySelectorAll('button')].some((button) => button.textContent === t('app.restart')));
    modal.querySelector('button').click(); await tick();
    assert.ok(!document.querySelector('.update-installer-handoff'));
    assert.ok(!calls.slice(before).some((cmd) => /dismiss_update|restart_app/.test(cmd)));
    store.handleEvent({ UpdateStaged: { version: info.version } });
    const restart = document.querySelector('[data-restart-update]');
    assert.ok(restart, 'completed preparation still offers restart');
    assert.equal(restart.textContent, t('app.restart'));
    assert.equal(store.updateStaged.get(), info.version, 'staged update remains available while the person keeps working');
    app.destroy();
  }
});

test('DM notices survive automatic receipts and disappear only after explicit human confirmation', async () => {
  const previousList = Api.listMessages;
  const previousUnread = Api.unreadCount;
  try {
    for (const lang of Object.keys(translations)) {
      setLang(lang);
      const store = chatStore();
      const message = (id, sequence, outgoing) => ({ id, dm_seq: sequence, contact_id: 1, group_id: null,
        sender_sign_pk: 'a'.repeat(64), outgoing, body: `private ${id}`, sent_at: Date.now(),
        sent: true, delivered: true, read: false, expires_at: null, reply_to: null, console: null,
        deleted_at: null, delete_pending: false });
      let server = [message(101, 1, true), message(202, 2, false), message(303, 3, true)];
      Api.listMessages = async () => server.map((item) => ({ ...item })).reverse();
      Api.unreadCount = async () => 0;
      store.messages.set(new Map([['contact:1', server.map((item) => ({ ...item }))]]));
      let sounds = 0, notifications = 0;
      store.playNotify = () => { sounds++; };
      store.nativeNotify = () => { notifications++; };
      store.fileProgress.set(new Map([[202, { done: 1, total: 3, incoming: true }]]));
      store.pinned.set(new Map([['contact:1', [server[1]]]]));
      const app = new App(store); document.body.append(app.el); await tick();
      for (const outgoing of [true, false]) {
        let invoked = 0;
        const menu = ui.messageMenuItems(store, { kind: 'contact', id: 1 }, { ...server[0], outgoing },
          () => {}, () => {}, () => {}, () => { invoked++; });
        const remove = menu.find((item) => item.label === t('chat.delete_for_both'));
        assert.ok(remove, 'both participants can delete either authorship');
        remove.onClick(); assert.equal(invoked, 1);
      }
      server = server.map((item) => item.id === 202 ? { ...item, body: '', deleted_at: Date.now(), delete_pending: true, deletion_notice: { deleted_at: Date.now(), by_sender: false, can_ack: false } } : item);
      const oldResponse = deferred();
      const staleRows = [message(303, 3, true), message(202, 2, false), message(101, 1, true)];
      Api.listMessages = () => oldResponse.promise;
      const staleLoad = store.loadMessages({ kind: 'contact', id: 1 });
      Api.listMessages = async () => server.map((item) => ({ ...item })).reverse();
      store.handleEvent({ MessageDeleted: { contact_id: 1, message_id: 202, deleted_at: server[1].deleted_at, pending: true, deletion_notice: server[1].deletion_notice } });
      await tick();
      oldResponse.resolve(staleRows); await staleLoad;
      const gap = app.el.querySelector('[data-mid="202"]');
      assert.ok(gap.classList.contains('msg-deleted'));
      assert.ok(gap.textContent.includes(t('chat.deleted_by_you')));
      assert.ok(gap.textContent.includes(t('chat.deletion_waiting_ok')));
      assert.equal(gap.querySelector('.deletion-ok'), null, 'the initiator cannot dismiss their own notice');
      assert.ok(!gap.textContent.includes('private'));
      assert.equal(gap.querySelectorAll('button, img, video, .attachment').length, 0);
      assert.ok(app.el.querySelector('[data-mid="101"] .msg-number').textContent.includes('#1'));
      assert.ok(app.el.querySelector('[data-mid="303"] .msg-number').textContent.includes('#3'));
      assert.equal(ui.messageMenuItems(store, { kind: 'contact', id: 1 }, server[1], () => {}, () => {}, () => {}, () => {}).length, 0);
      assert.equal(store.fileProgress.get().has(202), false);
      assert.equal(store.pinned.get().get('contact:1').length, 0);
      assert.equal(store.unread.get().get('contact:1'), 0);
      assert.equal(sounds, 0); assert.equal(notifications, 0);
      store.handleEvent({ MessageEdited: { message_id: 202, body: 'late private edit', buttons: null } });
      store.handleEvent({ FileProgress: { message_id: 202, contact_id: 1, incoming: true, done: 2, total: 3 } });
      assert.equal(store.messages.get().get('contact:1').find((item) => item.id === 202).body, '');
      assert.equal(store.fileProgress.get().has(202), false);
      server = server.map((item) => item.id === 202 ? { ...item, delete_pending: false } : item);
      store.handleEvent({ MessageDeleted: { contact_id: 1, message_id: 202, deleted_at: server[1].deleted_at, pending: false, deletion_notice: server[1].deletion_notice } });
      await tick();
      assert.ok(app.el.querySelector('[data-mid="202"]'), 'automatic ACK keeps the notice');
      server = server.map(item => item.id === 202 ? { ...item, deletion_notice: null } : item);
      store.handleEvent({ MessageDeleted: { contact_id: 1, message_id: 202, deleted_at: server[1].deleted_at, pending: false, deletion_notice: null } });
      await tick();
      assert.equal(app.el.querySelector('[data-mid="202"]'), null, 'human confirmation dismisses it');
      assert.equal(store.messages.get().get('contact:1').find((item) => item.id === 202).dm_seq, 2);
      assert.equal(sounds, 0); assert.equal(notifications, 0);
      app.destroy();
    }
  } finally { Api.listMessages = previousList; Api.unreadCount = previousUnread; }
});

test('only active chat content is cached and stale list/pinned replies cannot return after switch or lock', async () => {
  const previous = { list: Api.listMessages, pinned: Api.listPinnedContact, lock: Api.vaultLock, profiles: Api.listProfiles };
  const store = chatStore();
  const target = { kind: 'contact', id: 1 };
  try {
    const oldList = deferred(), oldPins = deferred();
    let fetches = 0;
    Api.listMessages = () => { fetches++; return oldList.promise; };
    Api.listPinnedContact = () => oldPins.promise;
    const loading = store.loadMessages(target), pinning = store.loadPinned(target);
    store.selectedChat.set({ kind: 'contact', id: 2 });
    oldList.resolve([{ id: 7, body: 'old private body' }]);
    oldPins.resolve([{ id: 7, body: 'old pinned body' }]);
    await Promise.all([loading, pinning]);
    assert.equal(store.messages.get().size, 0);
    assert.equal(store.pinned.get().size, 0);
    const before = fetches;
    store.handleEvent({ IncomingMessage: { message_id: 8, contact_id: 1, group_id: null,
      body: 'background secret', sent_at: Date.now(), sender_sign_pk: null, buttons: null,
      console_kind: null, notify_sound: null } });
    assert.equal(fetches, before, 'background event must not fetch message bodies');
    assert.equal(store.messages.get().has('contact:1'), false);
    assert.equal(store.unread.get().get('contact:1'), 1);

    store.selectedChat.set(target);
    const afterLock = deferred(), afterLockPins = deferred(), vault = deferred();
    Api.listMessages = () => afterLock.promise;
    Api.listPinnedContact = () => afterLockPins.promise;
    Api.vaultLock = () => vault.promise;
    Api.listProfiles = async () => [];
    store.beginPrewarm = () => {};
    const lateList = store.loadMessages(target), latePins = store.loadPinned(target);
    const locking = store.lock();
    assert.equal(store.selectedChat.get(), null, 'plaintext view closes before native vault await');
    afterLock.resolve([{ id: 7, body: 'locked private body' }]);
    afterLockPins.resolve([{ id: 7, body: 'locked pinned body' }]);
    await Promise.all([lateList, latePins]);
    assert.equal(store.messages.get().size, 0); assert.equal(store.pinned.get().size, 0);
    vault.resolve(); await locking;
    assert.equal(store.messages.get().size, 0); assert.equal(store.pinned.get().size, 0);
  } finally { Api.listMessages = previous.list; Api.listPinnedContact = previous.pinned; Api.vaultLock = previous.lock; Api.listProfiles = previous.profiles; }
});

test('destroy and deletion clear chat-owned plaintext/images and reject late attachment replies', async () => {
  const previous = { load: Api.loadAttachment, files: Api.messageFiles,
    messages: Api.listMessages, unread: Api.unreadCount,
    create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  const created = [], revoked = [];
  URL.createObjectURL = () => { const url = `blob:test-${created.length}`; created.push(url); return url; };
  URL.revokeObjectURL = (url) => { revoked.push(url); };
  const store = chatStore();
  const app = new App(store); document.body.append(app.el); await tick();
  const chat = app.current.chat;
  try {
    Api.loadAttachment = async () => 'c2VjcmV0';
    await chat.openImageLazy(9, 'private.png', 7);
    assert.equal(created.length, 1); assert.ok(document.querySelector('.zoom-img'));
    chat.input.value = 'private draft';
    chat.pending = [{ name: 'private file', path: '/private/file', size: 1 }];
    chat.replyTo = { id: 7, body: 'private reply' };
    chat.consoleHistory = ['private command']; chat.consoleDraft = 'private console draft';
    const lateImage = deferred(), lateNames = deferred();
    Api.loadAttachment = () => lateImage.promise;
    Api.messageFiles = () => lateNames.promise;
    const opening = chat.openImageLazy(10, 'late.png', 7);
    chat.fileCache.clear(); chat.attachmentCache.clear();
    chat.queueFiles(7); await tick();
    store.selectedChat.set({ kind: 'contact', id: 2 });
    lateImage.resolve('c2VjcmV0'); lateNames.resolve({ 7: { attachments: [{ id: 10, name: 'late private name', size: 2 }], progress: [] } });
    await opening; await tick();
    assert.deepEqual(revoked, created);
    assert.equal(chat.input.value, ''); assert.equal(chat.replyTo, null);
    assert.deepEqual(chat.pending, []); assert.deepEqual(chat.consoleHistory, []); assert.equal(chat.consoleDraft, '');
    assert.equal(chat.imageDataCache.size, 0); assert.equal(chat.attachmentCache.size, 0);
    assert.equal(chat.renderedSignatures.size, 0); assert.equal(chat.el.textContent, '');
    assert.equal(document.querySelector('.zoom-img'), null);
    assert.equal(created.length, 1, 'late body must not create a new object URL');

    store.selectedChat.set({ kind: 'contact', id: 1 });
    store.messages.set(new Map([['contact:1', [{ id: 7, body: 'live', outgoing: true, sent_at: Date.now(), console: null }]]]));
    const current = app.current.chat;
    const deletedImage = deferred(); Api.loadAttachment = () => deletedImage.promise;
    const beforeDelete = current.openImageLazy(11, 'deleted.png', 7);
    // Keep this test on the event/cache boundary without a native database.
    Api.listMessages = async () => []; Api.unreadCount = async () => 0;
    store.handleEvent({ MessageDeleted: { contact_id: 1, message_id: 7, deleted_at: Date.now(), pending: true } });
    deletedImage.resolve('c2VjcmV0'); await beforeDelete; await tick();
    assert.equal(created.length, 1); assert.equal(current.imageDataCache.size, 0);
  } finally {
    app.destroy(); Api.loadAttachment = previous.load; Api.messageFiles = previous.files;
    Api.listMessages = previous.messages; Api.unreadCount = previous.unread;
    URL.createObjectURL = previous.create; URL.revokeObjectURL = previous.revoke;
  }
});

test('closed search/media modals reject late plaintext and image responses', async () => {
  const previous = { search: Api.searchMessages, media: Api.listMediaContact, load: Api.loadAttachment };
  const store = chatStore(), app = new App(store); document.body.append(app.el); await tick();
  try {
    const hits = deferred(), items = deferred(), image = deferred();
    Api.searchMessages = () => hits.promise;
    Api.listMediaContact = () => items.promise;
    Api.loadAttachment = () => image.promise;
    let search, media, searching;
    app.openModal((close) => {
      search = new ui.SearchModal(store, close); search.input.value = 'private query';
      searching = search.runSearch(); return search.el;
    });
    app.openModal((close) => { media = new ui.MediaModal(store, { kind: 'contact', id: 1 }, close); return media.el; });
    const preview = document.createElement('div'); media.grid.appendChild(preview);
    const filling = media.fillPreview(preview, 9, 'image/png');
    app.closeModals();
    hits.resolve([{ message: { id: 7, body: 'late search private body', sent_at: Date.now() }, contact_id: 1 }]);
    items.resolve([{ id: 9, message_id: 7, name: 'private media.png', size: 1, sent_at: Date.now() }]);
    image.resolve('c2VjcmV0'); await Promise.all([searching, filling]); await tick();
    assert.equal(search.input.value, ''); assert.equal(search.results.textContent, '');
    assert.equal(media.grid.textContent, ''); assert.equal(media.ownedUrls.size, 0);
    assert.equal(document.querySelector('.modal-backdrop'), null);
    assert.equal(document.querySelector('.search-snippet, .media-name, .media-preview img'), null);
  } finally {
    app.destroy(); Api.searchMessages = previous.search; Api.listMediaContact = previous.media; Api.loadAttachment = previous.load;
  }
});

test('the media gallery opens a spoiler in chat without fetching its preview or disclosing its name', async () => {
  const previous = { listMediaContact: Api.listMediaContact, loadAttachment: Api.loadAttachment };
  const loads = [], store = chatStore(), app = new App(store); document.body.append(app.el);
  Api.listMediaContact = async () => [{ id: 9, message_id: 7, name: 'confidential.png', spoiler: true,
    size: 512, sent_at: Date.now(), outgoing: false, expires_at: null }];
  Api.loadAttachment = async id => { loads.push(id); return ''; };
  try {
    let media;
    app.openModal(close => (media = new ui.MediaModal(store, { kind: 'contact', id: 1 }, close)).el);
    await tick();
    const tile = media.grid.querySelector('.media-tile');
    assert.equal(tile.textContent, t('rich.spoiler'));
    assert.doesNotMatch(tile.outerHTML, /confidential/);
    assert.deepEqual(loads, []);
    const scroll = [];
    store.requestScrollTo = (target, id) => scroll.push([target, id]);
    tile.querySelector('button').click();
    assert.deepEqual(scroll, [[{ kind: 'contact', id: 1 }, 7]]);
  } finally { app.destroy(); Object.assign(Api, previous); }
});

test('media gallery names senders, drops expired files and confirms before deleting local copies', async () => {
  const previous = { media: Api.listMediaGroup, remove: Api.removeAttachments, storage: Api.chatStorage };
  const store = chatStore(), app = new App(store); document.body.append(app.el); await tick();
  const now = Date.now(), carol = 'c'.repeat(64);
  store.groupMembers.set(new Map([['team', [{ sign_pk: carol, name: 'Carol', is_self: false }]]]));
  let rows = [
    { id: 1, message_id: 11, name: 'mine.txt', size: 2048, sent_at: now, outgoing: true, sender_sign_pk: null, expires_at: null },
    { id: 2, message_id: 12, name: 'theirs.txt', size: 1024, sent_at: now, outgoing: false, sender_sign_pk: carol, expires_at: null },
    { id: 3, message_id: 13, name: 'short.txt', size: 10, sent_at: now, outgoing: false, sender_sign_pk: carol, expires_at: now + 50 },
  ];
  const removed = [];
  Api.listMediaGroup = async () => rows.filter(row => !row.expires_at || row.expires_at > Date.now());
  Api.removeAttachments = async ids => {
    removed.push(ids); rows = rows.filter(row => !ids.includes(row.id));
    return { removed: ids.length, skipped: 0, freed: 2048, message_ids: [11] };
  };
  Api.chatStorage = async () => [{ contact_id: null, group_id: 'team', files: 2, bytes: 3072 }, { contact_id: 1, group_id: null, files: 1, bytes: 5 }];
  try {
    let media, asked = 0;
    app.openModal((close) => {
      media = new ui.MediaModal(store, { kind: 'group', id: 'team' }, close, { manage: true, confirm: async () => ++asked > 1 });
      return media.el;
    });
    await tick();
    const names = () => [...media.grid.querySelectorAll('.media-from')].map(node => node.textContent);
    assert.deepEqual(names(), [t('chat.you'), 'Carol', 'Carol']);
    await new Promise(resolve => setTimeout(resolve, 800));
    assert.deepEqual(names(), [t('chat.you'), 'Carol'], 'a file leaves the gallery when its message expires');
    const box = media.grid.querySelector('.media-check');
    box.checked = true; box.dispatchEvent(new win.Event('change'));
    assert.equal(media.removeBtn.disabled, false);
    media.removeBtn.click(); await tick();
    assert.deepEqual(removed, [], 'nothing is deleted before the person confirms');
    media.removeBtn.click(); await tick(); await tick();
    assert.deepEqual(removed, [[1]]);
    assert.equal(store.fileArrived.get().mid, 11, 'open chats are told which message lost a file');
    assert.deepEqual(names(), ['Carol']);

    let storage;
    app.openModal((close) => { storage = new ui.StorageModal(store, app, close); return storage.el; });
    await tick();
    const rowsText = [...storage.list.querySelectorAll('.storage-row')].map(row => row.querySelector('.storage-name').textContent);
    assert.deepEqual(rowsText, ['Team', 'Alice <script>']);
    assert.ok(storage.status.textContent.includes('3'), 'the total covers every chat');
  } finally {
    app.destroy(); Api.listMediaGroup = previous.media; Api.removeAttachments = previous.remove; Api.chatStorage = previous.storage;
  }
});

test('closed context menus release document handlers and do not attach them after a delayed open', async () => {
  const add = document.addEventListener, remove = document.removeEventListener;
  const owned = new Map();
  document.addEventListener = function (type, listener, options) {
    if (type === 'pointerdown' || type === 'keydown') owned.set(listener, type);
    return add.call(this, type, listener, options);
  };
  document.removeEventListener = function (type, listener, options) {
    owned.delete(listener); return remove.call(this, type, listener, options);
  };
  try {
    ui.ContextMenu.open(0, 0, [{ label: 'private action', onClick: () => {} }]);
    await tick(); assert.equal(owned.size, 2);
    ui.ContextMenu.close(); assert.equal(owned.size, 0);
    assert.equal(document.querySelector('.ctx-menu'), null);
    ui.ContextMenu.open(0, 0, [{ label: 'private delayed action', onClick: () => {} }]);
    ui.ContextMenu.close(); await tick(); assert.equal(owned.size, 0);
    assert.equal(document.querySelector('.ctx-menu'), null);
    let built = 0;
    const row = document.createElement('div'); document.body.append(row);
    ui.attachContextMenu(row, () => { built++; return [{ label: 'detached secret', onClick: () => {} }]; });
    row.dispatchEvent(new win.PointerEvent('pointerdown', { pointerType: 'touch' })); row.remove();
    await new Promise((resolve) => setTimeout(resolve, 510));
    assert.equal(built, 0); assert.equal(document.querySelector('.ctx-menu'), null);
  } finally {
    ui.ContextMenu.close(); document.addEventListener = add; document.removeEventListener = remove;
  }
});

test('settings omit relay diagnostics, APK catalog and log controls in either build policy', async () => {
  const store = chatStore(); const app = new App(store); document.body.append(app.el);
  const previous = logSettings;
  try {
    for (const available of [false, true]) for (const lang of Object.keys(translations)) {
      logSettings = { available, enabled: available, path: available ? '/tmp/example.log' : '' };
      setLang(lang);
      const before = calls.length;
      const modal = new ui.SettingsModal(store, app, () => {});
      document.body.append(modal.el); await tick();
      assert.equal(modal.el.querySelector('.application-log'), null);
      for (const key of ['settings.application_log', 'settings.android_app', 'settings.relay', 'about.contact_discovery']) {
        assert.ok(![...modal.el.querySelectorAll('.divider-text')].some(node => node.textContent === t(key)));
      }
      assert.ok(!calls.slice(before).some(cmd => /log_settings|read_.*log|set_log_enabled|clear_debug_log|list_apk_artifacts/.test(cmd)));
      modal.el.remove();
    }
  } finally { logSettings = previous; app.destroy(); }
});

test('the on-screen keyboard setting reads and writes gipny.osk', async () => {
  const store = chatStore(); const app = new App(store); document.body.append(app.el);
  const previousLang = getLang();
  let modal;
  try {
    setLang('en');
    localStorage.removeItem('gipny.osk');
    modal = new ui.SettingsModal(store, app, () => {});
    document.body.append(modal.el); await tick();
    const radios = { auto: modal.el.querySelector('#opt-osk-auto'), on: modal.el.querySelector('#opt-osk-on'), off: modal.el.querySelector('#opt-osk-off') };
    for (const id of ['auto', 'on', 'off']) assert.ok(radios[id], `radio opt-osk-${id} is rendered`);
    assert.equal(radios[localStorage.getItem('gipny.osk') ?? 'auto'].checked, true, 'the checked radio mirrors gipny.osk');
    radios.on.click(); await tick();
    assert.equal(localStorage.getItem('gipny.osk'), 'on');
    assert.equal(radios.on.checked, true);
    radios.auto.click(); await tick();
    assert.equal(localStorage.getItem('gipny.osk'), 'auto');
  } finally {
    modal.el.remove();
    localStorage.removeItem('gipny.osk');
    setLang(previousLang); app.destroy();
  }
});

test('the theme setting defaults to dark without choice and preserves explicit light, dark, and system', async () => {
  const store = chatStore(); const app = new App(store); document.body.append(app.el);
  const previousTheme = localStorage.getItem('gipny.theme');
  let modal;
  let reopenedModal;
  try {
    localStorage.removeItem('gipny.theme');
    assert.equal(ui.getTheme(), 'dark', 'default theme is dark without saved preference');
    ui.applyTheme();
    assert.equal(document.documentElement.getAttribute('data-theme'), 'dark', 'applyTheme sets dark on root by default');

    modal = new ui.SettingsModal(store, app, () => {});
    document.body.append(modal.el); await tick();

    const radios = {
      light: modal.el.querySelector('#opt-theme-light'),
      dark: modal.el.querySelector('#opt-theme-dark'),
      system: modal.el.querySelector('#opt-theme-system'),
    };
    for (const id of ['light', 'dark', 'system']) assert.ok(radios[id], `radio opt-theme-${id} is rendered`);
    assert.equal(radios.dark.checked, true, 'the dark radio is checked by default');
    assert.equal(radios.light.checked, false, 'light radio is unchecked by default');
    assert.equal(radios.system.checked, false, 'system radio is unchecked by default');

    // Explicit light selection
    radios.light.click(); await tick();
    assert.equal(localStorage.getItem('gipny.theme'), 'light', 'explicit light is saved to localStorage');
    assert.equal(radios.light.checked, true, 'light radio is now checked');
    assert.equal(radios.dark.checked, false, 'dark radio is now unchecked');
    assert.equal(ui.getTheme(), 'light', 'getTheme returns light');
    assert.equal(document.documentElement.getAttribute('data-theme'), 'light', 'applyTheme applied data-theme="light"');

    // Verify reopening settings modal keeps explicit light
    modal.el.remove();
    reopenedModal = new ui.SettingsModal(store, app, () => {});
    document.body.append(reopenedModal.el); await tick();
    const reopenedLight = reopenedModal.el.querySelector('#opt-theme-light');
    const reopenedDark = reopenedModal.el.querySelector('#opt-theme-dark');
    assert.equal(reopenedLight.checked, true, 'reopened settings still has light selected');
    assert.equal(reopenedDark.checked, false, 'reopened settings has dark unchecked');

    // Explicit system selection
    const reopenedSystem = reopenedModal.el.querySelector('#opt-theme-system');
    reopenedSystem.click(); await tick();
    assert.equal(localStorage.getItem('gipny.theme'), 'system', 'explicit system is saved to localStorage');
    assert.equal(reopenedSystem.checked, true);
    assert.equal(ui.getTheme(), 'system', 'getTheme returns system');
    assert.equal(document.documentElement.getAttribute('data-theme'), 'system');

    // Explicit dark selection
    reopenedDark.click(); await tick();
    assert.equal(localStorage.getItem('gipny.theme'), 'dark', 'explicit dark is saved to localStorage');
    assert.equal(reopenedDark.checked, true);
    assert.equal(ui.getTheme(), 'dark', 'getTheme returns dark');
    assert.equal(document.documentElement.getAttribute('data-theme'), 'dark');

    reopenedModal.el.remove();
  } finally {
    modal?.el?.remove();
    reopenedModal?.el?.remove();
    if (previousTheme !== null) localStorage.setItem('gipny.theme', previousTheme);
    else localStorage.removeItem('gipny.theme');
    ui.applyTheme();
    app.destroy();
  }
});

test('theme-init sets dark by default and preserves explicit light, dark, and system', async () => {
  const initSrc = await readFile(new URL('../public/theme-init.js', import.meta.url), 'utf8');
  const runInit = (stored) => {
    const doc = win.document.implementation.createHTMLDocument();
    const mockStorage = {
      getItem(key) {
        if (stored instanceof Error) throw stored;
        return stored;
      },
    };
    const fn = new Function('document', 'localStorage', initSrc);
    fn(doc, mockStorage);
    return doc.documentElement.getAttribute('data-theme');
  };

  assert.equal(runInit(null), 'dark', 'theme-init defaults to dark when no theme is set');
  assert.equal(runInit(undefined), 'dark', 'theme-init defaults to dark when storage returns undefined');
  assert.equal(runInit(new Error('storage blocked')), 'dark', 'theme-init falls back to dark when storage throws');
  assert.equal(runInit('light'), 'light', 'theme-init preserves explicit light');
  assert.equal(runInit('system'), 'system', 'theme-init preserves explicit system');
  assert.equal(runInit('dark'), 'dark', 'theme-init preserves explicit dark');
  assert.equal(runInit('invalid'), 'dark', 'theme-init ignores unrecognized values and keeps dark default');
});

test('all supported languages use system preference order and keyboard hints without losing explicit choices', () => {
  const locales = { ru: 'ru-RU', en: 'en-GB', uk: 'uk-UA', de: 'de-DE', km: 'km-KH', vi: 'vi-VN', hi: 'hi-IN', zh: 'zh-CN', es: 'es-ES' };
  assert.deepEqual(LANGS.map(({ id }) => id), Object.keys(locales));
  for (const [lang, locale] of Object.entries(locales)) {
    assert.equal(ui.detectLang(null, [locale]), lang);
    assert.equal(ui.detectLang(lang, ['ru-RU'], true), lang);
    setLang(lang); assert.equal(ui.getLocale(), locale);
  }
  assert.equal(ui.detectLang(null, ['es-MX']), 'es');
  const layouts = { es: ['Ñ'], ru: ['Ы', 'Ъ', 'Э'], uk: ['І', 'Ї', 'Є'], de: ['Ä', 'Ö', 'Ü'], km: ['ក'], vi: ['đ'], hi: ['क'], zh: ['中'] };
  for (const [lang, keys] of Object.entries(layouts)) {
    assert.equal(ui.detectKeyboardLang(keys.values()), lang);
    assert.equal(ui.detectLang(null, ['en-US', 'de-DE'], keys), lang);
    assert.equal(ui.detectLang(null, ['fr-FR'], lang), lang);
    assert.equal(ui.detectLang(null, ['uk-UA', 'en-US'], lang), lang === 'ru' ? 'ru' : 'uk');
    assert.equal(ui.detectLang(null, ['en-US', 'ru-RU'], lang), 'ru');
    assert.deepEqual(ui.detectSystemLangs(['xx', 'en-US', 'EN-GB'], keys), ['en', lang]);
  }
  assert.equal(ui.detectKeyboardLang(['ß']), 'de');
  assert.equal(ui.detectKeyboardLang(['ㄅ']), 'zh');
  assert.equal(ui.detectKeyboardLang(['q', 'w', 'e']), null);
  assert.equal(ui.detectKeyboardLang(['ы', 'э']), null);
  assert.equal(ui.detectLang(null, ['be-BY']), 'en');
  assert.deepEqual(ui.detectSystemLangs(['uk-UA', 'de-DE', 'en', 'uk', 'ru', 'x-de'], ['і', 'ї', 'є']), ['uk', 'de', 'en', 'ru']);
  for (const display of ['ខ្មែរ', 'हिन्दी', '中文']) assert.equal(ui.profileNameFor(display, []), 'profile');
  assert.equal(ui.profileSlug('Ірина Євгенія Ґалаґан'), 'irina-yevgeniya-galagan');
  assert.equal(ui.profileSlug('Їжак Андрій'), 'yizhak-andriy');
  setLang('en');
});

test('active chat layouts follow members, contact metadata and message updates and clear on exit', async () => {
  setLang('en');
  const store = chatStore();
  store.contacts.update(contacts => contacts.map(contact => ({ ...contact, language: contact.id === 1 ? 'uk-UA' : 'de-DE', name: contact.id === 1 ? 'Ірина' : 'Jörg' })));
  const app = new App(store); document.body.append(app.el); await tick();
  try {
    assert.ok(ui.enabledLayouts().includes('uk'));
    store.messages.set(new Map([['contact:1', [{ id: 1, body: '你好', sent_at: Date.now(), outgoing: false }]]]));
    assert.ok(ui.enabledLayouts().includes('zh'));
    store.groups.set([{ id: 'language-group', name: 'Languages' }]);
    store.groupMembers.set(new Map([['language-group', [
      { sign_pk: 'vi', name: 'Việt' }, { sign_pk: 'hi', name: 'सीमा' }, { sign_pk: 'km', name: 'សុខ' },
    ]]]));
    store.messages.set(new Map([['group:language-group', [{ id: 2, body: 'ыъэ', sent_at: Date.now(), outgoing: false }]]]));
    store.selectedChat.set({ kind: 'group', id: 'language-group' });
    assert.deepEqual(ui.enabledLayouts(), ['en', 'ru', 'vi', 'km', 'hi']);
    store.groupMembers.update(groups => new Map(groups).set('language-group', [{ sign_pk: 'zh', name: '李', lang: 'zh-CN' }]));
    assert.deepEqual(ui.enabledLayouts(), ['en', 'ru', 'zh']);
    store.selectedChat.set(null);
    assert.deepEqual(ui.enabledLayouts(), ['en']);
  } finally { app.destroy(); }
});

test('new translations preserve protocol, cryptography and system command names', () => {
  const terms = ['I2P', 'i2pd', 'X3DH', 'Double Ratchet', 'Argon2id', 'SQLCipher', 'OPFS', 'WebAssembly', 'WSS', 'WebRTC', 'Ed25519', 'X25519', 'TOTP', 'NTCP2', 'PRF', 'XChaCha20-Poly1305', 'SHA-256', 'systemd --user', 'enable-linger', 'launchd'];
  for (const lang of ['uk', 'km', 'vi', 'hi', 'zh', 'es']) for (const [key, english] of Object.entries(translations.en)) {
    for (const term of terms) if (english.includes(term)) assert.ok(translations[lang][key].includes(term), `${lang}: ${key} retains ${term}`);
  }
});

test('poll closure binds accepted votes to their authenticated actor, choice and revision', () => {
  const author = 'a'.repeat(64), bob = 'b'.repeat(64), eve = 'e'.repeat(64);
  const poll = { kind: 'poll', title: 'Dinner', items: ['Rice', 'Soup'] };
  const event = (actor, op, seq) => ({ sender_sign_pk: actor, outgoing: false, body: ui.changeBody(op, seq) });
  const bobFirst = event(bob, { kind: 'vote', item: 0 }, 1);
  const bobLast = event(bob, { kind: 'vote', item: 1 }, 2);
  const stamp = ui.voteStamp(bob, ui.readChange(bobLast.body));
  const closed = event(author, { kind: 'close', votes: [stamp] }, 1);
  const maliciousClose = event(eve, { kind: 'close', votes: [] }, 1);
  const copied = { ...bobLast, sender_sign_pk: eve };
  const forgedChoice = { ...bobLast, body: bobLast.body.replace('"item":1', '"item":0') };
  const rows = [bobFirst, bobLast, bobLast, maliciousClose, closed, copied, forgedChoice];
  for (const events of [rows, rows.toReversed()]) {
    const state = ui.interactions(poll, events, author, author, '');
    assert.equal(state.closed, true);
    assert.deepEqual([...state.votes].map(([actor, vote]) => [actor, vote.item]), [[bob, 1]]);
  }
  assert.equal(ui.interactions(poll, [bobFirst, maliciousClose], author, author, '').closed, false);
});

test('duplicate reactions and shared checklist updates converge across delivery order', () => {
  const me = 'a'.repeat(64), peer = 'b'.repeat(64);
  const card = { kind: 'checklist', title: 'Trip', items: ['Book'] };
  const event = (actor, op, seq) => ({ sender_sign_pk: actor, outgoing: false, body: ui.changeBody(op, seq) });
  const first = event(me, { kind: 'reaction', emoji: '👍', enabled: true }, 1);
  const last = event(me, { kind: 'reaction', emoji: '👍', enabled: false }, 2);
  const rows = [first, last, first, event(peer, { kind: 'reaction', emoji: '👍', enabled: true }, 1),
    event(me, { kind: 'check', item: 0, enabled: true }, 3), event(peer, { kind: 'check', item: 0, enabled: false }, 4)];
  for (const events of [rows, rows.toReversed()]) {
    const state = ui.interactions(card, events, me, me, '');
    assert.deepEqual([...state.reactions.get('👍')].filter(([, op]) => op.enabled).map(([actor]) => actor), [peer]);
    assert.equal(state.checks.get(0).enabled, false);
  }
  assert.equal(ui.interactions(card, [{ ...first, expires_at: Date.now() - 1 }], me, me, '').reactions.size, 0);
  assert.equal(ui.previewText(ui.cardBody({ kind: 'spoiler', text: 'Secret' })), t('rich.spoiler'));
  assert.equal(ui.readCard(ui.cardBody({ kind: 'mention', person: 'Bob', text: 'Hello' })), null);
});

test('a spoiler hides text and image metadata until revealed and conceals both again', async () => {
  setLang('en');
  const store = chatStore(), root = store.messages.get().get('contact:1')[0];
  store.messages.set(new Map([['contact:1', [{ ...root, body: ui.cardBody({ kind: 'spoiler', text: 'Confidential picture' }) }]]]));
  const previous = Api.messageFiles, queried = [];
  Api.messageFiles = async ids => {
    queried.push(...ids);
    return { 7: { attachments: [{ id: 37, message_id: 7, name: 'private-photo.png', size: 12 }], progress: [] } };
  };
  const app = new App(store); document.body.append(app.el);
  try {
    const row = () => app.el.querySelector('.msg[data-mid="7"]');
    const button = key => [...row().querySelectorAll('button')].find(b => b.textContent === t(key));
    await tick();
    assert.doesNotMatch(row().textContent, /Confidential picture|private-photo/);
    store.fileArrived.set({ mid: 7, n: 1 }); await tick();
    assert.deepEqual(queried, [], 'a background file event cannot fetch hidden metadata');
    button('rich.reveal').click(); await tick();
    assert.match(row().textContent, /Confidential picture/);
    assert.match(row().textContent, /private-photo/);
    assert.deepEqual(queried, [7]);
    button('rich.hide_spoiler').click();
    assert.doesNotMatch(row().textContent, /Confidential picture|private-photo/);
    const [current] = store.messages.get().get('contact:1');
    store.messages.set(new Map([['contact:1', [{ ...current, expires_at: Date.now() + 40 }]]]));
    button('rich.reveal').click();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(row(), null);
  } finally { app.destroy(); Api.messageFiles = previous; }
});

test('revealing a spoiler shows the held file and requires a separate download tap', async () => {
  setLang('en');
  const store = chatStore(), root = store.messages.get().get('contact:1')[0];
  store.messages.set(new Map([['contact:1', [{ ...root, body: ui.cardBody({ kind: 'spoiler', text: 'Picture' }) }]]]));
  const previous = { messageFiles: Api.messageFiles, acceptIncomingFiles: Api.acceptIncomingFiles }, accepts = [], fileId = '01'.repeat(16);
  Api.messageFiles = async () => ({ 7: { attachments: [], progress: [
    { name: 'private.png', size: 1, done: 0, total: 1, incoming: true, status: accepts.length ? 'receiving' : 'held', file_id: fileId },
  ] } });
  Api.acceptIncomingFiles = async (...args) => { accepts.push(args); };
  const app = new App(store); document.body.append(app.el);
  try {
    const row = () => app.el.querySelector('.msg[data-mid="7"]');
    const button = key => [...row().querySelectorAll('button')].find(b => b.textContent === t(key));
    await tick();
    assert.equal(button('files.download'), undefined);
    button('rich.reveal').click(); await tick();
    assert.match(row().textContent, /private.png/);
    assert.deepEqual(accepts, []);
    button('files.download').click(); await tick();
    assert.deepEqual(accepts, [[7, fileId]]);
  } finally { app.destroy(); Object.assign(Api, previous); }
});

test('group notification filter accepts selected identity, own replies and followed threads', async () => {
  const store = chatStore(), own = 'c'.repeat(64), other = 'd'.repeat(64), notices = [];
  const originals = { getChatPrefs: Api.getChatPrefs, messageThread: Api.messageThread };
  store.identity.set({ card: { sign_pk: own } });
  store.settled = true;
  store.nativeNotify = (...args) => { notices.push(args); };
  store.playNotify = () => {};
  Api.getChatPrefs = async () => ({ mentionsOnly: { team: true }, followedThreads: { 'group:team/12': true } });
  Api.messageThread = async id => [{ id: id === 14 ? 12 : 15 }];
  const receive = (id, body, fields) => store.handleEvent({ IncomingMessage: {
    group_id: 'team', message_id: id, sent_at: Date.now(), sender_sign_pk: other, body, ...fields,
  } });
  try {
    receive(1, ui.cardBody({ kind: 'mention', person: other, text: 'Wrong recipient' }));
    receive(2, own);
    receive(3, ui.cardBody({ kind: 'mention', person: own, text: 'Hello' }));
    receive(4, ui.cardBody({ kind: 'spoiler', text: 'Confidential' }), { reply_to_me: true });
    receive(14, 'Watched', { reply_to: 13 });
    receive(18, 'Unwatched', { reply_to: 17 });
    receive(19, ui.changeBody({ kind: 'reaction', emoji: '👍', enabled: true }, 1), { reply_to: 13 });
    await tick();
    assert.deepEqual(notices.map(([, body]) => body).sort(), ['Hello', t('rich.spoiler'), 'Watched'].sort());
  } finally { Object.assign(Api, originals); }
});

test('group poll, checklist, and followed thread controls work from the chat screen', async () => {
  setLang('en');
  const store = chatStore(), own = 'c'.repeat(64);
  const target = { kind: 'group', id: 'team' }, key = 'group:team';
  store.selectedChat.set(target);
  store.identity.set({ card: { sign_pk: own } });
  const row = (id, body, extra = {}) => ({ id, body, group_id: 'team', contact_id: null, sent_at: Date.now(), outgoing: true, changes: [], ...extra });
  const poll = row(20, ui.cardBody({ kind: 'poll', title: 'Lunch?', items: ['Soup', 'Rice'] }));
  const list = row(21, ui.cardBody({ kind: 'checklist', title: 'Travel', items: ['Seats'] }));
  const reply = row(22, 'Fresh reply', { reply_to: 20, outgoing: false, read: true });
  const update = () => store.messages.set(new Map([[key, [poll, list, reply]]]));
  update();
  store.sendMessage = async (to, body, paths, ttl, parent, silent) => {
    assert.deepEqual(to, target); assert.deepEqual(paths, []); assert.equal(silent, true);
    const source = parent === 20 ? poll : list;
    source.changes.push({ outgoing: true, body, sender_sign_pk: own, sent_at: Date.now() });
    update();
  };
  store.refreshInteractionParent = async () => {};
  const original = { messageThread: Api.messageThread, getChatPrefs: Api.getChatPrefs, updateChatPrefs: Api.updateChatPrefs };
  const prefs = { followedThreads: { 'group:team/20': true }, threadRead: { 'group:team/20': 20 } };
  Api.messageThread = async (_id, after = 0, limit = 100) => [poll, reply].filter(x => x.id > after).slice(0, limit);
  Api.getChatPrefs = async () => prefs;
  Api.updateChatPrefs = async patch => Object.assign(prefs, patch);
  const app = new App(store); document.body.append(app.el);
  const control = (scope, pattern) => [...scope.querySelectorAll('button')].find(b => pattern.test(b.textContent));
  const message = id => app.el.querySelector('.msg[data-mid="' + id + '"]');
  try {
    control(message(20), /Rice/).click(); await tick();
    assert.equal(control(message(20), /Rice/).getAttribute('aria-pressed'), 'true');
    control(message(20), /Soup/).click(); await tick();
    assert.match(control(message(20), /Rice/).textContent, /0$/);
    assert.match(control(message(20), /Soup/).textContent, /1$/);
    [...message(20).querySelectorAll('button')].find(b => b.textContent === t('rich.close_poll')).click(); await tick();
    assert.equal(control(message(20), /Soup/).disabled, true);
    control(message(21), /Seats/).click(); await tick();
    assert.equal(control(message(21), /Seats/).getAttribute('aria-pressed'), 'true');
    const react = async () => {
      message(21).dispatchEvent(new win.MouseEvent('contextmenu', { bubbles: true }));
      [...document.querySelectorAll('.ctx-menu-item')].find(b => b.textContent === t('rich.reactions')).click();
      [...document.querySelectorAll('.ctx-menu-item')].find(b => b.textContent.includes('👍')).click();
      await tick();
    };
    await react();
    // A tap on a pill toggles the viewer's own reaction; the people list opens on right-click.
    control(message(21), /👍 1/).dispatchEvent(new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    assert.match(document.querySelector('.modal').textContent, new RegExp(t('chat.you')));
    app.closeModals();
    await react();
    assert.equal(control(message(21), /👍 1/), undefined);
    const before = app.el.querySelector('.msg[data-mid="20"]').parentElement.scrollTop;
    app.el.querySelector('[aria-label="' + t('organizer.send_options') + '"]').click();
    const open = [...document.querySelectorAll('button')].find(b => b.textContent === t('rich.followed_threads'));
    open.click(); await tick();
    const followed = control(document.querySelector('.modal'), /Lunch/);
    assert.match(followed.textContent, new RegExp(t('rich.unread', { count: 1 })));
    followed.click(); await tick();
    assert.match(document.querySelector('.modal').textContent, /Fresh reply/);
    assert.equal(prefs.threadRead['group:team/20'], 22);
    app.closeModals();
    assert.equal(message(20).parentElement.scrollTop, before);
  } finally { app.destroy(); Object.assign(Api, original); }
});
