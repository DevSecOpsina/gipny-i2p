// Live measurement of the Tor carrier (not part of `npm test`: it uses the real Tor network).
//
//   GIPNY_SNAPSHOT=/path/snapshot.tar.gz GIPNY_CHROMIUM=/usr/bin/google-chrome \
//     node tests/live-tor.mjs [minutes]
//
// Needs `npm run build:browser` (with the router WASM built) and the Tor assets staged by
// scripts/stage-tor-assets.sh. It serves ui/browser-dist, a `tor`-only browser-config.json and the
// snapshot on loopback, creates a throwaway profile in headless Chromium and prints a timeline of
// the boot steps until the network is up or the time runs out. Nothing private is printed.
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../browser-dist/', import.meta.url));
const snapshotPath = process.env.GIPNY_SNAPSHOT;
if (!snapshotPath) throw new Error('GIPNY_SNAPSHOT=/path/snapshot.tar.gz is required');
const minutes = Number(process.argv[2] ?? process.env.GIPNY_LIVE_MINUTES ?? 10);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const snapshot = readFileSync(snapshotPath);
const digest = createHash('sha256').update(snapshot).digest('hex');

const server = createServer((request, response) => {
  const path = decodeURIComponent(new URL(request.url, 'http://x').pathname);
  response.setHeader('Access-Control-Allow-Origin', '*');
  if (path === '/browser-config.json') {
    response.setHeader('Content-Type', 'application/json');
    return response.end(JSON.stringify({ transport: process.env.GIPNY_TRANSPORT ?? 'tor', snapshot_url: `http://127.0.0.1:${server.address().port}/snapshot.tar.gz`, snapshot_sha256: digest }));
  }
  if (path === '/snapshot.tar.gz') return response.setHeader('Content-Type', 'application/gzip'), response.end(snapshot);
  const file = join(root, normalize(path).replace(/^(\.\.[/\\])+/, ''));
  try {
    const stat = statSync(file);
    if (!stat.isFile()) throw new Error('not a file');
    response.setHeader('Content-Type', types[extname(file)] ?? 'application/octet-stream');
    response.setHeader('Content-Length', stat.size);
    createReadStream(file).pipe(response);
  } catch { response.statusCode = 404; response.end('not found'); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const started = Date.now();
const stamp = () => `${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s`;
const log = (...parts) => console.log(stamp(), ...parts);

const browser = await chromium.launch({ headless: true, executablePath: process.env.GIPNY_CHROMIUM || undefined });
const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
const page = await context.newPage();
// Console lines can carry addresses: keep only their first words and drop anything that looks like a key.
page.on('console', message => {
  const text = message.text().replace(/[A-Za-z0-9_-]{40,}/g, '<redacted>').slice(0, 160);
  if (/tor|snow|carrier|boot|peer|ntcp|network|error|fail/i.test(text)) log('console', message.type(), text);
});
page.on('pageerror', error => log('pageerror', String(error.message).slice(0, 160)));

try {
  await page.goto(`${base}/browser.html`);
  // First launch may show the language setup and the profile list before the creation form.
  for (let i = 0; i < 8 && !(await page.locator('#create-name').count()); i++) {
    await page.waitForTimeout(1500);
    for (const selector of ['.setup-continue', '.language-setup .btn:not(.btn-ghost)', '.profile-create', 'button:has-text("Создать")', 'button:has-text("Create")', 'button:has-text("Continue")', 'button:has-text("Продолжить")']) {
      const button = page.locator(selector).first();
      if (await button.count() && await button.isVisible().catch(() => false)) { await button.click().catch(() => {}); break; }
    }
  }
  await page.waitForSelector('#create-name', { timeout: 30_000 }).catch(async error => {
    await page.screenshot({ path: process.env.GIPNY_LIVE_SHOT ?? 'live-tor-start.png' });
    log('start screen text:', (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 200));
    throw error;
  });
  await page.locator('#create-name').fill('LiveTor');
  const next = () => page.locator('.auth-actions .btn:not(.btn-ghost)').first().click();
  await next();
  await page.locator('#create-password').fill('live-tor-test-password');
  await page.locator('#create-confirm').fill('live-tor-test-password');
  await next();
  // Step 3: quick unlock. The PIN is the default method in the browser.
  await page.locator('#create-pin').fill('135790');
  await page.locator('#create-pin-confirm').fill('135790');
  await next();
  for (let i = 0; i < 6 && !(await page.locator('.boot-card, .main').count()); i++) {
    await page.waitForTimeout(1000);
    if (await page.locator('.auth-actions .btn:not(.btn-ghost)').count()) await next().catch(() => {});
  }
  log('profile created; waiting for the network');
  let last = '';
  const deadline = Date.now() + minutes * 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const steps = [...document.querySelectorAll('.boot-steps li')].map(li => `${li.className.replace(/boot-step\s*/, '') || '-'}:${(li.textContent || '').trim().slice(0, 40)}`);
      return { steps, network: document.querySelector('.boot-network:not(.hidden)')?.textContent?.trim().slice(0, 90) ?? '',
        progress: document.querySelector('.boot-progress-text')?.textContent ?? '', main: !!document.querySelector('.main'),
        screen: document.body.innerText.replace(/\s+/g, ' ').slice(160, 900) };
    }).catch(() => null);
    if (state) {
      const line = JSON.stringify({ steps: state.steps, network: state.network, progress: state.progress, ...(state.steps.length ? {} : { screen: state.screen }) });
      if (line !== last) { log(line); last = line; }
      if (state.main) { ready = true; break; }
    }
    await page.waitForTimeout(3000);
  }
  log(ready ? 'RESULT: the app reached the main screen (network up)' : `RESULT: not ready after ${minutes} min`);
  process.exitCode = ready ? 0 : 1;
} finally {
  await browser.close();
  server.close();
}
