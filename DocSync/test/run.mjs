// Runs the real main-thread code against a fake Figma document, builds .docx files and checks their XML.
// `node test/run.mjs <dir>` also writes the files to <dir>.
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { deflateSync, crc32 } from 'node:zlib';

const bundle = async (entry, format) => (await build({ entryPoints: [entry], bundle: true, write: false, format, platform: 'node', target: 'es2020' })).outputFiles[0].text;
const [codeJs, docxJs] = await Promise.all([bundle('src/code.ts', 'iife'), bundle('src/docx.ts', 'cjs')]);
const require = createRequire(import.meta.url);
const docx = { exports: {} };
new Function('module', 'exports', 'require', docxJs)(docx, docx.exports, require);
const JSZip = require('jszip');

// ---- Fake Figma -------------------------------------------------------------

function png(w, h, [r, g, b]) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array(w).fill(Buffer.from([r, g, b])))]);
  return new Uint8Array(Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(Array(h).fill(row)))), chunk('IEND', Buffer.alloc(0))]));
}

let nextId = 1;
const all = new Map();
const rgb = (hex) => ({ r: parseInt(hex.slice(0, 2), 16) / 255, g: parseInt(hex.slice(2, 4), 16) / 255, b: parseInt(hex.slice(4, 6), 16) / 255 });
const solid = (hex) => [{ type: 'SOLID', color: rgb(hex), opacity: 1, visible: true }];
const photo = [{ type: 'IMAGE', imageHash: 'photo', visible: true, opacity: 1 }];

/** Coordinates are absolute, which keeps the fixtures easy to read. */
function node(type, name, x, y, width, height, props = {}) {
  const box = { x, y, width, height };
  const n = {
    id: `1:${nextId++}`, type, name, width, height, visible: true, opacity: 1, effects: [], fills: [], strokes: [], strokeWeight: 1,
    absoluteBoundingBox: box, absoluteRenderBounds: box, absoluteTransform: [[1, 0, x], [0, 1, y]],
    exportAsync: async () => png(8, 8, [90, 140, 240]),
    ...props,
  };
  all.set(n.id, n);
  return n;
}
const frame = (name, x, y, w, h, children, props) => node('FRAME', name, x, y, w, h, { children, clipsContent: true, ...props });
const rect = (name, x, y, w, h, hex, props) => node('RECTANGLE', name, x, y, w, h, { fills: hex ? solid(hex) : [], ...props });
const line = (x, y, w, h = 0, hex = 'CCCCCC') => node('LINE', 'line', x, y, w, h, { strokes: solid(hex) });

function text(characters, x, y, w, h, size, { hex = '111111', align = 'LEFT', weight = 400, segments, rotate } = {}) {
  const seg = (s) => ({
    fontName: { family: s.font ?? 'Arial', style: 'Regular' }, fontSize: size, fontWeight: weight, fills: solid(s.hex ?? hex), textDecoration: 'NONE', textCase: 'ORIGINAL',
    letterSpacing: { unit: 'PERCENT', value: 0 }, lineHeight: { unit: 'PERCENT', value: 150 }, hyperlink: null, listOptions: { type: 'NONE' }, indentation: 0, ...s,
  });
  const n = node('TEXT', characters.slice(0, 20), x, y, w, h, {
    characters, fills: solid(hex), textAlignHorizontal: align, paragraphSpacing: 0,
    getStyledTextSegments: () => (segments ?? [{ characters }]).map(seg),
  });
  if (rotate) n.absoluteTransform = [[0, 1, x], [-1, 0, y]];
  return n;
}

async function run(frames, options = {}) {
  const messages = [];
  const figma = {
    mixed: Symbol('mixed'), showUI() {}, on() {}, currentPage: { selection: frames },
    ui: { postMessage: (m) => messages.push(m) },
    getNodeByIdAsync: async (id) => all.get(id) ?? null,
    getImageByHash: () => ({ getBytesAsync: async () => png(16, 9, [30, 60, 90]) }),
  };
  vm.runInNewContext(codeJs, { figma, __html__: '', console });
  figma.ui.onmessage({ type: 'export', ids: frames.map((f) => f.id) });
  while (messages.filter((m) => m.type === 'frame').length < frames.length) {
    const error = messages.find((m) => m.type === 'error');
    if (error) throw new Error(error.message);
    await new Promise((r) => setImmediate(r));
  }
  const got = messages.filter((m) => m.type === 'frame');
  const pictures = {};
  for (const m of got) for (const [k, p] of Object.entries(m.pictures)) pictures[k] = { bytes: p.bytes, type: 'png' };
  const doc = docx.exports.buildDocument(got.map((m) => m.doc), pictures, { title: 'test', page: 'a4', readable: true, headings: true, pageBreaks: true, ...options });
  const bytes = await docx.exports.toBytes(doc);
  const xml = await (await JSZip.loadAsync(bytes)).file('word/document.xml').async('string');
  return { bytes, xml, notes: got.flatMap((m) => m.notes), pictures };
}

