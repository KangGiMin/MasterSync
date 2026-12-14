import { z } from 'zod';

export const ROOT_PREFIX = '$ROOT_';
export const UNMAPPED_PREFIX = '$UNMAPPED/';

// Retained for snapshots written before the Windows filename checks were added.
export const legacyPortablePathSchema = z.templateLiteral([ROOT_PREFIX, z.string(), '/', z.string()])
  .refine((path) => {
    const separator = path.indexOf('/');
    const alias = path.slice(ROOT_PREFIX.length, separator);
    const relative = path.slice(separator + 1);
    if (!/^[A-Z][A-Z0-9_]*$/u.test(alias)) return false;
    if (relative === '') return true;

    return relative.split('/').every((segment) =>
      segment !== '' && segment !== '.' && segment !== '..' &&
      !/[\\<>:"|?*\u0000-\u001f\u007f]/u.test(segment),
    );
  }, 'Invalid Portable Path');

const windowsDeviceName = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/iu;

export const portablePathSchema = legacyPortablePathSchema.refine((path) => {
  const relative = path.slice(path.indexOf('/') + 1);
  return relative.split('/').every((segment) =>
    !segment.endsWith('.') && !segment.endsWith(' ') &&
    !windowsDeviceName.test(segment.split('.', 1)[0].trimEnd()),
  );
}, 'Path contains a name that cannot be restored on Windows');

export type PortablePath = z.infer<typeof portablePathSchema>;

/** Local diagnostic value containing the original path. */
export type UnmappedPath = `${typeof UNMAPPED_PREFIX}${string}`;
