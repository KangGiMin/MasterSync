import { copyFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transform } from 'esbuild';
import { rollup } from 'rollup';

const bundle = await rollup({
  input: { 'service-worker': 'src/service-worker.ts', options: 'src/options.ts' },
  plugins: [
    {
      name: 'extension-typescript',
      resolveId(source, importer) {
        if (!importer || isAbsolute(source)) return null;
        if (source.startsWith('.')) {
          return importer.endsWith('.ts') && source.endsWith('.js')
            ? fileURLToPath(new URL(source.slice(0, -3) + '.ts', pathToFileURL(importer))) : null;
        }
        return fileURLToPath(import.meta.resolve(source));
      },
      async transform(code, id) {
        if (!id.endsWith('.ts')) return null;
        return transform(code, { loader: 'ts', target: 'chrome116', sourcemap: true });
      },
      async renderChunk(code) {
        return transform(code, { minify: true, format: 'esm', target: 'chrome116' });
      },
    },
  ],
});
try {
  await bundle.write({ dir: 'dist', format: 'es', chunkFileNames: '[name]-shared.js' });
} finally {
  await bundle.close();
}
await Promise.all(['manifest.json', 'options.html'].map((file) => copyFile(file, `dist/${file}`)));
