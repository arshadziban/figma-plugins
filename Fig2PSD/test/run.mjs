// Runs the real main-thread code against a fake Figma document, writes PSDs the way the UI does,
// reads them back with ag-psd and checks what is stored.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { crc32 } from 'node:zlib';
import { bundle, env, find, flat, lib, near, nearAll, painted, write } from './lib.mjs';

const codeJs = await bundle({ entryPoints: ['src/code.ts'], format: 'iife', target: 'es2017' });

// ---- Fake Figma -------------------------------------------------------------

const mixed = Symbol('mixed');
const all = new Map();
const byImage = new Map();
let nextId = 1;

const rgb = (hex) => ({ r: parseInt(hex.slice(0, 2), 16) / 255, g: parseInt(hex.slice(2, 4), 16) / 255, b: parseInt(hex.slice(4, 6), 16) / 255 });
const solid = (hex, opacity = 1) => ({ type: 'SOLID', color: rgb(hex), opacity, visible: true, blendMode: 'NORMAL' });
const gradient = (type, transform, stops = [['FF0000', 0], ['0000FF', 1]]) => ({
  type, visible: true, opacity: 1, blendMode: 'NORMAL', gradientTransform: transform, gradientStops: stops.map(([hex, position]) => ({ position, color: { ...rgb(hex), a: 1 } })),
});
const RIGHT = [[1, 0, 0], [0, 1, 0]];
const DOWN = [[0, 1, 0], [-1, 0, 1]];
const shadow = (x, y, radius, spread = 0, more = {}) => ({ type: 'DROP_SHADOW', visible: true, color: { r: 0, g: 0, b: 0, a: 0.25 }, offset: { x, y }, radius, spread, blendMode: 'NORMAL', ...more });

function png(w, h, hex = '5A8CF0') {
  const c = env.create(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)));
  const ctx = c.getContext('2d');
  ctx.fillStyle = `#${hex}`;
  ctx.fillRect(0, 0, c.width, c.height);
  return new Uint8Array(c.toBuffer('image/png'));
}

const shown = (n) => n.visible && (!n.parent || shown(n.parent));

/** Coordinates are absolute, which keeps the fixtures easy to read. */
function node(type, name, x, y, width, height, props = {}) {
  const box = { x, y, width, height };
  const n = {
    id: `1:${nextId++}`, type, name, width, height, visible: true, locked: false, opacity: 1, blendMode: 'PASS_THROUGH', effects: [], fills: [], strokes: [], strokeWeight: 1,
    strokeAlign: 'INSIDE', strokeCap: 'NONE', strokeJoin: 'MITER', strokeMiterLimit: 4, dashPattern: [], cornerRadius: 0, strokeGeometry: [],
    fillGeometry: width && height ? [{ windingRule: 'NONZERO', data: `M 0 0 L ${width} 0 L ${width} ${height} L 0 ${height} L 0 0 Z` }] : [],
    absoluteBoundingBox: box, absoluteTransform: [[1, 0, x], [0, 1, y]], exports: [],
    get absoluteRenderBounds() {
      return shown(this) ? props.renderBounds ?? box : null;
    },
    async exportAsync(settings) {
      if (!shown(this)) throw new Error('This node is not visible');
      this.exports.push(settings.format);
      const b = this.absoluteRenderBounds, s = settings.constraint?.value ?? 1;
      return png(b.width * s, b.height * s);
    },
    ...props,
  };
  all.set(n.id, n);
  return n;
}
function container(type, name, x, y, w, h, children, props) {
  const n = node(type, name, x, y, w, h, { children, findAllWithCriteria: () => children.flatMap((c) => (c.type === 'TEXT' ? [c] : c.children ? c.findAllWithCriteria() : [])), ...props });
  for (const c of children) c.parent = n;
  return n;
}
const frame = (name, x, y, w, h, children, props) => container('FRAME', name, x, y, w, h, children, { clipsContent: true, ...props });
const groupOf = (name, x, y, w, h, children, props) => container('GROUP', name, x, y, w, h, children, { fillGeometry: undefined, fills: undefined, strokes: undefined, strokeWeight: undefined, ...props });
const rect = (name, x, y, w, h, hex = '2459D6', props = {}) => node('RECTANGLE', name, x, y, w, h, { fills: hex ? [solid(hex)] : [], ...props });

const PS = { 'Arial Regular': 'ArialMT', 'Arial Bold': 'Arial-BoldMT', 'Inter Regular': 'Inter-Regular' };
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

/** `lines` is what Figma's SVG reports: [text, baseline] pairs, measured from the text box's top left. */
function text(name, x, y, w, h, segments, lines, props = {}) {
  const full = segments.map((s) => ({
    fontName: { family: 'Arial', style: 'Regular' }, fontWeight: s.fontName?.style === 'Bold' ? 700 : 400, fontSize: 16, fills: [solid('111111')], textDecoration: 'NONE', textCase: 'ORIGINAL',
    letterSpacing: { unit: 'PERCENT', value: 0 }, lineHeight: { unit: 'PIXELS', value: 24 }, listOptions: { type: 'NONE' }, ...s,
  }));
  return node('TEXT', name, x, y, w, h, {
    characters: full.map((s) => s.characters).join(''), fills: [solid('111111')], textAutoResize: 'WIDTH_AND_HEIGHT', textAlignHorizontal: 'LEFT', textAlignVertical: 'TOP',
    textTruncation: 'DISABLED', paragraphSpacing: 0, paragraphIndent: 0, hasMissingFont: false, strokeAlign: 'OUTSIDE', getStyledTextSegments: () => full,
    async exportAsync({ format, svgOutlineText }) {
      if (!shown(this)) throw new Error('This node is not visible');
      if (format === 'PDF') return new TextEncoder().encode(`%PDF ${full.map((s) => `/BaseFont /ABCDEF+${PS[`${s.fontName.family} ${s.fontName.style}`]} `).join('')}`);
      if (format === 'PNG') return png(w, h);
      assert.equal(svgOutlineText, false);
      return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" fill="none"><text fill="#111" xml:space="preserve" font-size="16">${lines.map(([t, y2]) => `<tspan x="0" y="${y2}">${esc(t)}</tspan>`).join('')}</text></svg>`;
    },
    ...props,
  });
}

