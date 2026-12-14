import * as z from 'zod/mini';

export const BROWSER_BRIDGE_HOST = '127.0.0.1';
export const BROWSER_BRIDGE_PORT = 49152;
export const BROWSER_BRIDGE_MAX_FRAME = 2 * 1024 * 1024;
export const BROWSER_BRIDGE_HEARTBEAT_MS = 20_000;

// Tokens, challenges and HMACs each encode exactly 32 bytes in unpadded Base64URL.
export const bridgeSecretSchema = z.string().check(z.regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u));
const id = z.uuidv4();
const nonnegativeInteger = z.int().check(z.gte(0));

export const bridgeTabSchema = z.strictObject({
  tabIndex: nonnegativeInteger,
  url: z.string().check(z.minLength(1), z.maxLength(16_384)),
  title: z.string().check(z.maxLength(4096)),
  active: z.boolean(),
  pinned: z.boolean(),
});

export const bridgeWindowsSchema = z.array(z.strictObject({
  windowId: nonnegativeInteger,
  tabs: z.array(bridgeTabSchema).check(z.maxLength(2000)),
})).check(z.maxLength(2000));

export const bridgeRestoreResultSchema = z.strictObject({
  opened: nonnegativeInteger,
  skipped: nonnegativeInteger,
  failed: nonnegativeInteger,
});

const getTabs = z.strictObject({ type: z.literal('GET_TABS'), id });
const restoreTabs = z.strictObject({ type: z.literal('RESTORE_TABS'), id, windows: bridgeWindowsSchema });

export const agentBridgeMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('CHALLENGE'), nonce: bridgeSecretSchema }),
  z.strictObject({ type: z.literal('AUTH_OK'), proof: bridgeSecretSchema }),
  z.strictObject({ type: z.literal('PONG') }),
  getTabs,
  restoreTabs,
]);

export const extensionBridgeMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('AUTH'), nonce: bridgeSecretSchema, proof: bridgeSecretSchema }),
  z.strictObject({ type: z.literal('PING') }),
  z.strictObject({ type: z.literal('TABS'), id, windows: bridgeWindowsSchema }),
  z.strictObject({ type: z.literal('RESTORE_RESULT'), id, result: bridgeRestoreResultSchema }),
  z.strictObject({ type: z.literal('ERROR'), id }),
]);

export type BridgeTab = z.infer<typeof bridgeTabSchema>;
export type BridgeWindow = z.infer<typeof bridgeWindowsSchema>[number];
export type BridgeRestoreResult = z.infer<typeof bridgeRestoreResultSchema>;
export type BridgeRequest = z.infer<typeof getTabs> | z.infer<typeof restoreTabs>;
export type BridgeReply = Extract<z.infer<typeof extensionBridgeMessageSchema>, { id: string }>;

export function bridgeAuthPayload(role: 'agent' | 'extension', challenge: string, nonce: string): string {
  return `workspace-sync-browser-bridge/v1:${role}:${challenge}:${nonce}`;
}

export function parseBridgeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function browserNavigationUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return ['http:', 'https:', 'file:'].includes(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}
