import { PDFArray, PDFDict, PDFDocument, PDFName, PDFString } from 'pdf-lib';
import type { PDFPage } from 'pdf-lib';
import type { FrameInfo, LinkInfo, MainToUi, UiToMain } from './messages';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const post = (msg: UiToMain): void => parent.postMessage({ pluginMessage: msg }, '*');
const esc = (s: string): string =>
  s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const nextTick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

type ThumbState = 'loading' | 'ready' | 'error';

interface Row extends FrameInfo {
  checked: boolean;
  thumb?: string;
  thumbState: ThumbState;
}

let rows: Row[] = [];
let selectionLoaded = false;
let pendingSelection: FrameInfo[] | null = null;
const pendingThumbs = new Map<string, Uint8Array | null>();
let pages: Uint8Array[] = [];
let pageLinks: LinkInfo[][] = [];
let working = false;
let activeFileName = 'merged.pdf';
let lastWindowHeight = 0;

const headerEl = $('header');
const mainInnerEl = $('mainInner');
const footerEl = $('footer');
const listEl = $<HTMLUListElement>('list');
const loadingEl = $('loading');
const emptyEl = $('empty');
const fieldEl = $('field');
const nameEl = $<HTMLInputElement>('filename');
const mergeBtn = $<HTMLButtonElement>('merge');
const mergeLabel = $('merge-label');
const statusEl = $('status');
const countEl = $('count');
const allBtn = $<HTMLButtonElement>('toggle-all');
const progressBoxEl = $('progressBox');
const progressLabelEl = $('progressLabel');
const progressPctEl = $('progressPct');
const progressBarEl = $('progressBar');
const progressFillEl = $('progressFill');
const previewEl = $('preview-name');
const previewWrapEl = $('preview-wrap');

const STATUS_ICONS = {
  ok: '<svg width="13" height="13" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="m2.5 6.2 2.3 2.3 4.7-5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  error:
    '<svg width="13" height="13" viewBox="0 0 12 12" fill="none" aria-hidden="true"><circle cx="6" cy="6" r="4.8" stroke="currentColor" stroke-width="1.2"/><path d="M6 3.5v3M6 8.3v.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
};

const ICON = {
  grip: '<svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true"><circle cx="4" cy="2.5" r="1"/><circle cx="8" cy="2.5" r="1"/><circle cx="4" cy="6" r="1"/><circle cx="8" cy="6" r="1"/><circle cx="4" cy="9.5" r="1"/><circle cx="8" cy="9.5" r="1"/></svg>',
  up: '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7.5 6 4.5l3 3"/></svg>',
  down: '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5 6 7.5l3-3"/></svg>',
  thumbFallback:
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.25" y="2.25" width="11.5" height="11.5" rx="2"/><path d="M2.5 11l3-3 2.5 2.5 2-2 3.5 3.5"/><circle cx="6" cy="5.75" r="1"/></svg>',
};

/** Ask Figma for a window as tall as the content. `.main` stretches with the window, so measure its inner wrapper. */
function fitWindow(): void {
  const height = Math.ceil(headerEl.offsetHeight + mainInnerEl.scrollHeight + footerEl.offsetHeight);
  if (!height || height === lastWindowHeight) return;
  lastWindowHeight = height;
  post({ type: 'resize', height });
}

