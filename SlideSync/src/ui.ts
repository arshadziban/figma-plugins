// UI iframe: frame list, options, progress, warnings; builds the .pptx and triggers the download.
import { decideLayout } from './geometry';
import { buildPptx } from './pptx';
import type { DeckLayout, ExportOptions, FrameInfo, MainToUi, SlideModel, SlideWarning, UiToMain, WarningKind } from './slideModel';

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el as T;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const post = (msg: UiToMain): void => parent.postMessage({ pluginMessage: msg }, '*');

type View = 'idle' | 'exporting' | 'done' | 'error' | 'cancelled';

let frames: FrameInfo[] = [];
const excluded = new Set<string>();
const thumbs = new Map<string, string>();
let view: View = 'idle';
let layout: DeckLayout = { widthIn: 10, heightIn: 5.625 };
let slides: SlideModel[] = [];
let images: Record<string, Uint8Array> = {};
let dragId: string | null = null;
const userCollapsed = new Set<string>();

// ---- Popups --------------------------------------------------------------------

const scroller = document.querySelector('main') as HTMLElement;
const nothingOpen = (): void => undefined;
/** Closes the dropdown or row menu, whichever is open. Only one popup can be open at a time. */
let closeOpenPopup = nothingOpen;

/** Shows a popup next to its trigger; it closes on outside click, scroll, resize and window blur. */
function openPopup(popup: HTMLElement, trigger: HTMLElement, align: 'fill' | 'right', onClose = nothingOpen): void {
  closeOpenPopup();
  popup.classList.add('popup');
  document.body.append(popup);
  // Fixed positioning so the popup is never clipped by the scrolling body; flip up if there is no room below.
  const r = trigger.getBoundingClientRect();
  if (align === 'fill') {
    popup.style.left = `${r.left}px`;
    popup.style.width = `${r.width}px`;
  } else popup.style.right = `${document.documentElement.clientWidth - r.right}px`;
  const below = window.innerHeight - r.bottom - 8;
  if (popup.offsetHeight > below && r.top > below) popup.style.bottom = `${window.innerHeight - r.top + 4}px`;
  else popup.style.top = `${r.bottom + 4}px`;
  trigger.setAttribute('aria-expanded', 'true');

  const close = (): void => {
    if (closeOpenPopup !== close) return;
    closeOpenPopup = nothingOpen;
    const hadFocus = popup.contains(document.activeElement);
    document.removeEventListener('mousedown', onOutside, true);
    scroller.removeEventListener('scroll', close);
    window.removeEventListener('resize', close);
    window.removeEventListener('blur', close);
    popup.remove();
    trigger.setAttribute('aria-expanded', 'false');
    onClose();
    // Never pull focus back from the Figma canvas.
    if (hadFocus && document.hasFocus()) trigger.focus({ preventScroll: true });
  };
  const onOutside = (e: Event): void => {
    if (!popup.contains(e.target as Node) && !trigger.contains(e.target as Node)) close();
  };
  closeOpenPopup = close;
  // Pressing the mouse inside must not move focus, or blur would close the popup before the click lands.
  popup.addEventListener('mousedown', (e) => e.preventDefault());
  document.addEventListener('mousedown', onOutside, true);
  scroller.addEventListener('scroll', close);
  window.addEventListener('resize', close);
  window.addEventListener('blur', close);
}

// ---- Custom dropdown ----------------------------------------------------------

interface SelectOption {
  value: string;
  label: string;
  hint?: string;
}

const selectValues = new Map<string, string>();

/**
 * Replaces a native <select> with a styled, keyboard-accessible list. Value is read with selectValue(id).
 * Focus always stays on the trigger; the highlighted row is only marked.
 */
