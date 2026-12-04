import { whileActive } from '../config-cache';

export const TOR_STREAM_LIMIT = 64;
const STARTUP_TIMEOUT = 300_000;

export interface TorStream {
  read(): Promise<Uint8Array>;
  write(bytes: Uint8Array): Promise<void>;
  free(): void;
}
interface SnowClient {
  ready(): Promise<void>;
  openPublic(host: string, port: number): Promise<TorStream>;
  close(): void;
}

export function isPublicEndpoint(host: string, port: number): boolean {
  if (typeof host !== 'string' || host.length > 15 || !Number.isInteger(port) || port < 1024 || port > 65535) return false;
  const octets = host.split('.').map(Number);
  if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255) || octets.join('.') !== host) return false;
  const [a = 0, b = 0, c = 0] = octets;
  return a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 168 ||
      (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113);
}

// Only the router worker starts this runtime. Relative-base builds put its
// entry in assets/, one directory below the staged public files.
async function loadSnowClient(signal: AbortSignal): Promise<SnowClient> {
  const base = import.meta.env.BASE_URL;
  const path = (base === './' || base === '' ? '../' : base) + 'tor/snow-client.js';
  const url = new URL(path, self.location.href);
  if (url.origin !== self.location.origin) throw new Error('Invalid Tor asset origin');
  const { startSnowClient } = await import(/* @vite-ignore */ url.href);
  signal.throwIfAborted();
  return startSnowClient({ signal });
}

export function createTorClient(load = loadSnowClient) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let sdk: SnowClient | undefined;
  let slots = 0;
  const close = (): void => { lifetime.abort(); sdk?.close(); sdk = undefined; };
  const timer = setTimeout(close, STARTUP_TIMEOUT);
  const ready = whileActive(async () => {
    const client = await load(signal);
    if (signal.aborted) { client.close(); throw new Error('Tor carrier closed'); }
    sdk = client;
    await client.ready();
  }, signal).catch(() => {
    close();
    throw new Error('Tor carrier unavailable');
  }).finally(() => clearTimeout(timer));

  async function openPublic(host: string, port: number): Promise<TorStream> {
    if (!isPublicEndpoint(host, port)) throw new Error('Invalid public NTCP2 endpoint');
    if (signal.aborted || slots >= TOR_STREAM_LIMIT) throw new Error('Tor stream unavailable');
    // Arti can finish a cancelled dial late. Count it until it settles.
    slots++;
    try {
      await ready;
      if (!sdk || signal.aborted) throw new Error('Tor carrier closed');
      const stream = await sdk.openPublic(host, port);
      if (signal.aborted) { stream.free(); throw new Error('Tor carrier closed'); }
      let freed = false;
      return {
        read: () => stream.read(),
        write: bytes => stream.write(bytes),
        free() { if (!freed) { freed = true; slots--; stream.free(); } },
      };
    } catch {
      slots--;
      throw new Error('Tor stream unavailable');
    }
  }
  return { ready, openPublic, close };
}
export type TorClient = ReturnType<typeof createTorClient>;
