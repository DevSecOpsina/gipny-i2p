import { Api, isTauri, usesBrowserCore } from '../../app/api';
import { errorText } from '../../app/error-text';
import { Store } from '../../app/state';
import { h, View } from '../../app/view';
import { t } from '../localization/i18n';
import { authHeader } from '../profiles/profile-salon';

export class ScreenUnlock extends View {
  el: HTMLElement;
  constructor(store: Store) {
    super();
    const pass = h('input', { class: 'input', type: 'password', autocomplete: 'current-password', id: 'screen-pass' });
    const error = h('div', { class: 'err', role: 'alert' });
    const open = h('button', { type: 'submit', class: 'btn' }, t('auth.open_btn'));
    const provider = h('button', { type: 'button', class: 'btn btn-ghost hidden' }, isTauri ? t('auth.device_unlock') : t('browser.unlock_passkey'));
    const verify = async (check: (profile: string) => Promise<void>, systemPrompt = false): Promise<void> => {
      if (open.disabled) return;
      open.disabled = provider.disabled = true;
      error.textContent = '';
      try { await store.revealScreen(check, systemPrompt); }
      catch (cause) { error.textContent = errorText(cause); }
      finally { pass.value = ''; open.disabled = provider.disabled = false; }
    };
    let method: 'pin' | 'password' | 'passkey' = 'password';
    const label = h('label', { for: 'screen-pass' }, t('auth.passphrase'));
    const field = h('div', { class: 'field' }, label, pass);
    const fallback = h('button', { type: 'button', class: 'btn btn-ghost hidden', onClick: () => { showMethod('password'); pass.focus(); } }, t('auth.passphrase'));
    function showMethod(choice: typeof method): void {
      method = choice;
      pass.value = '';
      label.textContent = t(choice === 'pin' ? 'auth.quick_pin' : 'auth.passphrase');
      pass.inputMode = choice === 'pin' ? 'numeric' : 'text';
      pass.autocomplete = choice === 'pin' ? 'off' : 'current-password';
      field.classList.toggle('hidden', choice === 'passkey');
      fallback.classList.toggle('hidden', choice === 'password');
      open.textContent = t(choice === 'passkey' ? 'browser.unlock_passkey' : 'auth.open_btn');
    }
    const current = store.currentProfile.get();
    const refresh = (): void => {
      if (current) void Api.vaultStatus(current).then(status => {
        showMethod(status?.pin_available ? 'pin' : status?.passkey_available ? 'passkey' : 'password');
        if (usesBrowserCore()) provider.classList.toggle('hidden', !status?.passkey_available || method === 'passkey');
      }).catch(() => {});
    };
    refresh();
    const form = h('form', { class: 'auth-card', onSubmit: (event: SubmitEvent) => {
      event.preventDefault();
      if (method === 'passkey') void verify(profile => Api.verifyScreenPasskey(profile), true);
      else if (pass.value) {
        const pin = method === 'pin';
        void verify(profile => Api.verifyScreenPassword(profile, pass.value, pin)).then(() => { if (pin && error.textContent) refresh(); });
      }
    } }, authHeader(), h('h1', { class: 'auth-title' }, t('auth.screen_locked')),
      h('p', { class: 'auth-sub' }, t('auth.screen_unlock_hint')),
      field, error, open, provider, fallback,
      h('button', { type: 'button', class: 'btn btn-ghost', onClick: () => {
        void store.lockAndClose().catch(cause => { error.textContent = errorText(cause); });
      } }, t('auth.lock_and_close')));
    if (usesBrowserCore()) {
      provider.onclick = () => { void verify(profile => Api.verifyScreenPasskey(profile), true); };
    } else if (isTauri) {
      void Api.deviceScreenAuthAvailable().then(available => provider.classList.toggle('hidden', !available)).catch(() => {});
      provider.onclick = () => { void verify(profile => Api.verifyDeviceScreenAuth(profile, t('auth.screen_locked')), true); };
    }
    this.el = h('div', { class: 'auth login-cyber' }, form);
  }
}
