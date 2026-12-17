import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import {
  bridgeAuthPayload, bridgeSecretSchema, BROWSER_BRIDGE_HOST, BROWSER_BRIDGE_MAX_FRAME,
  extensionBridgeMessageSchema, parseBridgeJson, type BridgeReply, type BridgeRequest,
} from 'shared/browser-bridge';

interface PendingRequest {
  reply: 'TABS' | 'RESTORE_RESULT';
  resolve: (reply: BridgeReply) => void;
  reject: (reason: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}

interface Peer {
  socket: WebSocket;
  pending: Map<string, PendingRequest>;
}

export class BrowserProfilesAmbiguous extends Error {
  constructor() { super('브라우저 확장이 여러 프로필에서 연결되어 있습니다. 사용할 프로필 하나만 연결해 주세요.'); }
}

export class BridgeSocketServer {
  private readonly key: Buffer;
  private readonly ready = new Set<Peer>();
  private readonly webSockets = new WebSocketServer({ noServer: true, maxPayload: BROWSER_BRIDGE_MAX_FRAME });
  private readonly http = createServer((_request, response) => { response.writeHead(404).end(); });

  constructor(token: string, private readonly port: number) {
    if (!bridgeSecretSchema.safeParse(token).success) throw new Error('Invalid browser bridge token');
    this.key = Buffer.from(token, 'base64url');
    this.http.on('upgrade', (request, socket, head) => {
      const address = this.http.address();
      if (!address || typeof address === 'string' || request.url !== '/' ||
          request.headers.host !== `${BROWSER_BRIDGE_HOST}:${address.port}` ||
          !/^chrome-extension:\/\/[a-p]{32}$/u.test(request.headers.origin ?? '') ||
          this.webSockets.clients.size >= 16) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      this.webSockets.handleUpgrade(request, socket, head, (client) => this.authenticate(client));
    });
  }

  async start(): Promise<number> {
    this.http.listen(this.port, BROWSER_BRIDGE_HOST);
    await once(this.http, 'listening');
    const address = this.http.address();
    if (!address || typeof address === 'string') throw new Error('Browser bridge did not open a TCP listener');
    return address.port;
  }

  async close() {
    for (const socket of this.webSockets.clients) socket.terminate();
    this.webSockets.close();
    if (this.http.listening) {
      await new Promise<void>((resolve, reject) => {
        this.http.close((error) => error ? reject(error) : resolve());
      });
    }
  }

  async request(message: BridgeRequest): Promise<BridgeReply | undefined> {
    const peers = [...this.ready].filter(({ socket }) => socket.readyState === WebSocket.OPEN);
    if (peers.length > 1) throw new BrowserProfilesAmbiguous();
    const [peer] = peers;
    if (!peer) return undefined;
    const json = JSON.stringify(message);
    if (Buffer.byteLength(json) > BROWSER_BRIDGE_MAX_FRAME) throw new Error('Browser bridge request exceeds its frame limit');

    return new Promise((resolve, reject) => {
      const fail = (error: Error) => {
        const pending = peer.pending.get(message.id);
        if (pending) clearTimeout(pending.timeout);
        peer.pending.delete(message.id);
        reject(error);
      };
      const timeout = setTimeout(() => fail(new Error('Browser extension reply timed out')),
        message.type === 'GET_TABS' ? 3000 : 60_000);
      peer.pending.set(message.id, {
        timeout, resolve, reject, reply: message.type === 'GET_TABS' ? 'TABS' : 'RESTORE_RESULT',
      });
      try {
        peer.socket.send(json, (error) => { if (error) fail(new Error('Browser bridge send failed')); });
      } catch {
        fail(new Error('Browser bridge send failed'));
      }
    });
  }

  private authenticate(socket: WebSocket) {
    const peer: Peer = { socket, pending: new Map() };
    const challenge = randomBytes(32).toString('base64url');
    const timeout = setTimeout(() => socket.terminate(), 5000);
    const proof = (role: 'agent' | 'extension', nonce: string) =>
      createHmac('sha256', this.key).update(bridgeAuthPayload(role, challenge, nonce)).digest();

    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      clearTimeout(timeout);
      this.ready.delete(peer);
      for (const pending of peer.pending.values()) {
        clearTimeout(pending.timeout);
        pending.reject(new Error('Browser extension disconnected'));
      }
      peer.pending.clear();
    });
    socket.on('message', (raw, binary) => {
      const parsed = extensionBridgeMessageSchema.safeParse(binary ? undefined : parseBridgeJson(raw.toString()));
      if (!parsed.success) { socket.close(1008); return; }
      const message = parsed.data;
      if (!this.ready.has(peer)) {
        if (message.type !== 'AUTH' || !timingSafeEqual(proof('extension', message.nonce), Buffer.from(message.proof, 'base64url'))) {
          socket.close(1008);
          return;
        }
        clearTimeout(timeout);
        socket.send(JSON.stringify({ type: 'AUTH_OK', proof: proof('agent', message.nonce).toString('base64url') }));
        this.ready.add(peer);
        return;
      }

      if (message.type === 'AUTH') { socket.close(1008); return; }
      if (message.type === 'PING') { socket.send(JSON.stringify({ type: 'PONG' })); return; }
      const pending = peer.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timeout);
      peer.pending.delete(message.id);
      if (message.type === pending.reply || message.type === 'ERROR') pending.resolve(message);
      else pending.reject(new Error('Unexpected browser extension reply'));
    });
    socket.send(JSON.stringify({ type: 'CHALLENGE', nonce: challenge }));
  }
}