function createSelect(id: string, choices: SelectOption[], initial: string): void {
  selectValues.set(id, initial);
  const trigger = el('button', 'select-trigger');
  trigger.type = 'button';
  trigger.id = `${id}Trigger`;
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', `${id}Menu`);
  const value = el('span');
  const change = el('span', 'change', 'Change');
  change.setAttribute('aria-hidden', 'true');
  trigger.append(value, change);
  $(id).append(trigger);
  let items: HTMLElement[] = [];
  let active = 0;

  const isOpen = (): boolean => items.length > 0;
  const selectedIndex = (): number => Math.max(0, choices.findIndex((c) => c.value === selectValues.get(id)));
  const paint = (): void => {
    value.textContent = choices[selectedIndex()]?.label ?? '';
  };
  const highlight = (index: number): void => {
    active = index;
    items.forEach((n, i) => n.classList.toggle('active', i === index));
    items[index]?.scrollIntoView({ block: 'nearest' });
    trigger.setAttribute('aria-activedescendant', `${id}Option${index}`);
  };
  const choose = (index: number): void => {
    const choice = choices[index];
    if (choice) selectValues.set(id, choice.value);
    paint();
    closeOpenPopup();
  };
  const open = (): void => {
    trigger.focus({ preventScroll: true });
    const menu = el('div');
    menu.id = `${id}Menu`;
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-labelledby', `${id}Label`);
    const rows = choices.map((c, i) => {
      const item = el('div', 'select-item');
      item.id = `${id}Option${i}`;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(i === selectedIndex()));
      const row = el('div', 'select-row');
      const meta = el('span', 'select-meta', 'Selected');
      meta.setAttribute('aria-hidden', 'true');
      row.append(el('span', '', c.label), meta);
      item.append(row);
      if (c.hint) item.append(el('div', 'helper', c.hint));
      item.addEventListener('mousemove', () => highlight(i));
      item.addEventListener('click', () => choose(i));
      return item;
    });
    menu.append(...rows);
    openPopup(menu, trigger, 'fill', () => {
      items = [];
      trigger.removeAttribute('aria-activedescendant');
    });
    items = rows;
    highlight(selectedIndex());
  };

  trigger.addEventListener('click', () => (isOpen() ? closeOpenPopup() : open()));
  trigger.addEventListener('keydown', (e) => {
    const last = choices.length - 1;
    if (e.key === 'Enter' || e.key === ' ') {
      // Without this the button's own click would toggle the list a second time.
      e.preventDefault();
      if (e.repeat) return;
      if (isOpen()) choose(active);
      else open();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen()) open();
      else highlight(e.key === 'ArrowDown' ? Math.min(last, active + 1) : Math.max(0, active - 1));
    } else if (isOpen() && (e.key === 'Home' || e.key === 'End')) {
      e.preventDefault();
      highlight(e.key === 'Home' ? 0 : last);
    } else if (isOpen() && e.key === 'Escape') {
      e.preventDefault();
      closeOpenPopup();
    }
  });
  // A button fires its click for Space on key-up, so that has to be stopped too.
  trigger.addEventListener('keyup', (e) => {
    if (e.key === ' ') e.preventDefault();
  });
  // Covers Tab and clicking elsewhere.
  trigger.addEventListener('blur', () => {
    if (isOpen()) closeOpenPopup();
  });
  // The label only focuses the field. By default it would click the button and open the list.
  trigger.labels.forEach((label) =>
    label.addEventListener('click', (e) => {
      e.preventDefault();
      trigger.focus();
    }),
  );
  paint();
}

const selectValue = (id: string): string => selectValues.get(id) ?? '';

/** Segmented control for a small, always-visible choice. Shares selectValues so selectValue(id) works. */
function createSegmented(id: string, choices: SelectOption[], initial: string): void {
  const host = $(id);
  selectValues.set(id, initial);
  const buttons = choices.map((c) => {
    const b = el('button', 'seg-btn');
    b.type = 'button';
    b.append(document.createTextNode(c.label), el('small', '', c.hint ?? ''));
    b.addEventListener('click', () => {
      selectValues.set(id, c.value);
      paint();
    });
    host.append(b);
    return b;
  });
  const paint = (): void => buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(choices[i]?.value === selectValues.get(id))));
  paint();
}

createSegmented(
  'resolution',
  [
    { value: '1', label: '1x', hint: 'Smallest' },
    { value: '2', label: '2x', hint: 'Balanced' },
    { value: '3', label: '3x', hint: 'Sharpest' },
  ],
  '3',
);
createSelect(
  'gradientText',
  [
    { value: 'solid', label: 'Keep editable', hint: 'Text stays text, in the gradient\'s average colour' },
    { value: 'image', label: 'Keep the look', hint: 'Exact gradient, but exported as a picture' },
  ],
  'solid',
);