/** Exports like the plugin does and returns one entry per document, read back from its PSD. */
async function run(nodes, { scale = 1, includeHidden = true } = {}) {
  const messages = [];
  // The plugin must not change the document, so every node is read-only while it runs.
  for (const n of all.values()) Object.freeze(n);
  const figma = {
    mixed, showUI() {}, on() {}, currentPage: { selection: nodes },
    ui: { postMessage: (m) => messages.push(structuredClone(m)), resize() {} },
    getNodeByIdAsync: async (id) => all.get(id) ?? null,
    getImageByHash: (hash) => byImage.get(hash) ?? null,
  };
  vm.runInNewContext(codeJs, { figma, __html__: '', console });
  const done = figma.ui.onmessage({ type: 'export', ids: nodes.map((n) => n.id), scale, includeHidden });
  const files = [], warnings = [], images = new Map(), fonts = new Map();
  let at = 0;
  for (let finished = false; !finished;) {
    for (; at < messages.length; at++) {
      const m = messages[at];
      if (m.type === 'error') return { error: m.message, files, messages };
      if (m.type === 'exported') {
        warnings.push(...m.warnings);
        finished = true;
      }
      if (m.type !== 'document') continue;
      assert.equal(messages.slice(at + 1).filter((x) => x.type === 'document').length, 0, 'one document at a time');
      for (const [k, v] of Object.entries(m.images)) images.set(k, v);
      for (const f of lib.resolveFonts(m.fonts)) fonts.set(f.key, f);
      const file = await write(m.doc, { scale, images, psName: (r) => fonts.get(r.fontKey).ps });
      warnings.push(...file.warnings);
      files.push({ ...file, doc: m.doc });
      figma.ui.onmessage({ type: 'next' });
    }
    await new Promise((r) => setImmediate(r));
  }
  await done;
  return { files, warnings, messages, fonts, psd: files[0]?.psd, doc: files[0]?.doc };
}

const failures = [];
async function check(name, verify) {
  try {
    await verify();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`FAIL ${name}: ${e.stack}`);
  }
}
const anchors = (layer, i = 0) => layer.vectorMask.paths[i].knots.map((k) => [k.points[2], k.points[3]].map((v) => Math.round(v * 100) / 100));
const warned = (r, layer, pattern) => assert.ok(r.warnings.some((w) => w.layer === layer && pattern.test(w.text)), `warning for ${layer}: ${JSON.stringify(r.warnings)}`);
const rgbOf = (c) => [c.r, c.g, c.b].map(Math.round);
const pixel = (l, x, y) => [...l.imageData.data.slice((y * l.imageData.width + x) * 4, (y * l.imageData.width + x) * 4 + 4)];

// ---- Structure --------------------------------------------------------------

const page = () => frame('Page', 1000, 500, 400, 300, [
  rect('Back', 1020, 520, 100, 50),
  frame('Card', 1100, 600, 200, 100, [rect('Inner', 1110, 610, 20, 20), groupOf('Icons', 1150, 620, 40, 20, [rect('Dot', 1150, 620, 10, 10)])], { fills: [solid('EEF3FF')] }),
  rect('Secret', 1300, 700, 30, 30, 'FF0000', { visible: false }),
], { fills: [solid('FFFFFF')] });

await check('document size, names, order, nesting and hidden state', async () => {
  const { psd, doc } = await run([page()]);
  assert.deepEqual([psd.width, psd.height], [400, 300]);
  assert.deepEqual(flat(psd.children).map((l) => [l.name, l.depth]), [['Fill', 0], ['Back', 0], ['Card', 0], ['Fill', 1], ['Inner', 1], ['Icons', 1], ['Dot', 2], ['Secret', 0]]);
  assert.deepEqual(flat(psd.children).filter((l) => l.hidden).map((l) => l.name), ['Secret']);
  assert.ok(find(psd, 'Card').children && find(psd, 'Icons').children, 'frames and groups are groups');
  assert.deepEqual(anchors(find(psd, 'Back')), [[20, 20], [120, 20], [120, 70], [20, 70]]);
  assert.ok(doc.composite && painted(psd.imageData), 'composite');
  for (const l of flat(psd.children)) if (!l.children) assert.ok(painted(l.imageData), `${l.name} preview`);
});
await check('2x doubles the document, geometry, strokes, effects and text', async () => {
  const f = frame('Page', 1000, 500, 400, 300, [
    rect('Box', 1010, 520, 50, 40, 'FF0000', { strokes: [solid('000000')], strokeWeight: 3, effects: [shadow(0, 4, 10)] }),
    text('T', 1020, 600, 80, 24, [{ characters: 'Hello' }], [['Hello', 17]]),
  ]);
  const { psd } = await run([f], { scale: 2 });
  assert.deepEqual([psd.width, psd.height], [800, 600]);
  const box = find(psd, 'Box');
  assert.deepEqual(anchors(box)[2], [120, 120]);
  assert.equal(box.vectorStroke.lineWidth.value, 6);
  assert.equal(box.effects.dropShadow[0].distance.value, 8);
  const t = find(psd, 'T').text;
  assert.ok(nearAll(t.transform, [1, 0, 0, 1, 40, 234]), `${t.transform}`);
  assert.deepEqual([t.style.fontSize, t.style.leading], [32, 48]);
});
await check('hidden layers can be left out', async () => {
  const { psd } = await run([page()], { includeHidden: false });
  assert.ok(!flat(psd.children).some((l) => l.name === 'Secret'));
});
await check('locked layers stay locked', async () => {
  const { psd } = await run([frame('F', 0, 0, 100, 100, [rect('L', 0, 0, 10, 10, 'FF0000', { locked: true })])]);
  assert.ok(find(psd, 'L').protected.position);
});
await check('a single layer exports at its render bounds', async () => {
  const r = rect('Lone', 100, 100, 50, 50, 'FF0000', { strokes: [solid('000000')], strokeWeight: 10, strokeAlign: 'OUTSIDE', renderBounds: { x: 90, y: 90, width: 70, height: 70 } });
  const { psd } = await run([r]);
  assert.deepEqual([psd.width, psd.height], [70, 70]);
  assert.deepEqual(anchors(find(psd, 'Lone'))[0], [10, 10]);
});
await check('overflow stays outside the canvas as bleed', async () => {
  const { psd } = await run([frame('F', 0, 0, 100, 100, [rect('Wide', -20, 10, 200, 20)])]);
  assert.deepEqual([find(psd, 'Wide').left, find(psd, 'Wide').right], [-20, 180]);
});

