import { rtcSettings, type RtcSettings } from './rtc-transport';
import { optionalCache, whileActive } from './config-cache';

const CACHE = 'gipny-public-network-v1';
const LIMIT = 65536;
type WebRtcPeer = { ntcp2_address: string; signaling_url: string };
export type RouterConfig = {
  snapshot_url: string;
  snapshot_sha256: string;
  transport: 'wss' | 'raw' | 'webrtc' | 'webrtc-direct';
  forwarder_url?: string;
  capability?: string;
  webrtc_peers?: WebRtcPeer[];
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

/** This cache holds the public deployment configuration, never profile data. */
export function validateNetworkConfiguration(value: unknown): NetworkConfiguration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid browser configuration');
  const raw = value as Record<string, unknown>;
  const direct = raw.transport === 'webrtc-direct' || (raw.transport === 'webrtc' && raw.webrtc_peers !== undefined);
  const transport = direct ? 'webrtc-direct' : raw.transport ?? 'wss';
  if (transport !== 'wss' && transport !== 'webrtc' && transport !== 'raw' && transport !== 'webrtc-direct') throw new Error('Invalid browser transport');
  if (typeof raw.snapshot_url !== 'string' || raw.snapshot_url.length > 4096 || typeof raw.snapshot_sha256 !== 'string') throw new Error('Invalid browser network configuration');
  const config: RouterConfig = { transport, snapshot_url: raw.snapshot_url, snapshot_sha256: raw.snapshot_sha256 };
  const snapshot = new URL(config.snapshot_url);
  if ((snapshot.protocol !== 'https:' && !(snapshot.protocol === 'http:' && loopback(snapshot))) || snapshot.username || snapshot.password || snapshot.hash) throw new Error('Invalid snapshot URL');
  if (!/^[0-9a-f]{64}$/i.test(config.snapshot_sha256)) throw new Error('Invalid network configuration digest');

  if (!direct && raw.webrtc_peers !== undefined) throw new Error('WebRTC peers require WebRTC transport');
  if (direct) {
    if (raw.forwarder_url !== undefined || raw.capability !== undefined) throw new Error('Direct WebRTC peers cannot be combined with a forwarder or capability');
    config.webrtc_peers = directPeers(raw.webrtc_peers);
  } else if (transport === 'raw') {
    // Direct Sockets: the browser opens TCP itself, so a forwarder or
    // capability would be silently ignored. Reject them explicitly.
    if (raw.forwarder_url !== undefined || raw.capability !== undefined) throw new Error('raw transport must not configure a forwarder or capability');
  } else {
    if (typeof raw.forwarder_url !== 'string' || (raw.forwarder_url as string).length > 4096
      || typeof raw.capability !== 'string' || (raw.capability as string).length > 4096) throw new Error('Invalid browser network configuration');
    config.forwarder_url = raw.forwarder_url as string;
    config.capability = raw.capability as string;
    const forwarder = new URL(config.forwarder_url!);
    if ((forwarder.protocol !== 'wss:' && !(forwarder.protocol === 'ws:' && loopback(forwarder))) || forwarder.username || forwarder.password || forwarder.hash || forwarder.search) throw new Error('Invalid forwarder URL');
    if (!/^[A-Za-z0-9_-]{43}$/.test(config.capability!)) throw new Error('Invalid network configuration capability token');
  }
  const rtc = transport === 'webrtc' || direct ? rtcSettings(raw, direct ? 'all' : 'relay') : null;
  const publicValue: Record<string, unknown> = { ...config };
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
