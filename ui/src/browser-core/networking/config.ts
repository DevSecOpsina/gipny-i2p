import { rtcSettings, type RtcSettings } from './rtc-transport';
import { optionalCache, whileActive } from './config-cache';

const CACHE = 'gipny-public-network-v1';
const LIMIT = 65536;
type WebRtcPeer = { ntcp2_address: string; signaling_url: string };
export type Carrier = 'wss' | 'raw' | 'tor' | 'webrtc' | 'webrtc-direct';
export type CarrierConfig = {
  snapshot_url: string;
  snapshot_sha256: string;
  transport: Carrier;
  forwarder_url?: string;
  capability?: string;
  webrtc_peers?: WebRtcPeer[];
};
export type RouterConfig = Omit<CarrierConfig, 'transport'> & {
  transport?: Carrier;
  transports?: Carrier[];
  webrtc_url?: string;
};
export type NetworkConfiguration = { config: RouterConfig; rtc: RtcSettings | null; publicValue: Record<string, unknown> };

const loopback = (url: URL): boolean => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

function directPeers(value: unknown): WebRtcPeer[] {
  if (!Array.isArray(value) || !value.length || value.length > 64) throw new Error('Expected 1 to 64 WebRTC peers');
  const seen = new Set<string>();
  return value.map(peer => {
    if (!peer || typeof peer.ntcp2_address !== 'string' || typeof peer.signaling_url !== 'string' || peer.signaling_url.length > 4096) throw new Error('Invalid WebRTC peer');
    const address = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}):(\d{1,5})$/.exec(peer.ntcp2_address);
    if (!address || address[1]!.split('.').some(n => Number(n) > 255 || String(Number(n)) !== n)
      || Number(address[2]) < 1024 || Number(address[2]) > 65535 || String(Number(address[2])) !== address[2]
      || seen.has(peer.ntcp2_address)) throw new Error('Invalid or duplicate WebRTC peer NTCP2 address');
    seen.add(peer.ntcp2_address);
    const url = new URL(peer.signaling_url);
    if ((url.protocol !== 'wss:' && !(url.protocol === 'ws:' && loopback(url))) || url.username || url.password || /[?#]/.test(url.href)) throw new Error('Invalid WebRTC signaling URL');
    return { ntcp2_address: peer.ntcp2_address, signaling_url: url.href };
  });
}

function isCarrier(value: unknown): value is Carrier {
  return value === 'wss' || value === 'webrtc' || value === 'raw' || value === 'tor' || value === 'webrtc-direct';
}

function carrierOrder(raw: Record<string, unknown>): Carrier[] {
  const list = raw.transports === undefined ? [raw.transport ?? 'wss'] : raw.transports;
  if ((raw.transports !== undefined && raw.transport !== undefined) || !Array.isArray(list) || !list.length
    || !list.every(isCarrier) || new Set(list).size !== list.length) throw new Error('Invalid browser transports');
  if (raw.webrtc_peers !== undefined && !list.includes('webrtc-direct')) {
    return list.map(name => name === 'webrtc' ? 'webrtc-direct' : name);
  }
  return [...list];
}

function forwarderUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 4096) throw new Error('Invalid forwarder URL');
  const url = new URL(value);
  if ((url.protocol !== 'wss:' && !(url.protocol === 'ws:' && loopback(url))) || url.username || url.password || url.hash || url.search) throw new Error('Invalid forwarder URL');
  return value;
}

/** Only the selected route and its own authentication fields cross into WASM. */
export function configuredCarriers(config: RouterConfig): CarrierConfig[] {
  const order = config.transports ?? [config.transport ?? 'wss'];
  const snapshot = { snapshot_url: config.snapshot_url, snapshot_sha256: config.snapshot_sha256 };
  const carriers: CarrierConfig[] = [];
  for (const transport of order) {
    if (transport === 'raw' || transport === 'tor') carriers.push({ ...snapshot, transport });
    else if (transport === 'webrtc-direct') {
      if (config.webrtc_peers) carriers.push({ ...snapshot, transport, webrtc_peers: config.webrtc_peers });
    } else if (transport === 'webrtc' || transport === 'wss') {
      const url = transport === 'wss' ? config.forwarder_url
        : config.webrtc_url ?? (order.includes('wss') ? undefined : config.forwarder_url);
      if (url) carriers.push({ ...snapshot, transport, forwarder_url: url, capability: config.capability });
    }
  }
  return carriers;
}

