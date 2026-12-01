// LiveSVG — export SVG with live (editable) text for Illustrator.
// The main thread exports each selected layer as an SVG string with text NOT
// outlined, and samples every font used so the UI can rewrite font-family to
// the exact PostScript names Illustrator matches fonts by.

figma.showUI(__html__, { width: 360, height: 480, title: "LiveSVG", themeColors: true });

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
async function samplePdfs(fonts) {
  const out = [];
  const cache = new Map();
  for (const f of Object.values(fonts)) {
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
  }
  return out;
}

figma.on("selectionchange", selectionInfo);
selectionInfo();

figma.ui.onmessage = async (msg) => {
  if (msg.type === "export") {
    const files = [];
    const fonts = {};
    const ids = msg.ids || [];
    for (let i = 0; i < ids.length; i++) {
      const node = await figma.getNodeByIdAsync(ids[i]);
      if (!node || typeof node.exportAsync !== "function") continue;
      figma.ui.postMessage({ type: "progress", message: `Exporting ${node.name} (${i + 1}/${ids.length})…` });
      try {
        const svg = await node.exportAsync({
          format: "SVG_STRING",
          svgOutlineText: false, // the whole point: keep <text> elements
          svgIdAttribute: !!msg.keepNames, // layer names -> ids -> Illustrator layer names
          svgSimplifyStroke: true,
        });
        collectFonts(node, fonts);
        files.push({ name: node.name, svg });
      } catch (err) {
        figma.ui.postMessage({ type: "error", message: `${node.name}: ${err.message || "export failed"}` });
        return;
      }
    }
    figma.ui.postMessage({ type: "progress", message: "Reading exact font names…" });
    figma.ui.postMessage({ type: "exported", files, fonts: await samplePdfs(fonts) });
  }

  if (msg.type === "resize") {
    figma.ui.resize(360, Math.min(Math.max(msg.height, 200), 700));
  }
};
