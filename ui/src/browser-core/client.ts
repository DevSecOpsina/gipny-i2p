import type { BootStatus, BrowserBackend, RelayInfo, UnlistenFn } from '../app/api';
import { saveBrowserAttachment } from '../features/files/browser-download';
import { forgetBrowserFiles, registerBrowserFile, selectedBrowserFile } from '../features/files/browser-files';
import { enrollBrowserPasskey, unlockBrowserPasskey } from './authorization/passkeys';
import { RtcBridge, type RtcSettings } from './networking/rtc-transport';
import { configuredCarriers, loadNetworkConfiguration, type Carrier, type RouterConfig } from './networking/config';
import { StartupTimings, type CarrierBootStatus } from './networking/startup';
import { scriptURL } from './script-url';
import routerWorkerURL from './worker.ts?worker&url';

type QuickTickets = { pin: number[] | null; passkeys: [number[], number[]][] };
type Pending = { resolve(value: unknown): void; reject(error: Error): void; command: string };
export class BrowserCoreClient implements BrowserBackend {
  private worker: Worker | null = null;
  private init: Promise<unknown> | null = null;
  private sequence = 0;
  private pending = new Map<number, Pending>();
  private listeners = new Map<string, Set<(payload: unknown) => void>>();
  private config: RouterConfig | null = null;
  private unlocked = false;
  private currentProfile: string | null = null;
  private tickets = new Map<string, QuickTickets & { tries: number }>();

  private forgetTickets(profile: string): void {
    const tickets = this.tickets.get(profile);
    tickets?.pin?.fill(0);
    tickets?.passkeys.forEach(([, ticket]) => ticket.fill(0));
    this.tickets.delete(profile);
  }
  private reconnectAfterOpen = false;
  private rtc: RtcBridge | null = null;
  private activeCarrier: Carrier | null = null;
  private rtcConfig: RtcSettings | null = null;
  private generation = 0;
  private locking = false;
  private disposed = false;
  private profileOperation: symbol | null = null;
  private configured: Promise<void> | null = null;
  private configAbort: AbortController | null = null;
  private timings = new StartupTimings();