/** File name without illegal characters; always ends in .pdf. */
function fileName(): string {
  const base = nameEl.value
    .replace(/\.pdf$/i, '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .trim();
  return (base || 'merged') + '.pdf';
}

/** Show the saved name only when it differs from what the field already shows. */
function updatePreview(): void {
  const name = fileName();
  previewEl.textContent = name;
  previewWrapEl.title = `Saves as ${name}`;
  previewWrapEl.classList.toggle('hidden', name === `${nameEl.value.trim()}.pdf`);
}

function setStatus(text: string, kind?: keyof typeof STATUS_ICONS): void {
  statusEl.innerHTML = text ? (kind ? STATUS_ICONS[kind] : '') + `<span>${esc(text)}</span>` : '';
  statusEl.className = 'status' + (kind ? ' ' + kind : '');
}

function setProgress(percent: number, label?: string): void {
  const pct = Math.max(0, Math.min(100, Math.round(typeof percent === 'number' && !Number.isNaN(percent) ? percent : 0)));
  progressFillEl.style.width = `${pct}%`;
  progressBarEl.setAttribute('aria-valuenow', String(pct));
  progressPctEl.textContent = `${pct}%`;
  if (label) progressLabelEl.textContent = label;
}

function setBusy(on: boolean, label?: string): void {
  working = on;
  mergeBtn.classList.toggle('busy', on);
  mergeBtn.setAttribute('aria-busy', String(on));
  nameEl.disabled = on;
  fieldEl.classList.toggle('disabled', on);
  allBtn.disabled = on;
  progressBoxEl.classList.toggle('hidden', !on);
  listEl.classList.toggle('disabled', on);

  if (on) {
    mergeBtn.disabled = true;
    mergeLabel.textContent = label || 'Merging…';
    for (const li of Array.from(listEl.children) as HTMLElement[]) {
      li.draggable = false;
      li.querySelectorAll('input, button').forEach((ctrl) => {
        (ctrl as HTMLInputElement | HTMLButtonElement).disabled = true;
      });
    }
  } else {
    setProgress(0, 'Exporting…');
    if (pendingSelection !== null) {
      const next = pendingSelection;
      pendingSelection = null;
      applySelection(next, true);
    } else {
      render();
    }
  }
}

function applyThumbToEl(thumbEl: HTMLElement, row: Row): void {
  thumbEl.classList.remove('loading', 'fallback');
  thumbEl.style.backgroundImage = '';
  thumbEl.innerHTML = '';
  if (row.thumbState === 'loading') {
    thumbEl.classList.add('loading');
  } else if (row.thumbState === 'ready' && row.thumb) {
    thumbEl.style.backgroundImage = `url(${row.thumb})`;
  } else {
    thumbEl.classList.add('fallback');
    thumbEl.innerHTML = ICON.thumbFallback;
  }
}

function updateRowThumbInPlace(id: string, bytes: Uint8Array | null): void {
  const row = rows.find((r) => r.id === id);
  if (!row) {
    pendingThumbs.set(id, bytes);
    return;
  }
  if (row.thumb) {
    URL.revokeObjectURL(row.thumb);
    row.thumb = undefined;
  }
  if (bytes && bytes.byteLength > 0) {
    row.thumb = URL.createObjectURL(new Blob([bytes.slice().buffer as ArrayBuffer], { type: 'image/png' }));
    row.thumbState = 'ready';
  } else {
    row.thumbState = 'error';
  }

  for (const li of Array.from(listEl.children) as HTMLElement[]) {
    if (li.dataset.id === id) {
      const thumbEl = li.querySelector<HTMLElement>('.thumb');
      if (thumbEl) applyThumbToEl(thumbEl, row);
      break;
    }
  }
}

let dragFrom = -1;

function clearDropMarks(): void {
  listEl.querySelectorAll('.over-before, .over-after').forEach((x) => x.classList.remove('over-before', 'over-after'));
}

function move(from: number, to: number): void {
  if (working || from === to || from < 0 || to < 0 || to >= rows.length) return;
  const [item] = rows.splice(from, 1);
  rows.splice(to, 0, item!);
  render();
}

/** The list is rebuilt on every change; put keyboard focus back on the control that had it. */
function restoreFocus(id: string, act: string): void {
  const li = (Array.from(listEl.children) as HTMLElement[]).find((x) => x.dataset.id === id);
  const control = (a: string) => li?.querySelector<HTMLInputElement | HTMLButtonElement>(`[data-act="${a}"]`);
  let target = control(act);
  if (target?.disabled && act !== 'include') target = control(act === 'up' ? 'down' : 'up');
  target?.focus();
}

function render(): void {
  updatePreview();

  if (!selectionLoaded) {
    loadingEl.classList.remove('hidden');
    emptyEl.classList.add('hidden');
    listEl.classList.add('hidden');
    allBtn.classList.add('hidden');
    countEl.textContent = '';
    if (!working) {
      mergeBtn.disabled = true;
      mergeLabel.textContent = 'Merge to PDF';
    }
    return;
  }

  loadingEl.classList.add('hidden');
  const focused = listEl.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
  const focusId = focused?.closest('li')?.dataset.id;
  const focusAct = focused?.dataset.act;
  listEl.textContent = '';

  let page = 0;
  rows.forEach((r, i) => {
    const li = document.createElement('li');
    li.className = r.checked ? 'page-row' : 'page-row off';
    li.dataset.id = r.id;
    li.draggable = !working;
    li.ondragstart = (e) => {
      if (working) {
        e.preventDefault();
        return;
      }
      dragFrom = i;
      li.classList.add('dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(i));
      }
    };
    li.ondragend = () => {
      dragFrom = -1;
      li.classList.remove('dragging');
      clearDropMarks();
    };
    li.ondragover = (e) => {
      if (working || dragFrom < 0 || dragFrom === i) return;
      e.preventDefault();
      // move() lands after the target when dragging down, before it when dragging up.
      li.classList.add(dragFrom < i ? 'over-after' : 'over-before');
    };
    li.ondragleave = (e) => {
      if (li.contains(e.relatedTarget as Node | null)) return;
      li.classList.remove('over-before', 'over-after');
    };
    li.ondrop = (e) => {
      e.preventDefault();
      clearDropMarks();
      // The rebuild removes the dragged row, so dragend may never fire.
      const from = dragFrom;
      dragFrom = -1;
      move(from, i);
    };

    const grip = document.createElement('span');
    grip.className = 'grip';
    grip.innerHTML = ICON.grip;

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = r.checked;
    cb.disabled = working;
    cb.dataset.act = 'include';
    cb.setAttribute('aria-label', `Include ${r.name}`);
    cb.onchange = () => {
      r.checked = cb.checked;
      render();
    };

    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    applyThumbToEl(thumb, r);

    const meta = document.createElement('div');
    meta.className = 'meta';
    const n = document.createElement('div');
    n.className = 'name';
    n.textContent = r.name;
    n.title = r.name;
    const sz = document.createElement('div');
    sz.className = 'size';
    sz.textContent = `${r.width} × ${r.height}`;
    meta.append(n, sz);

    const num = document.createElement('span');
    num.className = 'page-num';
    num.textContent = r.checked ? String(++page) : '–';

    const mk = (act: 'up' | 'down', delta: number): HTMLButtonElement => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'icon';
      b.dataset.act = act;
      b.innerHTML = ICON[act];
      b.title = `Move ${act}`;
      b.setAttribute('aria-label', `Move ${r.name} ${act}`);
      b.disabled = working || i + delta < 0 || i + delta >= rows.length;
      b.onclick = () => move(i, i + delta);
      return b;
    };
    const arrows = document.createElement('div');
    arrows.className = 'arrows';
    arrows.append(mk('up', -1), mk('down', 1));

    li.append(grip, cb, num, thumb, meta, arrows);
    listEl.append(li);
  });

  update();
  if (focusId && focusAct) restoreFocus(focusId, focusAct);
}

