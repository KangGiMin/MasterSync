import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const PARAMETERS = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const KEY_BYTES = 64;
const SALT_BYTES = 16;
const DUMMY_SALT = Buffer.alloc(SALT_BYTES);
const DUMMY_HASH = Buffer.alloc(KEY_BYTES);

function derivePasswordHash(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_BYTES, PARAMETERS, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await derivePasswordHash(password, salt);
  return `scrypt-v1:${salt.toString("hex")}:${hash.toString("hex")}`;
}

export async function verifyPassword(
  password: string,
  stored: string | undefined,
): Promise<boolean> {
  const parsed = /^scrypt-v1:([a-f0-9]{32}):([a-f0-9]{128})$/u.exec(
    stored ?? "",
  );
  const salt = parsed ? Buffer.from(parsed[1], "hex") : DUMMY_SALT;
  const expected = parsed ? Buffer.from(parsed[2], "hex") : DUMMY_HASH;
  const matches = timingSafeEqual(
    await derivePasswordHash(password, salt),
    expected,
  );
  return parsed !== null && matches;
}
