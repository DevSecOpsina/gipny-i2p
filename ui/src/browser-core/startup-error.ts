import { t } from '../features/localization/i18n';

export type WasmStartupFailure = 'unavailable' | 'init';

/** The worker returns these stable markers; keep them in diagnostics. */
export function wasmStartupFailure(error: unknown): WasmStartupFailure | null {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  if (text.includes('WASM_API_UNAVAILABLE')) return 'unavailable';
  if (text.includes('WASM_INIT_FAILED')) return 'init';
  // Any other error that names WebAssembly/WASM is still a core startup
  // blocker on the devices that refuse the engine: route it to the actionable
  // screen instead of letting it fall through as a raw IPC error.
  if (/webassembly|wasm/i.test(text)) return 'unavailable';
  return null;
}

/**
 * A WebAssembly failure happens before any profile is opened. Show the
 * technical cause together with the browser settings that can expose it,
 * instead of leaving the user with a raw IPC string. The guidance is
 * conditional: the worker realm, not this screen, remains the authority.
 */
export function renderWasmStartupFailure(root: HTMLElement, failure: WasmStartupFailure, error: unknown): void {
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const wrap = document.createElement('div');
  wrap.className = 'auth wasm-failed';
  wrap.dataset.failure = failure;
  const card = document.createElement('div');
  card.className = 'auth-card';

  const title = document.createElement('div');
  title.className = 'auth-title';
  title.textContent = t('browser.wasm_failed_title');

  const body = document.createElement('p');
  body.className = 'auth-sub';
  body.textContent = t('browser.wasm_failed_body');

  const steps = document.createElement('ol');
  steps.className = 'wasm-steps';
  for (const key of ['browser.wasm_failed_chromium', 'browser.wasm_failed_chrome', 'browser.wasm_failed_safari'] as const) {
    const item = document.createElement('li');
    item.textContent = t(key);
    steps.append(item);
  }

  const details = document.createElement('details');
  details.className = 'wasm-detail';
  const summary = document.createElement('summary');
  summary.textContent = t('browser.wasm_failed_detail');
  const code = document.createElement('code');
  code.textContent = detail;
  details.append(summary, code);

  const reload = document.createElement('button');
  reload.type = 'button';
  reload.className = 'btn wasm-reload';
  reload.textContent = t('browser.wasm_failed_reload');
  reload.addEventListener('click', () => window.location.reload());

  card.append(title, body, steps, details, reload);
  wrap.append(card);
  root.replaceChildren(wrap);
}