/** This cache holds the public deployment configuration, never profile data. */
export function validateNetworkConfiguration(value: unknown): NetworkConfiguration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid browser configuration');
  const raw = value as Record<string, unknown>;
  const order = carrierOrder(raw);
  const ordered = raw.transports !== undefined;
  if (typeof raw.snapshot_url !== 'string' || raw.snapshot_url.length > 4096
    || !/^https?:\/\/[^/@?#]+(?:[/?#]|$)/i.test(raw.snapshot_url) || /[\\\s?#]/.test(raw.snapshot_url)) throw new Error('Invalid snapshot URL');
  const snapshot = new URL(raw.snapshot_url);
  const signed = snapshot.pathname.endsWith('/latest.json');
  if (snapshot.protocol !== 'https:' && !(snapshot.protocol === 'http:' && !signed && loopback(snapshot))) throw new Error('Invalid snapshot URL');
  const digest = raw.snapshot_sha256 ?? '';
  if (typeof digest !== 'string' || (signed ? 'snapshot_sha256' in raw : !/^[0-9a-f]{64}$/i.test(digest))) throw new Error('Invalid network configuration digest');
  // The existing WASM prewarm ABI takes two strings. An empty internal digest
  // selects the signed manifest and is omitted from the public config cache.
  const config: RouterConfig = { snapshot_url: raw.snapshot_url, snapshot_sha256: digest,
    ...(ordered ? { transports: order } : { transport: order[0]! }) };

  if (raw.webrtc_peers !== undefined || (!ordered && order.includes('webrtc-direct'))) {
    if (!order.includes('webrtc-direct')) throw new Error('WebRTC peers require direct WebRTC transport');
    config.webrtc_peers = directPeers(raw.webrtc_peers);
  }
  const forwarded = order.includes('wss') || order.includes('webrtc');
  if (raw.webrtc_url !== undefined) {
    if (!ordered || !order.includes('webrtc') || (!order.includes('wss') && raw.forwarder_url !== undefined)) throw new Error('Unexpected WebRTC forwarder URL');
    config.webrtc_url = forwarderUrl(raw.webrtc_url);
  }
  if (raw.forwarder_url !== undefined || (!ordered && forwarded)) {
    if (!forwarded) throw new Error('Unexpected forwarder URL');
    config.forwarder_url = forwarderUrl(raw.forwarder_url);
  }
  if (config.forwarder_url || config.webrtc_url || raw.capability !== undefined) {
    if (!forwarded || typeof raw.capability !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(raw.capability)) throw new Error('Invalid network configuration capability token');
    config.capability = raw.capability;
  }
  const forwardedRtc = configuredCarriers(config).some(carrier => carrier.transport === 'webrtc');
  const rtc = forwardedRtc || config.webrtc_peers ? rtcSettings(raw, forwardedRtc ? 'relay' : 'all') : null;
  const publicValue: Record<string, unknown> = { ...config };
  if (signed) delete publicValue.snapshot_sha256;
  if (rtc) {
    publicValue.rtc_ice_policy = rtc.iceTransportPolicy;
    publicValue.rtc_ice_servers = rtc.iceServers;
    if (rtc.fixturePrivate) publicValue.rtc_fixture_private = true;
  }
  return { config, rtc, publicValue };
}

async function readConfiguration(response: Response): Promise<NetworkConfiguration> {
  if (response.status !== 200 || response.redirected || !response.body) throw new Error('Missing browser configuration');
  const reader = response.body.getReader();
  const bytes = new Uint8Array(LIMIT);
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (length + chunk.value.byteLength > LIMIT) throw new Error('Oversize browser configuration');
      bytes.set(chunk.value, length); length += chunk.value.byteLength;
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return validateNetworkConfiguration(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))));
}

export function loadNetworkConfiguration(source: URL, fetcher: typeof fetch = fetch, storage: CacheStorage | undefined = globalThis.caches, signal?: AbortSignal): Promise<NetworkConfiguration | null> {
  return whileActive(() => loadConfiguration(source, fetcher, storage, signal), signal);
}

async function loadConfiguration(source: URL, fetcher: typeof fetch, storage: CacheStorage | undefined, signal?: AbortSignal): Promise<NetworkConfiguration | null> {
  const active = (): void => { if (signal?.aborted) throw new Error('Browser startup cancelled'); };
  active();
  const cache = await optionalCache(async () => storage?.open(CACHE));
  const drop = async (): Promise<void> => { await optionalCache(async () => cache?.delete(source.href)); };
  const fallback = async (): Promise<NetworkConfiguration | null> => {
    try {
      const saved = await optionalCache(async () => cache?.match(source.href));
      if (saved) {
        const value = await optionalCache(() => readConfiguration(saved));
        if (value) return value;
        await drop();
      }
    } catch { await drop(); }
    return null;
  };
  const abort = new AbortController();
  const cancel = (): void => abort.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  // CacheStorage awaits above can cross a profile lock.
  if (signal?.aborted) cancel();
  const deadline = setTimeout(() => abort.abort(), 2500);
  try {
    active();
    let current: NetworkConfiguration;
    try {
      const response = await fetcher(source, { cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: abort.signal });
      current = await readConfiguration(response);
    } catch {
      active();
      const saved = await fallback();
      active();
      return saved;
    }
    // Losing the code host (including a removed repository, denial or rate
    // limit) must not revoke an installed client's public network settings.
    // A valid new configuration replaces them; an invalid cached copy is
    // discarded by fallback. Bridge authorization and RI freshness are still
    // checked independently and never bypassed by this cache.
    active();
    try {
      await optionalCache(async () => cache?.put(source.href, new Response(JSON.stringify(current.publicValue), { headers: { 'Content-Type': 'application/json' } })));
    } catch { /* Quota/persistence is best effort; in-memory configuration remains valid. */ }
    active();
    return current;
  } finally { clearTimeout(deadline); signal?.removeEventListener('abort', cancel); }
}
