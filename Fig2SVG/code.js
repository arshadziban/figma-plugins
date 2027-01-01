// Fig2SVG — export SVG with live (editable) text for Illustrator.
// The main thread exports each selected layer as an SVG string with text NOT
// outlined, and samples every font used so the UI can rewrite font-family to
// the exact PostScript names Illustrator matches fonts by.

figma.showUI(__html__, { width: 360, height: 480, title: "Fig2SVG", themeColors: true });

function textNodesIn(node) {
  if (node.type === "TEXT") return [node];
  if ("findAllWithCriteria" in node) return node.findAllWithCriteria({ types: ["TEXT"] });
  return [];
}

function selectionInfo() {
  const nodes = figma.currentPage.selection
    .filter((n) => typeof n.exportAsync === "function")
    .map((n) => ({
      id: n.id,
      name: n.name,
      type: n.type,
      width: Math.round(n.width),
      height: Math.round(n.height),
      textCount: textNodesIn(n).length,
    }));
  figma.ui.postMessage({ type: "selection", nodes });
}

// Collects every font used, keyed "family|weight|italic", plus the best text
// node to sample it from (visible, and ideally using only that one font).
function collectFonts(node, fonts) {
  for (const t of textNodesIn(node)) {
    let segments;
    try {
      segments = t.getStyledTextSegments(["fontName", "fontWeight"]);
    } catch (e) {
      continue;
    }
    const keys = new Set();
    for (const s of segments) {
      const { family, style } = s.fontName;
      const italic = /italic|oblique/i.test(style) ? 1 : 0;
      const key = `${family}|${s.fontWeight}|${italic}`;
      keys.add(key);
      if (!fonts[key]) fonts[key] = { key, family, style, weight: s.fontWeight, italic, sample: null, sampleScore: -1 };
    }
    const score = (t.visible ? 2 : 0) + (keys.size === 1 ? 1 : 0);
    for (const key of keys) {
      if (score > fonts[key].sampleScore) {
        fonts[key].sample = t;
        fonts[key].sampleScore = score;
      }
    }
  }
}

// Figma's PDF export embeds each font under its real PostScript name
// (e.g. "Arial-BoldMT", "TimesNewRomanPSMT"). Export a tiny PDF of one text
// layer per font so the UI can read the exact name Illustrator looks for.
async function samplePdfs(fonts, onProgress) {
  const out = [];
  const cache = new Map();
  const list = Object.values(fonts);
  const total = list.length;
  for (let i = 0; i < total; i++) {
    const f = list[i];
    let pdf = null;
    if (f.sample) {
      if (!cache.has(f.sample.id)) {
        try {
          cache.set(f.sample.id, await f.sample.exportAsync({ format: "PDF" }));
        } catch (e) {
          cache.set(f.sample.id, null);
        }
      }
      pdf = cache.get(f.sample.id);
    }
    out.push({ key: f.key, family: f.family, style: f.style, weight: f.weight, italic: f.italic, pdf });
    if (onProgress) onProgress(i + 1, total);
  }
  return out;
}

// Figma exports frames and groups alike as <g>, so Illustrator turns every
// frame into a group. List each exported layer in document order with its type
// so the UI can tell which <g> is a real Figma group and which is a frame.
const FRAME_TYPES = new Set(["FRAME", "COMPONENT", "COMPONENT_SET", "INSTANCE", "SECTION"]);

// Everything a node can paint, NOT cut by ancestor clips. (absoluteRenderBounds
// is already clipped by the frame we're testing, so it can't reveal overflow.)
// Geometry, grown by outside/center strokes and by blur/shadow reach, plus the
// overflow of non-clipping children.
function paintBox(n) {
  const bb = n.absoluteBoundingBox;
  if (!bb) return null;
  let grow = 0;
  if ("strokes" in n && n.strokes.length && n.strokeAlign !== "INSIDE" && typeof n.strokeWeight === "number") {
    grow = n.strokeAlign === "CENTER" ? n.strokeWeight / 2 : n.strokeWeight;
  }
  if ("effects" in n) {
    for (const e of n.effects) {
      if (e.visible === false || e.type === "BACKGROUND_BLUR") continue;
      const off = e.offset ? Math.max(Math.abs(e.offset.x), Math.abs(e.offset.y)) : 0;
      grow = Math.max(grow, (e.radius || 0) * 1.5 + off + Math.max(0, e.spread || 0));
    }
  }
  let box = { x0: bb.x - grow, y0: bb.y - grow, x1: bb.x + bb.width + grow, y1: bb.y + bb.height + grow };
  if ("children" in n && !n.clipsContent) {
    for (const c of n.children) {
      if (!c.visible) continue;
      const b = paintBox(c);
      if (b) box = { x0: Math.min(box.x0, b.x0), y0: Math.min(box.y0, b.y0), x1: Math.max(box.x1, b.x1), y1: Math.max(box.y1, b.y1) };
    }
  }
  return box;
}