const count = (xml, re) => (xml.match(re) ?? []).length;
const paragraphWith = (xml, t) => xml.match(/<w:p>.*?<\/w:p>/gs).filter((p) => p.includes(t)).pop() ?? '';

// ---- Fixtures ---------------------------------------------------------------

const LOREM = 'Documents made from a design should stay easy to edit, so every sentence here is a normal paragraph that wraps by itself.';

const card = (x, title) => frame('Card', x, 620, 400, 260, [
  node('VECTOR', 'icon', x + 24, 644, 40, 40, { fills: solid('2459D6') }),
  text(title, x + 24, 700, 352, 36, 24, { weight: 700 }),
  text('Short explanation of this feature in one or two lines.', x + 24, 748, 352, 48, 16, { hex: '555555' }),
], { fills: solid('EEF3FF') });

const landing = () => frame('Landing', 0, 0, 1440, 1500, [
  frame('Nav', 80, 24, 1280, 40, [
    text('Acme', 80, 32, 60, 24, 20, { weight: 700 }),
    frame('Links', 1100, 32, 260, 24, [text('Home', 1100, 32, 50, 24, 16), text('Pricing', 1190, 32, 60, 24, 16), text('Contact', 1290, 32, 70, 24, 16)]),
  ]),
  text('Design once, edit anywhere', 320, 160, 800, 90, 64, { align: 'CENTER', weight: 700 }),
  text(LOREM, 420, 270, 600, 60, 18, { align: 'CENTER', hex: '555555' }),
  frame('Button', 640, 360, 160, 48, [text('Get started', 672, 372, 96, 24, 16, { hex: 'FFFFFF', weight: 600 })], { fills: solid('2459D6') }),
  frame('Cards', 80, 620, 1280, 260, [card(80, 'Fast'), card(520, 'Simple'), card(960, 'Editable')]),
  frame('Split', 80, 960, 1280, 400, [
    rect('photo', 80, 960, 600, 400, null, { fills: photo }),
    frame('Copy', 760, 1040, 600, 220, [text('Pictures next to text', 760, 1040, 600, 48, 36, { weight: 700 }), text(`${LOREM} ${LOREM}`, 760, 1110, 600, 140, 18)]),
  ]),
], { fills: solid('FFFFFF') });

const tr = (y, cells, fill) => frame('Row', 40, y, 515, 30, cells.map((c, i) => frame('Cell', 40 + i * 171.6, y, 171.6, 30, [text(c, 48 + i * 171.6, y + 6, 150, 18, 12)], { strokes: solid('BBBBBB') })), fill ? { fills: solid(fill) } : {});

const note = () => frame('A4 note', 2000, 0, 595, 842, [
  text('Class note: Tense', 2040, 40, 515, 40, 28, { weight: 700 }),
  line(2040, 92, 515),
  text('The present tense describes habits.\nবর্তমান কাল অভ্যাস বোঝায়।', 2040, 110, 515, 40, 12, {
    segments: [{ characters: 'The present tense ' }, { characters: 'describes', fontWeight: 700, hex: 'D03030' }, { characters: ' habits.\nবর্তমান কাল অভ্যাস বোঝায়।' }],
  }),
  text('First\nSecond\nNested', 2040, 170, 515, 60, 12, {
    segments: [{ characters: 'First\nSecond\n', listOptions: { type: 'ORDERED' }, indentation: 1 }, { characters: 'Nested', listOptions: { type: 'UNORDERED' }, indentation: 2 }],
  }),
  text('• Typed bullet', 2040, 240, 515, 18, 12),
  frame('Table', 2040, 290, 515, 90, [tr(290, ['Section', 'English', 'Bangla'], 'DDE8FF'), tr(320, ['Noun', 'Book', 'বই']), tr(350, ['Verb', 'Read', 'পড়া'])].map((r) => shift(r, 2000))),
], { fills: solid('FFFFFF') });