function update(): void {
  const n = rows.filter((r) => r.checked).length;
  const has = rows.length > 0;
  countEl.textContent = has ? `${n} of ${rows.length} included` : '';
  emptyEl.classList.toggle('hidden', has);
  listEl.classList.toggle('hidden', !has);
  allBtn.classList.toggle('hidden', !has);
  allBtn.textContent = n === rows.length ? 'Deselect all' : 'Select all';
  allBtn.disabled = working;
  updatePreview();
  if (!working) {
    mergeBtn.disabled = n === 0;
    mergeLabel.textContent = n > 0 ? `Merge ${n} page${n === 1 ? '' : 's'}` : 'Merge to PDF';
  }
}

function applySelection(frames: FrameInfo[], keepStatus = false): void {
  selectionLoaded = true;
  const nextIds = new Set(frames.map((f) => f.id));
  for (const r of rows) {
    if (!nextIds.has(r.id) && r.thumb) {
      URL.revokeObjectURL(r.thumb);
    }
  }

  const old = new Map(rows.map((r) => [r.id, r]));
  // Keep the user's manual order for frames that stay selected; new ones follow in canvas order.
  const kept = rows.filter((r) => nextIds.has(r.id)).map((r) => r.id);
  const byId = new Map(frames.map((f) => [f.id, f]));
  const order = [...kept, ...frames.map((f) => f.id).filter((id) => !kept.includes(id))];

  rows = order.map((id) => {
    const f = byId.get(id)!;
    const prev = old.get(id);
    if (prev) {
      return { ...f, checked: prev.checked, thumb: prev.thumb, thumbState: prev.thumbState };
    }
    if (pendingThumbs.has(id)) {
      const bytes = pendingThumbs.get(id) ?? null;
      if (bytes && bytes.byteLength > 0) {
        const thumb = URL.createObjectURL(new Blob([bytes.slice().buffer as ArrayBuffer], { type: 'image/png' }));
        return { ...f, checked: true, thumb, thumbState: 'ready' };
      }
      return { ...f, checked: true, thumbState: 'error' };
    }
    return { ...f, checked: true, thumbState: 'loading' };
  });
  pendingThumbs.clear();

  if (!keepStatus && !working && !statusEl.classList.contains('error')) setStatus('');
  render();
}