// Does this frame's clipping actually hide anything? If every child already
// fits inside it (and stays clear of rounded corners), the clip can go.
function clipNeeded(frame) {
  if (!frame.clipsContent) return false;
  const box = frame.absoluteBoundingBox;
  if (!box || !("children" in frame)) return false;
  const radii = typeof frame.cornerRadius === "number"
    ? [frame.cornerRadius]
    : [frame.topLeftRadius, frame.topRightRadius, frame.bottomLeftRadius, frame.bottomRightRadius];
  const r = Math.max(0, ...radii.map((v) => v || 0));
  const e = 0.01;
  for (const c of frame.children) {
    if (!c.visible) continue;
    const p = paintBox(c);
    if (!p) continue;
    const b = { x: p.x0, y: p.y0, width: p.x1 - p.x0, height: p.y1 - p.y0 };
    if (b.x < box.x - e || b.y < box.y - e || b.x + b.width > box.x + box.width + e || b.y + b.height > box.y + box.height + e) return true;
    if (r > 0) {
      const corners = [[box.x, box.y], [box.x + box.width - r, box.y], [box.x, box.y + box.height - r], [box.x + box.width - r, box.y + box.height - r]];
      for (const [cx, cy] of corners) {
        if (b.x < cx + r && b.x + b.width > cx && b.y < cy + r && b.y + b.height > cy) return true;
      }
    }
  }
  return false;
}

// Figma writes layer blur and shadows as SVG <filter>s, which Illustrator
// doesn't render like Figma does (a blurred glow comes in sharp, shifted or
// not at all). Layers with such effects and no text inside are swapped for a
// PNG of exactly what Figma draws. Layers with text keep their filter so the
// text stays editable.
const RASTER_EFFECTS = new Set(["LAYER_BLUR", "DROP_SHADOW", "INNER_SHADOW"]);

function rasterNeeded(node) {
  if (!("effects" in node) || node.isMask) return false;
  if (!node.effects.some((e) => e.visible !== false && RASTER_EFFECTS.has(e.type))) return false;
  return textNodesIn(node).length === 0;
}

// ctx: { rasters: [{ node, entry }] }. `owner` is the index of the rasterized
// ancestor, so the UI can ignore that layer's descendants once it is an image.
function layerList(node, out, isRoot, ctx, owner) {
  if (!isRoot && !node.visible) return out;
  const entry = { name: node.name, type: node.type };
  if (FRAME_TYPES.has(node.type)) entry.clipNeeded = clipNeeded(node);
  if (owner != null) entry.rasterOwner = owner;
  else if (!isRoot && rasterNeeded(node)) {
    entry.rasterId = ctx.rasters.length;
    ctx.rasters.push({ node, entry });
    owner = entry.rasterId;
  }
  out.push(entry);
  // Boolean operations export as one flattened path; their children emit nothing.
  if ("children" in node && node.type !== "BOOLEAN_OPERATION") {
    for (const c of node.children) layerList(c, out, false, ctx, owner);
  }
  return out;
}

async function addRasters(rasters, origin, onProgress) {
  const total = rasters.length;
  for (let i = 0; i < total; i++) {
    const { node, entry } = rasters[i];
    const rb = node.absoluteRenderBounds;
    if (rb && rb.width && rb.height) {
      const scale = Math.min(2, 4096 / Math.max(rb.width, rb.height));
      try {
        // The PNG includes the layer's own opacity and is cut to ancestor clips,
        // matching absoluteRenderBounds.
        const png = await node.exportAsync({ format: "PNG", constraint: { type: "SCALE", value: scale } });
        entry.raster = { png, x: rb.x - origin.x, y: rb.y - origin.y, w: rb.width, h: rb.height };
      } catch (e) {
        // Keep Figma's filter if the PNG can't be made.
      }
    }
    if (onProgress) onProgress(i + 1, total);
  }
}