function shift(n, dx) {
  n.absoluteBoundingBox.x += dx;
  n.absoluteTransform[0][2] += dx;
  n.children?.forEach((c) => shift(c, dx));
  return n;
}

// Nothing grouped: a rectangle behind loose text, a photo hero, a glow, a rotated label.
const loose = () => frame('Loose dark', 4000, 0, 800, 1000, [
  rect('bg', 4000, 0, 800, 1000, '101828'),
  node('ELLIPSE', 'glow', 4300, 300, 500, 500, { fills: solid('7A5AF8'), effects: [{ type: 'LAYER_BLUR', visible: true, radius: 120 }] }),
  rect('hero', 4040, 40, 720, 300, null, { fills: photo }),
  text('Title on a photo', 4080, 160, 400, 60, 40, { hex: 'FFFFFF', weight: 700 }),
  rect('panel', 4040, 380, 720, 200, '1D2939'),
  text('Panel heading', 4064, 400, 300, 36, 24, { hex: 'FFFFFF', weight: 700 }),
  text('White text on a dark panel stays white.', 4064, 450, 600, 24, 16, { hex: 'E4E7EC' }),
  text('SIDE', 4040, 640, 20, 60, 14, { hex: 'FFFFFF', rotate: true }),
], { fills: [] });

const failures = [];
async function check(name, frames, options, verify) {
  try {
    const result = await run(frames, options);
    if (process.argv[2]) {
      mkdirSync(process.argv[2], { recursive: true });
      writeFileSync(`${process.argv[2]}/${name}.docx`, result.bytes);
    }
    verify?.(result);
    console.log(`ok   ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`FAIL ${name}: ${e.message}`);
  }
}

await check('landing', [landing()], {}, ({ xml, pictures }) => {
  assert.match(paragraphWith(xml, 'Design once'), /Heading1.*w:jc w:val="center"/s);
  assert.equal(count(xml, /w:fill="EEF3FF"/g), 3, 'three shaded cards');
  assert.match(xml, /w:fill="2459D6"/, 'button colour');
  assert.match(paragraphWith(xml, 'Get started'), /w:jc w:val="center"/);
  const cards = xml.match(/<w:tbl>(?:(?!<\/w:tbl>).)*w:fill="EEF3FF".*?<\/w:tbl>/s)[0];
  const grid = [...cards.matchAll(/<w:gridCol w:w="(\d+)"/g)].map((m) => Number(m[1]));
  assert.equal(grid.length, 5, 'cards and the gaps between them');
  assert.ok(grid[1] > 200 && grid[3] > 200, `gaps kept: ${grid}`);
  assert.equal(Object.keys(pictures).length, 4);
  assert.equal(count(xml, /wp:anchor|w:framePr|txbxContent/g), 0, 'nothing floats');
});
await check('note', [note()], {}, ({ xml }) => {
  assert.equal(count(xml, /<w:tbl>/g), 1, 'one real table');
  assert.equal(count(xml, /<w:tr>/g), 3);
  assert.equal(count(xml, /<w:tc>/g), 9);
  assert.equal(count(xml, /w:fill="DDE8FF"/g), 3, 'header row shaded');
  assert.equal(count(xml, /<w:numPr>/g), 4, 'four list items');
  assert.match(xml, /<w:pgSz w:w="11906" w:h="16838"/);
  assert.ok(!xml.includes('•'), 'typed bullet removed');
  assert.match(xml, /বর্তমান/);
});
await check('loose', [loose()], {}, ({ xml, notes, pictures }) => {
  assert.match(xml, /<w:background w:color="101828"/);
  assert.match(xml, /w:fill="1D2939"/);
  assert.equal(Object.keys(pictures).length, 2, 'hero and rotated label');
  assert.ok(notes.some((n) => n.includes('rotated')) && notes.some((n) => n.includes('decorative')));
});
await check('mixed-backgrounds', [landing(), note(), loose()], {}, ({ xml }) => {
  assert.equal(count(xml, /<w:sectPr/g), 3);
  assert.match(xml, /w:fill="101828"/);
});
await check('match-frame', [landing()], { page: 'frame', readable: false, headings: false }, ({ xml }) => {
  assert.match(xml, /<w:pgSz w:w="21600" w:h="22500"/);
  assert.ok(!xml.includes('Heading1'));
});
await check('empty', [frame('Empty', 0, 0, 300, 200, [])], {}, ({ xml }) => assert.match(xml, /<w:p>/));
process.exitCode = failures.length ? 1 : 0;
