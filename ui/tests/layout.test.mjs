// Real layout regression matrix. Run with `node tests/layout.test.mjs` after
// installing Playwright's Chromium; DOM-only tests cannot measure overflow.
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { mkdir, writeFile } from 'node:fs/promises';
const { chromium } = await import(process.env.GIPNY_PLAYWRIGHT ?? 'playwright');
const server = await createServer({ logLevel: 'error', server: { host: '127.0.0.1', port: 0, strictPort: false } });
await server.listen();
const base = `http://127.0.0.1:${server.httpServer.address().port}`;
const browser = await chromium.launch({ headless: true, ...(process.env.GIPNY_CHROMIUM ? { executablePath: process.env.GIPNY_CHROMIUM } : {}) });
const sizes = [{ width: 360, height: 740 }, { width: 412, height: 892 }, { width: 768, height: 1024 }, { width: 1100, height: 720 }];
const menuSizes = [sizes[0], { width: 740, height: 360 }];
const scenes = ['list', 'chat', 'ctx', 'console', 'agent', 'settings', 'identity', 'add-contact', 'auth', 'select', 'unlock', 'boot'];
const artifacts = process.env.GIPNY_LAYOUT_ARTIFACTS;
if (artifacts) await mkdir(artifacts, { recursive: true });
const results = [];
const jobs = [];
for (const lang of ['en', 'ru', 'uk', 'de', 'km', 'vi', 'hi', 'zh', 'es']) {
  for (const scene of scenes) for (const viewport of scene === 'ctx' ? menuSizes : sizes) {
    if (lang !== 'en' && ['list', 'chat'].includes(scene) && viewport.width !== 360) continue;
    // The message menu is a pointer-driven overlay; the on-screen keyboard has its own matrix (keyboard-layout.test.mjs).
    for (const theme of ['light', 'dark']) for (const osk of scene === 'ctx' ? [false] : [false, true]) jobs.push({ scene, theme, osk, viewport, lang });
  }
}
function measure({ scene, viewport }) {
  const root = document.documentElement, vw = root.clientWidth;
  const location = `(${root.lang}, ${scene}, ${viewport.width}x${viewport.height})`;
  const offenders = [];
  if (scene === 'ctx') {
    const menu = document.querySelector('.ctx-menu[role="menu"]');
    const items = menu?.querySelectorAll('[role="menuitem"]');
    if (!items?.length) {
      offenders.push(`Missing message menu or menu items ${location}`);
    } else {
      const box = menu.getBoundingClientRect();
      if (box.left < 0 || box.right > vw || box.top < 0 || box.bottom > root.clientHeight) {
        offenders.push(`Menu outside viewport ${location}: ${JSON.stringify(box)}`);
      }
      const top = box.top + menu.clientTop, left = box.left + menu.clientLeft;
      const scrollable = menu.scrollHeight > menu.clientHeight && getComputedStyle(menu).overflowY === 'auto';
      const initialScroll = menu.scrollTop;
      for (const item of items) {
        if (scrollable) menu.scrollTop += item.getBoundingClientRect().top - top;
        const rect = item.getBoundingClientRect();
        if (!rect.width || !rect.height || rect.left < left - 1 || rect.right > left + menu.clientWidth + 1 ||
            rect.top < top - 1 || rect.bottom > top + menu.clientHeight + 1) {
          offenders.push(`Unreachable menu item ${location}: ${item.textContent}`);
        }
      }
      menu.scrollTop = initialScroll;
    }
  }
  for (const el of document.body.querySelectorAll('*')) {
    const rect = el.getBoundingClientRect();
    if (!rect.width && !rect.height) continue;
    const name = [el.localName, ...el.classList].join('.');
    const control = el.matches('button, label, [role="button"], [role="tab"], [role="menuitem"], .modal-title, .opt-title');
    const ownText = [...el.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
    if (ownText || (control && el.textContent.trim())) {
      const css = getComputedStyle(el);
      const wide = el.scrollWidth > el.clientWidth + 1;
      const tall = el.scrollHeight > el.clientHeight + 1;
      const fullText = el.textContent.trim();
      const identifier = el.hasAttribute('data-ellipsis') && css.textOverflow === 'ellipsis' && css.whiteSpace === 'nowrap' &&
        [el.getAttribute('title'), el.getAttribute('aria-label')].includes(fullText);
      if (wide && !identifier && (['hidden', 'clip'].includes(css.overflowX) || css.textOverflow === 'ellipsis')) {
        offenders.push(`${name} ${location}: text width ${el.scrollWidth} > ${el.clientWidth}`);
      }
      // Resolved CSS height is in pixels even for auto-height elements. Test
      // constrained text boxes and controls, leaving scrollable content alone.
      if (tall) {
        const scrollable = ['auto', 'scroll'].includes(css.overflowY);
        const constrained = css.overflowY !== 'visible' || css.maxHeight !== 'none' || String(el.computedStyleMap().get('height')) !== 'auto';
        if (control || (constrained && !scrollable)) {
          offenders.push(`${name} ${location}: text height ${el.scrollHeight} > ${el.clientHeight}`);
        }
      }
    }
    if (rect.width === 0 || (rect.right <= vw + 1 && rect.left >= -1)) continue;
    let clipped = false;
    for (let parent = el.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      if (getComputedStyle(parent).overflowX !== 'visible') { clipped = true; break; }
    }
    if (!clipped) offenders.push(`${name} ${location}: ${rect.left}..${rect.right}`);
  }
  const card = document.querySelector('.auth-card');
  let need = null;
  if (card) {
    const css = getComputedStyle(card.parentElement);
    const keyboard = parseFloat(document.body.style.getPropertyValue('--kbd-offset')) || 0;
    need = Math.round(card.getBoundingClientRect().height + parseFloat(css.paddingTop) + parseFloat(css.paddingBottom) - keyboard);
  }
  const field = document.activeElement;
  const keyboard = document.querySelector('.osk:not([hidden])');
  const rect = field?.getBoundingClientRect();
  return { overflow: Math.max(root.scrollWidth, document.body.scrollWidth) - vw, offenders, need,
    clear: !keyboard || (rect && rect.top >= -1 && rect.bottom <= keyboard.getBoundingClientRect().top + 1),
    theme: getComputedStyle(root).getPropertyValue('--bg').trim(),
  };
}
async function run() {
  const context = await browser.newContext();
  if (process.env.GIPNY_LAYOUT_TIMEOUT_MS) context.setDefaultTimeout(Number(process.env.GIPNY_LAYOUT_TIMEOUT_MS));
  const errors = [];
  try {
    while (jobs.length) {
      const job = jobs.shift();
      // A fresh page per job: the app keeps history entries for chats and dialogs, and a
      // navigation that starts while the previous document's back() is pending is aborted.
      const page = await context.newPage();
      page.on('pageerror', error => errors.push(error.message));
      const { scene, theme, osk, viewport, lang } = job;
      const label = `${scene}-${theme}-${lang}-${viewport.width}x${viewport.height}${osk ? '-osk' : ''}`;
      errors.length = 0;
      await page.setViewportSize(viewport);
      const params = new URLSearchParams({ scene, theme, lang, ...(osk ? { osk: '1' } : {}) });
      await page.goto(`${base}/dev/frame.html?${params}`);
      if (scene === 'boot') await page.waitForSelector('.boot-card');
      else await page.waitForSelector(`[data-preview-ready="${scene}"]`);
      const sceneField = { list: '.sidebar-search', chat: '.chat-input textarea' }[scene];
      const field = page.locator(sceneField ?? 'input.input:not([type="hidden"]), textarea').filter({ visible: true }).first();
      if (osk && (sceneField || await field.count())) {
        await field.focus();
        await page.waitForSelector('.osk:not([hidden])');
      }
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.waitForTimeout(80);
      assert.equal(await page.locator('html').getAttribute('lang'), lang, label);
      const result = await page.evaluate(measure, job);
      const measureStep = async step => {
        const next = await page.evaluate(measure, { scene: `${scene}/${step}`, viewport });
        result.offenders.push(...next.offenders);
        result.overflow = Math.max(result.overflow, next.overflow);
        return next;
      };
      if (scene === 'auth') {
        await page.locator('#create-name').fill('Preview');
        await page.locator('.auth-actions .btn:not(.btn-ghost)').click();
        await measureStep('password');
        await page.locator('#create-password').fill('preview-password');
        await page.locator('#create-confirm').fill('preview-password');
        await page.locator('.auth-actions .btn:not(.btn-ghost)').click();
        await page.locator('.auth-security summary').click();
        const expanded = await measureStep('security');
        result.expandedNeed = expanded.need;
      } else if (scene === 'list') {
        assert.ok(await page.locator('.contact').getByText('99+', { exact: true }).count(), `${label}: missing 99+ badge`);
        await page.locator('.sidebar-actions .icon-btn-accent').click();
        await page.waitForSelector('.ctx-menu');
        await measureStep('menu');
      } else if (scene === 'chat') {
        assert.ok(await page.locator('.msg .rich-controls button:nth-of-type(6)').count(), `${label}: missing six reactions on one message`);
        await page.locator('.history-chip').click();
        await page.waitForSelector('.history-options:not(.hidden), .history-prompt:not(.hidden)', { timeout: 8000 })
          .catch(error => { throw new Error(`${label}: the history panel did not open`, { cause: error }); });
        await measureStep('history');
      }
      results.push({ label, ...result, errors: [...errors] });
      const failed = result.overflow > 1 || result.offenders.length || (result.need && result.need > viewport.height) || (result.expandedNeed && result.expandedNeed > viewport.height) || !result.clear || errors.length;
      if (artifacts && (failed || (['auth', 'boot', 'console', 'settings'].includes(scene) && viewport.width === 360 && !osk && lang === 'en'))) {
        await page.screenshot({ path: `${artifacts}/${label}.png` });
      }
      if (failed) console.error(label, JSON.stringify(result), errors);
      if (results.length % 40 === 0) console.log(`layout: checked ${results.length} combinations`);
      await page.close();
    }
  } finally { await context.close(); }
}
try {
  const workers = Number(process.env.GIPNY_LAYOUT_WORKERS || 4);
  assert.ok(Number.isInteger(workers) && workers > 0, 'layout worker count must be a positive integer');
  await Promise.all(Array.from({ length: workers }, run));
  // The outer preview forwards update modes to every frame; exercise the
  // real IPC facade as well as the DOM-only event tests.
  const page = await browser.newPage({ viewport: sizes[0] });
  if (process.env.GIPNY_LAYOUT_TIMEOUT_MS) page.setDefaultTimeout(Number(process.env.GIPNY_LAYOUT_TIMEOUT_MS));
  for (const mode of ['current', 'no_release', 'available', 'unavailable', 'unsupported', 'no_asset', 'dismissed', 'error', 'staged']) {
    await page.goto(`${base}/dev/frame.html?scene=settings&theme=dark&lang=en&update=${mode}`);
    await page.waitForSelector('[data-preview-ready="settings"]');
    const check = page.locator('[data-check-update]');
    await check.click();
    await page.waitForFunction(() => !document.querySelector('[data-check-update]').disabled);
    const status = await page.locator('[data-update-status]').textContent();
    const expected = { current: /Up to date/, no_release: /No release/, available: /0\.5\.1/, unavailable: /unavailable/, unsupported: /does not support/, no_asset: /no download/, dismissed: /dismissed/, staged: /0\.5\.1/ };
    if (mode === 'error') assert.match(await page.locator('[data-update-section]').textContent(), /could not be reached/);
    else assert.match(status, expected[mode], mode);
    if (mode === 'available') {
      const auto = page.locator('[data-auto-update]');
      assert.equal(await auto.isChecked(), true);
      await auto.uncheck(); await page.waitForFunction(() => !document.querySelector('[data-auto-update]').disabled);
      assert.equal(await auto.isChecked(), false);
      await page.locator('[data-install-update]').click();
      await page.waitForSelector('[data-settings-restart]:not(.hidden)');
      await page.locator('[data-settings-restart]').click();
      await page.waitForURL(/update=current/);
      await page.waitForSelector('[data-preview-ready="settings"]');
      assert.match(await page.locator('.modal .card-block').first().textContent(), /0\.5\.1/);
      assert.equal(await page.locator('.update-banner').evaluate(el => el.classList.contains('hidden')), true);
    }
  }
  // System theme must resolve to precisely the explicit palettes.
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme });
    await page.goto(`${base}/dev/frame.html?scene=auth&theme=system`);
    await page.waitForSelector('[data-preview-ready="auth"]');
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()), theme === 'dark' ? '#10151d' : '#f3f5f8');
  }
  // Test preview.html's own card/OSK and overflow report, including forwarding.
  await page.goto(`${base}/dev/preview.html?scene=auth&theme=dark&osk=1`);
  await page.waitForFunction(() => [...document.querySelectorAll('iframe')].every(frame => frame.contentDocument?.querySelector('.auth-card')));
  const preview = await page.evaluate(() => window.checkOverflow());
  assert.equal(preview.bad, false, preview.lines.join('\n'));
  await page.goto(`${base}/dev/preview.html?scene=settings&update=no_release`);
  await page.waitForSelector('iframe');
  assert.ok(await page.locator('iframe').evaluateAll(frames => frames.every(frame => frame.src.includes('update=no_release'))));
  await page.close();
  if (artifacts) await writeFile(`${artifacts}/report.json`, JSON.stringify(results, null, 2));
  const failed = results.filter(r => r.overflow > 1 || r.offenders.length || (r.need && r.need > Number(r.label.match(/x(\d+)/)[1])) || (r.expandedNeed && r.expandedNeed > Number(r.label.match(/x(\d+)/)[1])) || !r.clear || r.errors.length);
  assert.equal(failed.length, 0, `${failed.length}/${results.length} layouts failed`);
  console.log(`layout: ${results.length} scene/theme/viewport/keyboard combinations passed; labels and auth cards fit, focused fields clear the keyboard`);
} finally { await browser.close(); await server.close(); }
