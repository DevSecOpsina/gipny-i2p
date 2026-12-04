// Cloudflare Worker: wss:// from the browser to a plain ws:// public Yggdrasil peer.
//
// Public Yggdrasil WebSocket listeners answer 403 to any request that carries a browser `Origin`
// header, and a https page cannot open ws:// at all. A Worker opens the upstream socket without an
// Origin, so the same peers become usable. The Worker only moves Yggdrasil ciphertext.
//
// The client asks for /<peer id>; the id maps to a fixed peer in peers.json, so this is never an
// open proxy. Browsers must come from an allowed origin (ALLOWED_ORIGINS, comma separated).
import peers from './peers.json';

const DEFAULT_ORIGINS = ['https://devsecopsina.github.io'];

export default {
  async fetch(request, env) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('WebSocket required', { status: 426 });
    const allowed = (env.ALLOWED_ORIGINS ? env.ALLOWED_ORIGINS.split(',') : DEFAULT_ORIGINS).map(value => value.trim());
    if (!allowed.includes(request.headers.get('Origin'))) return new Response('Forbidden', { status: 403 });
    const id = new URL(request.url).pathname.replace(/^\//, '');
    const peer = Object.hasOwn(peers, id) ? peers[id] : null;
    if (!peer) return new Response('Unknown peer', { status: 404 });

    // `fetch` with Upgrade is how a Worker opens an outgoing WebSocket; no Origin is sent.
    const response = await fetch(peer, { headers: { Upgrade: 'websocket' } });
    const upstream = response.webSocket;
    if (!upstream) return new Response('Peer refused', { status: 502 });
    upstream.accept();

    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    const relay = (from, to) => {
      from.addEventListener('message', event => { try { to.send(event.data); } catch { /* the other side is gone */ } });
      from.addEventListener('close', event => { try { to.close(event.code === 1005 ? 1000 : event.code, event.reason); } catch { /* already closed */ } });
      from.addEventListener('error', () => { try { to.close(1011, 'upstream error'); } catch { /* already closed */ } });
    };
    relay(server, upstream);
    relay(upstream, server);
    return new Response(null, { status: 101, webSocket: client });
  },
};
