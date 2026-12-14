import { describe, expect, it } from 'vitest';
import { PathNormalizer } from 'shared/path-normalizer';

const windows = new PathNormalizer({ work: 'D:\\Projects' }, 'win32');
const mac = new PathNormalizer({ work: '/Users/kim/dev' }, 'darwin');

describe('PathNormalizer', () => {
  it('maps Windows paths into a different macOS root', () => {
    const portable = windows.toPortablePath('d:/pRoJeCtS\\client//src\\./코드.ts');
    expect(portable).toBe('$ROOT_WORK/client/src/코드.ts');
    expect(mac.toLocalPath(portable)).toBe('/Users/kim/dev/client/src/코드.ts');
  });

  it('maps macOS paths into a different Windows root', () => {
    const portable = mac.toPortablePath('/Users/kim/dev/client/temp/../src/file.ts');
    expect(portable).toBe('$ROOT_WORK/client/src/file.ts');
    expect(windows.toLocalPath(portable)).toBe('D:\\Projects\\client\\src\\file.ts');
  });

  it('round trips the root itself', () => {
    expect(windows.toPortablePath('D:\\Projects\\')).toBe('$ROOT_WORK/');
    expect(mac.toPortablePath('/Users/kim/dev')).toBe('$ROOT_WORK/');
    expect(windows.toLocalPath('$ROOT_WORK/')).toBe('D:\\Projects');
    expect(mac.toLocalPath('$ROOT_WORK/')).toBe('/Users/kim/dev');
  });

  it('uses the most specific root when mappings are nested', () => {
    const nested = new PathNormalizer({ work: 'D:\\Projects', app: 'D:\\Projects\\backend' }, 'win32');
    expect(nested.toPortablePath('D:\\Projects\\backend\\src')).toBe('$ROOT_APP/src');
    expect(nested.toPortablePath('D:\\Projects\\backend-old\\src')).toBe('$ROOT_WORK/backend-old/src');
    expect(nested.toLocalPath('$ROOT_APP/src')).toBe('D:\\Projects\\backend\\src');
  });

  it('keeps the original path in local diagnostics for siblings and paths outside a root', () => {
    for (const local of ['D:/Projects-old/file', 'E:\\Projects\\file', 'D:\\Projects\\..\\secret']) {
      expect(windows.toPortablePath(local)).toBe(`$UNMAPPED/${local}`);
    }
    expect(mac.toPortablePath('/Users/kim/dev-old/file')).toBe('$UNMAPPED//Users/kim/dev-old/file');
    expect(mac.toPortablePath('/Users/kim/DEV/file')).toBe('$UNMAPPED//Users/kim/DEV/file');
    expect(mac.toPortablePath('/Users/kim/dev/..config')).toBe('$ROOT_WORK/..config');
  });

  it('handles UNC shares without matching a sibling share', () => {
    const network = new PathNormalizer({ work: '\\\\nas\\share\\Projects' }, 'win32');
    expect(network.toPortablePath('//NAS/SHARE/projects/library')).toBe('$ROOT_WORK/library');
    expect(network.toLocalPath('$ROOT_WORK/library')).toBe('\\\\nas\\share\\Projects\\library');
    expect(network.toPortablePath('\\\\nas\\share2\\Projects\\library'))
      .toBe('$UNMAPPED/\\\\nas\\share2\\Projects\\library');
  });

  it('accepts filesystem roots and equivalent extended Windows paths', () => {
    const drive = new PathNormalizer({ work: 'D:\\' }, 'win32');
    expect(drive.toPortablePath('\\\\?\\D:\\Projects\\app')).toBe('$ROOT_WORK/Projects/app');
    expect(drive.toLocalPath('$ROOT_WORK/Projects/app')).toBe('D:\\Projects\\app');

    const network = new PathNormalizer({ work: '\\\\?\\UNC\\nas\\share' }, 'win32');
    expect(network.toPortablePath('\\\\nas\\share\\app')).toBe('$ROOT_WORK/app');
    expect(network.toLocalPath('$ROOT_WORK/app')).toBe('\\\\nas\\share\\app');

    const disk = new PathNormalizer({ work: '/' }, 'darwin');
    expect(disk.toPortablePath('/dev/app')).toBe('$ROOT_WORK/dev/app');
    expect(disk.toLocalPath('$ROOT_WORK/dev/app')).toBe('/dev/app');
  });

  it('defaults to the current platform', () => {
    const root = process.platform === 'win32' ? 'D:\\Projects' : '/Users/kim/dev';
    const local = process.platform === 'win32' ? `${root}\\app` : `${root}/app`;
    const native = new PathNormalizer({ work: root });
    expect(native.toPortablePath(local)).toBe('$ROOT_WORK/app');
    expect(native.toLocalPath('$ROOT_WORK/app')).toBe(local);
  });

  it('rejects invalid mappings and ambiguous Windows inputs', () => {
    expect(() => new PathNormalizer({ work: 'D:\\Projects', WORK: 'D:\\Work' }, 'win32'))
      .toThrow('Duplicate root alias');
    expect(() => new PathNormalizer({ 'not-an-alias': 'D:\\Projects' }, 'win32'))
      .toThrow('Invalid root alias');
    expect(() => new PathNormalizer({ work: 'dev' }, 'darwin')).toThrow('absolute local path');
    for (const local of ['D:Projects\\file', '\\Projects\\file', '\\\\.\\PhysicalDrive0', '\\\\?\\GLOBALROOT\\file']) {
      expect(() => windows.toPortablePath(local)).toThrow();
    }
  });

  it('rejects unknown aliases, local diagnostics and unsafe portable paths on both platforms', () => {
    const invalid = [
      '$UNMAPPED/D:\\private', '$ROOT_WORK/../secret', '$ROOT_WORK/.. /secret',
      '$ROOT_WORK/a/./b', '$ROOT_WORK/a//b', '$ROOT_WORK/a/', '$ROOT_WORK//etc',
      '$ROOT_WORK/a\\b', '$ROOT_WORK/C:/file', '$ROOT_WORK/a/NUL.txt',
    ];
    for (const device of [windows, mac]) {
      expect(() => device.toLocalPath('$ROOT_MISSING/file')).toThrow('Unknown root alias');
      for (const candidate of invalid) {
        expect(() => device.toLocalPath(candidate), candidate).toThrow('Invalid Portable Path');
      }
    }
    expect(mac.toPortablePath('/Users/kim/dev/NUL.txt')).toBe('$UNMAPPED//Users/kim/dev/NUL.txt');
  });
});
