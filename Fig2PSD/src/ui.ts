// The panel: layer list, settings, and the PSD writing that needs a canvas.

import { resolveFonts, guessPs, type ResolvedFont } from "./fonts";
import type { SelectedNode, ToMain, ToUI, Warning } from "./model";
import { paintDocument, type CanvasEnv } from "./paint";
import { toPsd, writePsd } from "./psd";
import { buildZip, safeName } from "./zip";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const send = (m: ToMain) => parent.postMessage({ pluginMessage: m }, "*");
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const nextTick = () => new Promise<void>((r) => setTimeout(r, 0));
const button = $<HTMLButtonElement>("exportBtn");

let nodes: SelectedNode[] = [];
let selectionLoaded = false;
let busy = false;
let lastWindowHeight = 0;

/** What one export has produced so far. */
let run = newRun(1);
function newRun(scale: number) {
  return {
    scale,
    files: [] as { name: string; data: Uint8Array }[],
    names: new Set<string>(),
    images: new Map<string, Uint8Array>(),
    fonts: new Map<string, ResolvedFont>(),
    warnings: [] as Warning[],
  };
}

// ---- Panel ----------------------------------------------------------------------------------

const ICONS: Record<string, string> = {
  FRAME: '<path d="M4.5 1.5v11M9.5 1.5v11M1.5 4.5h11M1.5 9.5h11" stroke="currentColor" stroke-width="1.15" stroke-linecap="round"/>',
  GROUP: '<path d="M2 4V2h2M10 2h2v2M12 10v2h-2M4 12H2v-2" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round"/>',
  COMPONENT: '<path d="M7 1.5 9 3.5 7 5.5 5 3.5zM3.5 5 5.5 7 3.5 9 1.5 7zM10.5 5 12.5 7 10.5 9 8.5 7zM7 8.5 9 10.5 7 12.5 5 10.5z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/>',
  TEXT: '<path d="M2.5 3h9M7 3v8.5M5.25 11.5h3.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>',
  OTHER: '<path d="M3 11 11 3" stroke="currentColor" stroke-width="1.15"/><circle cx="3" cy="11" r="1.5" stroke="currentColor" stroke-width="1.15"/><circle cx="11" cy="3" r="1.5" stroke="currentColor" stroke-width="1.15"/>',
};
const iconFor = (type: string) => {
  const key = type === "INSTANCE" ? "COMPONENT" : type === "SECTION" || type === "SLOT" ? "FRAME" : ICONS[type] ? type : "OTHER";
  return `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">${ICONS[key]}</svg>`;
};

const STATUS_ICONS = {
  ok: '<svg width="13" height="13" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="m2.5 6.2 2.3 2.3 4.7-5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  error: '<svg width="13" height="13" viewBox="0 0 12 12" fill="none" aria-hidden="true"><circle cx="6" cy="6" r="4.8" stroke="currentColor" stroke-width="1.2"/><path d="M6 3.5v3M6 8.3v.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
};

function fitWindow() {
  const header = $("header");
  const mainInner = $("mainInner");
  const footer = $("footer");
  if (!header || !mainInner || !footer) return;
  const nextHeight = Math.ceil(header.offsetHeight + mainInner.scrollHeight + footer.offsetHeight);
  if (!nextHeight || nextHeight === lastWindowHeight) return;
  lastWindowHeight = nextHeight;
  send({ type: "resize", height: nextHeight });
}

function setStatus(text: string, kind?: keyof typeof STATUS_ICONS) {
  $("status").innerHTML = text ? (kind ? STATUS_ICONS[kind] : "") + `<span>${esc(text)}</span>` : "";
  $("status").className = "status" + (kind ? " " + kind : "");
  fitWindow();
}

function setProgress(percent: number, label?: string) {
  const pct = Math.max(0, Math.min(100, Math.round(typeof percent === "number" && !Number.isNaN(percent) ? percent : 0)));
  $("progressFill").style.width = `${pct}%`;
  $("progressBar").setAttribute("aria-valuenow", String(pct));
  $("progressPct").textContent = `${pct}%`;
  if (label) $("progressLabel").textContent = label;
}