// ---- Collapsible sections ---------------------------------------------------

/** Keeps the section, its button state and the Hide/Show text in step. */
function setCollapsed(id: string, collapsed: boolean): void {
  const section = $(id);
  section.classList.toggle('collapsed', collapsed);
  section.querySelector('[data-toggle]')?.setAttribute('aria-expanded', String(!collapsed));
  const action = section.querySelector('.sec-action');
  if (action) action.textContent = collapsed ? 'Show' : 'Hide';
}

function applyCollapse(): void {
  const forced = view === 'exporting' ? ['secFrames', 'secOptions'] : view === 'done' || view === 'error' || view === 'cancelled' ? ['secFrames', 'secOptions'] : [];
  for (const id of ['secFrames', 'secOptions', 'secWarnings']) {
    setCollapsed(id, forced.includes(id) || userCollapsed.has(id));
  }
}

document.querySelectorAll<HTMLElement>('[data-toggle]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const id = btn.dataset.toggle;
    if (!id) return;
    // A manual click wins over the automatic collapse, so remember what the user now sees.
    const collapsed = !$(id).classList.contains('collapsed');
    if (collapsed) userCollapsed.add(id);
    else userCollapsed.delete(id);
    setCollapsed(id, collapsed);
  });
});

// ---- Frame list ---------------------------------------------------------------

/** Keep the user's drag order for frames that stay selected; append new ones. */
function mergeFrames(incoming: FrameInfo[]): FrameInfo[] {
  const byId = new Map(incoming.map((f) => [f.id, f]));
  const kept = frames.filter((f) => byId.has(f.id)).map((f) => byId.get(f.id) as FrameInfo);
  const keptIds = new Set(kept.map((f) => f.id));
  return [...kept, ...incoming.filter((f) => !keptIds.has(f.id))];
}

function includedFrames(): FrameInfo[] {
  return frames.filter((f) => !excluded.has(f.id));
}

function move(id: string, to: 'top' | 'bottom'): void {
  const i = frames.findIndex((f) => f.id === id);
  const item = frames.splice(i, 1)[0];
  if (!item) return;
  if (to === 'top') frames.unshift(item);
  else frames.push(item);
  renderFrames();
}

function reorder(fromId: string | null, toId: string): void {
  if (!fromId || fromId === toId) return;
  const from = frames.findIndex((f) => f.id === fromId);
  const to = frames.findIndex((f) => f.id === toId);
  const moved = frames.splice(from, 1)[0];
  if (!moved) return;
  frames.splice(to, 0, moved);
  renderFrames();
}

function setExcluded(id: string, exclude: boolean): void {
  if (exclude) excluded.add(id);
  else excluded.delete(id);
  renderFrames();
}

function openRowMenu(f: FrameInfo, trigger: HTMLElement): void {
  const isExcluded = excluded.has(f.id);
  const actions: Array<[string, () => void]> = [
    ['Select in Figma', () => post({ type: 'reveal', nodeId: f.id })],
    ['Move to top', () => move(f.id, 'top')],
    ['Move to bottom', () => move(f.id, 'bottom')],
    [isExcluded ? 'Include in export' : 'Exclude from export', () => setExcluded(f.id, !isExcluded)],
  ];
  const menu = el('div');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', `Actions for ${f.name}`);
  const items = actions.map(([label, action]) => {
    const item = el('button', 'menu-item', label);
    item.type = 'button';
    item.tabIndex = -1;
    item.setAttribute('role', 'menuitem');
    item.addEventListener('mousemove', () => item.focus());
    item.addEventListener('click', () => {
      closeOpenPopup();
      action();
      // A moved row can end up out of view; follow it.
      document.activeElement?.closest('.frame')?.scrollIntoView({ block: 'nearest' });
    });
    return item;
  });
  menu.append(...items);
  menu.addEventListener('keydown', (e) => {
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    const targets: Record<string, number> = { ArrowDown: (i + 1) % items.length, ArrowUp: (Math.max(i, 0) + items.length - 1) % items.length, Home: 0, End: items.length - 1 };
    const next = targets[e.key];
    if (next !== undefined) {
      e.preventDefault();
      items[next]?.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeOpenPopup();
    } else if (e.key === 'Tab') {
      // Focus is back on the trigger before the browser moves it on.
      closeOpenPopup();
    } else if (e.key === 'Enter' && e.repeat) {
      // The Enter that opened the menu is still held down.
      e.preventDefault();
    }
  });
  openPopup(menu, trigger, 'right');
  items[0]?.focus({ preventScroll: true });
}

