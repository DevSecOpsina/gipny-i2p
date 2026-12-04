import { h } from '../app/view';
import { onLangChange, t } from './localization/i18n';

const releases = 'https://github.com/DevSecOpsina/gipny-i2p/releases';
// These versioned assets exist even when GitHub's /latest has no stable release.
const downloadBase = releases + '/download/v0.5.0-rc3/gipny-i2p_0.5.0-rc3_';
const hideKey = 'gipny:hide-native-prompt';
const handoffKey = 'gipny:native-handoff';
const handoffTimeout = 1500;

type ArchitectureHint = { architecture?: string; bitness?: string };
type RelatedApp = { id?: string; platform?: string };
type Device = Pick<Navigator, 'userAgent' | 'platform' | 'maxTouchPoints'> & {
  userAgentData?: {
    platform?: string;
    getHighEntropyValues?(keys: string[]): Promise<ArchitectureHint>;
  };
  getInstalledRelatedApps?: () => Promise<RelatedApp[]>;
};

function ios(device: Device): boolean {
  const system = [device.userAgentData?.platform, device.platform, device.userAgent].join(' ');
  return /iPhone|iPad|iPod/i.test(system) || (/Mac/i.test(system) && device.maxTouchPoints > 1);
}

export function nativeDownload(device: Device, hint?: ArchitectureHint) {
  const system = [device.userAgentData?.platform, device.platform, device.userAgent].join(' ');
  if (ios(device) || /CrOS|Chrome ?OS/i.test(system)) return null;
  const arm64 = hint?.architecture ? hint.architecture === 'arm' && hint.bitness === '64' : /arm64|aarch64/i.test(system);
  const arm32 = hint?.architecture ? hint.architecture === 'arm' && hint.bitness === '32' : /armv[67]/i.test(system);
  if (/Android/i.test(system)) {
    if ((device.userAgentData?.platform === 'Android' && hint?.architecture === 'x86') ||
      /\b(?:x86(?:_64)?|i[3-6]86)\b/i.test(device.userAgent)) return null;
    return { os: 'Android', format: '.apk', url: downloadBase + (arm32 ? 'android-armv7.apk' : 'android-arm64.apk') };
  }
  if (arm32 || hint?.bitness === '32' || /\bi[3-6]86\b/i.test(system)) return null;
  if (/Windows|Win32|Win64/i.test(system)) return { os: 'Windows', format: '.exe', url: downloadBase + 'x64-setup.exe' };
  if (/Mac/i.test(system)) return { os: 'macOS', format: '.dmg', url: downloadBase + (arm64 ? 'aarch64.dmg' : 'x64.dmg') };
  if (/Linux/i.test(system)) return { os: 'Linux', format: '.AppImage', url: downloadBase + (arm64 ? 'aarch64.AppImage' : 'amd64.AppImage') };
  return null;
}

/** Only a positive answer from the browser's related-apps API counts. A custom
 * scheme attempt is a guess: it can be handled by anything, so it must not be
 * presented as a confirmed installation. */
export async function nativeInstalled(device: Device): Promise<boolean> {
  try {
    const apps = await device.getInstalledRelatedApps?.();
    return !!apps?.some(app => /gipny/i.test(app.id ?? ''));
  } catch { return false; }
}

/** One action only: install when there is no confirmed native app, open when
 * there is. iOS has no native build and no usable handoff, so nothing is shown. */
