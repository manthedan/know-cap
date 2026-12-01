// Whiteboard exports: a real `.excalidraw` scene (pure, unit-tested) and a 2× PNG snapshot.
import { NODE_W, NODE_H, NODE_TYPE_MAP, routeGraphEdges, normalizeAnnotations, textBox, strokeBox, inkColor } from "./canvas.js";

// ---------------------------------------------------------------- .excalidraw (pure)

/** Excalidraw's open-colour-style palette per component type: [stroke, background]. */
const EXCALIDRAW_COLORS = {
  client: ["#1971c2", "#d0ebff"],
  gateway: ["#6741d9", "#e5dbff"],
  service: ["#e8590c", "#ffe8cc"],
  database: ["#2f9e44", "#d3f9d8"],
  cache: ["#e03131", "#ffe3e3"],
  queue: ["#f08c00", "#fff3bf"],
  storage: ["#0c8599", "#c5f6fa"],
  worker: ["#3b5bdb", "#dbe4ff"],
  authz: ["#c2255c", "#ffdeeb"],
};
const INK = "#1e1e1e";

/** Deterministic 31-bit hash so the same board always exports the same file. */
function seedOf(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 2147483647 || 1;
}

function baseElement(id, type, x, y, width, height, extra = {}) {
  return {
    id,
    type,
    x: Math.round(x * 100) / 100,
    y: Math.round(y * 100) / 100,
    width: Math.round(width * 100) / 100,
    height: Math.round(height * 100) / 100,
    angle: 0,
    strokeColor: INK,
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: null,
    seed: seedOf(`seed:${id}`),
    version: 1,
    versionNonce: seedOf(`nonce:${id}`),
    isDeleted: false,
    boundElements: [],
    updated: 1,
    link: null,
    locked: false,
    ...extra,
  };
}

function textElement(id, text, x, y, { fontSize = 16, fontFamily = 1, textAlign = "left", verticalAlign = "top", containerId = null, strokeColor = INK, width = null, frameId = null } = {}) {
  const lines = String(text).split("\n");
  const w = width ?? Math.max(...lines.map((l) => l.length)) * fontSize * 0.55;
  const h = lines.length * fontSize * 1.25;
  return baseElement(id, "text", x, y, w, h, {
    strokeColor,
    strokeWidth: 1,
    roughness: 0,
    frameId,
    text: String(text),
    originalText: String(text),
    fontSize,
    fontFamily,
    textAlign,
    verticalAlign,
    containerId,
    lineHeight: 1.25,
    baseline: Math.round(fontSize * 0.88),
    autoResize: true,
  });
}

/**
 * Convert a Know CAP board into a valid Excalidraw v2 scene:
 *   nodes -> `rectangle` + bound `text`, edges -> `arrow` with start/end bindings (+ bound label),
 *   zone frames -> `frame`, text notes -> `text`, freehand ink -> `freedraw`.
 * Pure: no DOM, no clock, no randomness — safe to unit-test under Node.
 */
