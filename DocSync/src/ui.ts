import { buildDocument, fontsUsed, toBlob } from './docx';
import type { DocOptions, ReadyPicture } from './docx';
import type { FrameDoc, FrameInfo, MainToUi, PictureData, Pictures, UiToMain } from './model';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const post = (msg: UiToMain): void => parent.postMessage({ pluginMessage: msg }, '*');

interface Row extends FrameInfo {
  checked: boolean;
  thumb?: string;
}

let rows: Row[] = [];
let docs: FrameDoc[] = [];
let pictures: Pictures = {};
let notes: string[] = [];
let working = false;

const listEl = $<HTMLUListElement>('list');
const nameEl = $<HTMLInputElement>('filename');
const exportBtn = $<HTMLButtonElement>('export');
const exportLabel = $('export-label');
const statusEl = $('status');
const statusText = $('status-text');
const countEl = $('count');
const emptyEl = $('empty');
const toolsEl = $('tools');
const allBtn = $<HTMLButtonElement>('toggle-all');
const progressEl = $('progress');
const progressBar = $('progress-bar');
const previewEl = $('preview-name');
const pageEl = $<HTMLSelectElement>('page');
const notesEl = $<HTMLUListElement>('notes');

/** File name without illegal characters; always ends in .docx. */
function fileName(): string {
  const base = nameEl.value.replace(/\.docx?$/i, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').trim();
  return (base || 'document') + '.docx';
}

type Kind = 'info' | 'error' | 'success';

function setStatus(text: string, kind: Kind | boolean = 'info'): void {
  const k: Kind = kind === true ? 'error' : kind === false ? 'info' : kind;
  statusText.textContent = text;
  statusEl.dataset.kind = k;
  statusEl.hidden = !text;
}

function setProgress(done: number, total: number): void {
  progressEl.hidden = total === 0;
  progressBar.style.width = total ? `${Math.round((done / total) * 100)}%` : '0%';
}

const ICON = {
  grip: '<svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor"><circle cx="4" cy="2.5" r="1"/><circle cx="8" cy="2.5" r="1"/><circle cx="4" cy="6" r="1"/><circle cx="8" cy="6" r="1"/><circle cx="4" cy="9.5" r="1"/><circle cx="8" cy="9.5" r="1"/></svg>',
  up: '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7.5 6 4.5l3 3"/></svg>',
  down: '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5 6 7.5l3-3"/></svg>',
};

let dragFrom = -1;

function move(from: number, to: number): void {
  if (from === to || from < 0 || to < 0 || to >= rows.length) return;
  const [item] = rows.splice(from, 1);
  rows.splice(to, 0, item!);
  render();
}

function render(): void {
  listEl.textContent = '';
  let page = 0;
  rows.forEach((r, i) => {
    const li = document.createElement('li');
    li.className = r.checked ? '' : 'off';
    li.draggable = !working;
    li.ondragstart = (e) => {
      dragFrom = i;
      li.classList.add('dragging');
      e.dataTransfer?.setData('text/plain', String(i));
    };
    li.ondragend = () => {
      dragFrom = -1;
      li.classList.remove('dragging');
      listEl.querySelectorAll('.over').forEach((x) => x.classList.remove('over'));
    };
    li.ondragover = (e) => {
      e.preventDefault();
      li.classList.add('over');
    };
    li.ondragleave = () => li.classList.remove('over');
    li.ondrop = (e) => {
      e.preventDefault();
      move(dragFrom, i);
    };

    const grip = document.createElement('span');
    grip.className = 'grip';
    grip.innerHTML = ICON.grip;

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = r.checked;
    cb.disabled = working;
    cb.setAttribute('aria-label', `Include ${r.name}`);
    cb.onchange = () => {
      r.checked = cb.checked;
      render();
    };

    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    if (r.thumb) thumb.style.backgroundImage = `url(${r.thumb})`;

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

    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = r.checked ? String(++page) : '–';

    const mk = (icon: string, title: string, delta: number): HTMLButtonElement => {
      const b = document.createElement('button');
      b.className = 'icon';
      b.innerHTML = icon;
      b.title = title;
      b.setAttribute('aria-label', title);
      b.disabled = working || i + delta < 0 || i + delta >= rows.length;
      b.onclick = () => move(i, i + delta);
      return b;
    };
    const arrows = document.createElement('div');
    arrows.className = 'arrows';
    arrows.append(mk(ICON.up, 'Move up', -1), mk(ICON.down, 'Move down', 1));

    li.append(grip, cb, thumb, meta, arrows, badge);
    listEl.append(li);
  });
  update();
}

function update(): void {
  const n = rows.filter((r) => r.checked).length;
  const has = rows.length > 0;
  countEl.textContent = has ? `${n} of ${rows.length} included` : '';
  emptyEl.hidden = has;
  listEl.hidden = !has;
  toolsEl.hidden = !has;
  allBtn.textContent = n === rows.length ? 'Deselect all' : 'Select all';
  allBtn.disabled = working;
  previewEl.textContent = fileName();
  exportBtn.disabled = working || n === 0;
  exportLabel.textContent = working ? 'Exporting…' : n > 1 ? `Export ${n} frames to Word` : 'Export to Word';
}

/** Raw image fills can be any format and any shape: crop them to their box the way "Fill" does. */
async function prepare(pic: PictureData): Promise<ReadyPicture> {
  if (pic.cropAspect === undefined) return { bytes: pic.bytes, type: 'png' };
  const bmp = await createImageBitmap(new Blob([pic.bytes.slice().buffer as ArrayBuffer]));
  const w = Math.min(bmp.width, bmp.height * pic.cropAspect);
  const h = w / pic.cropAspect;
  const shrink = Math.min(1, 2000 / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * shrink));
  canvas.height = Math.max(1, Math.round(h * shrink));
  canvas.getContext('2d')!.drawImage(bmp, (bmp.width - w) / 2, (bmp.height - h) / 2, w, h, 0, 0, canvas.width, canvas.height);
  bmp.close();
  const jpeg = pic.bytes[0] === 0xff && pic.bytes[1] === 0xd8;
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, jpeg ? 'image/jpeg' : 'image/png', 0.9));
  if (!blob) throw new Error('A picture could not be read.');
  return { bytes: new Uint8Array(await blob.arrayBuffer()), type: jpeg ? 'jpg' : 'png' };
}