/** Existing link annotations of a page, with the URI they open (if any). */
function readAnnots(page: PDFPage): Array<{ dict: PDFDict; uri?: string; internal: boolean; rect: number[] }> {
  const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
  const result: Array<{ dict: PDFDict; uri?: string; internal: boolean; rect: number[] }> = [];
  if (!annots) return result;
  for (let i = 0; i < annots.size(); i++) {
    const dict = annots.lookupMaybe(i, PDFDict);
    if (!dict || dict.lookup(PDFName.of('Subtype'))?.toString() !== '/Link') continue;
    const action = dict.lookupMaybe(PDFName.of('A'), PDFDict);
    const uriObj = action?.lookup(PDFName.of('URI'));
    const uri = uriObj instanceof PDFString ? uriObj.decodeText() : undefined;
    const internal = !uri && (dict.has(PDFName.of('Dest')) || action !== undefined);
    const rect = (dict.lookupMaybe(PDFName.of('Rect'), PDFArray)?.asArray() ?? []).map((n) => Number(n.toString()));
    result.push({ dict, uri, internal, rect });
  }
  return result;
}

function addLinkAnnot(out: PDFDocument, page: PDFPage, rect: number[], action: Record<string, unknown>): void {
  const ref = out.context.register(
    out.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: rect, Border: [0, 0, 0], F: 4, P: page.ref, A: action } as never),
  );
  const existing = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
  if (existing) existing.push(ref);
  else page.node.set(PDFName.of('Annots'), out.context.obj([ref]));
}