/** Transparent pixel: an <img> without a source shows the browser's missing-image frame. */
const BLANK_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

function frameRow(f: FrameInfo): HTMLLIElement {
  const included = !excluded.has(f.id);
  const li = el('li', included ? 'frame' : 'frame excluded');
  li.dataset.id = f.id;
  li.draggable = true;

  const slide = included ? String(includedFrames().indexOf(f) + 1) : 'Off';
  const idx = el('button', 'idx', slide);
  idx.type = 'button';
  idx.title = included ? 'Slide number. Click to exclude from export' : 'Excluded. Click to include';
  idx.setAttribute('aria-label', included ? `Slide ${slide}: ${f.name}. Exclude from export` : `Off: ${f.name}. Include in export`);
  idx.addEventListener('click', () => setExcluded(f.id, included));

  const thumb = el('img', 'thumb');
  thumb.alt = '';
  thumb.draggable = false;
  thumb.src = thumbs.get(f.id) ?? BLANK_IMAGE;

  const info = el('div', 'info');
  info.append(el('div', 'name', f.name), el('div', 'size', `${f.width} × ${f.height}${included ? '' : ' · Excluded'}`));
  info.title = 'Select in Figma';
  info.addEventListener('click', () => post({ type: 'reveal', nodeId: f.id }));

  const ratio = el('span', f.is16x9 ? 'tag' : 'tag amber', f.is16x9 ? '16:9' : ratioLabel(f));

  const more = el('button', 'more', 'Actions');
  more.type = 'button';
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', 'false');
  more.setAttribute('aria-label', `Actions for ${f.name}`);
  more.addEventListener('click', () => (more.getAttribute('aria-expanded') === 'true' ? closeOpenPopup() : openRowMenu(f, more)));
  more.addEventListener('keydown', (e) => {
    // A held Enter must not reopen the menu after an action returns focus here.
    if (e.key === 'Enter' && e.repeat) e.preventDefault();
  });

  li.append(idx, thumb, info, ratio, more);
  li.addEventListener('dragstart', () => {
    dragId = f.id;
    li.classList.add('dragging');
  });
  li.addEventListener('dragend', () => {
    dragId = null;
    renderFrames();
  });
  li.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (!dragId || dragId === f.id) return;
    li.classList.add('over');
    // Dropping on a later row puts the dragged frame after it, so the line goes below.
    li.classList.toggle('below', frames.findIndex((x) => x.id === dragId) < frames.findIndex((x) => x.id === f.id));
  });
  li.addEventListener('dragleave', () => li.classList.remove('over'));
  li.addEventListener('drop', (e) => {
    e.preventDefault();
    reorder(dragId, f.id);
  });
  return li;
}

/** Friendly ratio such as "3:2" or "4:3"; falls back to one decimal. */
function ratioLabel(f: FrameInfo): string {
  const r = f.width / f.height;
  for (const [w, h] of [[4, 3], [3, 2], [1, 1], [3, 4], [2, 3], [21, 9], [16, 10], [9, 16]] as const) {
    if (Math.abs(r - w / h) < 0.01) return `${w}:${h}`;
  }
  return `${r.toFixed(2)}:1`;
}

