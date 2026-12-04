import { save } from '@tauri-apps/plugin-dialog';
import { Api, invoke, isTauri } from '../../app/api';
import type { App } from '../../app/app';
import { errorText } from '../../app/error-text';
import { sameTarget, type ChatTarget, type Store } from '../../app/state';
import { h, humanSize } from '../../app/view';
import { getLocale, t } from '../localization/i18n';
import { previewText } from './rich-message';

export type Section = 'notebook' | 'scheduled' | 'reminder';
interface Entry {
  id: number; kind: string; body: string; createdAt: number; dueAt?: number;
  messageId?: number; contactId?: number; groupId?: string; fileName?: string; size: number;
}
const titles = { notebook: 'organizer.notebook', scheduled: 'organizer.scheduled', reminder: 'organizer.reminders' } as const;
const active = (store: Store, profile: string | null) => !!profile && store.currentProfile.get() === profile && !store.screenLocked.get() && store.view.get() === 'main';
const changed = (store: Store) => store.organizerChanged.set(store.organizerChanged.get() + 1);
const list = (profile: string | null, section: Section) => invoke<Entry[]>('list_personal_items', { profile, section });
const when = (ms: number) => new Date(ms).toLocaleString(getLocale(), {dateStyle:'short',timeStyle:'short'});

function panel(title: string, close: () => void, ...children: HTMLElement[]): HTMLElement {
  return h('div', {class:'modal'}, h('div', {class:'modal-header'}, h('div', {class:'modal-title'}, title),
    h('button', {class:'icon-btn',title:t('common.close'),onClick:close}, '×')), h('div', {class:'modal-body stack'}, ...children));
}

async function openReference(store: Store, profile: string | null, section: Section, id: number): Promise<boolean> {
  const entry = (await list(profile, section)).find(p => p.id === id);
  if (!entry?.messageId || !active(store,profile)) return false;
  const target: ChatTarget | null = entry.groupId ? {kind:'group',id:entry.groupId} : entry.contactId ? {kind:'contact',id:entry.contactId} : null;
  if (!target) return false;
  if (!sameTarget(store.selectedChat.get(),target)) await store.selectChat(target);
  if (!active(store,profile) || !sameTarget(store.selectedChat.get(),target)) return false;
  if (section === 'reminder') await invoke('remove_personal_item',{profile,id});
  if (!active(store,profile)) return false;
  store.requestScrollTo(target,entry.messageId);
  changed(store);
  return true;
}

async function exportFile(entry: Entry, profile: string | null, live: () => boolean): Promise<void> {
  const name = (entry.fileName || 'file').split(/[\\/]/).pop() || 'file';
  if (isTauri) {
    const destPath = await save({defaultPath:name});
    if (destPath && live()) await invoke('export_personal_file',{profile,id:entry.id,destPath});
    return;
  }
  const data = await invoke<string>('read_personal_file',{profile,id:entry.id});
  if (!live()) return;
  const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes],{type:'application/octet-stream'})); bytes.fill(0);
  const link = h('a',{href:url,download:name}); document.body.append(link); link.click(); link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url),1000);
}

export function organizerPanel(store: Store, section: Section, close: () => void): HTMLElement {
  const profile = store.currentProfile.get();
  let closed = false, revision = 0;
  const live = () => !closed && active(store,profile);
  const rows = h('div',{class:'stack'}), status = h('div',{role:'status',class:'hint'});
  const failure = (e: unknown) => { if (live()) status.textContent = errorText(e); };
  async function refresh(): Promise<void> {
    const seq = ++revision;
    try {
      const entries = await list(profile,section);
      if (!live() || seq !== revision) return;
      rows.replaceChildren(...entries.map(entry => {
        const destination = entry.groupId ? store.groups.get().find(g => g.id === entry.groupId)?.name : store.contacts.get().find(c => c.id === entry.contactId)?.name;
        return h('div',{class:'organizer-entry'}, h('small',{class:'hint'}, [when(entry.dueAt ?? entry.createdAt),destination].filter(Boolean).join(' · ')),
          h('div',{class:'organizer-body'}, (entry.messageId || section === 'scheduled') ? previewText(entry.body) || t('chat.attachment') : entry.body),
          h('div',{class:'row'}, entry.messageId && h('button',{class:'btn btn-ghost btn-sm',onClick:() => { void openReference(store,profile,section,entry.id).then(opened => { if (opened) close(); else void refresh(); }).catch(failure); }},t('organizer.open')),
            entry.fileName && h('button',{class:'btn btn-ghost btn-sm',onClick:() => void exportFile(entry,profile,live).catch(failure)}, entry.fileName+' · '+humanSize(entry.size)),
            h('button',{class:'btn btn-ghost btn-sm',onClick:async () => {
              try { await invoke('remove_personal_item',{profile,id:entry.id}); if (live()) changed(store); } catch (e) { failure(e); }
            }},t('common.delete'))));
      }));
      if (!entries.length) rows.append(h('div',{class:'hint'},t('organizer.empty')));
    } catch (e) { failure(e); }
  }
  const controls: HTMLElement[] = [];
  if (section === 'notebook') {
    const body = h('textarea',{class:'input',placeholder:t('chat.message'),rows:3});
    const file = h('input',{type:'file','aria-label':t('organizer.file_limit')});
    const submit = h('button',{class:'btn',onClick:async () => {
      if (submit.disabled || !live()) return;
      const selected = file.files?.[0];
      if (!body.value.trim() && !selected) return;
      if (selected && selected.size > 32*1024*1024) { status.textContent=t('organizer.file_limit'); return; }
      submit.disabled=true; body.disabled=true; file.disabled=true;
      try {
        let data: string | undefined;
        if (selected) {
          const bytes = new Uint8Array(await selected.arrayBuffer()); let binary = '';
          for (let i=0;i<bytes.length;i+=8192) binary += String.fromCharCode(...bytes.subarray(i,i+8192));
          data=btoa(binary); bytes.fill(0);
        }
        if (!live()) return;
        await invoke('save_personal_note',{profile,body:body.value,fileName:selected?.name,data});
        if (live()) { body.value=''; file.value=''; status.textContent=''; changed(store); }
      } catch (e) { failure(e); } finally { submit.disabled=false; body.disabled=false; file.disabled=false; }
    }}, t('common.save'));
    controls.push(body,h('label',{class:'stack'},t('organizer.file_limit'),file),submit);
  }
  const el = panel(t(titles[section]),close,...controls,status,rows);
  const unsub = store.organizerChanged.subscribe(() => void refresh());
  const timer = window.setInterval(() => void refresh(),10000);
  el.addEventListener('gipny-modal-close',() => {closed=true;unsub();clearInterval(timer);},{once:true});
  return el;
}

