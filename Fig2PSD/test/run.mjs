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
  assert.ok(near(a.opacity, 0.5, 0.005) && near(a.fillOpacity, 0.5, 0.005) && a.blendMode === 'multiply');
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
  assert.deepEqual([s.lineWidth.value, s.lineAlignment, s.lineJoinType, s.opacity], [5, 'outside', 'round', 1]);
  assert.deepEqual(s.content.opacityStops.map((o) => o.opacity), [0.5, 0.5]);
  assert.deepEqual(s.lineDashSet.map((d) => d.value), [2, 1]);
  const sides = find(psd, 'Sides');
  assert.deepEqual(sides.children.map((l) => l.name), ['Fill', 'Stroke']);
  assert.ok(!sides.children[1].vectorStroke && sides.children[1].vectorFill);
  const line = find(psd, 'Line');
  assert.ok(line.vectorMask.paths[0].open && line.vectorStroke.fillEnabled === false && painted(line.imageData));
  assert.ok(find(psd, 'Arrow').vectorFill && !find(psd, 'Arrow').vectorStroke);
});
// ---- Strokes on shapes, live shapes and opacity -------------------------------

const K = 0.5522847498;
const oval = (w, h) => [{ windingRule: 'NONZERO', data: `M ${w} ${h / 2} C ${w} ${(h / 2) * (1 + K)} ${(w / 2) * (1 + K)} ${h} ${w / 2} ${h} C ${(w / 2) * (1 - K)} ${h} 0 ${(h / 2) * (1 + K)} 0 ${h / 2} C 0 ${(h / 2) * (1 - K)} ${(w / 2) * (1 - K)} 0 ${w / 2} 0 C ${(w / 2) * (1 + K)} 0 ${w} ${(h / 2) * (1 - K)} ${w} ${h / 2} Z` }];
const ellipse = (name, x, y, w, h, hex, props = {}) => node('ELLIPSE', name, x, y, w, h, { fills: hex ? [solid(hex)] : [], fillGeometry: oval(w, h), ...props });
const SIDES = [{ windingRule: 'NONZERO', data: 'M 0 0 L 50 0 L 50 4 L 0 4 Z' }]; // what Figma gives for an outlined stroke
const line = (props = {}) => ({ strokes: [solid('000000')], strokeWeight: 4, strokeGeometry: SIDES, ...props });
const canvas = (...kids) => frame('F', 0, 0, 800, 800, kids);
/** One layer with both parts, or only a stroke. */
const isOne = (psd, name, filled = true) => {
  const l = find(psd, name);
  assert.ok(!l.children && l.vectorStroke?.strokeEnabled, `${name} is one shape with a stroke`);
  assert.equal(l.vectorStroke.fillEnabled, filled, `${name} fill`);
  return l;
};
const origin = (l) => l.vectorOrigination?.keyDescriptorList[0];
const boxOf = (l) => ['left', 'top', 'right', 'bottom'].map((k) => origin(l).keyOriginShapeBoundingBox[k].value);
const radiiOf = (l) => ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'].map((k) => origin(l).keyOriginRRectRadii[k].value);

await check('an ordinary stroke profile stays attached, other profiles and brushes do not', async () => {
  const { psd } = await run([canvas(
    rect('Uniform', 0, 0, 50, 50, 'FF0000', line({ variableWidthStrokeProperties: { widthProfile: 'UNIFORM' } })),
    rect('Wedge', 100, 0, 50, 50, 'FF0000', line({ variableWidthStrokeProperties: { widthProfile: 'WEDGE' } })),
    rect('Basic', 200, 0, 50, 50, 'FF0000', line({ variableWidthStrokeProperties: null, complexStrokeProperties: { type: 'BASIC' } })),
    rect('Brush', 300, 0, 50, 50, 'FF0000', line({ complexStrokeProperties: { type: 'BRUSH' } })),
  )]);
  isOne(psd, 'Uniform');
  isOne(psd, 'Basic');
  for (const name of ['Wedge', 'Brush']) {
    assert.deepEqual(find(psd, name).children.map((l) => [l.name, !!l.vectorStroke, !!l.vectorOrigination]), [['Fill', false, true], ['Stroke', false, false]]);
  }
});
await check('rectangles and circles keep solid and gradient strokes at every position', async () => {
  const kinds = { INSIDE: 'inside', CENTER: 'center', OUTSIDE: 'outside' }, kids = [];
  for (const align of Object.keys(kinds)) {
    for (const [kind, paint] of [['solid', solid('000000')], ['gradient', gradient('GRADIENT_LINEAR', RIGHT)]]) {
      const look = line({ strokeAlign: align, strokes: [paint] });
      kids.push(rect(`Rect ${align} ${kind}`, 100, 100, 50, 50, 'FFE08A', look), ellipse(`Circle ${align} ${kind}`, 100, 100, 50, 50, 'FFE08A', look));
      kids.push(rect(`Rect ${align} ${kind} only`, 100, 100, 50, 50, null, look), ellipse(`Circle ${align} ${kind} only`, 100, 100, 50, 50, null, { ...look, fillGeometry: [] }));
    }
  }
  const { psd, warnings } = await run([canvas(...kids)]);
  assert.deepEqual(warnings, []);
  assert.equal(psd.children.length, kids.length);
  for (const l of psd.children) {
    isOne(psd, l.name, !l.name.endsWith('only'));
    const s = l.vectorStroke, [shape, align] = l.name.split(' ');
    assert.deepEqual([s.lineAlignment, s.lineWidth.value, s.opacity], [kinds[align], 4, 1]);
    assert.equal(s.content.type, l.name.includes('gradient') ? 'solid' : 'color', `${l.name}: content`);
    assert.equal(origin(l).keyOriginType, shape === 'Rect' ? 1 : 5);
    assert.ok(nearAll(boxOf(l), [100, 100, 150, 150]), `${l.name}: ${boxOf(l)}`);
  }
  assert.equal(find(psd, 'Circle INSIDE solid only').vectorMask.paths[0].knots.length, 4);
  // The gradient runs over the path's box. Outside, the stroke reaches further and the ends are held.
  const stops = (name) => find(psd, name).vectorStroke.content.colorStops.map((s) => s.location);
  assert.ok(nearAll(stops('Rect INSIDE gradient'), [0, 1], 0.001));
  assert.ok(nearAll(stops('Rect OUTSIDE gradient'), [0, 4 / 58, 54 / 58, 1], 0.001), `${stops('Rect OUTSIDE gradient')}`);
  const l = find(psd, 'Rect INSIDE gradient');
  assert.ok(pixel(l, 1, 25)[0] > 230 && pixel(l, 48, 25)[2] > 230, 'the preview draws the gradient');
});
await check('vectors, polygons, stars and booleans with a closed outline keep their stroke', async () => {
  const data = [{ windingRule: 'NONZERO', data: 'M 25 0 L 50 50 L 0 50 Z' }];
  const types = ['VECTOR', 'POLYGON', 'STAR', 'BOOLEAN_OPERATION'];
  const { psd } = await run([canvas(...types.map((t) => node(t, t, 0, 0, 50, 50, { fills: [solid('FF0000')], fillGeometry: data, vectorPaths: data, ...line() })))]);
  for (const t of types) assert.ok(!isOne(psd, t).vectorOrigination, `${t} is a plain path`);
});
await check('caps only matter on lines with ends, and a missing join is a mitre', async () => {
  const closed = [{ windingRule: 'NONZERO', data: 'M 0 0 L 50 0 L 50 50 L 0 50 Z' }], open = [{ windingRule: 'NONE', data: 'M 0 0 L 50 0' }];
  const { psd } = await run([canvas(
    rect('Mixed cap', 0, 0, 50, 50, 'FF0000', line({ strokeCap: mixed })),
    rect('Arrow cap', 0, 0, 50, 50, 'FF0000', line({ strokeCap: 'ARROW_LINES' })),
    rect('Round cap', 0, 0, 50, 50, 'FF0000', line({ strokeCap: 'ROUND' })),
    rect('No join', 0, 0, 50, 50, 'FF0000', line({ strokeJoin: undefined })),
    rect('Mixed join', 0, 0, 50, 50, 'FF0000', line({ strokeJoin: mixed })),
    node('VECTOR', 'Closed vector', 0, 0, 50, 50, { fills: [solid('FF0000')], vectorPaths: closed, ...line({ strokeCap: mixed }) }),
    node('VECTOR', 'Open arrow', 0, 0, 50, 0, { vectorPaths: open, ...line({ strokeCap: 'ARROW_LINES' }) }),
    node('VECTOR', 'Open with fill', 0, 0, 50, 50, { fills: [solid('FF0000')], vectorPaths: [{ windingRule: 'NONZERO', data: 'M 0 0 L 50 0 L 50 50' }], ...line() }),
  )]);
  for (const name of ['Mixed cap', 'Arrow cap', 'No join', 'Closed vector']) {
    const s = isOne(psd, name).vectorStroke;
    assert.deepEqual([s.lineCapType, s.lineJoinType], ['butt', 'miter'], name);
  }
  assert.equal(isOne(psd, 'Round cap').vectorStroke.lineCapType, 'round');
  assert.ok(!find(psd, 'Mixed join').children[1].vectorStroke);
  assert.ok(find(psd, 'Open arrow').vectorFill && !find(psd, 'Open arrow').vectorStroke);
  const [fill, stroke] = find(psd, 'Open with fill').children;
  assert.ok(!fill.vectorStroke && stroke.vectorStroke && stroke.vectorMask.paths[0].open && !stroke.vectorOrigination);
});
await check('a clipping frame keeps its stroke on the background unless a child reaches it', async () => {
  const card = (name, kid, more) => frame(name, 100, 100, 100, 100, [kid], { fills: [solid('FFFFFF')], ...line(), ...more });
  const inner = (x, y, w, h, more) => rect('Kid', x, y, w, h, 'FF0000', more);
  const { psd } = await run([canvas(
    card('Clear', inner(120, 120, 60, 60)),
    card('Flush', inner(104, 104, 92, 92)), // right up to the inside edge of the stroke
    card('Touching', inner(103, 120, 60, 60)),
    card('Centre clear', inner(102, 102, 96, 96), { strokeAlign: 'CENTER' }),
    card('Centre touching', inner(101, 102, 96, 96), { strokeAlign: 'CENTER' }),
    card('Outside full', inner(100, 100, 100, 100), { strokeAlign: 'OUTSIDE' }),
    card('Inside the arc', inner(110, 110, 80, 80), { cornerRadius: 20, fillGeometry: [] }), // in the corner's square, but 2 px clear of the stroke
    card('Corner', inner(106, 106, 88, 88), { cornerRadius: 20, fillGeometry: [] }),
    card('Wide side', inner(110, 110, 80, 80, { strokes: [solid('000000')], strokeWeight: mixed, strokeTopWeight: 8, strokeLeftWeight: 0, strokeRightWeight: 0, strokeBottomWeight: 0, strokeAlign: 'OUTSIDE', strokeGeometry: SIDES })),
    card('Open', inner(90, 90, 120, 120), { clipsContent: false }),
  )]);
  for (const name of ['Clear', 'Flush', 'Centre clear', 'Outside full', 'Open', 'Inside the arc']) {
    const g = find(psd, name);
    assert.deepEqual(g.children.map((l) => l.name), ['Fill', 'Kid'], name);
    assert.ok(g.children[0].vectorStroke.fillEnabled && origin(g.children[0]).keyOriginType === (name === 'Inside the arc' ? 2 : 1));
  }
  for (const name of ['Touching', 'Centre touching', 'Corner', 'Wide side']) {
    const layers = find(psd, name).children;
    assert.deepEqual([layers[0].name, layers.at(-1).name, layers.length], ['Fill', 'Stroke', 3], name);
    assert.ok(!layers[0].vectorStroke && layers[2].vectorStroke.fillEnabled === false && origin(layers[2]), `${name}: a live stroke on top`);
  }
});
/** Stroke on the background or on top, and is the frame's content masked? */
const clipping = (psd, name) => {
  const g = find(psd, name), fill = g.children[0], top = g.children.at(-1);
  assert.equal(fill.name, 'Fill', name);
  assert.equal(!!fill.vectorStroke, top.name !== 'Stroke', `${name}: exactly one stroke`);
  return [fill.vectorStroke ? 'joined' : 'on top', g.vectorMask ? 'masked' : 'open'];
};
const button = (name, w, h, kids, more) => frame(name, 100, 100, w, h, kids, { fills: [solid('FFFFFF')], strokes: [solid('000000')], fillGeometry: [], ...more });
const label = (x, y, w, h) => text('Label', 100 + x, 100 + y, w, h, [{ characters: 'Label' }], [['Label', 15]]);