  /** Public assets/configuration load beside the UI. No profile is opened. */
  async prepare(): Promise<void> {
    const generation = this.generation;
    await this.configure();
    this.active(generation);
    await this.send('prewarm_network');
  }
  private active(generation: number): void {
    if (generation !== this.generation || this.locking) throw new Error('Browser startup cancelled');
  }
  configure(): Promise<void> {
    if (this.configured) return this.configured;
    const generation = this.generation;
    const workerReady = this.ensureWorker();
    const abort = new AbortController(); this.configAbort = abort;
    const loading = loadNetworkConfiguration(new URL('browser-config.json', document.baseURI), fetch, globalThis.caches, abort.signal)
      .then(loaded => { this.active(generation); this.timings.mark('config_loaded'); return loaded; });
    const configured = Promise.all([workerReady, loading]).then(async ([, loaded]) => {
      this.active(generation);
      const config = loaded?.config ?? null;
      if (JSON.stringify(config) !== JSON.stringify(this.config)) {
        this.activeCarrier = config?.transport ?? null;
        this.rtc?.close();
      }
      this.config = config;
      const rtc = loaded?.rtc ?? null;
      if (JSON.stringify(rtc) !== JSON.stringify(this.rtcConfig)) {
        this.rtc?.close();
        this.rtcConfig = rtc;
        this.rtc = rtc ? new RtcBridge(rtc) : null;
      }
      await this.initWorker();
      this.active(generation); this.timings.mark('configured');
    }).finally(() => { if (this.configAbort === abort) this.configAbort = null; });
    this.configured = configured;
    return configured;
  }
  private initWorker(): Promise<unknown> {
    // RTC signaling and DataChannels live in the Window, raw sockets in the worker.
    return this.send('init', { config: this.config, rtc_available: typeof RTCPeerConnection === 'function' && typeof WebSocket === 'function' });
  }
  private ensureWorker(): Promise<unknown> {
    if (this.disposed) throw new Error('Browser page closed');
    if (this.locking) throw new Error('Profile is locking');
    if (this.init) return this.init;
    // The worker checks its own WASM API and initialization result. Window's
    // WebAssembly availability is not a capability check for another realm.
    const worker = new Worker(scriptURL(new URL(routerWorkerURL, document.baseURI)), { type: 'module', name: 'gipny-core' });
    this.worker = worker;
    this.rtc = this.rtcConfig ? new RtcBridge(this.rtcConfig) : null;
    worker.onmessage = (event: MessageEvent): void => {
      if (this.worker !== worker) return;
      if (event.data?.event === 'rtc_connect') {
        const port = event.ports[0];
        const endpoint = event.data.endpoint;
        const protocol = event.data.protocol;
        try {
          if (!port || !this.rtc || typeof endpoint !== 'string' || endpoint.length > 8192) throw new Error('Invalid RTC request');
          const route = this.config && configuredCarriers(this.config).find(carrier => carrier.transport === this.activeCarrier);
          if (route?.transport === 'webrtc-direct') {
            if (protocol !== '' || !route.webrtc_peers?.some(peer => peer.signaling_url === endpoint)) throw new Error('Unexpected WebRTC peer');
          } else {
            if (route?.transport !== 'webrtc' || protocol !== `gipny.ntcp2.v1.${route.capability}`) throw new Error('Invalid forwarder protocol');
            const url = new URL(endpoint), configured = new URL(route.forwarder_url!);
            url.searchParams.delete('target'); configured.searchParams.delete('target');
            if (url.href !== configured.href) throw new Error('Unexpected RTC endpoint');
          }
          this.rtc.connect(endpoint, protocol, port);
        } catch { port?.postMessage({ kind: 'error' }); port?.close(); }
        return;
      }
      const response = event.data as { id?: number; result?: unknown; error?: string; event?: string; payload?: unknown };
      if (response.event) {
        if (response.event === 'boot_status') {
          const status = response.payload as BootStatus | CarrierBootStatus;
          if (status.stage === 'carrier' && status.state !== 'up') {
            this.rtc?.close();
            this.activeCarrier = status.state === 'trying' ? status.detail : null;
          }
        }
        if (response.event === 'browser_fault') {
          this.terminate(String(response.payload));
          window.dispatchEvent(new CustomEvent('gipny-browser-locked', { detail: response.payload }));
          return;
        }
        for (const listener of this.listeners.get(response.event) || []) listener(response.payload);
        return;
      }
      if (typeof response.id !== 'number') return;
      const pending = this.pending.get(response.id);
      if (!pending) return;
      this.pending.delete(response.id);
      if (response.error) pending.reject(new Error(response.error));
      else pending.resolve(response.result);
    };
    worker.onerror = (): void => {
      if (this.worker !== worker) return;
      const wasUnlocked = this.unlocked;
      this.terminate('The browser core stopped; unlock the profile to recover');
      if (wasUnlocked) window.dispatchEvent(new Event('gipny-browser-locked'));
    };
    this.init = this.initWorker().then(value => {
      if (this.worker === worker) this.timings.mark('worker_wasm_ready');
      return value;
    }).catch(error => {
      if (this.worker === worker) this.terminate('Browser core initialization failed');
      throw error;
    });
    return this.init;
  }
  private send(command: string, args?: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.worker) { reject(new Error('Browser core is stopped')); return; }
      const id = ++this.sequence;
      this.pending.set(id, { resolve, reject, command });
      try { this.worker.postMessage({ id, command, args }); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
  }
  async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    if (command === 'save_attachment') {
      await saveBrowserAttachment(args?.attachmentId as number);
      return null as T;
    }
    if (command === 'save_paste_temp') {
      if (typeof args?.name !== 'string' || !Array.isArray(args.data) || !args.data.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)) throw new Error('Invalid pasted attachment');
      return registerBrowserFile(new File([Uint8Array.from(args.data)], args.name)) as T;
    }
    if (command === 'paste_clipboard_image') {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find(type => type.startsWith('image/'));
        if (type) return registerBrowserFile(new File([await item.getType(type)], `paste.${type.slice(6)}`, { type })) as T;
      }
      return null as T;
    }
    if (command === 'vault_lock') {
      const worker = this.worker;
      this.generation++; this.locking = true;
      this.configAbort?.abort(); this.configAbort = null; this.configured = null;
      if (!worker) { this.terminate(); return null as T; }
      const emergency = setTimeout(() => { if (this.worker === worker) this.terminate('Profile locked'); }, 2000);
      try { await this.send(command); }
      finally { clearTimeout(emergency); if (this.worker === worker) this.terminate('Profile locked'); }
      return null as T;
    }
    const generation = this.generation;
    const opening = command === 'vault_create' || command === 'vault_unlock' || command === 'vault_unlock_passkey';
    const importing = command === 'import_identity_to_profile';
    const operation = opening || importing ? Symbol() : null;
    if (operation) {
      if (this.profileOperation) throw new Error('Another profile operation is in progress');
      if (this.unlocked) throw new Error('Lock the current profile first');
      this.profileOperation = operation;
    }
    try {
      // Profile listing and UI rendering do not wait for a remote code host.
      // Any operation that can start networking must see the config barrier.
      if (opening || command === 'prewarm_network' || command === 'retry_network') await this.configure();
      else await this.ensureWorker();
      this.active(generation);
      const backupPath = importing && typeof args?.backupPath === 'string' && args.backupFile == null ? args.backupPath : null;
      let request = backupPath !== null ? { ...args, backupFile: selectedBrowserFile(backupPath) } : args;
      const profile = typeof args?.profile === 'string' ? args.profile : this.currentProfile ?? '';
      const tickets = this.tickets.get(profile);
      const usingPin = args?.quickPin === true && (command === 'vault_unlock' || command === 'verify_screen_password');
      if (usingPin) {
        if (!tickets?.pin || tickets.tries < 1) throw new Error('Primary password required');
        tickets.tries--;
        request = { ...request, ticket: tickets.pin };
      }
      if (command === 'vault_unlock_passkey') {
        const id = args?.credentialId;
        const ticket = Array.isArray(id) && tickets?.passkeys.find(([key]) => key.length === id.length && key.every((b, i) => b === id[i]))?.[1];
        if (!ticket) throw new Error('Primary password required');
        request = { ...request, ticket };
      }
      const result = await this.send(command, request) as T;
      this.active(generation);
      if (usingPin && tickets) tickets.tries = 5;
      if (command === 'vault_status') return { ...result, pin_available: !!tickets?.pin && tickets.tries > 0,
        passkey_available: !!tickets?.passkeys.length } as T;
      if (command === 'delete_profile' || importing) this.forgetTickets(profile);
      if (backupPath !== null) forgetBrowserFiles([backupPath]);
      if (command === 'export_identity' && typeof args?.destPath === 'string') {
        const url = URL.createObjectURL(result as Blob);
        try {
          const link = document.createElement('a');
          link.href = url;
          link.download = args.destPath.split(/[\\/]/).pop() || 'gipny-browser-backup.bin';
          document.body.append(link);
          try { link.click(); } finally { link.remove(); }
        } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
        return null as T;
      }
      if (opening) {
        this.currentProfile = profile;
        this.unlocked = true;
        if (this.reconnectAfterOpen) {
          this.reconnectAfterOpen = false;
          void this.reconnect().catch(() => {});
        }
      }
      if (command === 'vault_create' || importing) void navigator.storage?.persist?.().catch(() => false);
      const issued = command === 'vault_create' || (command === 'vault_unlock' && !usingPin) || command === 'enroll_passkey' || command === 'change_passphrase';
      if (issued) {
        const next = result as QuickTickets | null;
        this.forgetTickets(profile);
        if (next && Array.isArray(next.passkeys)) this.tickets.set(profile, { ...next, tries: 5 });
        return null as T;
      }
      if (command === 'browser_diagnostics') return { ...result, page_startup_ms: this.timings.snapshot() } as T;
      return result;
    } catch (error) {
      if (opening && generation === this.generation) this.terminate('Profile opening failed');
      throw error;
    } finally {
      if (this.profileOperation === operation) this.profileOperation = null;
    }
  }
  listen<T>(event: string, handler: (event: { payload: T }) => void): Promise<UnlistenFn> {
    const callback = (payload: unknown): void => handler({ payload: payload as T });
    let listeners = this.listeners.get(event);
    if (!listeners) { listeners = new Set(); this.listeners.set(event, listeners); }
    listeners.add(callback);
    return Promise.resolve(() => { listeners!.delete(callback); });
  }
  /** A departing document must never start another worker. A vault lock alone is reversible. */
  dispose(): void {
    this.disposed = true;
    for (const profile of this.tickets.keys()) this.forgetTickets(profile);
    this.terminate('Browser page closed');
  }
  terminate(message = 'Profile locked'): void {
    this.generation++; this.locking = false;
    this.configAbort?.abort(); this.configAbort = null; this.configured = null;
    this.config = null; this.rtcConfig = null; this.activeCarrier = null;
    this.timings.reset();
    this.rtc?.close(); this.rtc = null;
    this.worker?.terminate(); this.worker = null; this.init = null;
    this.unlocked = false; this.currentProfile = null;
    this.profileOperation = null;
    this.reconnectAfterOpen = false;
    for (const pending of this.pending.values()) pending.reject(new Error(message));
    this.pending.clear();
  }
  async enrollPasskey(profile: string): Promise<void> {
    const result = await enrollBrowserPasskey(profile);
    const prf = [...result.prf];
    try {
      await this.invoke('enroll_passkey', { credentialId: [...result.credentialId], rpId: result.rpId, salt: [...result.salt], prf });
    } finally { prf.fill(0); result.prf.fill(0); }
  }
  async reconnect(): Promise<void> {
    if (document.hidden) return;
    if (!this.unlocked) {
      // Config can finish offline while the user is still on the sign-in screen.
      if (this.worker && !this.locking) this.reconnectAfterOpen = true;
      return;
    }
    const generation = this.generation;
    const info = await this.invoke<RelayInfo>('get_relay_info');
    if (document.hidden || !this.unlocked || generation !== this.generation ||
        (info.hosted.state !== 'failed' && info.hosted.state !== 'unconfigured')) return;
    if (!this.configAbort) this.configured = null;
    await this.configure();
    if (document.hidden || !this.unlocked || generation !== this.generation) return;
    await this.invoke('retry_network');
  }
  async unlockPasskey(profile: string, totpCode?: string, screenOnly = false): Promise<void> {
    if (!screenOnly && !this.tickets.get(profile)?.passkeys.length) throw new Error('Primary password required');
    const entries = await this.invoke<{ credentialId: number[]; rpId: string; salt: number[] }[]>('passkey_entries', { profile });
    const result = await unlockBrowserPasskey(entries.map(entry => ({ credentialId: new Uint8Array(entry.credentialId), rpId: entry.rpId, salt: new Uint8Array(entry.salt) })));
    const prf = [...result.prf];
    try { await this.invoke(screenOnly ? 'verify_screen_passkey' : 'vault_unlock_passkey', { profile, credentialId: [...result.credentialId], prf, ...(totpCode ? { totpCode } : {}) }); }
    finally { prf.fill(0); result.prf.fill(0); }
  }
}