export function scheduleDialog(app: App, store: Store, title: string, saveAt: (profile: string, time: number) => Promise<void>): void {
  const profile = store.currentProfile.get();
  if (!profile || !active(store,profile)) return;
  app.openModal(close => {
    const input = h('input',{class:'input',type:'datetime-local',required:true,'aria-label':t('organizer.future')});
    const date = new Date(Date.now()+3600000); date.setMinutes(date.getMinutes()-date.getTimezoneOffset()); input.value=date.toISOString().slice(0,16);
    const status = h('div',{role:'status',class:'hint'});
    const button = h('button',{class:'btn',onClick:async () => {
      const due = new Date(input.value).getTime();
      if (button.disabled || !active(store,profile)) return;
      if (!(due > Date.now())) {status.textContent=t('organizer.future');return;}
      button.disabled=true;
      try { await saveAt(profile,due); if (active(store,profile)) {changed(store);close();} }
      catch(e) {status.textContent=errorText(e);} finally {button.disabled=false;}
    }},t('common.save'));
    return panel(title,close,input,status,button);
  });
}

export function referenceActions(app: App, store: Store, messageId: number) {
  const profile = store.currentProfile.get();
  return [
    {label:t('organizer.bookmark'),onClick:async () => {
      try { await invoke('save_message_reference',{profile,messageId}); if (active(store,profile)) {changed(store);store.showToast(t('contact.saved'));} }
      catch(e) { if (active(store,profile)) store.showToast(errorText(e),true); }
    }},
    {label:t('organizer.remind'),onClick:() => scheduleDialog(app,store,t('organizer.remind'),(p,dueAt) =>
      invoke('save_message_reference',{profile:p,messageId,dueAt}))},
  ];
}

export function reminderBanner(store: Store): { el: HTMLElement; dispose: () => void } {
  const el = h('div',{class:'organizer-reminders',role:'status'});
  const announced = new Map<number, Notification | null>();
  let revision = 0;
  function clear(): void { revision++; el.replaceChildren(); for (const n of announced.values()) n?.close(); announced.clear(); }
  async function refresh() {
    const profile = store.currentProfile.get(), seq=++revision;
    if (!active(store,profile)) {clear();return;}
    try {
      const entries = (await list(profile,'reminder')).filter(p => p.dueAt! <= Date.now());
      if (seq !== revision || !active(store,profile)) return;
      for (const [id,n] of announced) if (!entries.some(p => p.id === id)) { n?.close(); announced.delete(id); }
      el.replaceChildren(...entries.map(p => {
        const open = () => void openReference(store,profile,'reminder',p.id).catch(e => {if (active(store,profile)) store.showToast(errorText(e),true);});
        if (!announced.has(p.id)) {
          announced.set(p.id,null);
          if (document.hidden) {
            if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
              try { const n = new Notification('Gipny',{body:t('organizer.reminder')}); n.onclick=() => {window.focus();open();}; announced.set(p.id,n); } catch {}
            }
            if (isTauri && !announced.get(p.id)) void Api.notifyOs('Gipny',t('organizer.reminder')).catch(() => {});
          }
        }
        return h('button',{class:'sidebar-link',onClick:open},t('organizer.reminder')+' · '+(previewText(p.body).slice(0,90)||t('chat.attachment')));
      }));
    } catch { /* Retry after the current vault operation. */ }
  }
  const subs = [store.screenLocked,store.currentProfile,store.view].map(signal => signal.subscribe(() => {clear();void refresh();},false));
  subs.push(store.organizerChanged.subscribe(() => void refresh(),false));
  const timer = window.setInterval(() => void refresh(),5000); void refresh();
  return {el,dispose:() => { clearInterval(timer); subs.forEach(f=>f()); clear(); }};
}
