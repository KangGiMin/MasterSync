import {
  agentBridgeMessageSchema, bridgeAuthPayload, bridgeSecretSchema, BROWSER_BRIDGE_HEARTBEAT_MS,
  BROWSER_BRIDGE_HOST, BROWSER_BRIDGE_MAX_FRAME, BROWSER_BRIDGE_PORT, parseBridgeJson, type BridgeReply,
} from 'shared/browser-bridge';
import { collectTabs, restoreTabs } from './tabs.js';

const RECONNECT_ALARM = 'browser-bridge-reconnect';
const encoder = new TextEncoder();
let socket: WebSocket | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let retryMs = 1000;
let generation = 0;
let connecting = false;
let restoreQueue = Promise.resolve();

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => { void connect(); }, retryMs);
  retryMs = Math.min(retryMs * 2, 30_000);
}

async function connect() {
  if (socket || connecting) return;
  connecting = true;
  const revision = generation;
  try {
    const settings = await chrome.storage.local.get('bridgeToken');
    const token = bridgeSecretSchema.safeParse(settings.bridgeToken);
    if (!token.success || revision !== generation) return;
    const key = await crypto.subtle.importKey('raw', fromBase64Url(token.data), { name: 'HMAC', hash: 'SHA-256' },
      false, ['sign', 'verify']);
    if (revision === generation) openSocket(key);
  } catch {
    scheduleReconnect();
  } finally {
    connecting = false;
    if (revision !== generation) void connect();
  }
}

function openSocket(key: CryptoKey) {
  const current = new WebSocket(`ws://${BROWSER_BRIDGE_HOST}:${BROWSER_BRIDGE_PORT}`);
  socket = current;
  let challenge: string | undefined;
  let nonce: string | undefined;
  let ready = false;
  let lastPong = 0;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let frames = Promise.resolve();
  const handshakeDeadline = setTimeout(() => current.close(), 5000);

  function reply(message: BridgeReply) {
    if (socket !== current || current.readyState !== WebSocket.OPEN) return;
    const json = JSON.stringify(message);
    current.send(encoder.encode(json).length <= BROWSER_BRIDGE_MAX_FRAME
      ? json : JSON.stringify({ type: 'ERROR', id: message.id }));
  }

  async function receive(data: unknown) {
    if (socket !== current) return;
    if (typeof data !== 'string' || data.length > BROWSER_BRIDGE_MAX_FRAME) throw new Error('Invalid frame');
    const message = agentBridgeMessageSchema.parse(parseBridgeJson(data));
    if (!ready) {
      if (message.type === 'CHALLENGE' && !challenge) {
        challenge = message.nonce;
        nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
        const proof = await crypto.subtle.sign('HMAC', key, encoder.encode(bridgeAuthPayload('extension', challenge, nonce)));
        if (socket === current) current.send(JSON.stringify({ type: 'AUTH', nonce, proof: toBase64Url(new Uint8Array(proof)) }));
        return;
      }
      if (message.type !== 'AUTH_OK' || !challenge || !nonce || !await crypto.subtle.verify(
        'HMAC', key, fromBase64Url(message.proof), encoder.encode(bridgeAuthPayload('agent', challenge, nonce)),
      )) throw new Error('Agent authentication failed');
      ready = true;
      retryMs = 1000;
      lastPong = Date.now();
      clearTimeout(handshakeDeadline);
      heartbeat = setInterval(() => {
        if (Date.now() - lastPong > 2 * BROWSER_BRIDGE_HEARTBEAT_MS) current.close();
        else if (current.readyState === WebSocket.OPEN) current.send(JSON.stringify({ type: 'PING' }));
      }, BROWSER_BRIDGE_HEARTBEAT_MS);
      return;
    }

    if (message.type === 'PONG') lastPong = Date.now();
    if (message.type === 'GET_TABS') {
      void restoreQueue.then(() => collectTabs(chrome)).then(
        (windows) => reply({ type: 'TABS', id: message.id, windows }),
        () => reply({ type: 'ERROR', id: message.id }),
      ).catch(() => current.close());
    }
    if (message.type === 'RESTORE_TABS') {
      restoreQueue = restoreQueue.then(async () => {
        if (socket !== current) return;
        const result = await restoreTabs(chrome, message.windows);
        reply({ type: 'RESTORE_RESULT', id: message.id, result });
      }).catch(() => {
        try { reply({ type: 'ERROR', id: message.id }); } catch { current.close(); }
      });
    }
  }

  current.addEventListener('message', (event) => {
    frames = frames.then(() => receive(event.data)).catch(() => current.close(1008));
  });
  current.addEventListener('close', () => {
    clearTimeout(handshakeDeadline);
    clearInterval(heartbeat);
    if (socket !== current) return;
    socket = undefined;
    scheduleReconnect();
  });
}

chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === RECONNECT_ALARM) void connect(); });
chrome.runtime.onStartup.addListener(() => { void connect(); });
chrome.runtime.onInstalled.addListener(() => { void connect(); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.bridgeToken) return;
  generation++;
  clearTimeout(reconnectTimer);
  retryMs = 1000;
  const previous = socket;
  socket = undefined;
  previous?.close();
  void connect();
});

void chrome.alarms.get(RECONNECT_ALARM).then((alarm) => {
  if (!alarm) return chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 1 });
}).catch(() => undefined);
void connect();
