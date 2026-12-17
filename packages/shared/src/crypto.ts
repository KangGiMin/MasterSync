import { hasLocalPathInBrowserTitle, hasLocalPathInWebUrl } from './browser-privacy.js';
import {
  encryptedSnapshotSchema,
  MAX_SNAPSHOT_BYTES,
  SNAPSHOT_IV_BYTES,
  SNAPSHOT_SALT_BYTES,
  SNAPSHOT_TAG_BYTES,
  storedWorkspaceSnapshotSchema,
  type EncryptedWorkspaceSnapshot,
  type LegacyWorkspaceSnapshot,
  type WorkspaceSnapshot,
} from './snapshot.js';

const VERSION = 1;
const HEADER_BYTES = 1 + SNAPSHOT_SALT_BYTES;
const PBKDF2_ITERATIONS = 600_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function encodeBase64Url(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
  }
  return btoa(chunks.join('')).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const standard = value.replaceAll('-', '+').replaceAll('_', '/');
  const decoded = Uint8Array.from(atob(standard), (character) => character.charCodeAt(0));
  if (encodeBase64Url(decoded) !== value) throw new Error('Invalid snapshot encoding');
  return decoded;
}

async function deriveKey(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  usage: KeyUsage,
): Promise<CryptoKey> {
  if (passphrase.trim() === '') throw new Error('Master passphrase is required');
  const material = await crypto.subtle.importKey(
    'raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', iterations: PBKDF2_ITERATIONS, salt },
    material, { name: 'AES-GCM', length: 256 }, false, [usage],
  );
}

/** Call on the client after normalizing all local paths. */
export async function encryptWorkspaceSnapshot(
  snapshot: WorkspaceSnapshot | LegacyWorkspaceSnapshot,
  passphrase: string,
): Promise<EncryptedWorkspaceSnapshot> {
  const parsed = storedWorkspaceSnapshotSchema.safeParse(snapshot);
  if (!parsed.success) throw new Error('Invalid workspace snapshot');
  const plaintext = encoder.encode(JSON.stringify(parsed.data));
  if (plaintext.length > MAX_SNAPSHOT_BYTES) throw new Error('Workspace snapshot is too large');
  const containsLocalPath = 'tabs' in parsed.data
    ? parsed.data.tabs.some(({ url, title }) => hasLocalPathInWebUrl(url) || hasLocalPathInBrowserTitle(title))
    : parsed.data.urls.some(hasLocalPathInWebUrl);
  if (containsLocalPath) throw new Error('Workspace snapshot contains a local path in browser data');

  // A fresh salt derives a per-snapshot key even when devices share a passphrase.
  const salt = crypto.getRandomValues(new Uint8Array(SNAPSHOT_SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(SNAPSHOT_IV_BYTES));
  const header = new Uint8Array(HEADER_BYTES);
  header[0] = VERSION;
  header.set(salt, 1);

  const key = await deriveKey(passphrase, salt, 'encrypt');
  const sealed = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: header, tagLength: SNAPSHOT_TAG_BYTES * 8 }, key, plaintext,
  ));
  const ciphertext = sealed.subarray(0, sealed.length - SNAPSHOT_TAG_BYTES);
  const payload = new Uint8Array(header.length + ciphertext.length);
  payload.set(header);
  payload.set(ciphertext, header.length);

  return {
    encryptedPayload: encodeBase64Url(payload),
    iv: encodeBase64Url(iv),
    authTag: encodeBase64Url(sealed.subarray(ciphertext.length)),
  };
}

export async function decryptWorkspaceSnapshot(
  envelope: EncryptedWorkspaceSnapshot,
  passphrase: string,
): Promise<WorkspaceSnapshot | LegacyWorkspaceSnapshot> {
  const parsed = encryptedSnapshotSchema.safeParse(envelope);
  if (!parsed.success) throw new Error('Invalid snapshot envelope');
  const { encryptedPayload, iv, authTag } = parsed.data;
  const payload = decodeBase64Url(encryptedPayload);
  if (payload[0] !== VERSION || payload.length <= HEADER_BYTES) {
    throw new Error('Unsupported snapshot payload');
  }

  const header = payload.subarray(0, HEADER_BYTES);
  const key = await deriveKey(passphrase, header.subarray(1), 'decrypt');
  const ciphertext = payload.subarray(HEADER_BYTES);
  const sealed = new Uint8Array(ciphertext.length + SNAPSHOT_TAG_BYTES);
  sealed.set(ciphertext);
  sealed.set(decodeBase64Url(authTag), ciphertext.length);
  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM', iv: decodeBase64Url(iv), additionalData: header,
      tagLength: SNAPSHOT_TAG_BYTES * 8,
    },
    key, sealed,
  );

  const snapshot: unknown = JSON.parse(decoder.decode(plaintext));
  const validated = storedWorkspaceSnapshotSchema.safeParse(snapshot);
  if (!validated.success) throw new Error('Invalid workspace snapshot');
  return validated.data;
}
