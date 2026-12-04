// Run from ui with GIPNY_CHROMIUM=/usr/bin/google-chrome node tests/contrast.test.mjs.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createServer } from 'vite';

function luminance([r, g, b]) {
  const linear = byte => {
    const s = byte / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function effectiveColors(el) {
  const layers = [];
  for (let node = el; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.backgroundImage !== 'none') throw Error('Expected a flat background on ' + node.className);
    layers.push(style.backgroundColor);
    if (style.backgroundColor.startsWith('rgb(')) break;
  }

  // Composite translucent layers in paint order, including the foreground ink.
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d');
  const paint = color => {
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
  };
  const pixel = () => Array.from(ctx.getImageData(0, 0, 1, 1).data);
  layers.reverse().forEach(paint);
  const background = pixel();
  if (background[3] !== 255) throw Error('Missing opaque backdrop for ' + el.className);
  paint(getComputedStyle(el).color);
  return { foreground: pixel(), background };
}

async function check(page, selector, theme) {
  const target = page.locator(selector).first();
  await target.waitFor({ state: 'visible' });
  const { foreground, background } = await target.evaluate(effectiveColors);
  const fg = luminance(foreground), bg = luminance(background);
  const ratio = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
  assert.ok(ratio >= 4.5, `${theme} ${selector}: ${ratio.toFixed(2)}:1 (${foreground} on ${background})`);
}

const server = await createServer({ logLevel: 'error', server: { host: '127.0.0.1', port: 0 } });
let browser;
try {
  await server.listen();
  const base = 'http://127.0.0.1:' + server.httpServer.address().port;
  browser = await chromium.launch({ executablePath: process.env.GIPNY_CHROMIUM || undefined });
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  for (const theme of ['light', 'dark']) {
    for (const scene of ['list', 'chat']) {
      await page.goto(`${base}/dev/frame.html?scene=${scene}&lang=en&theme=${theme}`);
      await page.locator(`html[data-preview-ready="${scene}"][data-theme="${theme}"]`).waitFor();
      if (scene === 'list') {
        await check(page, '.contact-badge', theme);
        const initials = '.contact .avatar-group';
        assert.ok((await page.locator(initials).first().innerText()).trim(), 'group avatar has initials');
        await check(page, initials, theme);
        // The fixture seed can change. Always exercise the brightest hue too.
        await page.locator(initials).first().evaluate(el => el.style.setProperty('--avatar-hue', '60'));
        await check(page, initials, theme);
        await page.mouse.move(0, 0);
        await check(page, '.icon-btn-accent:not(:hover)', theme);
        await page.locator('.icon-btn-accent').hover();
        await check(page, '.icon-btn-accent:hover', theme);
      } else {
        for (const selector of ['.msg-foot', '.msg-foot .msg-ts', '.msg-foot .msg-meta']) {
          await check(page, '.msg.out ' + selector, theme);
        }
      }
    }
  }
  console.log('PASS · list controls, group initials and outgoing message footers meet 4.5:1 in both themes');
} finally {
  await browser?.close();
  await server.close();
}
