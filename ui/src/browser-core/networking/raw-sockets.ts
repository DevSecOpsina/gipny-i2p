/** Direct Sockets carries NTCP2 ciphertext straight to a peer's TCP address.
 * Only a Chromium Isolated Web App with the `direct-sockets` permission exposes
 * `TCPSocket` (Window and DedicatedWorker). Outside that context the global is
 * absent and the socket fails closed.
 *
 * `TCPSocket` is stream-based, so this adapter presents the same WebSocket
 * shape the router already binds (`onopen`/`onmessage`/`onerror`/`onclose` +
 * `send`/`close`/`bufferedAmount`), chunking the readable stream into at most
 * one 64 KiB frame per message (socket.rs MAX_FRAME). */
const FRAME = 64 * 1024;
/** Worker → socket bytes not yet handed to the OS. Mirrors socket.rs
 * MAX_BUFFERED (2 × 64 KiB) minus one frame: Rust waits above 64 KiB and then
 * writes at most one 64 KiB frame, so at most 128 KiB is ever outstanding. */
const SEND_BUDGET = 128 * 1024;
const DEADLINE = 30_000;

interface RawTcpSocket {
  opened: Promise<{ readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }>;
  closed: Promise<undefined>;
  close(): Promise<undefined>;
}
type RawGlobal = typeof globalThis & {
  TCPSocket?: new (host: string, port: number, options?: { noDelay?: boolean; keepAliveDelay?: number }) => RawTcpSocket;
};

/** `<host>:<port>`; an IPv6 literal may arrive as `[::1]:port`. */
function parseEndpoint(endpoint: string): { host: string; port: number } {
  const index = endpoint.lastIndexOf(':');
  if (index < 1) throw new Error('invalid raw endpoint');
  let host = endpoint.slice(0, index);
  const port = Number(endpoint.slice(index + 1));
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid raw endpoint');
  return { host, port };
}

/** WebSocket-shaped local adapter over a Direct Sockets TCP connection, bound
 * by Rust as `RawSocket` via `globalThis.gipnyRawSocket`. */
export class WorkerRawSocket {
  binaryType = 'arraybuffer';
  bufferedAmount = 0;
  readyState = 0;
  readonly protocol = '';
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  private socket: RawTcpSocket | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private pendingWrites = 0;
  private timer!: ReturnType<typeof setTimeout>;

  constructor(endpoint: string) {
    const ctor = (globalThis as RawGlobal).TCPSocket;
    if (typeof ctor !== 'function') { this.fail(); return; }
    let host: string, port: number;
    try { ({ host, port } = parseEndpoint(endpoint)); } catch { this.fail(); return; }
    let socket: RawTcpSocket;
    try { socket = new ctor(host, port, { noDelay: true }); } catch { this.fail(); return; }
    this.socket = socket;
    this.timer = setTimeout(() => this.fail(), DEADLINE);
    void socket.opened.then(
      ({ readable, writable }) => {
        if (this.readyState === 3) { void socket.close(); return; }
        clearTimeout(this.timer);
        this.readyState = 1;
        this.writer = writable.getWriter();
        this.onopen?.(new Event('open'));
        void this.pump(readable.getReader());
      },
      () => this.fail(),
    );
    void socket.closed.then(() => this.finish(true), () => this.finish(false));
  }

  private async pump(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) { this.finish(true); return; }
        for (let offset = 0; offset < value.byteLength; offset += FRAME) {
          const frame = value.subarray(offset, offset + FRAME).slice();
          this.onmessage?.(new MessageEvent('message', { data: frame.buffer }));
        }
      }
    } catch {
      this.finish(false);
    }
  }

  send(data: Uint8Array): void {
    if (this.readyState !== 1 || !this.writer || !data.byteLength || data.byteLength > 65536
      || this.bufferedAmount + data.byteLength > SEND_BUDGET) throw new Error('raw socket send limit');
    const bytes = new Uint8Array(data);
    this.bufferedAmount += bytes.byteLength;
    this.pendingWrites++;
    void this.writer.write(bytes).then(() => {
      this.bufferedAmount -= bytes.byteLength;
      this.pendingWrites--;
    }, () => this.finish(false));
  }

  private fail(): void { if (this.readyState !== 3) { this.onerror?.(new Event('error')); this.close(); } }

  /** The peer's FIN (a clean NTCP2 EOF) reaches here via the readable stream;
   * an aborted write or socket error reaches here as an unclean close. */
  private finish(clean: boolean): void {
    if (this.readyState === 3) return;
    clearTimeout(this.timer);
    this.readyState = 3;
    this.onclose?.(new CloseEvent('close', { wasClean: clean }));
  }

  close(): void {
    if (this.readyState === 3) return;
    clearTimeout(this.timer);
    this.readyState = 3;
    const socket = this.socket;
    this.socket = null;
    const writer = this.writer;
    this.writer = null;
    if (writer) void writer.close().catch(() => {});
    if (socket) void socket.close().catch(() => {});
    // Our own close is not evidence of an NTCP2 clean EOF.
    this.onclose?.(new CloseEvent('close', { wasClean: false }));
  }
}
