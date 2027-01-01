// Main thread: reports the selected frames, exports each one as a PDF and streams the bytes to the UI,
// which merges them into a single document. Read-only on the user's file.
import type { FrameInfo, LinkInfo, MainToUi, UiToMain } from './messages';

const EXPORTABLE = new Set(['FRAME', 'COMPONENT', 'INSTANCE', 'GROUP', 'SECTION']);

let cancelled = false;
let busy = false;
let selectionSeq = 0;

const PANEL_WIDTH = 400;

// The UI reports its real height once it has rendered; 408 is the empty state.
figma.showUI(__html__, { width: PANEL_WIDTH, height: 408, themeColors: true, title: 'PDFMerge' });

function send(msg: MainToUi): void {
  figma.ui.postMessage(msg);
}

/** Selected nodes in canvas reading order (top to bottom, then left to right). */
function selectedNodes(): SceneNode[] {
  const nodes = figma.currentPage.selection.filter((n) => EXPORTABLE.has(n.type));
  return nodes.sort((a, b) => {
    const dy = a.absoluteTransform[1][2] - b.absoluteTransform[1][2];
    return Math.abs(dy) > 1 ? dy : a.absoluteTransform[0][2] - b.absoluteTransform[0][2];
  });
}

const thumbed = new Set<string>();

async function publishSelection(): Promise<void> {
  const seq = ++selectionSeq;
  const nodes = selectedNodes();
  const currentIds = new Set(nodes.map((n) => n.id));
  for (const id of thumbed) {
    if (!currentIds.has(id)) thumbed.delete(id);
  }
  const frames: FrameInfo[] = nodes.map((n) => ({
    id: n.id,
    name: n.name,
    width: Math.round(n.width),
    height: Math.round(n.height),
  }));
  send({ type: 'selection', frames });
  for (const n of nodes) {
    if (seq !== selectionSeq) return;
    if (thumbed.has(n.id)) continue;
    try {
      const bytes = await n.exportAsync({ format: 'PNG', constraint: { type: 'WIDTH', value: 96 } });
      if (seq !== selectionSeq) return;
      thumbed.add(n.id);
      send({ type: 'thumb', id: n.id, bytes });
    } catch {
      if (seq !== selectionSeq) return;
      thumbed.add(n.id);
      send({ type: 'thumb', id: n.id, bytes: null });
    }
  }
}

figma.on('selectionchange', () => void publishSelection());
figma.on('currentpagechange', () => {
  thumbed.clear();
  void publishSelection();
});

/** Top-level exported node that contains (or is) the node with this id, as an index into `ids`. */
async function pageIndexOf(destId: string, ids: string[]): Promise<number | undefined> {
  let n: BaseNode | null = await figma.getNodeByIdAsync(destId);
  while (n) {
    const i = ids.indexOf(n.id);
    if (i >= 0) return i;
    n = n.parent;
  }
  return undefined;
}

/** Prototype links and URL links on the node and its descendants, relative to the node's top-left. */
async function collectLinks(root: SceneNode, ids: string[]): Promise<LinkInfo[]> {
  const base = root.absoluteBoundingBox;
  if (!base) return [];
  const withReactions = (n: SceneNode): boolean => 'reactions' in n && n.reactions.length > 0;
  const nodes: SceneNode[] = [];
  if (withReactions(root)) nodes.push(root);
  if ('findAll' in root) nodes.push(...root.findAll(withReactions));
  const links: LinkInfo[] = [];
  for (const n of nodes) {
    const box = n.absoluteBoundingBox;
    if (!box || !('reactions' in n)) continue;
    const rect = { x: box.x - base.x, y: box.y - base.y, w: box.width, h: box.height };
    for (const r of n.reactions) {
      const actions = r.actions ?? (r.action ? [r.action] : []);
      for (const a of actions) {
        if (a.type === 'URL') links.push({ ...rect, url: a.url });
        else if (a.type === 'NODE' && a.destinationId && a.navigation !== 'OVERLAY' && a.navigation !== 'SWAP') {
          const destIndex = await pageIndexOf(a.destinationId, ids);
          if (destIndex !== undefined) links.push({ ...rect, destIndex });
        }
      }
    }
  }
  return links;
}

async function exportPages(ids: string[]): Promise<void> {
  if (busy || ids.length === 0) return;
  busy = true;
  cancelled = false;
  try {
    for (let i = 0; i < ids.length; i++) {
      if (cancelled) return;
      const node = await figma.getNodeByIdAsync(ids[i]!);
      if (!node || !EXPORTABLE.has(node.type)) throw new Error('A selected frame no longer exists.');
      const percent = Math.round(5 + (i / ids.length) * 70);
      const message =
        ids.length > 1
          ? `Exporting ${i + 1} of ${ids.length} · ${node.name}`
          : `Exporting ${node.name}…`;
      send({ type: 'progress', message, percent });
      const bytes = await (node as SceneNode).exportAsync({ format: 'PDF' });
      if (cancelled) return;
      const links = await collectLinks(node as SceneNode, ids);
      if (cancelled) return;
      send({ type: 'page', index: i, total: ids.length, bytes, links });
    }
  } catch (e) {
    send({ type: 'error', message: e instanceof Error ? e.message : String(e) });
  } finally {
    busy = false;
  }
}

figma.ui.onmessage = (msg: UiToMain) => {
  if (msg.type === 'ready') {
    thumbed.clear();
    void publishSelection();
  } else if (msg.type === 'export') {
    void exportPages(msg.ids);
  } else if (msg.type === 'resize') {
    if (typeof msg.height === 'number' && Number.isFinite(msg.height)) {
      figma.ui.resize(PANEL_WIDTH, Math.min(Math.max(Math.round(msg.height), 240), 640));
    }
  } else if (msg.type === 'cancel') {
    cancelled = true;
  } else if (msg.type === 'close') {
    figma.closePlugin();
  }
};