function setBusy(on: boolean, label?: string) {
  busy = on;
  button.classList.toggle("busy", on);
  button.setAttribute("aria-busy", String(on));
  $<HTMLInputElement>("optDouble").disabled = on;
  $<HTMLInputElement>("optHidden").disabled = on;
  $("settingDouble").classList.toggle("disabled", on);
  $("settingHidden").classList.toggle("disabled", on);
  $("progressBox").classList.toggle("hidden", !on);

  if (on) {
    button.disabled = true;
    $("exportBtnLabel").textContent = label || "Exporting…";
  } else {
    setProgress(0, "Exporting…");
    render();
  }
  fitWindow();
}

function render() {
  const texts = nodes.reduce((s, n) => s + n.textCount, 0);
  $("count").textContent = selectionLoaded && nodes.length ? `${nodes.length} selected · ${texts} text` : "";

  if (!busy) {
    button.disabled = !selectionLoaded || nodes.length === 0;
    $("exportBtnLabel").textContent = nodes.length > 1 ? `Export ${nodes.length} PSDs as ZIP` : "Export PSD";
  }

  if (!selectionLoaded) {
    $("list").innerHTML = `<div class="loading-state"><span class="spinner-inline" aria-hidden="true"></span><span>Reading selection…</span></div>`;
    fitWindow();
    return;
  }

  if (!nodes.length) {
    $("list").innerHTML = `<div class="empty">
      <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M4.5 3.5l11 6.5-5 1.2-2.3 4.8z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/></svg>
      <div class="empty-title">No layers selected</div>
      <div class="empty-text">Select one or more frames or layers on the canvas to export.</div>
    </div>`;
    fitWindow();
    return;
  }

  $("list").innerHTML = `<div class="layers">${nodes.map((n) => `
    <div class="layer">
      ${iconFor(n.type)}
      <div class="layer-name" title="${esc(n.name)}">${esc(n.name)}</div>
      <div class="layer-meta">${n.width} × ${n.height}</div>
      <div class="chip ${n.textCount ? "" : "none"}" title="${n.textCount} editable text layer${n.textCount === 1 ? "" : "s"}">${n.textCount} text</div>
    </div>`).join("")}</div>`;
  fitWindow();
}

function showReport() {
  const fonts = [...new Map([...run.fonts.values()].map((f) => [f.ps, f])).values()].sort((a, b) => a.ps.localeCompare(b.ps));
  const exact = fonts.filter((f) => f.exact).length;
  $("fontSummary").textContent = `${fonts.length} font${fonts.length === 1 ? "" : "s"} · ${exact} exact`;
  $("fonts").innerHTML = fonts.map((f) => `
    <div class="font">
      <div class="font-name" title="${esc(f.family)} ${esc(f.style)}">${esc(f.family)} ${esc(f.style)}</div>
      <div class="font-ps" title="Name Photoshop matches: ${esc(f.ps)}">${esc(f.ps)}</div>
      <div class="tag ${f.exact ? "exact" : "guess"}" title="${f.exact ? "Real PostScript name read from Figma" : "Name could not be read from Figma; built from family + style"}">${f.exact ? "Exact" : "Guessed"}</div>
    </div>`).join("");
  $("fontsBox").classList.toggle("hidden", !fonts.length);
  $("note").classList.toggle("hidden", !fonts.length);

  $("warningSummary").textContent = String(run.warnings.length);
  $("warnings").innerHTML = run.warnings.map((w) => `<div class="warning"><b title="${esc(w.layer)}">${esc(w.layer)}</b><span>${esc(w.text)}</span></div>`).join("");
  $("warningsBox").classList.toggle("hidden", !run.warnings.length);
  fitWindow();
}

// ---- Writing --------------------------------------------------------------------------------

const browserCanvas: CanvasEnv = {
  create(width, height) {
    const c = document.createElement("canvas");
    c.width = width;
    c.height = height;
    return c;
  },
  decode: (bytes) => createImageBitmap(new Blob([bytes as BlobPart])),
};

