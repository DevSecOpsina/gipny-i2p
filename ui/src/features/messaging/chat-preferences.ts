import { Api } from '../../app/api';
import { DEFAULT_TTL_SECS, MAX_TTL_SECS } from '../../app/message-lifetime';
import { h } from '../../app/view';
import { getLang, t as tr } from '../localization/i18n';

const ttlUnits = [[60, 'chat.ttl_unit_minutes'], [3600, 'chat.ttl_unit_hours'], [86_400, 'chat.ttl_unit_days']] as const;

function lifetimeScale(secs: number): number {
  return secs > 0 && secs % 86_400 === 0 ? 86_400 : secs > 0 && secs % 3600 === 0 ? 3600 : 60;
}

export function lifetimeLabel(secs: number): string {
  if (secs === 0) return tr('chat.history_no_expiry');
  const scale = secs % 60 === 0 ? lifetimeScale(secs) : 1;
  const unit = scale === 86_400 ? 'day' : scale === 3600 ? 'hour' : scale === 60 ? 'minute' : 'second';
  const duration = getLang() === 'ru' && unit === 'day' ? `${secs / scale} ${tr('chat.ttl_unit_days')}`
    : new Intl.NumberFormat(getLang(), { style: 'unit', unit, unitDisplay: 'short' }).format(secs / scale);
  return tr('chat.history_kept_for', { duration });
}

export function lifetimeControls(secs: number, choose: (secs: number) => void): [HTMLInputElement, HTMLSelectElement] {
  const scale = lifetimeScale(secs);
  const duration = h('input', { type: 'number', class: 'ttl-duration', min: 0, max: MAX_TTL_SECS / scale,
    step: 1, required: true, inputmode: 'numeric', value: secs / scale, 'aria-label': tr('chat.ttl_label') });
  const units = h('select', { class: 'ttl-units', 'aria-label': tr('chat.ttl_units') },
    ...ttlUnits.map(([value, key]) => h('option', { value }, tr(key))));
  units.value = String(scale);
  const change = (): void => {
    const factor = Number(units.value);
    duration.max = String(MAX_TTL_SECS / factor);
    if (!duration.reportValidity()) return;
    choose(duration.valueAsNumber * factor);
  };
  duration.addEventListener('change', change);
  units.addEventListener('change', change);
  return [duration, units];
}

export function chatPreferences(key: string, failed: () => void): HTMLElement {
  const lifetime = h('div', { class: 'ttl-picker' });
  const save = h('input', { type: 'checkbox', disabled: true });
  const lifetimeRow = h('label', { class: 'hidden' }, tr('chat.ttl_label'), lifetime);
  const section = h('div', { class: 'stack chat-preferences' },
    lifetimeRow,
    h('label', {}, save, ' ', tr('chat.history_save')));
  const load = async (): Promise<void> => {
    const prefs = await Api.getChatPrefs();
    save.checked = prefs.saveHistory?.[key] ?? !prefs.clearOnLock;
    save.disabled = false;
    lifetimeRow.classList.toggle('hidden', !save.checked);
    lifetime.replaceChildren(...lifetimeControls(prefs.chatTtlSecs?.[key] ?? prefs.ttlSecs ?? DEFAULT_TTL_SECS,
      secs => void Api.updateChatPrefs({ chatTtlSecs: { [key]: secs } }).catch(() => { failed(); void load(); })));
  };
  save.addEventListener('change', () => {
    lifetimeRow.classList.toggle('hidden', !save.checked);
    void Api.updateChatPrefs({ saveHistory: { [key]: save.checked } }).catch(() => { failed(); void load(); });
  });
  void load().catch(failed);
  return section;
}