const findRow = (id: string): HTMLElement | null => $('frames').querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`);

function renderFrames(): void {
  const list = $('frames');
  // Rebuilding drops keyboard focus, so note which row control had it (but never steal focus from the canvas).
  const focused = document.hasFocus() && list.contains(document.activeElement) ? document.activeElement : null;
  const focusedId = focused?.closest<HTMLElement>('.frame')?.dataset.id;
  const control = focused?.classList.contains('idx') ? '.idx' : '.more';
  list.textContent = '';
  for (const f of frames) list.append(frameRow(f));
  if (focusedId) findRow(focusedId)?.querySelector<HTMLElement>(control)?.focus({ preventScroll: true });
  $('count').textContent = String(frames.length);
  $('empty').classList.toggle('hidden', frames.length > 0);
  $('dragHint').classList.toggle('hidden', frames.length < 2);
  refreshButton();
}

// ---- Primary button --------------------------------------------------------------

/** One line under the frame list: how many slides, and whether anything will be letterboxed. */
function refreshSummary(): void {
  const host = $('summary');
  const chosen = includedFrames();
  host.textContent = '';
  host.classList.remove('warn');
  if (chosen.length === 0 || view === 'exporting') {
    host.classList.add('hidden');
    return;
  }
  const slidesText = `${chosen.length} slide${chosen.length === 1 ? '' : 's'}`;
  const layoutInfo = decideLayout(chosen.map((f) => ({ w: f.width, h: f.height })));
  const letterboxed = layoutInfo.custom ? 0 : chosen.filter((f) => !f.is16x9).length;
  host.classList.remove('hidden');
  host.classList.toggle('warn', letterboxed > 0);
  host.textContent =
    letterboxed > 0
      ? `${slidesText} · ${letterboxed} not 16:9, will be letterboxed`
      : layoutInfo.custom
        ? `${slidesText} · custom slide size ${layoutInfo.widthIn} × ${layoutInfo.heightIn} in`
        : `${slidesText} · 16:9`;
}

function refreshButton(): void {
  refreshSummary();
  const btn = $<HTMLButtonElement>('export');
  const n = includedFrames().length;
  btn.disabled = view === 'exporting' || n === 0;
  btn.textContent = view === 'exporting' ? 'Exporting…' : n === 0 ? 'Select a frame to export' : 'Export to .pptx';
}

// ---- Status panel -----------------------------------------------------------------

function showStatus(node: HTMLElement | null): void {
  $('status').replaceChildren(...(node ? [node] : []));
  if (node) scroller.scrollTop = 0;
}

const STATE_LABEL = { ok: 'Done', err: 'Error', cancel: 'Cancelled' };

function stateCard(kind: keyof typeof STATE_LABEL, title: string, message: string): HTMLElement {
  const card = el('div', 'status-card');
  const row = el('div', 'status-row');
  const dismiss = el('button', 'link-btn', 'Dismiss');
  dismiss.type = 'button';
  dismiss.addEventListener('click', () => {
    showStatus(null);
    setView('idle');
    const btn = $<HTMLButtonElement>('export');
    // With no frame to export the button is disabled and cannot take focus.
    (btn.disabled ? document.querySelector<HTMLElement>('[data-toggle="secFrames"]') : btn)?.focus();
  });
  row.append(el('span', `status-label ${kind}`, STATE_LABEL[kind]), dismiss);
  card.append(row, el('h2', 'status-title', title), el('p', 'status-text', message));
  return card;
}

function progressView(): { root: HTMLElement; label: HTMLElement; sub: HTMLElement; set: (percent: number) => void } {
  const root = el('div', 'status-card');
  // Otherwise the live region would read out every layer.
  root.setAttribute('aria-live', 'off');
  const row = el('div', 'status-row');
  const label = el('span', 'progress-label', 'Starting…');
  const percentText = el('span', 'progress-percent');
  row.append(label, percentText);
  const bar = el('div', 'bar');
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-label', 'Export progress');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  const fill = el('div');
  bar.append(fill);
  const sub = el('p', 'helper', 'Exporting layers…');
  root.append(row, bar, sub);
  const set = (percent: number): void => {
    fill.style.width = `${percent}%`;
    percentText.textContent = `${percent}%`;
    bar.setAttribute('aria-valuenow', String(percent));
  };
  set(0);
  return { root, label, sub, set };
}

let progress: ReturnType<typeof progressView> | null = null;

function setView(next: View): void {
  view = next;
  applyCollapse();
  refreshButton();
  $('cancel').classList.toggle('hidden', next !== 'exporting');
}

// ---- Warnings -----------------------------------------------------------------------

const KIND_STYLE: Record<WarningKind, { tone: 'amber' | 'red' | ''; label: string }> = {
  font: { tone: 'amber', label: 'Font' },
  'missing-font': { tone: 'amber', label: 'Missing font' },
  'gradient-text': { tone: 'amber', label: 'Gradient text' },
  effects: { tone: '', label: 'Effects' },
  blend: { tone: '', label: 'Blend mode' },
  letterbox: { tone: '', label: 'Letterboxed' },
  size: { tone: '', label: 'Large frame' },
  unsupported: { tone: '', label: 'Unsupported' },
  mask: { tone: 'red', label: 'Mask' },
  skipped: { tone: 'red', label: 'Skipped' },
  clone: { tone: 'red', label: 'Stray layer check' },
};

function warningCard(w: SlideWarning, frameName: string): HTMLElement {
  const style = KIND_STYLE[w.kind];
  const body = el('div', 'wbody');
  const top = el('div', 'wtop');
  const title = w.layerName ?? frameName;
  // Text layers are named after their content, which can be a whole paragraph.
  top.append(el('span', `tag ${style.tone}`, style.label), el('span', 'wtitle', title.length > 40 ? `${title.slice(0, 40)}…` : title));
  body.append(top, el('div', 'wmsg', w.message));
  const nodeId = w.nodeId;
  if (!nodeId) {
    const card = el('div', 'wcard');
    card.append(body);
    return card;
  }
  const btn = el('button', 'wcard');
  btn.type = 'button';
  btn.append(body, el('span', 'change', 'Select'));
  btn.addEventListener('click', () => post({ type: 'reveal', nodeId }));
  return btn;
}

function renderWarnings(all: SlideModel[]): void {
  const host = $('warnings');
  host.textContent = '';
  let total = 0;
  for (const s of all) {
    if (s.warnings.length === 0) continue;
    total += s.warnings.length;
    const group = el('div', 'wgroup');
    group.append(el('h3', '', `${s.frameName} (${s.warnings.length})`));
    for (const w of s.warnings) group.append(warningCard(w, s.frameName));
    host.append(group);
  }
  $('warnCount').textContent = total ? String(total) : '';
  $('secWarnings').classList.toggle('hidden', total === 0);
  if (total > 0) {
    userCollapsed.delete('secWarnings');
    setCollapsed('secWarnings', false);
  }
}

// ---- Opacity baking -----------------------------------------------------------------

/** Why a canvas pass: image transparency in PPTX doesn't survive Google Slides, so alpha lives in the PNG. */
async function bakeAlpha(bytes: Uint8Array, factor: number): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(new Blob([bytes.slice()], { type: 'image/png' }));
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  ctx.globalAlpha = factor;
  ctx.drawImage(bitmap, 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('Canvas export failed');
  return new Uint8Array(await blob.arrayBuffer());
}

async function bakeAll(all: SlideModel[]): Promise<void> {
  for (const s of all) {
    for (const obj of s.objects) {
      if (obj.kind !== 'image' || obj.bakeOpacity >= 0.999) continue;
      const bytes = images[obj.imageId];
      if (bytes) images[obj.imageId] = await bakeAlpha(bytes, obj.bakeOpacity);
    }
  }
}

// ---- Probe --------------------------------------------------------------------------

async function readProbe(bytes: Uint8Array): Promise<void> {
  const bitmap = await createImageBitmap(new Blob([bytes.slice()], { type: 'image/png' }));
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.drawImage(bitmap, 0, 0);
  const alpha = ctx.getImageData(Math.floor(bitmap.width / 2), Math.floor(bitmap.height / 2), 1, 1).data[3] ?? 255;
  const applies = alpha < 250;
  $('probeStatus').textContent = `Center alpha = ${alpha}/255, so exportAsync ${applies ? 'DOES' : 'does NOT'} apply a node's own opacity. Saved.`;
  post({ type: 'probe-result', appliesOpacity: applies });
}

