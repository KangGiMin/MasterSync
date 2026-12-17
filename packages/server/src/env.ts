import { z } from 'zod';

export function isMemoryUrl(url: string): boolean {
  return url.startsWith('memory://');
}

const databaseUrl = z.string().refine((value) => {
  if (/\s/u.test(value)) return false;
  if (isMemoryUrl(value)) return true;
  try {
    const url = new URL(value);
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    const databaseName = decodeURIComponent(url.pathname.slice(1));
    return ['postgresql:', 'postgres:'].includes(url.protocol) &&
      url.hostname !== '' && url.port !== '0' && databaseName.length > 0 && url.hash === '';
  } catch {
    return false;
  }
}, 'Expected a PostgreSQL connection URL or memory://');

const envSchema = z.object({
  JWT_SECRET: z.string().refine((value) =>
    value === value.trim() && Buffer.byteLength(value, 'utf8') >= 32,
  ),
  DATABASE_URL: databaseUrl,
  DATABASE_SSL_CA: z.string().trim().min(1).transform((value) => value.replaceAll('\\n', '\n')).optional(),
  PORT: z.string().regex(/^[1-9][0-9]{0,4}$/u)
    .transform(Number).pipe(z.number().int().min(1).max(65535)),
});

export function readEnv(input: NodeJS.ProcessEnv = process.env) {
  const result = envSchema.safeParse(input);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((issue) => issue.path.join('.')))];
    throw new Error(`Invalid server environment variables (${fields.join(', ')})`);
  }
  return result.data;
}
