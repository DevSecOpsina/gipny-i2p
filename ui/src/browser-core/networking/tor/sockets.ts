import { FRAME, WorkerRawSocket, type RawTcpSocket } from '../raw-sockets';
import { isPublicEndpoint, TOR_STREAM_LIMIT, type TorClient, type TorStream } from './client';

export function createTorSockets(client: TorClient) {
  const sockets = new Set<WorkerRawSocket>();
  let stopped = false;

  function socket(endpoint: string): WorkerRawSocket {
    if (stopped || sockets.size >= TOR_STREAM_LIMIT) throw new Error('Tor socket unavailable');
    const match = /^([\d.]+):([1-9]\d{3,4})$/.exec(endpoint);
    if (!match || !isPublicEndpoint(match[1]!, Number(match[2]))) throw new Error('Invalid public NTCP2 endpoint');
    let stream: TorStream | undefined;
    let closed = false;
    const opened = client.openPublic(match[1]!, Number(match[2])).then(result => {
      if (closed) { result.free(); throw new Error('Tor socket closed'); }
      stream = result;
      return {
        readable: new ReadableStream<Uint8Array>({
          async pull(controller) {
            const bytes = await result.read();
            if (!(bytes instanceof Uint8Array) || bytes.length > FRAME) throw new Error('Invalid Tor frame');
            if (bytes.length) controller.enqueue(bytes);
            else controller.close();
          },
        }, { highWaterMark: 0 }),
        writable: new WritableStream<Uint8Array>({ write: bytes => result.write(bytes) }),
      };
    });
    const connection: RawTcpSocket = {
      opened,
      async close() {
        if (closed) return;
        closed = true;
        sockets.delete(raw);
        stream?.free();
      },
    };
    const raw = new WorkerRawSocket(endpoint, () => connection);
    sockets.add(raw);
    return raw;
  }
  return {
    ready: client.ready, socket,
    close() {
      if (stopped) return;
      stopped = true;
      for (const raw of sockets) raw.close();
      client.close();
    },
  };
}