await check('pills, avatars and rounded cards are one shape unless a child reaches the real corner', async () => {
  const cases = [
    ['Radius 8', 120, 40, label(16, 10, 88, 20), { cornerRadius: 8 }],
    ['Radius 20', 160, 40, label(24, 10, 112, 20), { cornerRadius: 20 }],
    ['Radius 999', 160, 40, label(24, 10, 112, 20), { cornerRadius: 999 }],
    ['Radius 100', 120, 40, label(24, 10, 72, 20), { cornerRadius: 100 }],
    ['Tight pill', 120, 40, label(16, 10, 88, 20), { cornerRadius: 20 }],
    ['Avatar', 64, 64, label(22, 22, 20, 20), { cornerRadius: 32, strokeWeight: 2 }],
    ['Not clipping', 120, 40, label(16, 10, 88, 20), { cornerRadius: 999, clipsContent: false }],
    ['Smoothed pill', 120, 40, label(16, 10, 88, 20), { cornerRadius: 999, cornerSmoothing: 0.6 }],
    ['One round corner', 100, 100, label(30, 2, 68, 96), { cornerRadius: mixed, topLeftRadius: 30 }],
  ];
  const reaching = [
    // Inside the frame's rounding, so nothing is hidden, but on the 4 px stroke that follows it.
    ['Only the stroke', 100, 100, label(6.5, 6.5, 50, 50), { cornerRadius: 20, strokeWeight: 4 }, 'open'],
    ['Same, smoothed', 100, 100, label(6.5, 6.5, 50, 50), { cornerRadius: 20, strokeWeight: 4, cornerSmoothing: 0.6 }, 'open'],
    ['Full pill', 160, 40, label(3, 3, 154, 34), { cornerRadius: 999 }, 'masked'],
    ['Full avatar', 64, 64, label(2, 2, 60, 60), { cornerRadius: 32, strokeWeight: 2 }, 'masked'],
    ['Full smoothed pill', 160, 40, label(3, 3, 154, 34), { cornerRadius: 999, cornerSmoothing: 0.6 }, 'masked'],
    ...[[2, 2], [38, 2], [38, 38], [2, 38]].map(([x, y], i) => [`Corner ${i}`, 100, 100, label(x, y, 60, 60), { cornerRadius: mixed, [['topLeftRadius', 'topRightRadius', 'bottomRightRadius', 'bottomLeftRadius'][i]]: 30 }, 'masked']),
  ];
  const { psd } = await run([canvas(...[...cases, ...reaching].map(([name, w, h, kid, more]) => button(name, w, h, [kid], more)))]);
  for (const [name] of cases) assert.deepEqual(clipping(psd, name), ['joined', 'open'], name);
  for (const [name, , , , , mask] of reaching) assert.deepEqual(clipping(psd, name), ['on top', mask], name);
  // Alone, the pill is the document: no group or mask, just its background and label.
  const alone = (await run([button('Pill', 160, 40, [label(24, 10, 112, 20)], { cornerRadius: 999 })])).psd;
  assert.deepEqual(alone.children.map((l) => [l.name, !!l.vectorStroke]), [['Fill', true], ['Label', false]]);
  const spilling = (await run([button('Pill', 160, 40, [label(150, 10, 100, 20)], { cornerRadius: 999 })])).psd;
  assert.deepEqual([spilling.children[0].name, !!spilling.children[0].vectorMask, spilling.children[0].children.at(-1).name], ['Pill', true, 'Stroke']);
});
await check('rounded positions do not split a card whose content only touches', async () => {
  const f = Math.fround;
  const cards = (name, pad, more) => Array.from({ length: 300 }, (_, i) => {
    const x = f(10 + i * 1.37), y = f(20 + i * 2.91), kid = text('Label', f(x + pad), f(y + pad), f(120 - 2 * pad), f(80 - 2 * pad), [{ characters: 'Label' }], [['Label', 15]]);
    return frame(`${name} ${i}`, x, y, 120, 80, [kid], { fills: [solid('FFFFFF')], strokes: [solid('000000')], fillGeometry: [], ...more });
  });
  // Padding equal to the radius, then corners exactly on the inside edge of the stroke's 18 px arc.
  const all = [...cards('Card', 16, { cornerRadius: 16 }), ...cards('On the arc', 20 - 18 * Math.SQRT1_2, { cornerRadius: 20, strokeWeight: 2 })];
  const { psd } = await run([canvas(...all)]);
  assert.deepEqual(all.filter((k) => clipping(psd, k.name).join() !== 'joined,open').map((k) => k.name), []);
});
await check('a turned pill is measured along its own sides', async () => {
  const k = Math.SQRT1_2;
  const turned = (x, y, w, h) => ({ absoluteTransform: [[k, -k, 300 + k * (x - y)], [k, k, 300 + k * (x + y)]], absoluteBoundingBox: { x: 300 + k * (x - y - h), y: 300 + k * (x + y), width: k * (w + h), height: k * (w + h) } });
  const pill = (name, x, y, w, h) => button(name, 160, 40, [rect('Kid', 0, 0, w, h, 'FF0000', turned(x, y, w, h))], { cornerRadius: 999, ...turned(0, 0, 160, 40) });
  const { psd } = await run([canvas(pill('Clear', 24, 10, 112, 20), pill('Reaches', 3, 3, 154, 34), pill('Spills', 150, 10, 50, 20))]);
  assert.deepEqual(['Clear', 'Reaches', 'Spills'].map((name) => clipping(psd, name).join()), ['joined,open', 'on top,masked', 'on top,masked']);
  assert.equal((await run([pill('Alone', 24, 10, 112, 20)])).psd.children[0].name, 'Fill');
});
await check('a child that paints nothing counts only for what is inside it', async () => {
  const kid = (x, y, w, h, more) => rect('Kid', 100 + x, 100 + y, w, h, 'FF0000', more);
  const wrap = (kids, more) => frame('Wrap', 100, 100, 100, 100, kids, { clipsContent: false, ...more });
  const card = (name, child, more) => button(name, 100, 100, [child], { cornerRadius: 16, ...more });
  const hidden = { visible: false };
  const cases = [
    ['Flush wrapper', wrap([kid(16, 16, 68, 68)]), 'joined,open'],
    ['Hidden paint', wrap([kid(16, 16, 68, 68)], { fills: [{ ...solid('FF0000'), ...hidden }, solid('FF0000', 0)], strokes: [{ ...solid('FF0000'), ...hidden }], effects: [{ ...shadow(0, 4, 8), ...hidden }] }), 'joined,open'],
    ['Nested', wrap([groupOf('Inner', 100, 100, 100, 100, [wrap([kid(16, 16, 68, 68)])])]), 'joined,open'],
    ['Empty', wrap([]), 'joined,open'],
    ['Hidden kid', wrap([kid(0, 0, 100, 100, hidden)]), 'joined,open'],
    ['Cut by the wrapper', frame('Wrap', 110, 110, 80, 80, [kid(-50, 20, 300, 20)]), 'joined,open'],
    ['Next slide', wrap([kid(16, 16, 68, 68), kid(100, 16, 68, 68)], { clipsContent: true }), 'joined,open'],
    ['Apart', wrap([kid(45, 8, 10, 10), kid(8, 45, 10, 10)]), 'joined,open', { cornerRadius: 50 }],
    ['Reaches the stroke', wrap([kid(0, 30, 50, 20)]), 'on top,open'],
    ['Reaches the corner', wrap([kid(2, 2, 50, 50)]), 'on top,masked'],
    ['Spills', wrap([kid(50, 30, 100, 20)]), 'on top,masked'],
    ['Cut at the edge', wrap([kid(50, 30, 100, 20)], { clipsContent: true }), 'on top,open'],
    ['Painted', wrap([], { fills: [solid('FF0000')] }), 'on top,masked'],
    ['Stroked', wrap([], { strokes: [solid('FF0000')] }), 'on top,masked'],
    ['Shadow', wrap([kid(16, 16, 68, 68)], { effects: [shadow(0, 4, 8)] }), 'on top,masked'],
    ['Mixed fills', node('VECTOR', 'Kid', 100, 100, 100, 100, { fills: mixed }), 'on top,masked'],
    // Its copies are not among its children, so its own box is all there is to go by.
    ['Repeat', container('TRANSFORM_GROUP', 'Kid', 100, 100, 100, 100, [kid(16, 16, 20, 20)], { fills: [] }), 'on top,masked'],
  ];
  const { psd } = await run([canvas(...cases.map(([name, child, , more]) => card(name, child, more)))]);
  for (const [name, , want] of cases) assert.equal(clipping(psd, name).join(), want, name);
});
await check('a stroke nobody sees does not reach anything', async () => {
  const kid = (stroke) => rect('Kid', 104, 104, 92, 92, 'FF0000', { strokes: [stroke], strokeWeight: 8, strokeAlign: 'OUTSIDE' });
  const { psd } = await run([canvas(
    button('Hidden', 100, 100, [kid({ ...solid('000000'), visible: false })]), button('Clear', 100, 100, [kid(solid('000000', 0))]), button('Seen', 100, 100, [kid(solid('000000'))]),
  )]);
  assert.deepEqual(['Hidden', 'Clear', 'Seen'].map((name) => clipping(psd, name).join()), ['joined,open', 'joined,open', 'on top,masked']);
});
await check('stroke, shadow and blur reach add up, also through wrappers', async () => {
  const kid = (at, more, size = 112 - 2 * at) => rect('Kid', 100 + at, 100 + at, size, 62 - 2 * at, 'FF0000', more);
  const stroke = (w, more) => ({ strokes: [solid('000000')], strokeWeight: w, strokeAlign: 'OUTSIDE', ...more });
  const hard = (d, spread) => ({ effects: [shadow(d, d, 0, spread)] });
  const blur = (radius, more) => ({ type: 'LAYER_BLUR', visible: true, radius, ...more });
  const wrap = (child, more) => groupOf('Wrap', child.absoluteBoundingBox.x, child.absoluteBoundingBox.y, child.width, child.height, [child], more);
  const cases = [
    ['Shadow alone', kid(6, hard(4)), 'joined,open'],
    ['Stroke alone', kid(6, stroke(2)), 'joined,open'],
    ['Exactly up to the stroke', kid(7, { ...stroke(2), ...hard(4) }), 'joined,open'],
    ['Both', kid(6, { ...stroke(2), ...hard(4) }), 'on top,open'], // right up to the edge
    ['Both, past the edge', kid(5, { ...stroke(2), ...hard(4) }), 'on top,masked'],
    ['Thick', kid(8, { ...stroke(4), ...hard(6) }), 'on top,masked'],
    ['Centre', kid(6, { ...stroke(4, { strokeAlign: 'CENTER' }), ...hard(4) }), 'on top,open'],
    ['On the stroke', kid(6.5, { ...stroke(2), ...hard(4) }), 'on top,open'],
    ['Spread', kid(8, { ...stroke(2), ...hard(4, 3) }), 'on top,masked'],
    ['Two shadows', kid(6, { effects: [shadow(4, 4, 0), shadow(2, 2, 0)] }), 'joined,open'], // both fall from the layer, not from each other
    ['Blurred shadow', kid(8, { effects: [shadow(4, 4, 0), blur(4)] }), 'on top,masked'],
    ['Progressive blur', kid(8, { effects: [blur(0, { startRadius: 8 })] }), 'on top,masked'],
    ['Wrapper clear', wrap(kid(7, stroke(2)), hard(4)), 'joined,open'],
    ['Wrapper shadow', wrap(kid(6, stroke(2)), hard(4)), 'on top,open'],
    ['Nested shadows', wrap(wrap(kid(8, stroke(2)), hard(4)), hard(4)), 'on top,masked'],
  ];
  const { psd } = await run([canvas(...cases.map(([name, child]) => button(name, 112, 62, [child])))]);
  for (const [name, , want] of cases) assert.equal(clipping(psd, name).join(), want, name);
});
/** One path around these boxes, like Figma's outlines of letters. */
const letters = (...boxes) => [{ windingRule: 'NONZERO', data: boxes.map(([x0, y0, x1, y1]) => `M ${x0} ${y0} L ${x1} ${y0} L ${x1} ${y1} L ${x0} ${y1} Z`).join(' ') }];
await check('text counts with the lines it really paints', async () => {
  const words = (w, h, baselines, more = {}, characters = baselines.map(() => 'Words').join('\n')) =>
    text('Label', 110, 110, w, h, [{ characters }], baselines.map((y) => ['Words', y]), { textAutoResize: 'NONE', ...more });
  const svg = (w, h, lines) => ({ async exportAsync({ format }) {
    return format === 'PNG' ? png(w, h) : format === 'PDF' ? new TextEncoder().encode('/BaseFont /ArialMT ') : `<svg width="${w}" height="${h}">${lines.map(([t, x, y]) => `<text><tspan x="${x}" y="${y}">${t}</tspan></text>`).join('')}</svg>`;
  } });
  const three = [15, 39, 63];
  const cut = (height, more) => ({ renderBounds: { x: 110, y: 110, width: 60, height: 30 }, ...svg(60, height, [['Words', 0, 12], ['Words', 0, 36], ['Words', 0, 60]]), ...more });
  const cases = [
    ['One line', words(60, 20, [15]), 'joined,open'],
    ['Tall box', words(60, 72, three), 'joined,open', 100],
    ['Three lines', words(60, 20, three), 'on top,masked'],
    ['On the stroke', words(60, 20, [15, 25.5]), 'on top,open'],
    ['From the bottom', words(60, 20, [-33, -9, 15], { textAlignVertical: 'BOTTOM' }), 'on top,masked'],
    // The frame cuts the render bounds too, so only the picture's size and the line distances are left.
    ['Cut', words(60, 20, three, cut(68)), 'on top,masked'],
    ['Cut elsewhere', words(60, 72, three, cut(68)), 'joined,open', 100],
    ['Cut, without lines', words(60, 20, [15], { renderBounds: { x: 110, y: 110, width: 60, height: 30 }, ...svg(60, 68, []) }), 'on top,masked'],
    ['Cut at the side', words(60, 20, [15], { renderBounds: { x: 110, y: 110, width: 110, height: 20 }, ...svg(160, 20, [['Words', 0, 15]]) }), 'on top,masked'],
    ['Letters below', words(60, 20, [15], { fillGeometry: letters([0, 4, 50, 15], [0, 52, 50, 63]) }), 'on top,masked'],
    ['Letters to the side', words(60, 20, [15], { textAutoResize: 'HEIGHT', fillGeometry: letters([0, 4, 115, 15]) }), 'on top,masked'],
    ['Render bounds to the side', words(60, 20, [15], { renderBounds: { x: 110, y: 110, width: 109.5, height: 20 } }), 'on top,open'],
    ['Hugging', words(60, 20, [15], { textAutoResize: 'HEIGHT' }), 'joined,open'],
    ['Largest height', words(60, 20, three, { textAutoResize: 'HEIGHT', maxHeight: 20 }), 'on top,masked'],
    ['Truncation on', words(60, 20, [15], { textTruncation: 'ENDING' }), 'joined,open'],
    // Photoshop gets the full text, so its next line may need the mask, but Figma shows nothing on the stroke.
    ['Truncated', words(60, 20, [15], { textTruncation: 'ENDING' }, 'Words and many more of them'), 'joined,masked'],
  ];
  const { psd, warnings } = await run([canvas(...cases.map(([name, child, , h = 40]) => button(name, 120, h, [child], { cornerRadius: 8 })))]);
  for (const [name, , want] of cases) assert.equal(clipping(psd, name).join(), want, name);
  assert.deepEqual(warnings.map((w) => w.text.split(':')[0]), ['truncated text']);

  // In a hidden frame nothing can be measured.
  const hidden = [['Short', 20, 'Words', 'joined,open'], ['Long', 20, 'Words that need several lines', 'on top,masked'], ['Lines', 20, 'a\nb\nc', 'on top,masked'], ['Long with room', 260, 'Words that need several lines', 'joined,open']];
  const off = groupOf('Off', 100, 100, 400, 400, hidden.map(([name, h, characters]) => button(name, 130, h + 20, [words(100, h, [], { fillGeometry: [] }, characters)])), { visible: false });
  const gone = (await run([canvas(off)])).psd;
  for (const [name, , , want] of hidden) assert.equal(clipping(gone, name).join(), want, name);
});
/** A child of a button or card, placed from the card's corner. */
const at = (x, y, w, h, more) => rect('Kid', 100 + x, 100 + y, w, h, 'FF0000', more);
/** Text in a box that fits `shown`, its visible lines. `characters` is longer if Figma truncates it. */
const copy = (x, y, w, lineHeight, shown, more = {}, characters = shown.join(' ')) => text('Copy', 100 + x, 100 + y, w, lineHeight * shown.length,
  [{ characters, fontSize: lineHeight * 0.7, lineHeight: { unit: 'PIXELS', value: lineHeight } }], shown.map((t, i) => [t, (i + 0.72) * lineHeight]), { textAutoResize: 'HEIGHT', ...more });