async function merge(targetFileName: string): Promise<void> {
  const out = await PDFDocument.create();
  const total = Math.max(pages.length, 1);

  for (let i = 0; i < pages.length; i++) {
    const pct = Math.round(75 + (i / total) * 15);
    setProgress(pct, pages.length > 1 ? `Merging page ${i + 1} of ${pages.length}…` : 'Merging page…');
    await nextTick();
    const src = await PDFDocument.load(pages[i]!);
    const copied = await out.copyPages(src, src.getPageIndices());
    copied.forEach((p) => out.addPage(p));
  }

  setProgress(92, 'Updating links…');
  await nextTick();

  const outPages = out.getPages();
  outPages.forEach((page, i) => {
    const { height } = page.getSize();
    // Internal jumps inside a single-frame export point at pages that no longer exist: drop them
    // (rebuilt below from the prototype connections). Re-point everything else at the merged page.
    const kept = new Set<string>();
    const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    const existing = readAnnots(page);
    if (annots) {
      const keep = existing.filter((a) => !a.internal);
      const refs = keep.map((a) => out.context.getObjectRef(a.dict)).filter((r) => r !== undefined);
      page.node.set(PDFName.of('Annots'), out.context.obj(refs));
      for (const a of keep) {
        a.dict.set(PDFName.of('P'), page.ref);
        if (a.uri) kept.add(a.uri);
      }
    }
    for (const l of pageLinks[i] ?? []) {
      const rect = [l.x, height - (l.y + l.h), l.x + l.w, height - l.y];
      if (l.url) {
        // Figma already exported this one; don't add a second, overlapping link.
        if (kept.has(l.url)) continue;
        addLinkAnnot(out, page, rect, { Type: 'Action', S: 'URI', URI: PDFString.of(l.url) });
      } else if (l.destIndex !== undefined && outPages[l.destIndex]) {
        const dest = out.context.obj([outPages[l.destIndex]!.ref, 'Fit']);
        addLinkAnnot(out, page, rect, { Type: 'Action', S: 'GoTo', D: dest });
      }
    }
  });

  setProgress(96, 'Saving PDF…');
  await nextTick();
  const data = await out.save();

  setProgress(100, 'Downloading…');
  await nextTick();
  const blob = new Blob([data.slice().buffer as ArrayBuffer], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = targetFileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);

  const pageCount = out.getPageCount();
  setStatus(`Saved ${targetFileName} · ${pageCount} page${pageCount === 1 ? '' : 's'}`, 'ok');
}

mergeBtn.onclick = () => {
  if (working) return;
  const ids = rows.filter((r) => r.checked).map((r) => r.id);
  if (!ids.length) return;
  pages = [];
  pageLinks = [];
  activeFileName = fileName();
  setStatus('');
  setBusy(true, ids.length > 1 ? `Merging ${ids.length} pages…` : 'Merging…');
  setProgress(2, 'Preparing export…');
  post({ type: 'export', ids });
};

allBtn.onclick = () => {
  if (working) return;
  const all = rows.some((r) => !r.checked);
  rows.forEach((r) => (r.checked = all));
  render();
};

nameEl.oninput = () => updatePreview();
nameEl.onkeydown = (e) => {
  if (e.key === 'Enter' && !mergeBtn.disabled) mergeBtn.click();
};

onmessage = async (event) => {
  const msg = event.data.pluginMessage as MainToUi | undefined;
  if (!msg) return;

  if (msg.type === 'selection') {
    if (working) {
      pendingSelection = msg.frames;
    } else {
      applySelection(msg.frames);
    }
  } else if (msg.type === 'thumb') {
    updateRowThumbInPlace(msg.id, msg.bytes);
  } else if (msg.type === 'progress') {
    if (working) setProgress(msg.percent, msg.message);
  } else if (msg.type === 'page') {
    if (!working) return;
    pages.push(msg.bytes);
    pageLinks.push(msg.links);
    const pct = Math.round(5 + ((msg.index + 1) / msg.total) * 70);
    setProgress(pct, msg.total > 1 ? `Exported ${msg.index + 1} of ${msg.total} pages…` : 'Exported page…');
    if (pages.length === msg.total) {
      try {
        await merge(activeFileName);
      } catch (e) {
        setStatus(`Merge failed: ${e instanceof Error ? e.message : String(e)}`, 'error');
      } finally {
        pages = [];
        pageLinks = [];
        setBusy(false);
      }
    }
  } else if (msg.type === 'error') {
    pages = [];
    pageLinks = [];
    setBusy(false);
    setStatus(`Export failed: ${msg.message}`, 'error');
  }
};

const sizeObserver = new ResizeObserver(fitWindow);
[headerEl, mainInnerEl, footerEl].forEach((el) => sizeObserver.observe(el));

render();
post({ type: 'ready' });
