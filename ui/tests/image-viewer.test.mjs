// Run with GIPNY_CHROMIUM=/usr/bin/google-chrome node tests/image-viewer.test.mjs.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const server = await createServer({ logLevel: 'error', server: { host: '127.0.0.1', port: 0,
  fs: { allow: [process.cwd(), new URL('../../browser-router/pkg', import.meta.url).pathname] } } });
await server.listen();
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.GIPNY_CHROMIUM || undefined });
  const context = await browser.newContext({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true,
    reducedMotion: 'reduce' });
  const page = await context.newPage();
  await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/dev/frame.html?scene=chat&lang=en&theme=light');
  const thumbnail = page.locator('.image-stub').first();
  await thumbnail.waitFor();
  await page.evaluate(async () => {
    const { Api } = await import('/src/app/api.ts');
    const canvas = document.createElement('canvas');
    canvas.width = 640; canvas.height = 480;
    canvas.getContext('2d').fillRect(0, 0, 640, 480);
    const encoded = canvas.toDataURL('image/jpeg').split(',')[1];
    Api.loadAttachment = async () => encoded;
  });
  await thumbnail.tap();
  const dialog = page.getByRole('dialog');
  const close = dialog.getByRole('button', { name: 'Close', exact: true });
  assert.equal(await close.getAttribute('aria-label'), 'Close');
  await page.waitForFunction(() => document.querySelector('.zoom-img')?.naturalWidth > 0);
  assert.equal(await dialog.locator('.zoom-hint').isVisible(), false);
  const img = dialog.locator('.zoom-img');
  const scale = () => img.evaluate(el => new DOMMatrixReadOnly(getComputedStyle(el).transform).a);
  assert.equal(await scale(), 1);
  const { x, y, width, height } = await dialog.locator('.zoom-stage').boundingBox();
  const cx = x + width / 2, cy = y + height / 2;
  const cdp = await context.newCDPSession(page);
  const fingers = gap => [{ x: cx - gap, y: cy, id: 1 }, { x: cx + gap, y: cy, id: 2 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: fingers(20) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: fingers(50) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  assert.ok(Math.abs(await scale() - 2.5) < 0.05);
  const reset = dialog.getByRole('button', { name: 'Reset', exact: true });
  await reset.focus(); await page.keyboard.press('Tab');
  assert.ok(await dialog.getByRole('button', { name: 'Download', exact: true }).evaluate(el => el === document.activeElement));
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.ok(await thumbnail.evaluate(el => el === document.activeElement));
  console.log('PASS · touch pinch, labelled close, keyboard focus trap and return to thumbnail');
} finally { await browser?.close(); await server.close(); }