// The SVG covers everything the frame draws, including overflow such as a
// full-bleed background. In Illustrator the artboard should be the frame itself,
// with the overflow sitting outside it as bleed.
function artboardFor(node, origin) {
  if (!FRAME_TYPES.has(node.type) || node.type === "SECTION") return null;
  const bb = node.absoluteBoundingBox;
  if (!bb) return null;
  const box = { x: bb.x - origin.x, y: bb.y - origin.y, w: bb.width, h: bb.height };
  const e = 0.01;
  if (Math.abs(box.x) < e && Math.abs(box.y) < e && Math.abs(bb.width - origin.width) < e && Math.abs(bb.height - origin.height) < e) return null;
  return box;
}

figma.on("selectionchange", selectionInfo);
selectionInfo();

figma.ui.onmessage = async (msg) => {
  if (!msg) return;

  if (msg.type === "ready") {
    selectionInfo();
    return;
  }

  if (msg.type === "export") {
    const files = [];
    const fonts = {};
    const ids = Array.isArray(msg.ids) ? msg.ids : [];
    if (!ids.length) {
      figma.ui.postMessage({ type: "error", message: "No layers selected to export." });
      return;
    }

    const totalIds = ids.length;
    for (let i = 0; i < totalIds; i++) {
      const node = await figma.getNodeByIdAsync(ids[i]);
      if (!node || typeof node.exportAsync !== "function") continue;
      const startPct = (i / totalIds) * 60;
      const endPct = ((i + 1) / totalIds) * 60;
      figma.ui.postMessage({
        type: "progress",
        stage: "export",
        message: `Exporting ${node.name} (${i + 1}/${totalIds})…`,
        percent: Math.max(2, Math.round(startPct)),
      });
      try {
        const svg = await node.exportAsync({
          format: "SVG_STRING",
          svgOutlineText: false, // the whole point: keep <text> elements
          // Always on: ids let the UI tell Figma's own layers apart from the
          // wrapper <g> it adds when one text layer is split into style runs.
          // The UI strips layer ids again when "keep names" is off.
          svgIdAttribute: true,
          svgSimplifyStroke: true,
        });
        collectFonts(node, fonts);
        // The SVG's origin is the top-left of everything the layer draws.
        const origin = node.absoluteRenderBounds || node.absoluteBoundingBox;
        const ctx = { rasters: [] };
        const layers = layerList(node, [], true, ctx);
        if (origin && ctx.rasters.length) {
          const midPct = startPct + (endPct - startPct) * 0.5;
          figma.ui.postMessage({
            type: "progress",
            stage: "raster",
            message: `Rendering effects in ${node.name} (1/${ctx.rasters.length})…`,
            percent: Math.round(midPct),
          });
          await addRasters(ctx.rasters, origin, (done, total) => {
            const pct = midPct + (done / total) * (endPct - midPct);
            figma.ui.postMessage({
              type: "progress",
              stage: "raster",
              message: `Rendering effects in ${node.name} (${done}/${total})…`,
              percent: Math.round(pct),
            });
          });
        }
        files.push({ name: node.name, svg, layers, artboard: origin ? artboardFor(node, origin) : null });
      } catch (err) {
        figma.ui.postMessage({ type: "error", message: `${node.name}: ${err.message || "export failed"}` });
        return;
      }
    }

    if (!files.length) {
      figma.ui.postMessage({ type: "error", message: "Selected layers could not be exported." });
      return;
    }

    const fontCount = Object.keys(fonts).length;
    let sampledFonts = [];
    if (fontCount > 0) {
      figma.ui.postMessage({
        type: "progress",
        stage: "fonts",
        message: `Reading font names (1/${fontCount})…`,
        percent: 62,
      });
      sampledFonts = await samplePdfs(fonts, (done, total) => {
        figma.ui.postMessage({
          type: "progress",
          stage: "fonts",
          message: `Reading font names (${done}/${total})…`,
          percent: Math.round(62 + (done / total) * 13),
        });
      });
    }

    figma.ui.postMessage({ type: "exported", files, fonts: sampledFonts });
    return;
  }

  if (msg.type === "resize" && typeof msg.height === "number" && Number.isFinite(msg.height)) {
    figma.ui.resize(360, Math.min(Math.max(Math.round(msg.height), 240), 640));
  }
};
