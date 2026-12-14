import path from 'node:path';
import {
  portablePathSchema, ROOT_PREFIX, UNMAPPED_PREFIX, type PortablePath, type UnmappedPath,
} from './portable-path.js';

const windowsDrive = /^[a-z]:[\\/]/iu;
const windowsShare = /^[\\/]{2}([^\\/]+)[\\/]([^\\/]+)(?=[\\/]|$)/u;
const extendedWindowsPrefix = '\\\\?\\';

function standardWindowsPath(value: string): string {
  if (!value.startsWith(extendedWindowsPrefix)) return value;
  const remainder = value.slice(extendedWindowsPrefix.length);
  if (/^UNC\\/iu.test(remainder)) return `\\\\${remainder.slice('UNC\\'.length)}`;
  return windowsDrive.test(remainder) ? remainder : value;
}

export class PathNormalizer {
  private readonly syntax: typeof path.posix;
  private readonly roots: ReadonlyMap<string, string>;

  constructor(roots: Readonly<Record<string, string>>, platform: NodeJS.Platform = process.platform) {
    this.syntax = platform === 'win32' ? path.win32 : path.posix;
    const mappings = new Map<string, string>();

    for (const [name, directory] of Object.entries(roots)) {
      if (!/^[A-Za-z][A-Za-z0-9_]*$/u.test(name)) throw new Error('Invalid root alias');
      const alias = name.toUpperCase();
      if (mappings.has(alias)) throw new Error(`Duplicate root alias: ${alias}`);
      mappings.set(alias, this.normalizeAbsolute(directory));
    }

    this.roots = new Map([...mappings].sort((left, right) => right[1].length - left[1].length));
  }

  toPortablePath(localAbsPath: string): PortablePath | UnmappedPath {
    const absolute = this.normalizeAbsolute(localAbsPath);

    for (const [alias, root] of this.roots) {
      const relative = this.syntax.relative(root, absolute);
      if (this.isOutsideRoot(relative)) continue;

      const suffix = relative.split(this.syntax.sep).join('/');
      const result = portablePathSchema.safeParse(`${ROOT_PREFIX}${alias}/${suffix}`);
      if (result.success) return result.data;
      break;
    }

    return `${UNMAPPED_PREFIX}${localAbsPath}`;
  }

  /** Resolves path syntax. A restore adapter must separately check real filesystem containment. */
  toLocalPath(portablePath: string): string {
    if (!portablePathSchema.safeParse(portablePath).success) throw new Error('Invalid Portable Path');
    const separator = portablePath.indexOf('/');
    const alias = portablePath.slice(ROOT_PREFIX.length, separator);
    const root = this.roots.get(alias);
    if (root === undefined) throw new Error(`Unknown root alias: ${alias}`);

    const suffix = portablePath.slice(separator + 1).replaceAll('/', this.syntax.sep);
    if (suffix === '') return root;

    const local = this.syntax.normalize(`${root}${this.syntax.sep}${suffix}`);
    if (this.isOutsideRoot(this.syntax.relative(root, local))) {
      throw new Error('Portable Path resolves outside its local root');
    }
    return local;
  }

  private isOutsideRoot(relative: string): boolean {
    return this.syntax.isAbsolute(relative) || relative === '..' ||
      relative.startsWith(`..${this.syntax.sep}`);
  }

  private normalizeAbsolute(value: string): string {
    const windows = this.syntax === path.win32;
    const absolute = windows ? standardWindowsPath(value) : value;
    if (absolute.includes('\0') || !this.syntax.isAbsolute(absolute)) {
      throw new Error('Expected an absolute local path');
    }
    // Windows isAbsolute also accepts paths relative to the current drive's root.
    if (windows && !windowsDrive.test(absolute)) {
      const share = windowsShare.exec(absolute);
      if (!share || ['.', '..', '?'].includes(share[1]) || ['.', '..', '?'].includes(share[2])) {
        throw new Error('Expected a Windows drive or UNC share');
      }
    }
    return this.syntax.normalize(absolute);
  }
}