async function writeDocument(msg: Extract<ToUI, { type: "document" }>) {
  const idx = msg.index ?? 0;
  const total = msg.total ?? Math.max(nodes.length, 1);
  const sliceStart = 4 + (idx / total) * 88;
  const sliceSpan = 88 / total;
  const suffix = total > 1 ? ` (${idx + 1}/${total})` : "";

  for (const [hash, bytes] of Object.entries(msg.images)) run.images.set(hash, bytes);

  if (msg.fonts.length) {
    setProgress(sliceStart + sliceSpan * 0.55, `Resolving fonts for ${msg.doc.name}${suffix}…`);
    await nextTick();
    for (const f of resolveFonts(msg.fonts)) run.fonts.set(f.key, f);
  }

  setProgress(sliceStart + sliceSpan * 0.65, `Painting ${msg.doc.name}${suffix}…`);
  await nextTick();
  const { scale, fonts, warnings } = run;
  const warn = (w: Warning) => void warnings.push(w);
  const painted = await paintDocument(msg.doc, browserCanvas, run.images, warn);

  setProgress(sliceStart + sliceSpan * 0.85, `Writing ${msg.doc.name}${suffix}…`);
  await nextTick();
  const psd = toPsd(msg.doc, { painted, scale, warn, psName: (r) => fonts.get(r.fontKey)?.ps ?? guessPs(r.family, r.style) });
  run.files.push({ name: safeName(msg.doc.name, run.names), data: writePsd(psd) });
  setProgress(sliceStart + sliceSpan, `Prepared ${msg.doc.name}${suffix}`);
}

function download(parts: Uint8Array[], type: string, filename: string) {
  const url = URL.createObjectURL(new Blob(parts as BlobPart[], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function finish(warnings: Warning[]) {
  try {
    run.warnings.unshift(...warnings);
    const { files } = run;
    let saved = "";
    if (files.length === 1) {
      setProgress(98, `Saving ${files[0]!.name}…`);
      await nextTick();
      download([files[0]!.data], "image/vnd.adobe.photoshop", files[0]!.name);
      setProgress(100, `Saved ${files[0]!.name}`);
      saved = `Saved ${files[0]!.name}`;
    } else if (files.length > 1) {
      setProgress(95, "Creating ZIP archive…");
      await nextTick();
      const zip = buildZip(files);
      setProgress(100, "Saving ZIP archive…");
      await nextTick();
      download(zip, "application/zip", "fig2psd-export.zip");
      saved = `Saved ${files.length} PSDs as fig2psd-export.zip`;
    }
    setBusy(false);
    setStatus(saved || "Nothing could be exported", saved ? "ok" : "error");
    showReport();
    if (!saved) $("note").classList.add("hidden");
  } finally {
    if (busy) setBusy(false);
    run = newRun(1); // free the files
    fitWindow();
  }
}

// ---- Wiring ---------------------------------------------------------------------------------

button.onclick = () => {
  if (busy || !nodes.length) return;
  for (const id of ["fontsBox", "warningsBox", "note"]) $(id).classList.add("hidden");
  setStatus("");
  setBusy(true, "Exporting…");
  setProgress(2, "Starting export…");
  run = newRun($<HTMLInputElement>("optDouble").checked ? 2 : 1);
  send({ type: "export", ids: nodes.map((n) => n.id), scale: run.scale, includeHidden: $<HTMLInputElement>("optHidden").checked });
};

window.onmessage = async (e: MessageEvent) => {
  const msg = e.data?.pluginMessage as ToUI | undefined;
  if (!msg) return;
  if (msg.type === "selection") {
    selectionLoaded = true;
    nodes = Array.isArray(msg.nodes) ? msg.nodes : [];
    render();
  } else if (msg.type === "progress") {
    if (busy) setProgress(typeof msg.percent === "number" ? msg.percent : 0, msg.message);
  } else if (msg.type === "error") {
    setBusy(false);
    setStatus(msg.message || "Export failed", "error");
  } else if (msg.type === "document") {
    try {
      await writeDocument(msg);
    } catch (err) {
      run.warnings.push({ layer: msg.doc.name, text: `could not be written: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      send({ type: "next" });
    }
  } else if (msg.type === "exported") {
    try {
      await finish(msg.warnings);
    } catch (err) {
      setBusy(false);
      setStatus(err instanceof Error ? err.message : String(err), "error");
    }
  }
};

const ro = new ResizeObserver(fitWindow);
ro.observe($("header"));
ro.observe($("mainInner"));
ro.observe($("footer"));

render();
send({ type: "ready" });
