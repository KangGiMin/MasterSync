import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import commonjs from '@rollup/plugin-commonjs';
import { nodeResolve } from '@rollup/plugin-node-resolve';
import { transform } from 'esbuild';
import postcss from 'postcss';
import { rollup } from 'rollup';
import tailwindcss from 'tailwindcss';

const output = 'dist/renderer';
await mkdir(output, { recursive: true });
const bundle = await rollup({
  input: 'src/renderer/index.tsx',
  plugins: [{
    name: 'workspace-renderer',
    resolveId(source, importer) {
      if (!importer || !source.startsWith('.') || !source.endsWith('.js') || !/\.tsx?$/u.test(importer)) return null;
      const file = fileURLToPath(new URL(source.slice(0, -3), pathToFileURL(importer)));
      return ['.tsx', '.ts'].map((extension) => file + extension).find(existsSync) ?? null;
    },
    async transform(code, id) {
      if (/\.tsx?$/u.test(id)) return transform(code, { loader: id.endsWith('.tsx') ? 'tsx' : 'ts', jsx: 'automatic', sourcemap: true });
      if (code.includes('process.env.NODE_ENV')) return { code: code.replaceAll('process.env.NODE_ENV', '"production"'), map: null };
      return null;
    },
    async renderChunk(code) { return transform(code, { format: 'esm', minify: true, target: 'chrome130' }); },
  }, nodeResolve({ browser: true }), commonjs()],
});
try { await bundle.write({ file: `${output}/index.js`, format: 'iife' }); }
finally { await bundle.close(); }

const from = 'src/renderer/styles.css';
const compiled = await postcss([tailwindcss({ content: ['./src/renderer/**/*.{tsx,html}'] })])
  .process(await readFile(from, 'utf8'), { from, to: `${output}/styles.css` });
await Promise.all([
  writeFile(`${output}/styles.css`, compiled.css),
  copyFile('src/renderer/index.html', `${output}/index.html`),
]);