const truncated = (x, y, w, lineHeight, lines, more) => copy(x, y, w, lineHeight, Array.from({ length: lines }, (_, i) => (i === lines - 1 ? 'is cut…' : 'Long text')), { textTruncation: 'ENDING', maxLines: lines, ...more }, 'Long text that Figma cuts after the lines it has room for');
await check('truncated text never splits a stroke that its visible lines stay clear of', async () => {
  const cases = [[8, 16], [12, 20], [16, 20], [16, 24], [20, 20], [24, 24], [24, 20]].flatMap(([pad, height]) => [1, 2].map((lines) => [`${pad}/${height} x${lines}`, pad, height, lines]));
  const { psd, doc } = await run([canvas(
    ...cases.map(([name, pad, height, lines]) => button(name, 240, 2 * pad + lines * height, [truncated(pad, pad, 240 - 2 * pad, height, lines)], { cornerRadius: 8 })),
    button('On the stroke', 240, 40, [truncated(12, 22, 216, 20, 1)]), // its visible line runs over the edge
    button('Fixed box', 240, 40, [truncated(12, 10, 216, 20, 1, { textAutoResize: 'TRUNCATE' })]),
  )]);
  // The mask is only there when the next line of the full text could leave the frame.
  for (const [name, pad, height] of cases) assert.equal(clipping(psd, name).join(), pad < height ? 'joined,masked' : 'joined,open', name);
  assert.deepEqual(['On the stroke', 'Fixed box'].map((name) => clipping(psd, name).join()), ['on top,masked', 'joined,masked']);
  assert.ok(flat(doc.layers).filter((l) => l.kind === 'text').every((l) => l.runs[0].text === 'Long text that Figma cuts after the lines it has room for'), 'the full text is kept');
  // Hidden, so Figma exports no lines, but it still shows no more than the box.
  const off = groupOf('Off', 100, 100, 240, 40, [button('Hidden card', 240, 40, [truncated(12, 10, 216, 20, 1)], { cornerRadius: 8 })], { visible: false });
  assert.deepEqual(clipping((await run([canvas(off)])).psd, 'Hidden card'), ['joined', 'masked']);
});
await check('a soft shadow counts where it can really be seen', async () => {
  const card = (name, shadows, pad, radius = 12, kid = [pad, pad, 300 - 2 * pad, 200 - 2 * pad]) => button(name, 300, 200, [at(...kid, { effects: shadows })], { cornerRadius: radius });
  const everyday = [[[0, 2, 4], 12], [[0, 4, 6], 16], [[0, 2, 8], 16], [[0, 4, 8], 16], [[0, 4, 8], 20], [[0, 4, 12], 24], [[0, 10, 15], 32]];
  const other = [
    // Only towards where it falls: clear of the other three sides, and on the stroke at the bottom.
    ['Falls into the room', [shadow(0, 10, 4)], 0, 0, [6, 6, 288, 160], 'joined,open'],
    ['Falls on the stroke', [shadow(0, 10, 4)], 0, 0, [6, 34, 288, 160], 'on top,masked'],
    ['Falls up', [shadow(0, -10, 4)], 0, 0, [6, 6, 288, 160], 'on top,masked'],
    ['Falls left', [shadow(-10, 0, 4)], 0, 0, [6, 20, 260, 160], 'on top,masked'],
    ['Falls right', [shadow(10, 0, 4)], 0, 0, [6, 20, 260, 160], 'joined,open'],
    // Photoshop has no negative spread, so its shadow is 12 px larger and needs the mask that Figma's doesn't.
    ['Shrunk', [shadow(0, 12, 8, -12)], 16, 0, undefined, 'joined,masked'],
    ['Spread', [shadow(0, 0, 4, 12)], 16, 0, undefined, 'on top,masked'],
    ['Faint', [shadow(0, 8, 8, 0, { color: { r: 0, g: 0, b: 0, a: 0.01 } })], 12, 0, undefined, 'joined,open'],
    ['Inner', [shadow(0, 4, 8, 20, { type: 'INNER_SHADOW' })], 12, 12, undefined, 'joined,open'],
  ];
  const { psd } = await run([canvas(...everyday.map(([s, pad]) => card(`${s} in ${pad}`, [shadow(...s)], pad)), ...other.map(([name, s, pad, radius, kid]) => card(name, s, pad, radius, kid)))]);
  for (const [s, pad] of everyday) assert.equal(clipping(psd, `${s} in ${pad}`).join(), 'joined,open', `${s} in ${pad}`);
  for (const [name, , , , , want] of other) assert.equal(clipping(psd, name).join(), want, name);
});
await check('soft shadows are judged by the pixels they draw', async () => {
  // The strongest shadow on the 1 px stroke, and outside the frame, in steps of 255. Blurred here pixel by pixel,
  // because this canvas blurs about 1.4 times as wide as Figma, whose blur of 8 is a standard deviation of 4.
  const W = 120, H = 90, M = 40;
  const profile = (from, size, total, blur) => Array.from({ length: total + 2 * M }, (_, i) => {
    let inside = 0, all = 0;
    for (let d = -2 * blur; d <= 2 * blur; d += 0.25) {
      const weight = Math.exp(-(d * d) / (2 * (blur / 2) ** 2)), p = i + 0.5 - M + d;
      all += weight;
      if (p > from && p < from + size) inside += weight;
    }
    return inside / all;
  });
  const drawn = (kid, [x, y, blur], radius) => {
    const across = profile(kid[0] + x, kid[2], W, blur), down = profile(kid[1] + y, kid[3], H, blur), worst = { stroke: 0, outside: 0 };
    for (let py = 0; py < H + 2 * M; py++) for (let px = 0; px < W + 2 * M; px++) {
      const cx = px + 0.5 - M, cy = py + 0.5 - M, a = 255 * 0.25 * across[px] * down[py];
      const dx = Math.max(radius - cx, cx - (W - radius)), dy = Math.max(radius - cy, cy - (H - radius));
      const depth = radius - (dx > 0 && dy > 0 ? Math.hypot(dx, dy) : Math.max(dx, dy)); // how far inside the outline
      if (depth < 0) worst.outside = Math.max(worst.outside, a);
      else if (depth < 1) worst.stroke = Math.max(worst.stroke, a);
    }
    return worst;
  };
  const cases = [];
  for (const radius of [0, 12, 30]) for (const s of [[0, 2, 4], [0, 4, 8], [6, 4, 12], [-5, 8, 16], [0, -3, 10]]) for (const pad of [4, 6, 8, 9, 10, 11, 12, 13, 14, 16, 18, 24]) {
    const kid = [pad, pad, W - 2 * pad, H - 2 * pad], worst = drawn(kid, s, radius);
    // The plugin measures at the outline and this half a pixel further on, where a sharp shadow can be half
    // as strong. So results right around one step are left out.
    const sure = (v) => v < 0.45 || v > 1.4;
    // The child itself must be clear of the corner, or the shadow decides nothing.
    const clear = (pad >= radius || Math.hypot(radius - pad, radius - pad) < radius - 1.5);
    if (clear && sure(worst.stroke) && sure(worst.outside)) cases.push([`${s} in ${pad} r${radius}`, kid, s, radius, `${worst.stroke > 1 ? 'on top' : 'joined'},${worst.outside > 1 ? 'masked' : 'open'}`]);
  }
  const { psd } = await run([canvas(...cases.map(([name, kid, s, radius]) => button(name, W, H, [at(...kid, { effects: [shadow(...s)] })], { cornerRadius: radius })))]);
  for (const [name, , , , want] of cases) assert.equal(clipping(psd, name).join(), want, name);
  assert.ok(cases.length > 100 && new Set(cases.map((k) => k[4])).size === 3, `${cases.length} cases of all three kinds`);
});
await check('masks, opacity and clips count by what they leave visible', async () => {
  const masked = (mask, ...kids) => groupOf('Masked', 100, 100, 200, 200, [mask, ...kids]);
  const round = (x, y, size, more) => ellipse('Mask', 100 + x, 100 + y, size, size, '000000', { isMask: true, maskType: 'ALPHA', ...more });
  const cases = [
    ['Masked photo', masked(round(16, 16, 60), at(-10, -10, 120, 120)), 'joined,open'],
    ['Vector mask', masked(round(16, 16, 60, { maskType: 'VECTOR', fills: [] }), at(-10, -10, 120, 120)), 'joined,open'],
    ['Masked soft shadow', masked(round(16, 16, 60), at(20, 20, 50, 50, { effects: [shadow(0, 0, 80)] })), 'joined,open'],
    ['Empty mask', masked(round(0, 0, 200, { opacity: 0 }), at(-10, -10, 120, 120)), 'joined,open'],
    ['Photo smaller than its mask', masked(round(-50, -50, 300), at(16, 16, 60, 60)), 'joined,open'],
    ['Mask on the edge', masked(round(-10, 60, 60), at(-50, -50, 300, 300)), 'on top,masked'],
    ['Below the mask', groupOf('Masked', 100, 100, 200, 200, [at(0, 50, 50, 50), round(16, 16, 60), at(-10, -10, 120, 120)]), 'on top,open'],
    ['Hidden mask', masked(round(16, 16, 60, { visible: false }), at(-10, -10, 120, 120)), 'on top,masked'],
    ['Opacity 0', at(-10, -10, 300, 300, { opacity: 0 }), 'joined,open'],
    ['Group at opacity 0', groupOf('Gone', 90, 90, 300, 300, [at(-10, -10, 300, 300)], { opacity: 0 }), 'joined,open'],
    ['Opacity 5%', at(-10, -10, 300, 300, { opacity: 0.05 }), 'on top,masked'],
    // Scrolled out of view: nothing of it is on the stroke, but the PSD needs the mask to hide it.
    ['Below the fold', at(16, 210, 168, 40), 'joined,masked'],
  ];
  const { psd } = await run([canvas(...cases.map(([name, kid]) => button(name, 200, 200, [kid], { cornerRadius: 12 })), button('Direct', 200, 200, [round(16, 16, 60), at(-10, -10, 120, 120)], { cornerRadius: 12 }))]);
  for (const [name, , want] of cases) assert.equal(clipping(psd, name).join(), want, name);
  assert.equal(clipping(psd, 'Direct').join(), 'joined,open');
});
await check('a mask never cuts a stroke that joined its background', async () => {
  const fold = () => at(20, 110, 60, 40), card = (name, strokeAlign, kid = fold(), more) => button(name, 100, 100, [kid], { strokeWeight: 6, strokeAlign, cornerRadius: 16, ...more });
  const nodes = () => [card('Inside', 'INSIDE'), card('Centre', 'CENTER'), card('Outside', 'OUTSIDE'), card('Outside, covered', 'OUTSIDE', at(-10, -10, 120, 120)), card('Centre, covered', 'CENTER', at(-10, -10, 120, 120))];
  const { psd } = await run([canvas(...nodes())]);
  assert.deepEqual(clipping(psd, 'Inside'), ['joined', 'masked']);
  for (const name of ['Centre', 'Outside', 'Outside, covered', 'Centre, covered']) {
    const g = find(psd, name), joined = name !== 'Centre, covered';
    assert.ok(!g.vectorMask && !!g.children[0].vectorStroke === joined, name);
    assert.deepEqual(g.children.map((l) => [l.name, !!l.vectorMask && !!l.children]), [['Fill', false], [`${name} content`, true], ...(joined ? [] : [['Stroke', false]])], name);
    assert.deepEqual(find(psd, `${name} content`).children.map((l) => l.name), ['Kid'], name);
  }
  // Exported by itself: the canvas shows a little of an outside stroke next to the rounded corners.
  for (const more of [{}, { opacity: 0.5 }]) {
    const alone = (await run([card('Alone', 'OUTSIDE', at(-10, -10, 120, 120), more)])).psd;
    const layers = more.opacity ? alone.children[0].children : alone.children;
    assert.ok(!more.opacity || (alone.children[0].name === 'Alone' && !alone.children[0].vectorMask));
    assert.deepEqual(layers.map((l) => [l.name, !!l.vectorStroke, !!l.vectorMask && !!l.children]), [['Fill', true, false], ['Alone content', false, true]]);
  }
});
await check('everyday designs: one shape unless something is really on the stroke', async () => {
  const box = (name, x, y, w, h, kids, more) => frame(name, 100 + x, 100 + y, w, h, kids, { fills: [solid('FFFFFF')], strokes: [solid('D0D0D0')], fillGeometry: [], ...more });
  const plain = { fills: [], strokes: [] };
  const everyday = [
    ['Button', 120, 40, [copy(16, 10, 88, 20, ['Save'])], 8, 'joined,open'],
    ['Pill button with icon', 140, 40, [at(16, 12, 16, 16), copy(40, 10, 84, 20, ['Save'])], 999, 'joined,open'],
    ['Icon button', 32, 32, [at(8, 8, 16, 16)], 16, 'joined,open'],
    ['Raised button in a card', 300, 120, [box('Inner', 24, 40, 120, 40, [], { cornerRadius: 8, effects: [shadow(0, 1, 2)] })], 12, 'joined,open'],
    ['Input', 240, 40, [copy(12, 10, 216, 20, ['Name'], { textAutoResize: 'NONE' })], 6, 'joined,open'],
    ['Input with a long value', 240, 40, [truncated(12, 10, 216, 20, 1)], 6, 'joined,masked'],
    ['Textarea with room', 240, 96, [copy(12, 8, 216, 20, ['Some', 'notes'], { textAutoResize: 'NONE' })], 6, 'joined,open'],
    ['Textarea that overflows', 240, 48, [copy(12, 8, 216, 20, ['Some', 'more', 'notes'], { textAutoResize: 'NONE' })], 6, 'on top,masked'],
    ['Card', 320, 160, [copy(16, 16, 288, 24, ['Title']), copy(16, 48, 288, 20, ['Some', 'words', 'here'])], 12, 'joined,open'],
    ['Card with truncated text', 240, 120, [at(16, 16, 208, 40), truncated(16, 64, 208, 20, 2)], 12, 'joined,masked'],
    ['Card of raised cards', 320, 200, [16, 168].map((x) => box('Inner', x, 16, 136, 168, [], { cornerRadius: 8, effects: [shadow(0, 2, 8)] })), 12, 'joined,open'],
    ['Row', 320, 56, [ellipse('Face', 112, 112, 32, 32, 'FFAA00'), truncated(56, 8, 200, 20, 1), at(288, 18, 20, 20)], 8, 'joined,open'],
    ['Avatar with initials', 64, 64, [copy(22, 22, 20, 20, ['AZ'])], 32, 'joined,open'],
    ['Avatar photo', 64, 64, [at(0, 0, 64, 64)], 32, 'on top,masked'],
    ['Image card with padding', 240, 200, [groupOf('Photo', 116, 116, 208, 120, [rect('Mask', 116, 116, 208, 120, '000000', { isMask: true, maskType: 'ALPHA' }), at(-20, 0, 300, 180)]), copy(16, 152, 208, 20, ['Title'])], 12, 'joined,open'],
    ['Full-bleed header image', 240, 200, [at(0, 0, 240, 120), copy(16, 136, 208, 20, ['Title'])], 12, 'on top,masked'],
    ['Header image, square card', 240, 200, [at(0, 0, 240, 120)], 0, 'on top,open'],
    ['Badge inside', 160, 100, [box('Badge', 120, 12, 28, 16, [], { cornerRadius: 8 })], 12, 'joined,open'],
    ['Badge over the edge', 160, 100, [box('Badge', 140, 20, 40, 16, [], { cornerRadius: 8 })], 12, 'on top,masked'],
    ['Divider with margins', 240, 100, [at(16, 50, 208, 1)], 12, 'joined,open'],
    ['Divider from side to side', 240, 100, [at(0, 50, 240, 1)], 12, 'on top,open'],
    ['Divider between the strokes', 240, 100, [at(1, 50, 238, 1)], 12, 'joined,open'],
    // Rows are 40 px, so the third is cut by the bottom edge and the last is out of view.
    ['Scrolled list', 240, 120, [0, 1, 2, 3].map((i) => box('Item', 12, 12 + i * 48, 216, 40, [])), 12, 'on top,masked'],
    ['Scrolled list with rows that end in time', 240, 112, [0, 1, 2, 3].map((i) => box('Item', 12, 12 + i * 52, 216, 36, [])), 12, 'joined,masked'],
    ['List in a padded viewport', 240, 120, [box('View', 12, 12, 216, 96, [0, 1, 2, 3].map((i) => at(12, 12 + i * 48, 216, 40)), plain)], 12, 'joined,open'],
  ];
  const { psd } = await run([canvas(...everyday.map(([name, w, h, kids, cornerRadius]) => button(name, w, h, kids, { cornerRadius })))]);
  for (const [name, , , , , want] of everyday) assert.equal(clipping(psd, name).join(), want, name);
});
await check('turned text is measured along its own lines', async () => {
  // A quarter turn: lines run down the page and the next one is to the left.
  const side = (name, x, h, baselines) => button(name, 120, 100, [text('Label', 100 + x - h, 110, 60, h, [{ characters: baselines.map(() => 'Side').join('\n') }], [], {
    textAutoResize: 'NONE', absoluteTransform: [[0, -1, 100 + x], [1, 0, 110]], absoluteBoundingBox: { x: 100 + x - h, y: 110, width: h, height: 60 }, renderBounds: { x: 100 + x - h, y: 110, width: h, height: 60 },
    async exportAsync({ format }) {
      if (format === 'PNG') return png(h, 60);
      if (format === 'PDF') return new TextEncoder().encode('/BaseFont /ArialMT ');
      return `<svg width="${h}" height="60"><text transform="matrix(0 1 -1 0 ${h} 0)">${baselines.map((y) => `<tspan x="0" y="${y}">Side</tspan>`).join('')}</text></svg>`;
    },
  })]);
  const { psd } = await run([canvas(side('Fits', 60, 20, [15]), side('Spills', 40, 20, [15, 39, 63]), side('Room', 100, 20, [15, 39, 63]))]);
  assert.deepEqual(['Fits', 'Spills', 'Room'].map((name) => clipping(psd, name).join()), ['joined,open', 'on top,masked', 'joined,open']);
});
await check('only the result of a boolean counts, and strokes count the way they are exported', async () => {
  const k = Math.SQRT1_2;
  const open = (more) => node('VECTOR', 'Kid', 110, 135, 80, 0, { vectorPaths: [{ windingRule: 'NONE', data: 'M 0 0 L 80 0' }], strokes: [solid('000000')], strokeWeight: 8, ...more });
  const cutter = () => [rect('A', 112, 112, 16, 16), ellipse('B', 120, 130, 16, 16, 'FF0000')];
  const boolean = (more) => container('BOOLEAN_OPERATION', 'Kid', 112, 112, 16, 16, cutter(), { fills: [solid('FF0000')], ...more });
  const cases = [
    ['Boolean', boolean(), 'joined,open'],
    ['Boolean in a group', groupOf('Wrap', 112, 112, 16, 16, [boolean()]), 'joined,open'],
    ['Large result', boolean({ fillGeometry: letters([0, 0, 16, 34]) }), 'on top,masked'],
    ['Inside on an open line', open({ strokeAlign: 'INSIDE' }), 'on top,open', 39.5],
    ['Inside, past the edge', open({ strokeAlign: 'INSIDE' }), 'on top,masked', 38],
    ['Inside, clear', open({ strokeAlign: 'INSIDE' }), 'joined,open', 41],
    ['Inside on a closed shape', rect('Kid', 110, 110, 80, 28, 'FF0000', { strokes: [solid('000000')], strokeWeight: 8 }), 'joined,open'],
    ['Arrow', open({ strokeWeight: 1, strokeCap: 'ARROW_LINES', strokeGeometry: letters([0, -7, 80, 7]) }), 'on top,masked'],
    // Turned by 45 degrees: the corner of its stroke points at the right edge.
    ['Turned corner', rect('Kid', 0, 0, 20, 20, 'FF0000', { strokes: [solid('000000')], strokeWeight: 4, strokeAlign: 'OUTSIDE', absoluteTransform: [[k, -k, 199 - 5 - 20 * k], [k, k, 106]], absoluteBoundingBox: { x: 194 - 40 * k, y: 106, width: 40 * k, height: 40 * k } }), 'on top,open'],
  ];
  const { psd } = await run([canvas(...cases.map(([name, child, , h = 40]) => button(name, 100, h, [child])))]);
  for (const [name, , want] of cases) assert.equal(clipping(psd, name).join(), want, name);
});
await check('stacked fills and strokes', async () => {
  const fade = gradient('GRADIENT_LINEAR', RIGHT);
  const { psd } = await run([canvas(
    rect('Fills', 0, 0, 50, 50, null, line({ fills: [solid('FF0000'), solid('00FF00')] })),
    rect('Strokes', 0, 0, 50, 50, 'FFFFFF', line({ strokes: [solid('FF0000'), solid('0000FF', 0.25)] })),
    rect('See-through', 0, 0, 50, 50, 'FFFFFF', line({ strokes: [solid('FF0000', 0.5), solid('0000FF', 0.5)] })),
    rect('With gradient', 0, 0, 50, 50, 'FFFFFF', line({ strokes: [solid('FF0000'), fade] })),
    rect('Blended stroke', 0, 0, 50, 50, 'FFFFFF', line({ strokes: [{ ...solid('FF0000'), blendMode: 'MULTIPLY' }] })),
    rect('Blended fill', 0, 0, 50, 50, null, line({ fills: [{ ...solid('FF0000'), blendMode: 'MULTIPLY' }] })),
  )]);
  assert.deepEqual(find(psd, 'Fills').children.map((l) => [l.name, !!l.vectorStroke]), [['Fill 1', false], ['Fill 2', true]]);
  const colour = isOne(psd, 'Strokes').vectorStroke.content;
  assert.deepEqual([colour.type, ...rgbOf(colour.color)], ['color', 191, 0, 64]);
  const mix = isOne(psd, 'See-through').vectorStroke.content;
  assert.deepEqual([rgbOf(mix.colorStops[0].color), mix.opacityStops[0].opacity], [[85, 0, 170], 0.75]);
  assert.deepEqual(find(psd, 'With gradient').children.map((l) => [l.name, l.vectorStroke.fillEnabled, l.vectorStroke.content.type]), [['Fill', true, 'color'], ['Stroke 2', false, 'solid']]);
  assert.deepEqual(find(psd, 'Blended stroke').children.map((l) => l.blendMode), ['normal', 'multiply']);
  assert.deepEqual(find(psd, 'Blended fill').children.map((l) => [l.blendMode, !!l.vectorStroke]), [['multiply', false], ['normal', true]]);
});
await check('a stroke on pixels is a live shape of its own', async () => {
  byImage.set('photo', { getBytesAsync: async () => png(50, 50) });
  const { psd } = await run([canvas(
    rect('Photo', 0, 0, 50, 50, null, line({ fills: [{ type: 'IMAGE', imageHash: 'photo', scaleMode: 'FILL', visible: true, opacity: 1 }] })),
    ellipse('Glow', 100, 0, 50, 50, null, line({ fills: [gradient('GRADIENT_RADIAL', RIGHT)] })),
  )]);
  for (const [name, type] of [['Photo', 1], ['Glow', 5]]) {
    const [fill, stroke] = find(psd, name).children;
    assert.ok(!fill.vectorFill && !fill.vectorOrigination && painted(fill.imageData));
    assert.deepEqual([stroke.vectorStroke.fillEnabled, origin(stroke).keyOriginType], [false, type]);
  }
});
await check('fill and stroke opacity: one layer, each opacity stored once', async () => {
  // Fill, stroke, position: layer opacity, opacity in the fill, opacity in the stroke.
  const cases = [[1, 0.5, 'INSIDE', 1, 1, 0.5], [0.5, 1, 'INSIDE', 1, 0.5, 1], [0.5, 0.5, 'INSIDE', 1, 0.5, 0.5], [0.5, 0.5, 'OUTSIDE', 0.5, 1, 1], [0.5, 0.25, 'OUTSIDE', 0.5, 1, 0.5], [0.5, 1, 'OUTSIDE', 1, 0.5, 1]];
  const named = ([f, s, align], own) => `${f * 100}/${s * 100} ${align} at ${own}`;
  const kids = [1, 0.5].flatMap((own) => cases.map((k) => rect(named(k, own), 100, 100, 50, 50, null, line({ fills: [solid('FF0000', k[0])], strokes: [solid('0000FF', k[1])], strokeAlign: k[2], opacity: own }))));
  const { psd, warnings } = await run([canvas(...kids)]);
  assert.deepEqual(warnings, []);
  const alpha = (content) => (content.type === 'color' ? 1 : content.opacityStops[0].opacity);
  for (const own of [1, 0.5]) {
    for (const k of cases) {
      const l = isOne(psd, named(k, own)), got = [l.opacity, alpha(l.vectorFill), alpha(l.vectorStroke.content), l.vectorStroke.opacity];
      assert.ok(nearAll(got, [own * k[3], k[4], k[5], 1], 0.005), `${l.name}: ${got}`);
      assert.equal(l.fillOpacity, undefined, 'Fill is not used next to a stroke');
    }
  }
  // The shape is away from the origin, where a wrongly placed cut-out would cover the fill.
  const outside = find(psd, '50/100 OUTSIDE at 1');
  assert.deepEqual([[102, 125], [98, 125]].map(([x, y]) => pixel(outside, x - outside.left, y - outside.top).map((v) => Math.round(v / 127))), [[2, 0, 0, 1], [0, 0, 2, 2]]);
  const both = find(psd, '50/50 INSIDE at 1');
  assert.ok(near(pixel(both, 1, 25)[3], 191, 2) && near(pixel(both, 25, 25)[3], 128, 2), 'the overlap is denser');
});
await check('gradient paint opacity: fill stops, stroke stops and their own alpha', async () => {
  const fading = (opacity) => ({ ...gradient('GRADIENT_LINEAR', RIGHT), opacity, gradientStops: [{ position: 0, color: { r: 1, g: 0, b: 0, a: 1 } }, { position: 1, color: { r: 0, g: 0, b: 1, a: 0.5 } }] });
  const { psd } = await run([canvas(
    rect('Both', 0, 0, 50, 50, null, line({ fills: [fading(0.5)], strokes: [fading(0.8)] })),
    rect('Only', 0, 0, 50, 50, null, line({ strokes: [fading(0.5)], opacity: 0.5 })),
  )]);
  const both = isOne(psd, 'Both'), only = isOne(psd, 'Only', false), stops = (c) => c.opacityStops.map((s) => s.opacity);
  assert.ok(both.opacity === 1 && nearAll(stops(both.vectorFill), [0.5, 0.25]) && nearAll(stops(both.vectorStroke.content), [0.8, 0.4]) && both.vectorStroke.opacity === 1);
  assert.ok(near(only.opacity, 0.25, 0.005) && nearAll(stops(only.vectorStroke.content), [1, 0.5]) && only.vectorStroke.opacity === 1);
});
await check('a see-through fill uses Fill, unless a shadow or blend mode depends on it', async () => {
  const half = (name, more) => rect(name, 0, 0, 50, 50, null, { fills: [solid('FF0000', 0.5)], ...more });
  const { psd } = await run([canvas(half('Plain'), half('Faded', { opacity: 0.5 }), half('Shadow', { effects: [shadow(0, 4, 8)] }), half('Burn', { blendMode: 'COLOR_BURN' }), rect('Opaque', 0, 0, 50, 50), rect('Stroke', 0, 0, 50, 50, null, line({ strokes: [solid('000000', 0.5)] })))]);
  for (const [name, opacity, fill] of [['Plain', 1, 0.5], ['Faded', 0.5, 0.5], ['Shadow', 0.5], ['Burn', 0.5], ['Opaque', 1], ['Stroke', 0.5]]) {
    const l = find(psd, name);
    assert.ok(near(l.opacity, opacity, 0.005) && (fill ? near(l.fillOpacity, fill, 0.005) : l.fillOpacity === undefined), `${name}: ${l.opacity}, ${l.fillOpacity}`);
  }
  const bare = await run([frame('F', 0, 0, 100, 100, [half('Painted')], { exportAsync: async () => { throw new Error('no'); } })]);
  assert.ok(near(pixel(bare.psd, 20, 20)[3], 128, 2), 'the painted document uses Fill too');
});
await check('live shapes: type, box and radii', async () => {
  const round = { fillGeometry: [] };
  const kids = () => [
    rect('Square', 10, 20, 60, 40), rect('Equal', 100, 20, 60, 40, 'FF0000', { ...round, cornerRadius: 8 }),
    rect('Unequal', 200, 20, 60, 40, 'FF0000', { ...round, cornerRadius: mixed, topLeftRadius: 2, topRightRadius: 4, bottomRightRadius: 6, bottomLeftRadius: 8, ...line() }),
    rect('Pill', 300, 20, 60, 40, 'FF0000', { ...round, cornerRadius: 999 }),
    ellipse('Circle', 10, 100, 50, 50, 'FF0000', line()), ellipse('Oval', 100, 100, 80, 40, 'FF0000', { arcData: { startingAngle: 0, endingAngle: 2 * Math.PI, innerRadius: 0 } }),
    frame('Card', 200, 100, 80, 60, [], { fills: [solid('FFFFFF')], ...round, cornerRadius: 10 }),
  ];
  const want = { Square: [1, [10, 20, 70, 60]], Equal: [2, [100, 20, 160, 60], [8, 8, 8, 8]], Unequal: [2, [200, 20, 260, 60], [2, 4, 6, 8]], Pill: [2, [300, 20, 360, 60], [20, 20, 20, 20]], Circle: [5, [10, 100, 60, 150]], Oval: [5, [100, 100, 180, 140]], Card: [2, [200, 100, 280, 160], [10, 10, 10, 10]] };
  for (const scale of [1, 2]) {
    const { psd } = await run([canvas(...kids())], { scale });
    for (const [name, [type, box, radii]] of Object.entries(want)) {
      const l = name === 'Card' ? find(psd, 'Card').children[0] : find(psd, name), o = origin(l), times = (list) => list.map((v) => v * scale);
      assert.deepEqual([o.keyOriginType, o.keyOriginResolution, o.keyOriginShapeBoundingBox.top.units, o.keyShapeInvalidated, o.transform, o.keyOriginBoxCorners], [type, 72, 'Pixels', undefined, undefined, undefined], name);
      assert.ok(nearAll(boxOf(l), times(box)), `${name} at ${scale}x: ${boxOf(l)}`);
      if (radii) assert.ok(nearAll(radiiOf(l), times(radii)), `${name} at ${scale}x: ${radiiOf(l)}`);
      else assert.equal(o.keyOriginRRectRadii, undefined);
    }
    for (const name of ['Unequal', 'Circle']) assert.equal(find(psd, name).vectorStroke.lineWidth.value, 4 * scale);
  }
});
await check('turned and flipped boxes stay live with their radii moved; the rest are plain paths', async () => {
  const radii = { cornerRadius: mixed, topLeftRadius: 2, topRightRadius: 4, bottomRightRadius: 6, bottomLeftRadius: 8, fillGeometry: [] };
  const turn = (deg, x, y) => { const a = (deg * Math.PI) / 180; return { absoluteTransform: [[Math.cos(a), -Math.sin(a), x], [Math.sin(a), Math.cos(a), y]] }; };
  const tri = [{ windingRule: 'NONZERO', data: 'M 25 0 L 50 50 L 0 50 Z' }];
  const arc = (more) => ({ arcData: { startingAngle: 0, endingAngle: 2 * Math.PI, innerRadius: 0, ...more } });
  const { psd } = await run([canvas(
    rect('Quarter', 0, 0, 60, 40, 'FF0000', { ...radii, ...turn(90, 200, 100) }),
    rect('Half', 0, 0, 60, 40, 'FF0000', { ...radii, ...turn(180, 200, 100) }),
    rect('Flipped', 0, 0, 60, 40, 'FF0000', { ...radii, absoluteTransform: [[-1, 0, 200], [0, 1, 100]] }),
    ellipse('Turned circle', 0, 0, 50, 50, 'FF0000', turn(30, 200, 100)),
    rect('Turned', 0, 0, 60, 40, 'FF0000', turn(30, 200, 100)), ellipse('Turned oval', 0, 0, 60, 40, 'FF0000', turn(30, 200, 100)),
    rect('Skewed', 0, 0, 60, 40, 'FF0000', { absoluteTransform: [[1, 0.5, 200], [0, 1, 100]] }), ellipse('Skewed circle', 0, 0, 50, 50, 'FF0000', { absoluteTransform: [[1, 0.5, 200], [0, 1, 100]] }),
    ellipse('Arc', 0, 0, 50, 50, 'FF0000', arc({ endingAngle: Math.PI })), ellipse('Ring', 0, 0, 50, 50, 'FF0000', arc({ innerRadius: 0.5 })),
    rect('Smooth', 0, 0, 60, 40, 'FF0000', { cornerRadius: 8, cornerSmoothing: 0.6, fillGeometry: [] }), rect('Smooth square', 0, 0, 60, 40, 'FF0000', { cornerSmoothing: 0.6 }),
    ...['POLYGON', 'STAR', 'VECTOR', 'BOOLEAN_OPERATION'].map((t) => node(t, t, 0, 0, 50, 50, { fills: [solid('FF0000')], fillGeometry: tri })),
    node('LINE', 'LINE', 0, 0, 50, 0, line({ strokeAlign: 'CENTER' })),
    rect('Mismatch', 0, 0, 60, 40, 'FF0000', { fillGeometry: tri }),
  )]);
  for (const [name, box, want] of [['Quarter', [160, 100, 200, 160], [8, 2, 4, 6]], ['Half', [140, 60, 200, 100], [6, 8, 2, 4]], ['Flipped', [140, 100, 200, 140], [4, 2, 8, 6]]]) {
    const l = find(psd, name);
    assert.ok(origin(l).keyOriginType === 2 && nearAll(boxOf(l), box) && nearAll(radiiOf(l), want), `${name}: ${boxOf(l)} / ${radiiOf(l)}`);
  }
  const circle = find(psd, 'Turned circle'), mid = [200 + 25 * (Math.cos(Math.PI / 6) - 0.5), 100 + 25 * (0.5 + Math.cos(Math.PI / 6))];
  assert.ok(origin(circle).keyOriginType === 5 && nearAll(boxOf(circle), [mid[0] - 25, mid[1] - 25, mid[0] + 25, mid[1] + 25]), `${boxOf(circle)}`);
  assert.equal(origin(find(psd, 'Smooth square')).keyOriginType, 1);
  for (const name of ['Turned', 'Turned oval', 'Skewed', 'Skewed circle', 'Arc', 'Ring', 'Smooth', 'POLYGON', 'STAR', 'VECTOR', 'BOOLEAN_OPERATION', 'LINE', 'Mismatch']) {
    assert.ok(find(psd, name).vectorMask && !find(psd, name).vectorOrigination, `${name} is a plain path`);
  }
});
await check('text keeps refusing gradient strokes', async () => {
  const r = await run([textFrame(text('T', 0, 0, 50, 20, [{ characters: 'x' }], [['x', 15]], { strokes: [gradient('GRADIENT_LINEAR', RIGHT)], strokeWeight: 2 }))]);
  assert.ok(find(r.psd, 'T').text && !find(r.psd, 'T').effects);
  warned(r, 'T', /text stroke can't be written/);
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