await check('a slot is a group with live text; a repeat is an image that says its text is lost', async () => {
  const words = (name) => text(name, 10, 10, 50, 20, [{ characters: name }], [[name, 15]]);
  const r = await run([frame('F', 0, 0, 100, 100, [
    container('SLOT', 'Slot', 0, 0, 80, 40, [words('Inside')], { clipsContent: true, fills: [solid('EEF3FF')] }),
    container('TRANSFORM_GROUP', 'Repeat', 0, 50, 80, 40, [words('Copy')]),
  ])]);
  assert.deepEqual(find(r.psd, 'Slot').children.map((l) => l.name), ['Fill', 'Inside']);
  assert.equal(find(r.psd, 'Inside').text.text, 'Inside');
  assert.ok(!find(r.psd, 'Repeat').children && painted(find(r.psd, 'Repeat').imageData));
  assert.deepEqual(r.warnings.map((w) => w.layer), ['Repeat']);
  warned(r, 'Repeat', /became an image: transform group.*text can't be edited/);
  const alone = await run([container('SLOT', 'Slot', 0, 0, 80, 40, [words('Inside')], { clipsContent: true })]);
  assert.deepEqual([alone.psd.width, alone.psd.children[0].name], [80, 'Inside'], 'a selected slot is the document');
});
await check('auto layout with the first child on top', async () => {
  const names = (layers) => layers.map((l) => l.name);
  const first = { layoutMode: 'HORIZONTAL', itemReverseZIndex: true }, absolute = { layoutPositioning: 'ABSOLUTE' };
  const box = (name, props) => rect(name, 10, 10, 20, 20, '2459D6', props);
  const { psd } = await run([frame('F', 0, 0, 200, 200, [
    frame('Stack', 0, 0, 100, 100, [box('First'), box('Second'), box('Third')], first),
    frame('Usual', 0, 0, 100, 100, [box('U1'), box('U2')], { ...first, itemReverseZIndex: false }),
    frame('Free', 0, 0, 100, 100, [box('N1'), box('N2')], { ...first, layoutMode: 'NONE' }),
    frame('Pinned', 0, 0, 100, 100, [box('Backdrop', absolute), box('P1'), box('P2'), box('Badge', absolute)], first),
    frame('Masked', 0, 0, 100, 100, [box('Below'), box('Window', { isMask: true, maskType: 'ALPHA' }), box('M1'), box('M2')], first),
  ])]);
  assert.deepEqual(names(find(psd, 'Stack').children), ['Third', 'Second', 'First']);
  assert.deepEqual(names(find(psd, 'Usual').children), ['U1', 'U2']);
  assert.deepEqual(names(find(psd, 'Free').children), ['N1', 'N2']);
  assert.deepEqual(names(find(psd, 'Pinned').children), ['Backdrop', 'P2', 'P1', 'Badge']);
  assert.deepEqual(names(find(psd, 'Masked').children), ['Window (mask)', 'Below']);
  assert.deepEqual(names(find(psd, 'Window (mask)').children), ['M2', 'M1']);
  assert.ok(find(psd, 'Window (mask)').vectorMask);
});

const nested = (levels, look = {}) => {
  let inner = [rect('Deepest', 10, 10, 20, 20)];
  for (let i = levels; i >= 1; i--) inner = [frame(`Level ${i}`, 0, 0, 100, 100, inner, i === levels ? look : {})];
  return frame('Root', 0, 0, 100, 100, inner);
};
await check('groups past the depth limit dissolve, or become an image if they have a look', async () => {
  const max = lib.MAX_GROUP_DEPTH;
  const fits = await run([nested(max)]);
  assert.equal(find(fits.psd, 'Deepest').depth, max);
  assert.deepEqual(fits.warnings, []);
  const plain = await run([nested(max + 2)]);
  assert.equal(find(plain.psd, 'Deepest').depth, max);
  assert.ok(!flat(plain.psd.children).some((l) => l.name === `Level ${max + 1}`));
  warned(plain, `Level ${max + 1}`, /nested more than/);
  const faded = await run([nested(max + 1, { opacity: 0.5 })]);
  const image = find(faded.psd, `Level ${max + 1}`);
  assert.ok(!image.children && painted(image.imageData) && image.opacity === 1);
  warned(faded, `Level ${max + 1}`, /became an image/);
});

// ---- Text -------------------------------------------------------------------

const textFrame = (...kids) => frame('Texts', 0, 0, 600, 400, kids);
await check('point text: content, fonts, sizes, colours, tracking, leading and alignment', async () => {
  const t = text('Title', 100, 50, 200, 48, [
    { characters: 'Plain ', fontSize: 20, letterSpacing: { unit: 'PERCENT', value: 5 } },
    { characters: 'Bold', fontName: { family: 'Arial', style: 'Bold' }, fontSize: 40, fills: [solid('D02020')], letterSpacing: { unit: 'PIXELS', value: 2 }, lineHeight: { unit: 'PERCENT', value: 150 }, textDecoration: 'UNDERLINE' },
    { characters: '\nnext', textCase: 'UPPER', textDecoration: 'STRIKETHROUGH', fontSize: 20 },
  ], [['Plain Bold', 30], ['next', 60]], { textAlignHorizontal: 'CENTER' });
  const { psd, fonts } = await run([textFrame(t)]);
  const got = find(psd, 'Title').text;
  assert.equal(got.text, 'Plain Bold\nnext');
  assert.equal(got.shapeType, 'point');
  assert.ok(nearAll(got.transform, [1, 0, 0, 1, 200, 80]), `${got.transform}`);
  assert.equal(got.paragraphStyle.justification, 'center');
  const s = got.styleRuns.map((r) => ({ length: r.length, ...got.style, ...r.style }));
  assert.deepEqual(s.map((r) => [r.length, r.font.name, r.fontSize, r.tracking, r.leading, r.underline, r.strikethrough, r.fontCaps]), [
    [6, 'ArialMT', 20, 50, 24, false, false, 0], [4, 'Arial-BoldMT', 40, 50, 60, true, false, 0], [5, 'ArialMT', 20, 0, 24, false, true, 2],
  ]);
  assert.deepEqual(rgbOf(s[1].fillColor), [0xd0, 0x20, 0x20]);
  assert.ok([...fonts.values()].every((f) => f.exact));
});
await check('fixed-width text is a box with no added line breaks', async () => {
  const words = 'One two three four five\nSecond paragraph';
  for (const [mode, align, justification] of [['HEIGHT', 'RIGHT', 'right'], ['NONE', 'JUSTIFIED', 'justify-left'], ['TRUNCATE', 'LEFT', 'left']]) {
    const t = text('Body', 100, 50, 120, 72, [{ characters: words }], [['One two three ', 17], ['four five', 41], ['Second paragraph', 65]], { textAutoResize: mode, textAlignHorizontal: align });
    const { psd } = await run([textFrame(t)]);
    const got = find(psd, 'Body').text;
    assert.equal(got.text, words);
    assert.equal(got.shapeType, 'box');
    assert.equal(got.paragraphStyle.justification, justification);
    const top = 17 - lib.BOX_FIRST_BASELINE * 16;
    assert.ok(nearAll(got.transform, [1, 0, 0, 1, 100 - lib.BOX_WIDTH_PAD, 50 + top]), `${got.transform}`);
    assert.ok(nearAll(got.boxBounds, [0, 0, 120 + 2 * lib.BOX_WIDTH_PAD, 72 - top + lib.BOX_HEIGHT_PAD * 24]), `${got.boxBounds}`);
    assert.ok(nearAll([got.left, got.top, got.right, got.bottom], got.boxBounds, 0.01));
  }
});
await check('a box starts from the largest size on its FIRST line', async () => {
  const t = text('Body', 0, 0, 100, 80, [{ characters: 'small words ' }, { characters: 'BIG', fontSize: 40 }], [['small words ', 20], ['BIG', 60]], { textAutoResize: 'HEIGHT' });
  const { psd } = await run([textFrame(t)]);
  assert.ok(near(find(psd, 'Body').text.transform[5], 20 - lib.BOX_FIRST_BASELINE * 16));
});
await check('auto line height uses the measured lines', async () => {
  const auto = { lineHeight: { unit: 'AUTO' } };
  const { psd } = await run([textFrame(
    text('Two', 0, 0, 100, 40, [{ characters: 'a\nb', ...auto }], [['a', 15], ['b', 34.5]]),
    text('One', 0, 100, 100, 20, [{ characters: 'a', ...auto }], [['a', 15]]),
  )]);
  assert.deepEqual([find(psd, 'Two').text.style.autoLeading, find(psd, 'Two').text.style.leading], [false, 19.5]);
  assert.equal(find(psd, 'One').text.style.autoLeading, true);
});
await check('soft line breaks, paragraph spacing and special characters survive', async () => {
  const t = text('Odd', 0, 0, 300, 60, [{ characters: 'a & <b>\u2028বাংলা (x) \\' }], [['a & <b>', 17], ['x', 41]], { paragraphSpacing: 12, paragraphIndent: 8 });
  const { psd } = await run([textFrame(t)]);
  const got = find(psd, 'Odd').text;
  assert.equal(got.text, 'a & <b>\u0003বাংলা (x) \\');
  assert.deepEqual([got.paragraphStyle.spaceAfter, got.paragraphStyle.firstLineIndent], [12, 8]);
});
await check('rotated text keeps its rotation and baseline', async () => {
  // A quarter turn: text runs downwards from (200, 100), with its baseline 17 to the left.
  const t = text('Side', 176, 100, 80, 24, [{ characters: 'Side' }], [], {
    absoluteTransform: [[0, -1, 200], [1, 0, 100]], renderBounds: { x: 176, y: 100, width: 24, height: 80 },
    async exportAsync({ format }) {
      if (format === 'PNG') return png(24, 80);
      if (format === 'PDF') return new TextEncoder().encode('/BaseFont /ArialMT ');
      return '<svg width="24" height="80"><g transform="translate(0 0)"><text transform="matrix(0 1 -1 0 24 0)"><tspan x="0" y="17">Side</tspan></text></g></svg>';
    },
  });
  const { psd } = await run([textFrame(t)]);
  assert.ok(nearAll(find(psd, 'Side').text.transform, [0, 1, -1, 0, 183, 100]), `${find(psd, 'Side').text.transform}`);
});
await check('hidden text is still live text', async () => {
  const { psd, warnings } = await run([textFrame(text('Gone', 10, 10, 100, 24, [{ characters: 'Gone' }], [], { visible: false }))]);
  const l = find(psd, 'Gone');
  assert.ok(l.hidden && l.text.text === 'Gone');
  assert.ok(l.text.transform[5] > 20 && l.text.transform[5] < 34, `${l.text.transform}`);
  assert.deepEqual(warnings, []);
});
await check('text Photoshop cannot hold becomes an image with a warning', async () => {
  const r = await run([textFrame(
    text('Missing', 0, 0, 50, 20, [{ characters: 'x' }], [['x', 15]], { hasMissingFont: true }),
    text('Rainbow', 0, 50, 50, 20, [{ characters: 'x', fills: [gradient('GRADIENT_LINEAR', RIGHT)] }], [['x', 15]]),
  )]);
  for (const name of ['Missing', 'Rainbow']) {
    assert.ok(!find(r.psd, name).text && painted(find(r.psd, name).imageData));
    warned(r, name, /became an image/);
  }
});
await check('text stroke and shadow are layer styles', async () => {
  const { psd } = await run([textFrame(text('Fancy', 0, 0, 50, 20, [{ characters: 'x' }], [['x', 15]], { strokes: [solid('FF0000')], strokeWeight: 2, effects: [shadow(0, 2, 4)] }))]);
  const e = find(psd, 'Fancy').effects;
  assert.deepEqual([e.stroke[0].size.value, e.stroke[0].position, e.dropShadow.length], [2, 'outside', 1]);
});
await check('a text fill\'s opacity does not fade the stroke', async () => {
  const outlined = (name, fills, more) => text(name, 0, 0, 50, 20, [{ characters: 'x', fills }], [['x', 15]], { strokes: [solid('FF0000')], strokeWeight: 2, ...more });
  const r = await run([textFrame(outlined('Outline', []), outlined('Faint', [solid('111111', 0.2)], { opacity: 0.5 }), text('Plain', 0, 0, 50, 20, [{ characters: 'x', fills: [solid('111111', 0.2)] }], [['x', 15]]))]);
  for (const [name, opacity, fill] of [['Outline', 1, 0], ['Faint', 0.5, 0.2]]) {
    const l = find(r.psd, name);
    assert.ok(near(l.opacity, opacity, 0.005) && near(l.fillOpacity, fill, 0.005), `${name}: opacity ${l.opacity}, fill ${l.fillOpacity}`);
    assert.deepEqual([l.text.text, l.effects.stroke[0].opacity, l.effects.stroke[0].enabled], ['x', 1, true]);
  }
  assert.ok(near(find(r.psd, 'Plain').opacity, 0.2, 0.005));
  assert.deepEqual(r.warnings, []);
});
await check('title case only capitalises real word starts', async () => {
  const t = (characters, more) => ({ characters, textCase: 'TITLE', ...more });
  const { psd } = await run([textFrame(text('T', 0, 0, 90, 20, [t('he'), t('llo you', { fontSize: 20 }), t(' and'), t('\nme')], [['x', 15]]))]);
  assert.equal(find(psd, 'T').text.text, 'Hello You And\nMe');
});

// ---- Shapes -----------------------------------------------------------------

await check('paths: rectangle, curve, rotated shape and hole', async () => {
  const f = frame('F', 0, 0, 400, 400, [
    rect('Rect', 10, 20, 30, 40),
    node('VECTOR', 'Curve', 100, 0, 100, 100, { fills: [solid('FF0000')], fillGeometry: [{ windingRule: 'NONZERO', data: 'M 0 0 C 10 0 20 10 20 20 Q 20 50 50 50 L 0 50 Z' }] }),
    rect('Turned', 180, 100, 30, 20, 'FF0000', { absoluteTransform: [[0, -1, 200], [1, 0, 100]] }),
    node('BOOLEAN_OPERATION', 'Ring', 300, 300, 40, 40, { fills: [solid('FF0000')], fillGeometry: [{ windingRule: 'EVENODD', data: 'M 0 0 L 40 0 L 40 40 L 0 40 Z M 10 10 L 30 10 L 30 30 L 10 30 Z' }] }),
  ]);
  const { psd } = await run([f]);
  assert.deepEqual(anchors(find(psd, 'Rect')), [[10, 20], [40, 20], [40, 60], [10, 60]]);
  const k = find(psd, 'Curve').vectorMask.paths[0].knots.map((p) => p.points);
  assert.equal(k.length, 4);
  assert.ok(nearAll(k[0], [100, 0, 100, 0, 110, 0]) && nearAll(k[1], [120, 10, 120, 20, 120, 40]) && nearAll(k[2], [130, 50, 150, 50, 150, 50]), JSON.stringify(k));
  assert.deepEqual(anchors(find(psd, 'Turned')), [[200, 100], [200, 130], [180, 130], [180, 100]]);
  const ring = find(psd, 'Ring');
  assert.deepEqual(ring.vectorMask.paths.map((p) => p.fillRule), ['even-odd', 'even-odd']);
  assert.deepEqual([pixel(ring, 5, 5)[3], pixel(ring, 20, 20)[3]], [255, 0], 'the hole is empty in the preview');
});
await check('solid fill, opacity and blend mode', async () => {
  const { psd } = await run([frame('F', 0, 0, 100, 100, [
    rect('A', 0, 0, 10, 10, null, { fills: [solid('2459D6', 0.5)], opacity: 0.5, blendMode: 'MULTIPLY' }),
    groupOf('G', 0, 0, 10, 10, [rect('B', 0, 0, 10, 10)], { blendMode: 'SCREEN', opacity: 0.4 }),
  ])]);
  const a = find(psd, 'A');
  assert.deepEqual(rgbOf(a.vectorFill.color), [0x24, 0x59, 0xd6]);
  assert.ok(near(a.opacity, 0.25, 0.005) && a.blendMode === 'multiply');
  assert.equal(pixel(a, 5, 5)[3], 255, 'opacity is not baked into the pixels');
  assert.ok(find(psd, 'G').blendMode === 'screen' && near(find(psd, 'G').opacity, 0.4, 0.005));
});
await check('linear gradients keep direction and stops', async () => {
  const { psd } = await run([frame('F', 0, 0, 400, 400, [
    rect('Right', 0, 0, 100, 50, null, { fills: [gradient('GRADIENT_LINEAR', RIGHT)] }),
    rect('Down', 0, 100, 100, 50, null, { fills: [gradient('GRADIENT_LINEAR', DOWN)] }),
    // Handles at 25% and 75% of the width.
    rect('Short', 0, 200, 100, 50, null, { fills: [gradient('GRADIENT_LINEAR', [[2, 0, -0.5], [0, 2, -0.5]])] }),
  ])]);
  const [right, down, short] = ['Right', 'Down', 'Short'].map((n) => find(psd, n));
  assert.ok(near(right.vectorFill.angle, 0) && near(down.vectorFill.angle, -90), `${right.vectorFill.angle} ${down.vectorFill.angle}`);
  assert.deepEqual(rgbOf(right.vectorFill.colorStops[0].color), [255, 0, 0]);
  assert.deepEqual(short.vectorFill.colorStops.map((s) => near(s.location, 0) ? 0 : Math.round(s.location * 100) / 100), [0, 0.25, 0.75, 1]);
  assert.ok(pixel(right, 2, 20)[0] > 240 && pixel(right, 97, 20)[2] > 240, 'preview runs left to right');
  assert.ok(pixel(down, 50, 1)[0] > 240 && pixel(down, 50, 48)[2] > 240, 'preview runs top to bottom');
});
await check('radial gradients are pixels with a vector mask', async () => {
  const circle = [{ windingRule: 'NONZERO', data: 'M 100 50 C 100 77 77 100 50 100 C 22 100 0 77 0 50 C 0 22 22 0 50 0 C 77 0 100 22 100 50 Z' }];
  const { psd } = await run([frame('F', 0, 0, 200, 200, [node('ELLIPSE', 'Ball', 0, 0, 100, 100, { fills: [gradient('GRADIENT_RADIAL', RIGHT)], fillGeometry: circle })])]);
  const ball = find(psd, 'Ball');
  assert.ok(!ball.vectorFill && ball.vectorMask.paths.length === 1);
  assert.ok(pixel(ball, 50, 50)[0] > 240 && pixel(ball, 98, 50)[2] > 230, 'red centre, blue rim');
});
await check('strokes: one shape when simple, outlined when not', async () => {
  const outline = [{ windingRule: 'NONZERO', data: 'M 0 0 L 50 0 L 50 4 L 0 4 Z' }];
  const { psd } = await run([frame('F', 0, 0, 400, 400, [
    rect('Simple', 0, 0, 50, 50, 'FF0000', { strokes: [solid('000000', 0.5)], strokeWeight: 5, strokeAlign: 'OUTSIDE', dashPattern: [10, 5], strokeJoin: 'ROUND' }),
    rect('Sides', 0, 100, 50, 50, 'FF0000', { strokes: [solid('000000')], strokeWeight: mixed, strokeGeometry: outline }),
    node('LINE', 'Line', 0, 200, 50, 0, { strokes: [solid('000000')], strokeAlign: 'CENTER', strokeWeight: 2 }),
    node('VECTOR', 'Arrow', 0, 300, 50, 10, { strokes: [solid('000000')], strokeCap: 'ARROW_LINES', strokeGeometry: outline }),
  ])]);
  const s = find(psd, 'Simple').vectorStroke;
  assert.deepEqual([s.lineWidth.value, s.lineAlignment, s.lineJoinType, s.opacity], [5, 'outside', 'round', 0.5]);
  assert.deepEqual(s.lineDashSet.map((d) => d.value), [2, 1]);
  const sides = find(psd, 'Sides');
  assert.deepEqual(sides.children.map((l) => l.name), ['Fill', 'Stroke']);
  assert.ok(!sides.children[1].vectorStroke && sides.children[1].vectorFill);
  const line = find(psd, 'Line');
  assert.ok(line.vectorMask.paths[0].open && line.vectorStroke.fillEnabled === false && painted(line.imageData));
  assert.ok(find(psd, 'Arrow').vectorFill && !find(psd, 'Arrow').vectorStroke);
});
await check('several fills become a named group', async () => {
  const { psd } = await run([frame('F', 0, 0, 100, 100, [rect('Multi', 0, 0, 10, 10, null, { fills: [solid('FF0000'), solid('00FF00', 0.5)] })])]);
  assert.deepEqual(find(psd, 'Multi').children.map((l) => l.name), ['Fill 1', 'Fill 2']);
});
await check('image fills: fill, fit, crop and tile, each image read once', async () => {
  const c = env.create(40, 20), ctx = c.getContext('2d');
  ctx.fillStyle = '#ff0000';
  ctx.fillRect(0, 0, 20, 20);
  ctx.fillStyle = '#0000ff';
  ctx.fillRect(20, 0, 20, 20);
  let reads = 0;
  byImage.set('half', { getBytesAsync: async () => (reads++, new Uint8Array(c.toBuffer('image/png'))) });
  const image = (scaleMode, more = {}) => ({ type: 'IMAGE', imageHash: 'half', scaleMode, visible: true, opacity: 1, ...more });
  const rounded = [{ windingRule: 'NONZERO', data: 'M 10 0 L 40 0 L 40 40 L 0 40 L 0 10 C 0 4 4 0 10 0 Z' }];
  const r = await run([frame('F', 0, 0, 400, 100, [
    rect('Cover', 0, 0, 40, 40, null, { fills: [image('FILL')] }), rect('Contain', 50, 0, 40, 40, null, { fills: [image('FIT')] }),
    rect('Crop', 100, 0, 40, 40, null, { fills: [image('CROP', { imageTransform: [[0.5, 0, 0.5], [0, 1, 0]] })] }), rect('Tile', 150, 0, 80, 40, null, { fills: [image('TILE', { scalingFactor: 1 })] }),
    rect('Rounded', 250, 0, 40, 40, null, { fills: [image('FILL')], fillGeometry: rounded }), rect('Adjusted', 300, 0, 40, 40, null, { fills: [image('FILL', { filters: { exposure: 0.5 } })] }),
  ])]);
  const at = (name, x, y) => pixel(find(r.psd, name), x, y);
  assert.ok(at('Cover', 5, 20)[0] > 200 && at('Cover', 35, 20)[2] > 200);
  assert.ok(at('Contain', 20, 3)[3] === 0 && at('Contain', 5, 20)[0] > 200);
  assert.ok(at('Crop', 5, 20)[2] > 200, 'crop shows the blue half');
  assert.ok(at('Tile', 5, 30)[0] > 200 && at('Tile', 45, 30)[0] > 200 && at('Tile', 75, 5)[2] > 200);
  assert.ok(!find(r.psd, 'Cover').vectorMask && find(r.psd, 'Rounded').vectorMask);
  warned(r, 'Adjusted', /became an image/);
  assert.equal(reads, 1);
});

// ---- Effects ----------------------------------------------------------------

await check('shadow angle, distance, spread and zero blur', async () => {
  const cases = { Down: [0, 10, 8, 0, 90], Up: [0, -10, 8, 0, -90], Right: [10, 0, 8, 0, 180], Left: [-10, 0, 8, 0, 0], Spread: [0, 10, 6, 2, 90], Sharp: [0, 10, 0, 0, 90], Solid: [0, 10, 0, 5, 90] };
  const r = await run([frame('F', 0, 0, 900, 100, [
    ...Object.entries(cases).map(([name, [x, y, blur, spread]], i) => rect(name, i * 100, 20, 50, 50, 'FF0000', { effects: [shadow(x, y, blur, spread)] })),
    rect('Shrunk', 800, 20, 50, 50, 'FF0000', { effects: [shadow(0, 10, 8, -4)] }),
  ])]);
  for (const [name, [, , blur, spread, angle]] of Object.entries(cases)) {
    const s = find(r.psd, name).effects.dropShadow[0], size = blur + spread;
    assert.ok(near(s.angle, angle), `${name} angle ${s.angle}`);
    assert.deepEqual([s.distance.value, s.size.value, s.choke.value, s.useGlobalLight, s.enabled], [10, size, size ? (100 * spread) / size : 0, false, true]);
    assert.ok(near(s.opacity, 0.25));
  }
  assert.deepEqual([find(r.psd, 'Shrunk').effects.dropShadow[0].size.value, find(r.psd, 'Shrunk').effects.dropShadow[0].choke.value], [8, 0]);
  warned(r, 'Shrunk', /negative shadow spread/);
  assert.ok(near(lib.shadowToPhotoshop({ x: Math.cos(Math.PI / 3), y: Math.sin(Math.PI / 3), blur: 0, spread: 0 }).angle, 120), '120 falls down and right');
});
await check('inner shadows, several shadows and shadows on groups', async () => {
  const { psd } = await run([frame('F', 0, 0, 100, 100, [
    rect('Two', 0, 0, 10, 10, 'FF0000', { effects: [shadow(0, 1, 2), shadow(0, 8, 9), shadow(0, 3, 4, 0, { type: 'INNER_SHADOW' })] }),
    groupOf('G', 0, 0, 10, 10, [rect('In', 0, 0, 10, 10)], { effects: [shadow(0, 1, 2)] }),
  ])]);
  const e = find(psd, 'Two').effects;
  assert.deepEqual([e.dropShadow.length, e.innerShadow.length, find(psd, 'G').effects.dropShadow.length], [2, 1, 1]);
});
await check('blur: an image without text, dropped with text', async () => {
  const blur = [{ type: 'LAYER_BLUR', visible: true, radius: 10 }];
  const r = await run([frame('F', 0, 0, 200, 200, [
    rect('Glow', 20, 20, 50, 50, 'FF0000', { effects: blur, opacity: 0.5, blendMode: 'SCREEN', renderBounds: { x: 5, y: 5, width: 80, height: 80 } }),
    frame('Foggy', 0, 100, 100, 50, [text('Keep', 0, 100, 50, 20, [{ characters: 'Keep' }], [['Keep', 15]])], { effects: blur }),
    rect('Glass', 100, 0, 50, 50, 'FF0000', { effects: [{ type: 'BACKGROUND_BLUR', visible: true, radius: 10 }] }),
    rect('Ghost', 150, 0, 50, 50, 'FF0000', { effects: blur, visible: false }),
  ])]);
  const glow = find(r.psd, 'Glow');
  assert.ok(!glow.vectorMask && !glow.effects && glow.opacity === 1 && glow.blendMode === 'screen');
  assert.deepEqual([glow.left, glow.top, pixel(glow, 1, 1)[3]], [5, 5, 255]);
  warned(r, 'Glow', /became an image: layer blur/);
  assert.equal(find(r.psd, 'Keep').text.text, 'Keep');
  warned(r, 'Foggy', /layer blur effect was dropped/);
  assert.ok(find(r.psd, 'Glass').vectorFill);
  warned(r, 'Glass', /background blur was dropped/);
  assert.ok(find(r.psd, 'Ghost').hidden && find(r.psd, 'Ghost').vectorFill, 'a hidden layer stays editable');
});

// ---- Clips and masks --------------------------------------------------------

await check('frames get a vector mask only when they hide something', async () => {
  const { psd } = await run([frame('F', 0, 0, 300, 300, [
    frame('Cuts', 10, 10, 50, 50, [rect('Big', 0, 0, 100, 100)], { strokes: [solid('000000')] }),
    frame('Fits', 100, 10, 50, 50, [rect('Small', 110, 20, 10, 10)]),
    frame('Framed', 200, 10, 50, 50, [rect('Large', 190, 0, 100, 100)], { strokes: [solid('000000')], strokeAlign: 'OUTSIDE' }),
  ])]);
  assert.deepEqual(anchors(find(psd, 'Cuts')), [[10, 10], [60, 10], [60, 60], [10, 60]]);
  assert.equal(find(psd, 'Cuts').children.at(-1).name, 'Stroke', 'a clipping frame strokes over its children');
  assert.ok(!find(psd, 'Fits').vectorMask);
  assert.ok(!find(psd, 'Framed').vectorMask && find(psd, 'Framed content').vectorMask, 'the mask does not cut the outside stroke');
});
await check('a tilted frame clips at its own edges, not at its upright bounds', async () => {
  const k = Math.SQRT1_2, side = 100 * Math.SQRT2;
  // 45 degrees around its top left corner, which is at (200, 100) on the page.
  const turned = (x, y, w, h) => ({ absoluteTransform: [[k, -k, 200 + k * (x - y)], [k, k, 100 + k * (x + y)]], absoluteBoundingBox: { x: 200 + k * (x - y - h), y: 100 + k * (x + y), width: k * (w + h), height: k * (w + h) } });
  const child = (name, x, y) => rect(name, 0, 0, 40, 40, 'FF0000', turned(x, y, 40, 40));
  const tilt = (name, kid, more) => frame(name, 0, 0, 100, 100, [kid], { ...turned(0, 0, 100, 100), ...more });
  const r = await run([frame('F', 0, 0, 400, 400, [tilt('Cuts', child('Out', -20, 30)), tilt('Fits', child('In', 0, 30)), tilt('Open', child('Free', -20, 30), { clipsContent: false })])]);
  const mask = anchors(find(r.psd, 'Cuts')), want = [[200, 100], [200 + side / 2, 100 + side / 2], [200, 100 + side], [200 - side / 2, 100 + side / 2]];
  assert.ok(mask.length === 4 && mask.every((p, i) => nearAll(p, want[i], 0.02)), JSON.stringify(mask));
  assert.ok(!find(r.psd, 'Fits').vectorMask && !find(r.psd, 'Open').vectorMask);
  // Exported by itself, the canvas is the upright bounds, so the canvas edge does not cut it either.
  assert.ok((await run([tilt('Alone', child('Out', -20, 30))])).psd.children[0].vectorMask);
});
await check('an exported frame only needs a mask for its rounded corners', async () => {
  const kids = () => [rect('Photo', 0, 0, 100, 100)];
  assert.equal((await run([frame('Square', 0, 0, 100, 100, kids())])).psd.children[0].name, 'Photo');
  const round = (await run([frame('Round', 0, 0, 100, 100, kids(), { cornerRadius: 20, fillGeometry: [] })])).psd.children[0];
  assert.ok(round.name === 'Round' && round.vectorMask.paths[0].knots.length === 8);
});
await check('masks: paths for plain shapes, pixels for the rest', async () => {
  const blank = async () => new Uint8Array(env.create(40, 40).toBuffer('image/png'));
  const { psd } = await run([frame('F', 0, 0, 400, 100, [
    groupOf('Vector', 0, 0, 100, 100, [rect('Window', 10, 10, 20, 20, '000000', { isMask: true, maskType: 'ALPHA' }), rect('Art', 0, 0, 50, 50), rect('Art 2', 0, 0, 50, 50)]),
    groupOf('Alpha', 100, 0, 100, 100, [
      rect('Under', 100, 0, 5, 5), rect('Fade', 100, 0, 40, 40, null, { isMask: true, maskType: 'ALPHA', exportAsync: blank, fills: [{ ...gradient('GRADIENT_LINEAR', RIGHT), gradientStops: [{ position: 0, color: { r: 0, g: 0, b: 0, a: 1 } }, { position: 1, color: { r: 0, g: 0, b: 0, a: 0 } }] }] }),
      rect('Art 3', 100, 0, 50, 50),
    ]),
    groupOf('Luminance', 200, 0, 100, 100, [rect('Grey', 200, 0, 40, 40, '808080', { isMask: true, maskType: 'LUMINANCE', exportAsync: async () => png(40, 40, '808080') }), rect('Art 4', 200, 0, 50, 50)]),
  ])]);
  const vector = find(psd, 'Window (mask)');
  assert.deepEqual(vector.children.map((l) => l.name), ['Art', 'Art 2']);
  assert.deepEqual(anchors(vector), [[10, 10], [30, 10], [30, 30], [10, 30]]);
  assert.deepEqual(find(psd, 'Alpha').children.map((l) => l.name), ['Under', 'Fade (mask)'], 'layers below the mask are not masked');
  const value = (name, x) => find(psd, name).mask.imageData.data[(5 * find(psd, name).mask.imageData.width + x) * 4];
  assert.ok(value('Fade (mask)', 1) > 240 && near(value('Fade (mask)', 20), 128, 8) && value('Fade (mask)', 38) < 20, 'painted here when Figma gives an empty image');
  assert.ok(near(value('Grey (mask)', 20), 128, 2));
});

// ---- Robustness -------------------------------------------------------------

await check('one failing layer does not stop the export', async () => {
  const bad = { get fillGeometry() { throw new Error('boom'); } };
  const broken = (name, more) => Object.defineProperties(rect(name, 0, 0, 10, 10), { ...Object.getOwnPropertyDescriptors(bad), ...Object.getOwnPropertyDescriptors(more ?? {}) });
  const r = await run([frame('F', 0, 0, 100, 100, [
    broken('Rescued'), broken('Lost', { exportAsync: async () => { throw new Error('no image'); } }),
    rect('Garbled', 0, 0, 10, 10, 'FF0000', { fillGeometry: [{ windingRule: 'NONZERO', data: 'M 0 0 W 1 1' }] }), rect('Fine', 0, 0, 10, 10),
  ])]);
  assert.ok(find(r.psd, 'Fine').vectorFill && painted(find(r.psd, 'Rescued').imageData));
  warned(r, 'Rescued', /became an image: boom/);
  warned(r, 'Lost', /left out: boom/);
  assert.ok(!flat(r.psd.children).some((l) => l.name === 'Garbled'));
  warned(r, 'Garbled', /left out: Unsupported path command/);
});
await check('without a picture from Figma the preview is painted from the layers', async () => {
  const f = frame('F', 0, 0, 100, 100, [rect('A', 10, 10, 50, 50, 'FF0000')], { exportAsync: async () => { throw new Error('no'); } });
  const { psd } = await run([f]);
  assert.deepEqual(pixel(psd, 20, 20), [255, 0, 0, 255]);
});
await check('size guard', async () => {
  const big = () => frame('Huge', 0, 0, 9000, 200, []);
  const r = await run([big()], { scale: 2 });
  assert.match(r.error, /Huge would be 18000 × 400 px.*1x/);
  assert.equal(r.files.length, 0);
  assert.match((await run([frame('Vast', 0, 0, 12000, 12000, [])])).error, /too large/);
  assert.equal((await run([big()])).psd.width, 9000);
});
await check('fonts: exact from the PDF, guessed without one', async () => {
  const [exact, guess, upright] = lib.resolveFonts([
    { key: 'a', family: 'Arial', style: 'Bold', italic: false, pdf: new TextEncoder().encode('/FontName /ABCDEF+Arial-BoldMT /FontName /XYZABC+Arial-BoldItalicMT') },
    { key: 'b', family: 'Open Sans', style: 'Semi Bold', italic: false, pdf: null },
    { key: 'c', family: 'Lato', style: 'Regular', italic: false, pdf: new TextEncoder().encode('/BaseFont /Lato-Italic') },
  ]);
  assert.deepEqual([exact.ps, exact.exact, guess.ps, guess.exact, upright.exact], ['Arial-BoldMT', true, 'OpenSans-SemiBold', false, false]);
});
await check('the font report lists only fonts of exported live text', async () => {
  const bold = { characters: 'b', fontName: { family: 'Arial', style: 'Bold' } };
  const page = () => textFrame(
    groupOf('Off', 0, 0, 50, 20, [text('Nested', 0, 0, 50, 20, [{ characters: 'a' }, bold], [])], { visible: false }),
    text('Shown', 0, 0, 50, 20, [{ characters: 'a' }], [['a', 15]]),
  );
  const list = (r) => [...r.fonts.values()].map((f) => [f.ps, f.exact]);
  // The hidden layer comes first, but only the visible one has a PDF to read the name from.
  assert.deepEqual(list(await run([page()], { includeHidden: false })), [['ArialMT', true]]);
  const both = await run([page()]);
  assert.ok(find(both.psd, 'Nested').text);
  assert.deepEqual(list(both).map(([, exact]) => exact), [true, false]);
});
await check('a failed document does not take a shared image with it', async () => {
  byImage.set('shared', { getBytesAsync: async () => png(10, 10, 'FF0000') });
  const photo = () => ({ fills: [{ type: 'IMAGE', imageHash: 'shared', scaleMode: 'FILL', visible: true, opacity: 1 }] });
  const bad = Object.defineProperty(frame('Bad', 0, 0, 20, 20, [], photo()), 'strokeWeight', { get() { throw new Error('boom'); } });
  const r = await run([bad, frame('Good', 0, 0, 20, 20, [], photo()), frame('Again', 0, 0, 20, 20, [], photo())]);
  warned(r, 'Bad', /could not be exported: boom/);
  assert.deepEqual(r.files.map((f) => f.doc.name), ['Good', 'Again']);
  for (const f of r.files) assert.deepEqual(pixel(find(f.psd, 'Fill'), 10, 10), [255, 0, 0, 255]);
  assert.deepEqual(r.messages.filter((m) => m.type === 'document').map((m) => Object.keys(m.images)), [['shared'], []], 'sent once');
});
await check('ZIP: several documents, valid and unique names', async () => {
  const named = (name) => frame(name, 0, 0, 20, 20, [rect('r', 0, 0, 5, 5)]);
  const { files } = await run(['Home', 'home', 'a/b:c*?', '  ', 'পাতা'].map(named));
  assert.equal(files.length, 5);
  const used = new Set();
  const entries = files.map((f) => ({ name: lib.safeName(f.doc.name, used), data: f.bytes }));
  const zip = Buffer.concat(lib.buildZip(entries));
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), 0x06054b50);
  const names = [];
  for (let i = 0, at = zip.readUInt32LE(end + 16); i < zip.readUInt16LE(end + 10); i++) {
    assert.equal(zip.readUInt32LE(at), 0x02014b50);
    const size = zip.readUInt32LE(at + 20), length = zip.readUInt16LE(at + 28), local = zip.readUInt32LE(at + 42);
    names.push(zip.toString('utf8', at + 46, at + 46 + length));
    const data = zip.subarray(local + 30 + zip.readUInt16LE(local + 26), local + 30 + zip.readUInt16LE(local + 26) + size);
    assert.equal(crc32(data), zip.readUInt32LE(at + 16));
    assert.equal(data.toString('latin1', 0, 4), '8BPS');
    at += 46 + length;
  }
  assert.deepEqual(names, ['Home.psd', 'home-2.psd', 'a-b-c-.psd', 'export.psd', 'পাতা.psd']);
});
await check('the exported documents were not changed', async () => {
  // Nodes are frozen in run(), so a write would have thrown and shown up as a failure or warning.
  const r = await run([page()]);
  assert.deepEqual(r.warnings, []);
  assert.ok(Object.isFrozen([...all.values()][0]));
});

