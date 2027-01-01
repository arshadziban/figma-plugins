// Shared by the samples and the tests: the plugin's own modules, with a Node canvas behind them.
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

export async function bundle(options) {
  const out = await build({ absWorkingDir: root, bundle: true, write: false, target: 'es2020', ...options });
  return out.outputFiles[0].text;
}

// One ag-psd for the writer and for reading back, so both use the canvas set up here.
const agPsd = require('ag-psd');
agPsd.initializeCanvas(createCanvas);

const names = ['fonts', 'paint', 'paths', 'photoshop', 'psd', 'text', 'zip'];
const js = await bundle({
  stdin: { contents: names.map((n) => `export * from './src/${n}';`).join('\n'), resolveDir: root, loader: 'ts' },
  format: 'cjs', platform: 'node', external: ['ag-psd'],
});
const mod = { exports: {} };
new Function('module', 'exports', 'require', js)(mod, mod.exports, require);
export const lib = mod.exports;

export const env = { create: (w, h) => createCanvas(w, h), decode: (bytes) => loadImage(Buffer.from(bytes)) };
export const readBack = (bytes) => agPsd.readPsd(bytes, { useImageData: true, throwForMissingFeatures: true });

/** What the UI thread does with a document message. */
export async function write(doc, { scale = 1, images = new Map(), psName = (r) => r.ps ?? lib.guessPs(r.family, r.style) } = {}) {
  const warnings = [];
  const warn = (w) => warnings.push(w);
  const painted = await lib.paintDocument(doc, env, images, warn);
  const bytes = lib.writePsd(lib.toPsd(doc, { painted, scale, psName, warn }));
  return { bytes, warnings, psd: readBack(bytes) };
}

/** Every layer with its depth, bottom to top, groups before their contents. */
export const flat = (layers, depth = 0) => layers.flatMap((l) => [{ ...l, depth }, ...(l.children ? flat(l.children, depth + 1) : [])]);
export const find = (psd, name) => {
  const hit = flat(psd.children).find((l) => l.name === name);
  if (!hit) throw new Error(`no layer "${name}" in: ${flat(psd.children).map((l) => l.name).join(', ')}`);
  return hit;
};
export const painted = (data) => !!data && data.data.some((v, i) => i % 4 === 3 && v > 0);
export const near = (a, b, e = 0.01) => Math.abs(a - b) <= e;
export const nearAll = (a, b, e = 0.01) => a.length === b.length && a.every((v, i) => near(v, b[i], e));
