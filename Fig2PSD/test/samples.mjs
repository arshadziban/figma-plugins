// Writes sample PSDs to dist/samples, reads each one back and checks the stored values.
// The magenta guides show where Figma puts things, so an offset in Photoshop is easy to see.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { find, flat, lib, near, nearAll, painted, root, write } from './lib.mjs';

const out = `${root}/dist/samples`;
mkdirSync(out, { recursive: true });

const color = (hex) => ({ r: parseInt(hex.slice(0, 2), 16) / 255, g: parseInt(hex.slice(2, 4), 16) / 255, b: parseInt(hex.slice(4, 6), 16) / 255 });
const base = (name, more = {}) => ({ name, visible: true, locked: false, opacity: 1, blend: 'NORMAL', effects: [], ...more });
const at = (x, y) => [1, 0, 0, 1, x, y];
const outline = (data, matrix = at(0, 0), rule = 'NONZERO') => ({ paths: [{ data, rule }], matrix });
const rect = (x, y, w, h, r = 0) => ({ paths: [lib.roundedRect(w, h, [r, r, r, r])], matrix: at(x, y) });
const solid = (hex) => ({ type: 'solid', color: color(hex) });
const shape = (name, path, hex, more = {}) => ({ ...base(name, more), kind: 'shape', outline: path, ...(hex ? { fill: solid(hex) } : {}), ...(more.fill ? { fill: more.fill } : {}) });
const group = (name, children, more = {}) => ({ ...base(name, { blend: 'PASS_THROUGH', ...more }), kind: 'group', children });
const run = (text, ps, family, style, size, hex = '111111', more = {}) => ({
  text, ps, family, style, fontKey: ps, size, color: color(hex), tracking: 0, lineHeight: size * 1.25, underline: false, strike: false, caps: 'normal', ...more,
});

/** A text layer whose first baseline is given, the way Figma's SVG gives it to the plugin. */
function text(name, x, y, w, h, baseline, runs, more = {}) {
  return {
    ...base(name), kind: 'text', runs, box: false, align: 'LEFT', verticalAlign: 'TOP', paragraphSpacing: 0, paragraphIndent: 0, w, h, matrix: at(x, y),
    svg: `<svg><text><tspan x="0" y="${baseline}">${runs[0].text.split('\n')[0].slice(0, 12).replace(/&/g, '&amp;')}</tspan></text></svg>`, svgMatrix: at(0, 0),
    glyphs: { paths: [], matrix: at(0, 0) }, strokes: [], ...more,
  };
}

const guideLine = (name, x, y, w, h) => shape(name, rect(x, y, w, h), 'FF00C8');
const guideBox = (name, x, y, w, h) => ({
  ...base(name), kind: 'shape', outline: rect(x, y, w, h),
  stroke: { color: color('FF00C8'), opacity: 1, width: 1, align: 'CENTER', cap: 'NONE', join: 'MITER', miterLimit: 4, dashes: [] },
});
const label = (words, x, y, size = 14) => text(`label: ${words}`, x, y, 400, size * 1.25, size * 0.95, [run(words, 'ArialMT', 'Arial', 'Regular', size, '666666')]);
const stroke = (hex, width, align, more = {}) => ({ color: color(hex), opacity: 1, width, align, cap: 'NONE', join: 'MITER', miterLimit: 4, dashes: [], ...more });