export function exportToExcalidraw(graph, annotations) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  const ann = normalizeAnnotations(annotations);
  const routes = routeGraphEdges(nodes, edges);
  const nodeIds = new Set(nodes.map((n) => n.id));

  // A child belongs to the first frame that contains its centre.
  const frameIdFor = (cx, cy) => {
    const f = ann.frames.find((fr) => cx >= fr.x && cx <= fr.x + fr.w && cy >= fr.y && cy <= fr.y + fr.h);
    return f ? `frame-${f.id}` : null;
  };

  const rects = new Map();
  const children = []; // rectangles, their labels, notes, ink
  for (const n of nodes) {
    const [stroke, bg] = EXCALIDRAW_COLORS[n.type] || [INK, "#f1f3f5"];
    const meta = NODE_TYPE_MAP.get(n.type);
    const frameId = frameIdFor(n.x + NODE_W / 2, n.y + NODE_H / 2);
    const rectId = `node-${n.id}`;
    const textId = `node-${n.id}-label`;
    const caption = `${n.label || meta?.defaultTitle || n.type}\n${n.note || meta?.label || n.type}`;
    const rect = baseElement(rectId, "rectangle", n.x, n.y, NODE_W, NODE_H, {
      strokeColor: stroke,
      backgroundColor: bg,
      roundness: { type: 3 },
      frameId,
      boundElements: [{ type: "text", id: textId }],
      customData: { knowCap: { id: n.id, type: n.type, config: n.config || {} } },
    });
    const label = textElement(textId, caption, n.x + 8, n.y + NODE_H / 2 - 17.5, {
      fontSize: 14,
      textAlign: "center",
      verticalAlign: "middle",
      containerId: rectId,
      width: NODE_W - 16,
      frameId,
    });
    rects.set(n.id, rect);
    children.push(rect, label);
  }

  const arrows = [];
  for (const e of edges) {
    const pts = routes.get(e.id);
    if (!pts || !nodeIds.has(e.from) || !nodeIds.has(e.to)) continue;
    const arrowId = `edge-${e.id}`;
    const origin = pts[0];
    const rel = pts.map((p) => [Math.round((p.x - origin.x) * 100) / 100, Math.round((p.y - origin.y) * 100) / 100]);
    const xs = rel.map((p) => p[0]);
    const ys = rel.map((p) => p[1]);
    const arrow = baseElement(arrowId, "arrow", origin.x, origin.y, Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys), {
      roundness: null,
      points: rel,
      lastCommittedPoint: null,
      startBinding: { elementId: `node-${e.from}`, focus: 0, gap: 1 },
      endBinding: { elementId: `node-${e.to}`, focus: 0, gap: 5 },
      startArrowhead: null,
      endArrowhead: "arrow",
      elbowed: false,
    });
    rects.get(e.from).boundElements.push({ type: "arrow", id: arrowId });
    rects.get(e.to).boundElements.push({ type: "arrow", id: arrowId });
    arrows.push(arrow);
    if (e.label) {
      const labelId = `${arrowId}-label`;
      arrow.boundElements.push({ type: "text", id: labelId });
      const mid = rel[Math.floor(rel.length / 2)];
      const prev = rel[Math.floor(rel.length / 2) - 1] || rel[0];
      const w = String(e.label).length * 12 * 0.55;
      arrows.push(
        textElement(labelId, e.label, origin.x + (mid[0] + prev[0]) / 2 - w / 2, origin.y + (mid[1] + prev[1]) / 2 - 7.5, {
          fontSize: 12,
          fontFamily: 3,
          textAlign: "center",
          verticalAlign: "middle",
          containerId: arrowId,
          width: w,
        })
      );
    }
  }

  for (const t of ann.texts) {
    const b = textBox(t);
    children.push(textElement(`text-${t.id}`, t.text, t.x, t.y, { fontSize: 14, fontFamily: 3, frameId: frameIdFor((b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2), width: b.w - 10 }));
  }
  for (const s of ann.strokes) {
    const b = strokeBox(s);
    const [ox, oy] = s.points[0];
    const rel = s.points.map(([x, y]) => [Math.round((x - ox) * 100) / 100, Math.round((y - oy) * 100) / 100]);
    children.push(
      baseElement(`ink-${s.id}`, "freedraw", ox, oy, b.x2 - b.x1, b.y2 - b.y1, {
        strokeColor: inkColor(s.color),
        frameId: frameIdFor((b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2),
        points: rel,
        pressures: [],
        simulatePressure: true,
        lastCommittedPoint: rel[rel.length - 1],
      })
    );
  }

  const frames = ann.frames.map((f) =>
    baseElement(`frame-${f.id}`, "frame", f.x, f.y, f.w, f.h, {
      strokeColor: "#bbb",
      strokeStyle: f.style === "solid" ? "solid" : "dashed",
      roughness: 0,
      name: f.label || "Zone",
    })
  );

  // Excalidraw z-order rule: a frame's children sit directly below the frame element itself.
  const elements = [];
  for (const f of frames) {
    elements.push(...children.filter((c) => c.frameId === f.id), f);
  }
  elements.push(...children.filter((c) => !c.frameId), ...arrows);

  return {
    type: "excalidraw",
    version: 2,
    source: "https://knowcap.dev",
    elements,
    appState: { gridSize: null, viewBackgroundColor: "#ffffff" },
    files: {},
  };
}

/** `P01 · Job Scheduler` -> `p01-job-scheduler` */
export function exportFileBase(level) {
  const raw = level ? `${level.code || ""} ${level.title || level.id || ""}` : "know-cap";
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "know-cap";
}

// ---------------------------------------------------------------- browser-only helpers

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function downloadExcalidraw(graph, annotations, filename) {
  const scene = exportToExcalidraw(graph, annotations);
  downloadBlob(new Blob([JSON.stringify(scene, null, 2)], { type: "application/vnd.excalidraw+json" }), filename);
  return scene;
}

const STYLE_PROPS = [
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-dasharray",
  "stroke-linecap",
  "stroke-linejoin",
  "opacity",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "letter-spacing",
  "text-anchor",
  "visibility",
  "display",
  "filter", // Sketch mode (#sketch-filter) and card shadows must survive into the PNG
];

/**
 * Standalone SVG string of the board: computed styles are inlined (the page stylesheet does not
 * travel with a serialized SVG), transient layers are dropped and the theme background is painted in.
 */
export function serializeBoardSvg(canvas, { pad = 40 } = {}) {
  const src = canvas.svg;
  const b = canvas.contentBounds() || { x1: 0, y1: 0, x2: 640, y2: 360 };
  const box = { x: Math.floor(b.x1 - pad), y: Math.floor(b.y1 - pad), w: Math.ceil(b.x2 - b.x1 + pad * 2), h: Math.ceil(b.y2 - b.y1 + pad * 2) };
  const clone = src.cloneNode(true);
  const srcEls = src.querySelectorAll("*");
  const dstEls = clone.querySelectorAll("*");
  srcEls.forEach((el, i) => {
    const dst = dstEls[i];
    if (!dst || !(el instanceof SVGElement)) return;
    const cs = getComputedStyle(el);
    let style = "";
    for (const p of STYLE_PROPS) {
      const v = cs.getPropertyValue(p);
      if (v) style += `${p}:${v};`;
    }
    dst.setAttribute("style", style);
    dst.removeAttribute("class");
  });
  for (const id of ["overlay-layer", "packets-layer", "fx-layer"]) clone.querySelector(`#${id}`)?.replaceChildren();
  clone.querySelectorAll("[data-port]").forEach((el) => el.remove());
  clone.querySelector("#viewport-group")?.removeAttribute("transform");
  const bgColor = getComputedStyle(canvas.host).backgroundColor || "#ffffff";
  const bg = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  for (const [k, v] of Object.entries({ x: box.x, y: box.y, width: box.w, height: box.h, fill: bgColor })) bg.setAttribute(k, v);
  clone.insertBefore(bg, clone.querySelector("#viewport-group"));
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("viewBox", `${box.x} ${box.y} ${box.w} ${box.h}`);
  clone.setAttribute("width", box.w);
  clone.setAttribute("height", box.h);
  clone.removeAttribute("class");
  clone.removeAttribute("style");
  return { svg: new XMLSerializer().serializeToString(clone), width: box.w, height: box.h, background: bgColor };
}

/** Largest PNG side we ever ask the browser for: beyond this `canvas.toBlob()` starts failing. */
export const PNG_MAX_SIDE = 4096;

/**
 * Pure: pixel size of the exported PNG. The requested `scale` (device-pixel ratio) is lowered just
 * enough that neither side exceeds `maxSide`, so a huge sparse board still exports — smaller, with
 * its aspect ratio intact.
 */
export function pngExportSize(width, height, scale = 2, maxSide = PNG_MAX_SIDE) {
  const w = Math.max(1, Number.isFinite(width) ? width : 1);
  const h = Math.max(1, Number.isFinite(height) ? height : 1);
  const want = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const fit = Math.min(want, maxSide / w, maxSide / h);
  return {
    width: Math.max(1, Math.min(maxSide, Math.floor(w * fit))),
    height: Math.max(1, Math.min(maxSide, Math.floor(h * fit))),
    scale: fit,
    capped: fit < want,
    maxSide,
  };
}

/** Render the board to a PNG at `scale`× device pixels (default 2×, capped at 4096px a side) and download it. */
export async function exportBoardPng(canvas, filename, { scale = 2, maxSide = PNG_MAX_SIDE } = {}) {
  // A text note still open in its inline editor is not in the SVG yet: commit it before drawing.
  if (canvas.editor) {
    canvas.closeEditor(true);
    canvas.render();
  }
  const { svg, width, height, background } = serializeBoardSvg(canvas);
  const size = pngExportSize(width, height, scale, maxSide);
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
  try {
    const img = new Image();
    img.decoding = "sync";
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error("The board could not be rasterised."));
      img.src = url;
    });
    const cv = document.createElement("canvas");
    cv.width = size.width;
    cv.height = size.height;
    const g = cv.getContext("2d");
    g.fillStyle = background;
    g.fillRect(0, 0, cv.width, cv.height);
    g.drawImage(img, 0, 0, cv.width, cv.height);
    const blob = await new Promise((resolve) => cv.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("PNG encoding failed.");
    downloadBlob(blob, filename);
    return { width: cv.width, height: cv.height, bytes: blob.size, scale: size.scale, capped: size.capped, maxSide: size.maxSide };
  } finally {
    URL.revokeObjectURL(url);
  }
}
