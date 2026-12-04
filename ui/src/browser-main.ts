import { configureBrowserBackend } from './app/api';
import { BrowserCoreClient } from './browser-core/client';
import { scriptURL } from './browser-core/script-url';
import { clearBrowserFiles } from './features/files/browser-files';

const client = new BrowserCoreClient();
configureBrowserBackend(client);
Object.defineProperty(globalThis, '__gipnyClient', { value: client, configurable: true });
// UI, configuration and the fresh worker's JS/WASM load concurrently. Profile
// commands that need networking wait on the client's configuration barrier.
void client.prepare().catch(() => { /* The ordinary auth path reports failures. */ });
let lastReconnect = -Infinity;
function reconnectIfVisible(): void {
  if (document.visibilityState !== 'visible') return;
  const now = performance.now();
  if (now - lastReconnect < 2000) return;
  lastReconnect = now;
  void client.reconnect().catch(() => {});
}
document.addEventListener('visibilitychange', reconnectIfVisible);
window.addEventListener('online', reconnectIfVisible);
window.addEventListener('pagehide', () => { client.dispose(); clearBrowserFiles(); document.getElementById('app')?.replaceChildren(); });
window.addEventListener('pageshow', event => {
  if (event.persisted) {
    reconnectIfVisible();
    window.dispatchEvent(new Event('gipny-browser-locked'));
  }
});
window.addEventListener('gipny-browser-locked', () => { window.location.reload(); });
// The shared authentication/settings views call these after a user gesture,
// which WebAuthn requires. No key or PRF output is retained on window.
window.addEventListener('gipny-enroll-passkey', event => {
  const detail = (event as CustomEvent<{ profile: string; done(error?: unknown): void }>).detail;
  void client.enrollPasskey(detail.profile).then(() => detail.done(), error => detail.done(error));
});
window.addEventListener('gipny-unlock-passkey', event => {
  const detail = (event as CustomEvent<{ profile: string; totpCode?: string; screenOnly?: boolean; done(error?: unknown): void }>).detail;
  void client.unlockPasskey(detail.profile, detail.totpCode, detail.screenOnly).then(() => detail.done(), error => detail.done(error));
});
const { installNativeHandoff } = await import('./features/native-handoff');
installNativeHandoff();
await import('./main');
// WebKit can fail module worker loads when a ServiceWorker controls the page.
const webkit = typeof navigator !== 'undefined' && /AppleWebKit/.test(navigator.userAgent) && !/(Chrome|Chromium|Edg|OPR|Android)/.test(navigator.userAgent);
if (!webkit && 'serviceWorker' in navigator) void navigator.serviceWorker.register(scriptURL(new URL('browser-sw.js', document.baseURI)), { scope: './' });