async function save(): Promise<void> {
  const name = fileName();
  const ready: Record<string, ReadyPicture> = {};
  for (const [key, pic] of Object.entries(pictures)) {
    try {
      ready[key] = await prepare(pic);
    } catch {
      notes.push('A background picture could not be read and was left out.');
    }
  }
  const options: DocOptions = {
    title: name.replace(/\.docx$/, ''),
    page: pageEl.value as DocOptions['page'],
    readable: $<HTMLInputElement>('readable').checked,
    headings: $<HTMLInputElement>('headings').checked,
    pageBreaks: $<HTMLInputElement>('breaks').checked,
  };
  const blob = await toBlob(buildDocument(docs, ready, options));
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  setStatus(`Saved ${name}`, 'success');
  const fonts = fontsUsed(docs);
  showNotes([...(fonts.length ? [`Fonts to have installed: ${fonts.slice(0, 6).join(', ')}`] : []), ...new Set(notes)]);
}

function showNotes(list: string[]): void {
  notesEl.hidden = list.length === 0;
  notesEl.replaceChildren(
    ...list.map((text) => {
      const li = document.createElement('li');
      li.textContent = text;
      return li;
    }),
  );
}

exportBtn.onclick = () => {
  const ids = rows.filter((r) => r.checked).map((r) => r.id);
  if (!ids.length) return;
  docs = [];
  pictures = {};
  notes = [];
  showNotes([]);
  working = true;
  setStatus('Reading layers…');
  setProgress(0, ids.length);
  render();
  post({ type: 'export', ids });
};

allBtn.onclick = () => {
  const all = rows.some((r) => !r.checked);
  rows.forEach((r) => (r.checked = all));
  render();
};
nameEl.oninput = () => (previewEl.textContent = fileName());
nameEl.onkeydown = (e) => {
  if (e.key === 'Enter' && !exportBtn.disabled) exportBtn.click();
};

onmessage = async (event) => {
  const msg = event.data.pluginMessage as MainToUi | undefined;
  if (!msg) return;
  if (msg.type === 'selection') {
    const old = new Map(rows.map((r) => [r.id, r]));
    // Keep the user's manual order for frames that stay selected; new ones follow in canvas order.
    const kept = rows.filter((r) => msg.frames.some((f) => f.id === r.id)).map((r) => r.id);
    const byId = new Map(msg.frames.map((f) => [f.id, f]));
    const order = [...kept, ...msg.frames.map((f) => f.id).filter((id) => !kept.includes(id))];
    rows = order.map((id) => {
      const f = byId.get(id)!;
      const prev = old.get(id);
      return { ...f, checked: prev ? prev.checked : true, thumb: prev?.thumb };
    });
    if (!working && statusEl.dataset.kind !== 'error') setStatus('');
    render();
  } else if (msg.type === 'thumb') {
    const row = rows.find((r) => r.id === msg.id);
    if (row) {
      row.thumb = URL.createObjectURL(new Blob([msg.bytes.slice().buffer as ArrayBuffer], { type: 'image/png' }));
      if (!working) render();
    }
  } else if (msg.type === 'frame') {
    docs.push(msg.doc);
    notes.push(...msg.notes);
    // Two frames can't share a layer, so ids never collide.
    Object.assign(pictures, msg.pictures);
    setStatus(`Reading layers… ${msg.index + 1} of ${msg.total}`);
    setProgress(msg.index + 1, msg.total);
    if (docs.length === msg.total) {
      setStatus('Writing document…');
      try {
        await save();
      } catch (e) {
        setStatus(`Export failed: ${e instanceof Error ? e.message : String(e)}`, 'error');
      }
      working = false;
      setProgress(0, 0);
      render();
    }
  } else if (msg.type === 'error') {
    working = false;
    setProgress(0, 0);
    setStatus(msg.message, true);
    render();
  }
};

render();
post({ type: 'ready' });
