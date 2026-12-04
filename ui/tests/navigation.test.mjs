import assert from 'node:assert/strict';
import { createServer } from 'vite';

const { chromium } = await import(process.env.GIPNY_PLAYWRIGHT ?? 'playwright');
const server = await createServer({ logLevel: 'error', server: { host: '127.0.0.1', port: 0, strictPort: false } });
await server.listen();
let browser;
try {
  browser = await chromium.launch({ headless: true,
    ...(process.env.GIPNY_CHROMIUM ? { executablePath: process.env.GIPNY_CHROMIUM } : {}) });
  const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
  const url = `http://127.0.0.1:${server.httpServer.address().port}/dev/frame.html?scene=chat&lang=en`;
  const previous = `http://127.0.0.1:${server.httpServer.address().port}/dev/frame.html?scene=select&lang=en`;
  await page.goto(previous);
  await page.waitForSelector('[data-preview-ready="select"]');
  await page.goto(url);
  await page.waitForSelector('[data-preview-ready="chat"]');

  // The fixture enters a chat itself. Return to the list and open it with a real tap.
  await page.locator('.chat-back').click();
  await page.waitForFunction(() => !history.state?.gipny);
  const list = page.locator('.sidebar');
  const row = list.locator('button.contact').first();
  await row.click();
  await page.locator('.chat-header').waitFor();
  assert.equal(await list.isVisible(), false);
  await page.goBack();
  await row.waitFor();
  assert.equal(page.url(), url);
  assert.equal(await page.locator('.chat-header').isVisible(), false);

  const settings = page.getByRole('button', { name: 'Settings', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  await settings.click();
  await dialog.waitFor();
  await page.goBack();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.modal-backdrop').count(), 0);
  assert.equal(await settings.evaluate(el => el === document.activeElement), true);

  await settings.click();
  await dialog.waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await page.waitForFunction(() => !history.state?.gipny);
  await page.goBack();
  await page.waitForURL(previous);
  console.log('Phone Back and Escape return to the chat list and restore modal focus.');
} finally {
  await browser?.close();
  await server.close();
}