export async function installNativeHandoff(): Promise<void> {
  const device = navigator as Device;
  if (ios(device)) return;
  let build = nativeDownload(device);
  if (!build) return;
  let installed = await nativeInstalled(device);

  const launch = h('button', { type: 'button', class: 'btn native-handoff-launch' });
  const close = h('button', { type: 'button', class: 'native-handoff-close' }, '×');
  const dismiss = h('a', { href: '#native-prompt' });
  const prompt = h('p', { id: 'native-prompt-text' });
  const download = h('a', { class: 'btn native-download', rel: 'noreferrer', target: '_blank' });
  const allBuilds = h('a', { class: 'native-all-builds', href: releases, rel: 'noreferrer', target: '_blank' });
  const card = h('aside', { id: 'native-prompt', 'aria-labelledby': prompt.id, hidden: true },
    h('div', { class: 'native-prompt-actions' }, dismiss, close), prompt, download, allBuilds);
  const header = installed ? h('header', { class: 'native-handoff-bar' }, launch) : null;
  if (header) document.body.prepend(header);
  document.body.append(card);
  let returnFocus: HTMLElement | null = null;

  function localize(): void {
    launch.textContent = t(installed ? 'native.open' : 'native.install');
    close.setAttribute('aria-label', t('common.close'));
    dismiss.textContent = t('native.never');
    prompt.textContent = t('native.prompt');
    download.href = build!.url;
    download.textContent = t('native.download', { os: build!.os, format: build!.format });
    allBuilds.textContent = t('native.all_builds');
  }
  localize();
  const unsubscribe = onLangChange(localize);
  device.userAgentData?.getHighEntropyValues?.(['architecture', 'bitness']).then(hint => {
    const next = nativeDownload(device, hint);
    if (next) { build = next; localize(); }
  }).catch(() => { /* Continue with the locally reported platform. */ });

  // A manual popover leaves the messenger interactive and preserves the
  // focused field on startup. Older supported browsers use the same inline card.
  if (typeof card.showPopover === 'function') card.setAttribute('popover', 'manual');
  function showCard(): void {
    if (card.hidden && document.activeElement instanceof HTMLElement) returnFocus = document.activeElement;
    card.hidden = false;
    card.showPopover?.();
  }
  function hideCard(): void {
    const restoreFocus = card.contains(document.activeElement);
    if (!card.hidden) card.hidePopover?.();
    card.hidden = true;
    if (restoreFocus) {
      const target = header ? launch : returnFocus?.isConnected ? returnFocus : document.querySelector<HTMLElement>('#app input, #app button');
      target?.focus({ preventScroll: true });
    }
  }
  close.onclick = hideCard;
  dismiss.onclick = event => {
    event.preventDefault();
    try { window.localStorage.setItem(hideKey, '1'); } catch { /* Storage may be disabled. */ }
    hideCard();
  };
  function closeOnEscape(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || !(event.target instanceof Node) || !card.contains(event.target)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    hideCard();
  }
  // Handle Escape in the card before the shared chat shortcut clears a conversation.
  window.addEventListener('keydown', closeOnEscape, true);

  let timer: number | undefined;
  let waitingForFocus = false;
  function endAttempt(): void {
    window.clearTimeout(timer);
    timer = undefined;
    waitingForFocus = false;
  }
  function leftPage(): void {
    if (timer === undefined && !waitingForFocus) return;
    endAttempt();
    try { window.sessionStorage.setItem(handoffKey, '1'); } catch { /* The card is already hidden. */ }
  }
  function onVisibility(): void {
    if (document.visibilityState === 'hidden') leftPage();
  }
  function fallback(): void {
    endAttempt();
    try { window.sessionStorage.removeItem(handoffKey); } catch { /* Storage may be disabled. */ }
    showCard();
    if (document.activeElement === launch) download.focus();
  }
  function onFocus(): void {
    if (waitingForFocus && document.visibilityState === 'visible') fallback();
  }
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('focus', onFocus);
  launch.onclick = () => {
    if (!installed) { showCard(); return; }
    endAttempt();
    hideCard();
    timer = window.setTimeout(() => {
      if (document.visibilityState === 'hidden') leftPage();
      else if (document.hasFocus()) fallback();
      // A browser permission sheet can temporarily take focus. Wait for its
      // dismissal or a visibility change before deciding the outcome.
      else { timer = undefined; waitingForFocus = true; }
    }, handoffTimeout);
    try { window.location.assign('gipny://open'); } catch { fallback(); }
  };

  let suppressed = false;
  try { suppressed = window.localStorage.getItem(hideKey) !== null; } catch { /* Storage may be disabled. */ }
  try { suppressed ||= window.sessionStorage.getItem(handoffKey) === '1' && installed; } catch { /* Same for tab storage. */ }
  if (!installed && !suppressed) showCard();
  window.addEventListener('pagehide', () => {
    leftPage();
    unsubscribe();
    window.removeEventListener('keydown', closeOnEscape, true);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('focus', onFocus);
    header?.remove();
    card.remove();
  }, { once: true });
}