// ---- Export -------------------------------------------------------------------------

function options(): ExportOptions {
  return {
    resolution: Number(selectValue('resolution')) as 1 | 2 | 3,
    gradientText: selectValue('gradientText') === 'image' ? 'image' : 'solid',
    ungroupGroups: $<HTMLInputElement>('ungroup').checked,
    rasterizeNonGoogleFonts: $<HTMLInputElement>('rasterFonts').checked,
    layerReport: $<HTMLInputElement>('report').checked,
    filename: $<HTMLInputElement>('filename').value.trim() || 'SlideSync export',
  };
}

function download(buffer: ArrayBuffer, filename: string): void {
  const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${filename.replace(/\.pptx$/i, '')}.pptx`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

function showError(message: string): void {
  setView('error');
  showStatus(stateCard('err', 'Failed to build .pptx file.', message));
}

async function finish(): Promise<void> {
  if (progress) {
    progress.sub.textContent = 'Building .pptx…';
    progress.set(100);
  }
  await bakeAll(slides);
  const buffer = await buildPptx(layout, slides, images);
  download(buffer, options().filename);
  const warnings = slides.reduce((n, s) => n + s.warnings.length, 0);
  setView('done');
  renderWarnings(slides);
  showStatus(stateCard('ok', `Exported ${slides.length} slide${slides.length === 1 ? '' : 's'}`, warnings ? `${warnings} warning${warnings === 1 ? '' : 's'} below. Click one to jump to the layer.` : 'No warnings.'));
}

function onMessage(msg: MainToUi): void {
  switch (msg.type) {
    case 'selection':
      closeOpenPopup();
      frames = mergeFrames(msg.frames);
      for (const id of [...excluded]) if (!frames.some((f) => f.id === id)) excluded.delete(id);
      renderFrames();
      $('selectionText').textContent = msg.selectionText;
      if (!$<HTMLInputElement>('filename').value) $<HTMLInputElement>('filename').value = msg.fileName;
      $('ignored').textContent = msg.ignored ? `${msg.ignored} selected layer(s) ignored: only frames and components can become slides.` : '';
      $('ignored').classList.toggle('hidden', msg.ignored === 0);
      if (msg.opacityApplied !== null) $('probeStatus').textContent = `Saved probe result: exportAsync ${msg.opacityApplied ? 'applies' : 'does not apply'} a node's own opacity.`;
      break;
    case 'thumb': {
      const old = thumbs.get(msg.id);
      if (old) URL.revokeObjectURL(old);
      const url = URL.createObjectURL(new Blob([msg.bytes.slice()], { type: 'image/png' }));
      thumbs.set(msg.id, url);
      const img = findRow(msg.id)?.querySelector('img');
      if (img) img.src = url;
      break;
    }
    case 'start':
      layout = msg.layout;
      slides = [];
      images = {};
      break;
    case 'progress': {
      const share = (msg.frameIndex + msg.layerIndex / Math.max(msg.layerCount, 1)) / msg.frameCount;
      if (progress) {
        progress.set(Math.min(100, Math.round(share * 100)));
        progress.label.textContent = `Frame ${msg.frameIndex + 1}/${msg.frameCount}: ${msg.frameName}, layer ${msg.layerIndex}/${msg.layerCount}`;
      }
      break;
    }
    case 'slide':
      slides.push(msg.slide);
      Object.assign(images, msg.images);
      break;
    case 'done':
      finish().catch((e: unknown) => showError(e instanceof Error ? e.message : String(e)));
      break;
    case 'cancelled':
      setView('cancelled');
      showStatus(stateCard('cancel', 'Export cancelled.', 'The export process was stopped.'));
      break;
    case 'error':
      showError(msg.message);
      break;
    case 'probe-bytes':
      void readProbe(msg.bytes);
      break;
  }
}

window.onmessage = (e: MessageEvent<{ pluginMessage?: MainToUi }>): void => {
  if (!e.data.pluginMessage) return;
  try {
    onMessage(e.data.pluginMessage);
  } catch (err) {
    showError(`UI error: ${err instanceof Error ? err.message : String(err)}`);
  }
};

$('export').addEventListener('click', () => {
  closeOpenPopup();
  progress = progressView();
  showStatus(progress.root);
  $('secWarnings').classList.add('hidden');
  setView('exporting');
  post({ type: 'export', frameIds: includedFrames().map((f) => f.id), options: options() });
});
$('cancel').addEventListener('click', () => post({ type: 'cancel' }));
$('probe').addEventListener('click', () => post({ type: 'probe' }));

applyCollapse();
post({ type: 'ready' });