let failures = 0;
async function sample(name, width, height, layers, verify) {
  try {
    const doc = { name, width, height, layers: [shape('Paper', rect(0, 0, width, height), 'FFFFFF'), ...layers] };
    const { bytes, psd, warnings } = await write(doc);
    writeFileSync(`${out}/${name}.psd`, bytes);
    assert.deepEqual(warnings, []);
    assert.deepEqual([psd.width, psd.height], [width, height]);
    assert.ok(painted(psd.imageData), 'composite is painted');
    assert.deepEqual(flat(psd.children).map((l) => l.name), flat(doc.layers).map((l) => l.name), 'names and order');
    for (const l of flat(psd.children)) if (!l.children) assert.ok(painted(l.imageData), `${l.name} has a preview`);
    verify(psd);
    console.log(`ok   ${name}.psd`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}: ${e.stack}`);
  }
}

// ---- 01 Point text ---------------------------------------------------------------------------
await sample('01-point-text', 600, 400, [
  text('Left', 300, 30, 200, 50, 38, [run('Left 40', 'ArialMT', 'Arial', 'Regular', 40)]),
  text('Centre', 200, 110, 200, 50, 38, [run('Centre 40', 'ArialMT', 'Arial', 'Regular', 40)], { align: 'CENTER' }),
  text('Right', 100, 190, 200, 50, 38, [run('Right 40', 'ArialMT', 'Arial', 'Regular', 40)], { align: 'RIGHT' }),
  text('Two lines', 300, 270, 200, 80, 24, [run('Times line one\nline two', 'TimesNewRomanPSMT', 'Times New Roman', 'Regular', 24, '1040A0', { lineHeight: 32 })]),
  group('Guides: text starts, centres and ends on x = 300, and sits on the lines', [
    guideLine('x = 300', 300, 20, 1, 360), ...[68, 148, 228, 294, 326].map((y) => guideLine(`baseline ${y}`, 60, y, 480, 1)),
  ]),
], (psd) => {
  for (const [name, justification, y] of [['Left', 'left', 68], ['Centre', 'center', 148], ['Right', 'right', 228]]) {
    const t = find(psd, name).text;
    assert.equal(t.shapeType, 'point');
    assert.equal(t.paragraphStyle.justification, justification);
    assert.ok(nearAll(t.transform, [1, 0, 0, 1, 300, y]), `${name} ${t.transform}`);
    assert.equal(t.style.font.name, 'ArialMT');
  }
  assert.equal(find(psd, 'Two lines').text.style.leading, 32);
  assert.equal(find(psd, 'Two lines').text.text, 'Times line one\nline two');
});

// ---- 02 Box text -----------------------------------------------------------------------------
const WORDS = 'This paragraph has a fixed width, so it should wrap again when its box is resized in Photoshop.';
const boxes = [
  ['Arial 14 left', 'ArialMT', 'Arial', 14, 'LEFT', 'left'], ['Arial 24 centre', 'ArialMT', 'Arial', 24, 'CENTER', 'center'], ['Arial 40 right', 'ArialMT', 'Arial', 40, 'RIGHT', 'right'],
  ['Times 14 left', 'TimesNewRomanPSMT', 'Times New Roman', 14, 'LEFT', 'left'], ['Times 24 centre', 'TimesNewRomanPSMT', 'Times New Roman', 24, 'CENTER', 'center'], ['Times 40 right', 'TimesNewRomanPSMT', 'Times New Roman', 40, 'RIGHT', 'right'],
].map(([name, ps, family, size, align, justification], i) => {
  const lines = { 14: 3, 24: 5, 40: 8 }[size], x = 40 + (i % 3) * 320, y = i < 3 ? 40 : 520;
  return { name, ps, family, size, align, justification, x, y, w: 280, h: lines * size * 1.25, baseline: size * 0.97 };
});
await sample('02-box-text', 1000, 1000, [
  ...boxes.map((b) => text(b.name, b.x, b.y, b.w, b.h, b.baseline, [run(WORDS, b.ps, b.family, 'Regular', b.size)], { box: true, align: b.align })),
  group('Guides: first baseline and Figma text box', boxes.flatMap((b) => [
    guideLine(`first baseline, ${b.name}`, b.x - 10, b.y + b.baseline, b.w + 20, 1), guideBox(`box, ${b.name}`, b.x, b.y, b.w, b.h),
  ])),
], (psd) => {
  for (const b of boxes) {
    const t = find(psd, b.name).text, lead = b.size * 1.25;
    const top = b.baseline - lib.BOX_FIRST_BASELINE * b.size;
    assert.equal(t.shapeType, 'box');
    assert.equal(t.text, WORDS, 'no line breaks added');
    assert.equal(t.paragraphStyle.justification, b.justification);
    assert.ok(nearAll(t.transform, [1, 0, 0, 1, b.x - lib.BOX_WIDTH_PAD, b.y + top]), `${b.name} ${t.transform}`);
    assert.ok(nearAll(t.boxBounds, [0, 0, b.w + 2 * lib.BOX_WIDTH_PAD, b.h - top + lib.BOX_HEIGHT_PAD * lead]), `${b.name} ${t.boxBounds}`);
  }
});

// ---- 03 Mixed styles -------------------------------------------------------------------------
await sample('03-mixed-styles', 700, 360, [
  text('Styles', 40, 40, 620, 110, 34, [
    run('Regular, ', 'ArialMT', 'Arial', 'Regular', 32), run('bold red, ', 'Arial-BoldMT', 'Arial', 'Bold', 32, 'D02020'),
    run('italic green', 'Arial-ItalicMT', 'Arial', 'Italic', 32, '108040'), run('\nand a big ', 'ArialMT', 'Arial', 'Regular', 32), run('blue', 'TimesNewRomanPS-BoldMT', 'Times New Roman', 'Bold', 56, '1040D0'),
  ].map((r) => ({ ...r, lineHeight: 64 }))),
  text('Decoration', 40, 190, 620, 40, 24, [
    run('underline', 'ArialMT', 'Arial', 'Regular', 24, '111111', { underline: true }), run(' strike', 'ArialMT', 'Arial', 'Regular', 24, '111111', { strike: true }),
    run(' all caps', 'ArialMT', 'Arial', 'Regular', 24, '111111', { caps: 'all' }), run(' s p a c e d', 'ArialMT', 'Arial', 'Regular', 24, '111111', { tracking: 200 }),
  ]),
  text('Turned 15 degrees', 60, 260, 400, 40, 24, [run('Turned 15 degrees', 'ArialMT', 'Arial', 'Regular', 24)], { matrix: [Math.cos(Math.PI / 12), Math.sin(Math.PI / 12), -Math.sin(Math.PI / 12), Math.cos(Math.PI / 12), 60, 250] }),
  text('Outline only', 400, 270, 280, 60, 46, [run('Outline', 'Arial-BoldMT', 'Arial', 'Bold', 48)], { fillOpacity: 0, strokes: [stroke('D02020', 2, 'OUTSIDE')] }),
  group('Guides: baselines', [74, 138, 214].map((y) => guideLine(`baseline ${y}`, 20, y, 660, 1))),
], (psd) => {
  const t = find(psd, 'Styles').text;
  assert.deepEqual(t.styleRuns.map((r) => r.length), [9, 10, 12, 11, 4]);
  assert.deepEqual(t.styleRuns.map((r) => (r.style.font ?? t.style.font).name), ['ArialMT', 'Arial-BoldMT', 'Arial-ItalicMT', 'ArialMT', 'TimesNewRomanPS-BoldMT']);
  assert.equal(t.styleRuns[4].style.fontSize, 56);
  const c = t.styleRuns[1].style.fillColor;
  assert.ok(nearAll([c.r, c.g, c.b], [0xd0, 0x20, 0x20], 0.5));
  const d = find(psd, 'Decoration').text.styleRuns.map((r) => r.style);
  assert.ok(d[0].underline && d[1].strikethrough && d[2].fontCaps === 2 && d[3].tracking === 200);
  const o = find(psd, 'Outline only');
  assert.deepEqual([o.opacity, o.fillOpacity, o.effects.stroke[0].opacity], [1, 0, 1]);
  assert.ok(near(find(psd, 'Turned 15 degrees').text.transform[1], Math.sin(Math.PI / 12), 1e-6));
});

// ---- 04 Shapes and strokes -------------------------------------------------------------------
const RING = 'M 0 0 L 120 0 L 120 120 L 0 120 Z M 30 30 L 90 30 L 90 90 L 30 90 Z';
const WAVE = 'M 0 40 C 30 -20 60 -20 90 40 C 120 100 150 100 180 40';
await sample('04-shapes-strokes', 800, 420, [
  shape('Rounded rectangle', rect(40, 40, 160, 120, 24), '2459D6'),
  shape('Hole', outline(RING, at(240, 40), 'EVENODD'), '12A150'),
  shape('Inside stroke 10', rect(400, 40, 120, 120), 'FFE08A', { stroke: stroke('D02020', 10, 'INSIDE') }),
  shape('Centre stroke 10', rect(570, 40, 120, 120), 'FFE08A', { stroke: stroke('D02020', 10, 'CENTER') }),
  shape('Outside stroke 10', rect(60, 230, 120, 120), 'FFE08A', { stroke: stroke('D02020', 10, 'OUTSIDE') }),
  shape('Dashes 18-9, width 6', rect(240, 230, 120, 120), null, { stroke: stroke('111111', 6, 'CENTER', { dashes: [18, 9] }) }),
  shape('Open curve, round caps', outline(WAVE, at(420, 250)), null, { stroke: stroke('7A2BD6', 12, 'CENTER', { cap: 'ROUND', join: 'ROUND' }) }),
  shape('Half transparent', rect(660, 240, 100, 100), '2459D6', { opacity: 0.5 }),
  group('Guides: outlines without stroke', [[400, 40], [570, 40], [60, 230], [240, 230]].map(([x, y]) => guideBox(`box ${x},${y}`, x, y, 120, 120))),
], (psd) => {
  assert.equal(find(psd, 'Rounded rectangle').vectorMask.paths[0].knots.length, 8);
  assert.deepEqual(find(psd, 'Hole').vectorMask.paths.map((p) => [p.knots.length, p.fillRule]), [[4, 'even-odd'], [4, 'even-odd']]);
  for (const [name, align] of [['Inside', 'inside'], ['Centre', 'center'], ['Outside', 'outside']]) {
    const s = find(psd, `${name} stroke 10`);
    assert.equal(s.vectorStroke.lineAlignment, align);
    assert.deepEqual(s.vectorStroke.lineWidth, { units: 'Pixels', value: 10 });
    assert.equal(s.vectorFill.type, 'color');
  }
  const dashed = find(psd, 'Dashes 18-9, width 6').vectorStroke;
  assert.equal(dashed.fillEnabled, false);
  assert.deepEqual(dashed.lineDashSet.map((d) => d.value), [3, 1.5]);
  const curve = find(psd, 'Open curve, round caps');
  assert.ok(curve.vectorMask.paths[0].open && curve.vectorStroke.lineCapType === 'round');
  assert.ok(near(find(psd, 'Half transparent').opacity, 0.5, 0.005));
});

// ---- 05 Gradients ----------------------------------------------------------------------------
const RAMP = [{ position: 0, color: color('E0202A'), alpha: 1 }, { position: 0.5, color: color('FFFFFF'), alpha: 1 }, { position: 1, color: color('1030D0'), alpha: 1 }];
const linear = (x0, y0, x1, y1, stops = RAMP) => ({ type: 'linear', from: { x: x0, y: y0 }, to: { x: x1, y: y1 }, stops });
await sample('05-gradients', 900, 560, [
  label('red left, blue right', 40, 15), shape('Horizontal', rect(40, 40, 240, 160), null, { fill: linear(40, 120, 280, 120) }),
  label('red top, blue bottom', 330, 15), shape('Vertical', rect(330, 40, 240, 160), null, { fill: linear(450, 40, 450, 200) }),
  label('white on the line, red top left', 620, 15), shape('Diagonal', rect(620, 40, 240, 160), null, { fill: linear(620 + 40, 40, 620 + 200, 200) }),
  label('ramp only between the lines', 40, 285), shape('Short handles', rect(40, 310, 240, 160), null, { fill: linear(100, 390, 220, 390) }),
  label('fades to nothing downwards', 330, 285), shape('Transparent', rect(330, 310, 240, 160), null, { fill: linear(450, 310, 450, 470, [RAMP[0], { ...RAMP[0], position: 1, alpha: 0 }]) }),
  label('a flat picture of the diagonal, to compare', 620, 285),
  { ...base('Diagonal, as pixels'), kind: 'pixels', outline: rect(620, 310, 240, 160), fill: linear(660, 310, 820, 470) },
  group('Guides', [
    guideLine('middle of horizontal', 160, 30, 1, 180), guideLine('middle of vertical', 320, 120, 260, 1),
    shape('middle of diagonal', outline('M 819.5 40 L 820.5 40 L 660.5 200 L 659.5 200 Z'), 'FF00C8'),
    guideLine('short start', 100, 300, 1, 180), guideLine('short end', 220, 300, 1, 180),
  ]),
], (psd) => {
  const g = (name) => find(psd, name).vectorFill;
  assert.ok(near(g('Horizontal').angle, 0) && near(g('Vertical').angle, -90) && near(g('Diagonal').angle, -45));
  assert.deepEqual(g('Horizontal').colorStops.map((s) => s.location), [0, 0.5, 1]);
  assert.deepEqual(g('Short handles').colorStops.map((s) => s.location), [0, 0.25, 0.5, 0.75, 1]);
  assert.ok(near(g('Transparent').opacityStops.at(-1).opacity, 0));
  assert.ok(near(g('Diagonal').colorStops[1].location, 0.5, 0.001));
  for (const n of ['Horizontal', 'Diagonal']) assert.ok(g(n).align && g(n).scale === 1);
});

// ---- 06 Shadows ------------------------------------------------------------------------------
const shadow = (x, y, blur, spread = 0, kind = 'drop') => ({ kind, color: color('000000'), opacity: 0.6, x, y, blur, spread, blend: 'NORMAL', behind: false });
const shadows = [
  ['falls down', 0, 20, 12, 0], ['falls up', 0, -20, 12, 0], ['falls right', 20, 0, 12, 0], ['falls left', -20, 0, 12, 0],
  ['down, spread 10', 0, 20, 12, 10], ['up, spread 10', 0, -20, 12, 10], ['right, spread 10', 20, 0, 12, 10], ['left, spread 10', -20, 0, 12, 10],
  ['down and right', 15, 15, 30, 0], ['no blur, right', 20, 0, 0, 0], ['no blur, spread 10', 0, 0, 0, 10], ['inner, from the top', 0, 15, 15, 0, 'inner'],
].map(([name, x, y, blur, spread, kind], i) => ({ name, x, y, blur, spread, kind: kind ?? 'drop', left: 60 + (i % 4) * 220, top: 60 + Math.floor(i / 4) * 200 }));
await sample('06-shadows', 920, 640, shadows.flatMap((s) => [
  shape(s.name, rect(s.left, s.top, 120, 90), 'F2C94C', { effects: [shadow(s.x, s.y, s.blur, s.spread, s.kind)] }),
  label(s.name, s.left - 20, s.top + 122),
]), (psd) => {
  for (const s of shadows) {
    const e = find(psd, s.name).effects[s.kind === 'drop' ? 'dropShadow' : 'innerShadow'][0];
    assert.ok(e.enabled && e.useGlobalLight === false);
    const a = (e.angle * Math.PI) / 180, d = e.distance.value;
    // The angle is where the light is, so the shadow falls the opposite way.
    assert.ok(near(-Math.cos(a) * d, s.x, 0.01) && near(Math.sin(a) * d, s.y, 0.01), `${s.name}: angle ${e.angle}, distance ${d}`);
    assert.ok(near(e.size.value, s.blur + s.spread) && near((e.choke.value * e.size.value) / 100, s.spread, 0.01), `${s.name}: size ${e.size.value}, choke ${e.choke.value}`);
  }
});

// ---- 07 Masks and clipping -------------------------------------------------------------------
const CIRCLE = 'M 160 80 C 160 124.18 124.18 160 80 160 C 35.82 160 0 124.18 0 80 C 0 35.82 35.82 0 80 0 C 124.18 0 160 35.82 160 80 Z';
const stripes = (x, y) => [0, 1, 2, 3, 4].map((i) => shape(`stripe ${i + 1}`, rect(x - 20 + i * 42, y - 20, 24, 200), i % 2 ? '2459D6' : 'D02020'));
await sample('07-masks-clipping', 700, 280, [
  { ...group('Clipped frame', stripes(40, 60)), clip: rect(40, 60, 160, 160, 30) },
  { ...group('Circle mask', stripes(260, 60)), clip: outline(CIRCLE, at(260, 60)) },
  { ...group('Fading mask', stripes(480, 60)), mask: { luminance: false, layers: [shape('fade', rect(480, 60, 160, 160), null, { fill: linear(480, 0, 640, 0, [{ ...RAMP[0], alpha: 1 }, { ...RAMP[0], position: 1, alpha: 0 }]) })] } },
  group('Guides: nothing shows outside these boxes', [guideBox('box 1', 40, 60, 160, 160), guideBox('box 2', 260, 60, 160, 160), guideBox('box 3', 480, 60, 160, 160)]),
], (psd) => {
  assert.equal(find(psd, 'Clipped frame').vectorMask.paths[0].knots.length, 8);
  assert.equal(find(psd, 'Circle mask').vectorMask.paths[0].knots.length, 4);
  const { mask } = find(psd, 'Fading mask');
  const value = (x) => mask.imageData.data[(50 * mask.imageData.width + x) * 4];
  assert.deepEqual([mask.left, mask.top, mask.defaultColor], [480, 60, 0]);
  assert.ok(value(5) > 230 && near(value(80), 128, 6) && value(155) < 20, `fade ${value(5)} ${value(80)} ${value(155)}`);
});

// ---- 08 Nested groups ------------------------------------------------------------------------
const nest = (level) => group(`Level ${level}`, [
  shape(`square ${level}`, rect(20 + level * 18, 20 + level * 18, 440 - level * 36, 440 - level * 36), level % 2 ? '2459D6' : 'FFE08A'), ...(level < lib.MAX_GROUP_DEPTH ? [nest(level + 1)] : []),
]);
await sample('08-nested-groups', 480, 480, [nest(1)], (psd) => {
  const groups = flat(psd.children).filter((l) => l.children);
  assert.deepEqual(groups.map((g) => [g.name, g.depth]), Array.from({ length: lib.MAX_GROUP_DEPTH }, (_, i) => [`Level ${i + 1}`, i]));
});

// ---- 09 Live shapes --------------------------------------------------------------------------
/** What the plugin makes of an upright rectangle or ellipse: a path plus its editable size and corners. */
const liveRect = (x, y, w, h, radii = [0, 0, 0, 0]) => ({ outline: { paths: [lib.roundedRect(w, h, radii)], matrix: at(x, y) }, live: { type: 'rect', box: { x0: x, y0: y, x1: x + w, y1: y + h }, radii } });
const liveOval = (x, y, w, h) => ({ outline: { paths: [lib.ellipsePath(w, h)], matrix: at(x, y) }, live: { type: 'ellipse', box: { x0: x, y0: y, x1: x + w, y1: y + h }, radii: [0, 0, 0, 0] } });
const YELLOW = 'FFE08A', RED = 'D02020', BLUE = '2459D6';
const see = (hex, alpha) => ({ ...solid(hex), alpha });
const TURN = Math.PI / 9;
const items = [
  ['square corners, 120 x 80', (x, y) => liveRect(x, y, 120, 80), { fill: solid(BLUE) }],
  ['radius 16', (x, y) => liveRect(x, y, 120, 80, [16, 16, 16, 16]), { fill: solid(BLUE) }],
  ['radii 0, 10, 20, 30 clockwise', (x, y) => liveRect(x, y, 120, 80, [0, 10, 20, 30]), { fill: solid(BLUE) }],
  ['circle, 80 wide', (x, y) => liveOval(x, y, 80, 80), { fill: solid(BLUE) }],
  ['oval, 120 x 80', (x, y) => liveOval(x, y, 120, 80), { fill: solid(BLUE) }],
  ['60 x 40, radius 10 at 2x', (x, y) => liveRect(x, y, 120, 80, [20, 20, 20, 20]), { fill: solid(YELLOW), stroke: stroke(RED, 6, 'INSIDE') }],
  ['inside stroke 10', (x, y) => liveRect(x, y, 120, 80, [16, 16, 16, 16]), { fill: solid(YELLOW), stroke: stroke(RED, 10, 'INSIDE') }],
  ['centre stroke 10', (x, y) => liveRect(x, y, 120, 80, [16, 16, 16, 16]), { fill: solid(YELLOW), stroke: stroke(RED, 10, 'CENTER') }],
  ['outside stroke 10', (x, y) => liveRect(x, y, 120, 80, [16, 16, 16, 16]), { fill: solid(YELLOW), stroke: stroke(RED, 10, 'OUTSIDE') }],
  ['circle, dashes 12-6, width 4', (x, y) => liveOval(x, y, 80, 80), { fill: solid(YELLOW), stroke: stroke(RED, 4, 'CENTER', { dashes: [12, 6] }) }],
  ['stroke red left, blue right', (x, y) => liveRect(x, y, 120, 80), { fill: solid(YELLOW), stroke: (x, y) => stroke('E0202A', 12, 'INSIDE', { gradient: linear(x, y, x + 120, y) }) }],
  ['stroke red top, blue bottom', (x, y) => liveOval(x, y, 80, 80), { fill: solid(YELLOW), stroke: (x, y) => stroke('E0202A', 12, 'OUTSIDE', { gradient: linear(x, y, x, y + 80) }) }],
  ['stroke only', (x, y) => liveRect(x, y, 120, 80, [16, 16, 16, 16]), { stroke: stroke(RED, 6, 'CENTER') }],
  ['fill 100, stroke 50, inside', (x, y) => liveRect(x, y, 120, 80), { fill: solid(BLUE), stroke: stroke(RED, 16, 'INSIDE', { opacity: 0.5 }) }],
  ['fill 50, stroke 100, inside', (x, y) => liveRect(x, y, 120, 80), { fill: see(BLUE, 0.5), stroke: stroke(RED, 16, 'INSIDE') }],
  ['fill 50, stroke 50, inside', (x, y) => liveRect(x, y, 120, 80), { fill: see(BLUE, 0.5), stroke: stroke(RED, 16, 'INSIDE', { opacity: 0.5 }) }],
  ['fill 50, stroke 50, outside', (x, y) => liveRect(x, y, 120, 80), { fill: solid(BLUE), stroke: stroke(RED, 16, 'OUTSIDE'), opacity: 0.5 }],
  ['fill 50, no stroke (Fill 50%)', (x, y) => liveRect(x, y, 120, 80), { fill: solid(BLUE), fillOpacity: 0.5 }],
  ['turned 20 degrees: a plain path', (x, y) => ({ outline: { paths: [lib.roundedRect(100, 60, [12, 12, 12, 12])], matrix: [Math.cos(TURN), Math.sin(TURN), -Math.sin(TURN), Math.cos(TURN), x + 20, y] } }), { fill: solid(YELLOW), stroke: stroke(RED, 4, 'INSIDE') }],
].map(([name, path, look], i) => {
  const x = 50 + (i % 4) * 240, y = 70 + Math.floor(i / 4) * 160;
  return { name, x, y, layer: { ...base(name), kind: 'shape', ...path(x, y), ...look, ...(typeof look.stroke === 'function' ? { stroke: look.stroke(x, y) } : {}) } };
});
await sample('09-live-shapes', 980, 860, [
  // The line shows through whatever is see-through.
  ...[3, 4].map((row) => guideLine(`line behind row ${row + 1}`, 20, 70 + row * 160 + 40, 940, 2)),
  ...items.flatMap((s) => [s.layer, label(s.name, s.x - 20, s.y - 45)]),
], (psd) => {
  for (const { name, layer } of items) {
    const got = find(psd, name), o = got.vectorOrigination?.keyDescriptorList[0];
    assert.equal(!!o, !!layer.live, `${name}: live`);
    assert.equal(!!got.vectorStroke, !!layer.stroke, `${name}: stroke`);
    if (layer.stroke) assert.deepEqual([got.vectorStroke.fillEnabled, got.vectorStroke.opacity], [!!layer.fill, 1], name);
    if (!o) continue;
    const { box, radii, type } = layer.live, rounded = radii.some((r) => r > 0), r = o.keyOriginRRectRadii, b = o.keyOriginShapeBoundingBox;
    assert.equal(o.keyOriginType, type === 'ellipse' ? 5 : rounded ? 2 : 1, name);
    assert.ok(nearAll([b.left, b.top, b.right, b.bottom].map((v) => v.value), [box.x0, box.y0, box.x1, box.y1]), name);
    if (rounded) assert.ok(nearAll([r.topLeft, r.topRight, r.bottomRight, r.bottomLeft].map((v) => v.value), radii), name);
  }
  const alpha = (content) => (content.type === 'color' ? 1 : content.opacityStops[0].opacity);
  for (const [name, ...want] of [['fill 100, stroke 50, inside', 1, 1, 0.5], ['fill 50, stroke 100, inside', 1, 0.5, 1], ['fill 50, stroke 50, inside', 1, 0.5, 0.5], ['fill 50, stroke 50, outside', 0.5, 1, 1]]) {
    const l = find(psd, name);
    assert.ok(nearAll([l.opacity, alpha(l.vectorFill), alpha(l.vectorStroke.content)], want, 0.005), name);
  }
  assert.ok(near(find(psd, 'fill 50, no stroke (Fill 50%)').fillOpacity, 0.5, 0.005));
});

console.log(failures ? `${failures} failed` : `\n9 samples written to ${out}`);
process.exitCode = failures ? 1 : 0;
