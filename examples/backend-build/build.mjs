import {build as vite} from 'vite';
import {build as bundle} from 'esbuild';
import {fileURLToPath} from 'node:url';
import {writeFile} from 'node:fs/promises';

const root = fileURLToPath(new URL('.', import.meta.url));
await vite({root, base: './', build: {outDir: 'dist'}});
const result = await bundle({absWorkingDir: root, entryPoints: ['src/api.ts'], outfile: 'dist/api.js',
  bundle: true, format: 'esm', platform: 'browser', target: 'es2022', minify: true, metafile: true});
const emitted = result.metafile.outputs['dist/api.js'];
if (!emitted || emitted.imports.length || emitted.bytes > 128 * 1024) {
  throw new Error('QuickHost requires one api.js bundle up to 128 KiB with no external imports.');
}
await writeFile(new URL('./dist/app.json', import.meta.url), JSON.stringify({
  name: 'Compression preview', slug: 'compression-preview', description: 'A Vite and esbuild deployment example',
  backend: true,
}));