// ---- UI protocol ------------------------------------------------------------

await check('ready handshake sends the current selection', async () => {
  const messages = [];
  const f = page();
  const figma = {
    mixed, showUI() {}, on() {}, currentPage: { selection: [f] },
    ui: { postMessage: (m) => messages.push(structuredClone(m)), resize() {} },
    getNodeByIdAsync: async (id) => all.get(id) ?? null,
    getImageByHash: (hash) => byImage.get(hash) ?? null,
  };
  vm.runInNewContext(codeJs, { figma, __html__: '', console });
  messages.length = 0;
  await figma.ui.onmessage({ type: 'ready' });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'selection');
  assert.deepEqual(messages[0].nodes.map((n) => n.name), ['Page']);
});

await check('progress percentages are monotonic across export and font sampling', async () => {
  const doc1 = textFrame(
    text('A', 0, 0, 100, 24, [{ characters: 'Regular' }], [['Regular', 17]]),
    text('B', 0, 30, 100, 24, [{ characters: 'Bold', fontName: { family: 'Arial', style: 'Bold' } }], [['Bold', 17]]),
  );
  const doc2 = frame('Second', 0, 0, 100, 100, [
    text('C', 0, 0, 100, 24, [{ characters: 'Inter', fontName: { family: 'Inter', style: 'Regular' } }], [['Inter', 17]]),
  ]);
  const r = await run([doc1, doc2]);
  const progress = r.messages.filter((m) => m.type === 'progress');
  assert.ok(progress.length >= 5, `expected progress updates including font sampling, got ${progress.length}`);
  assert.ok(progress.some((m) => /Reading font names/.test(m.message)), 'emits font sampling progress');
  for (let i = 0; i < progress.length; i++) {
    assert.equal(typeof progress[i].percent, 'number');
    assert.ok(progress[i].percent >= 0 && progress[i].percent <= 100, `percent in range: ${progress[i].percent}`);
    if (i > 0) assert.ok(progress[i].percent >= progress[i - 1].percent, `monotonic: ${progress[i - 1].percent} -> ${progress[i].percent}`);
  }
  const docs = r.messages.filter((m) => m.type === 'document');
  assert.deepEqual(docs.map((m) => [m.index, m.total]), [[0, 2], [1, 2]]);
});

await check('resize clamps height to 240-640 and ignores invalid values', async () => {
  const sizes = [];
  const figma = {
    mixed, showUI() {}, on() {}, currentPage: { selection: [] },
    ui: { postMessage() {}, resize: (w, h) => sizes.push([w, h]) },
    getNodeByIdAsync: async () => null,
    getImageByHash: () => null,
  };
  vm.runInNewContext(codeJs, { figma, __html__: '', console });
  await figma.ui.onmessage({ type: 'resize', height: 100 });
  await figma.ui.onmessage({ type: 'resize', height: 412.6 });
  await figma.ui.onmessage({ type: 'resize', height: 900 });
  await figma.ui.onmessage({ type: 'resize', height: Number.NaN });
  await figma.ui.onmessage({ type: 'resize', height: Number.POSITIVE_INFINITY });
  await figma.ui.onmessage({ type: 'resize', height: '500' });
  assert.deepEqual(sizes, [[360, 240], [360, 413], [360, 640]]);
});

console.log(failures.length ? `\n${failures.length} failed: ${failures.join(', ')}` : '\nall passed');
process.exitCode = failures.length ? 1 : 0;
