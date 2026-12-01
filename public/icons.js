// Crisp 16x16 stroke icons. Inner markup only, so the same glyph can be embedded in the SVG canvas
// (inside a <g>) or wrapped as a standalone inline <svg> in HTML chrome.

export const ICON_PATHS = {
  // --- 9 live component types ---
  client: `<rect x="2" y="2.8" width="12" height="8.2" rx="1.6"/><path d="M5.8 13.6h4.4M8 11v2.6"/>`,
  gateway: `<circle cx="3.2" cy="8" r="1.4"/><path d="M4.6 8h3.2M7.8 8l3-4h1.6M7.8 8l3 4h1.6M7.8 8h4.6"/><circle cx="13.3" cy="4" r=".9"/><circle cx="13.3" cy="8" r=".9"/><circle cx="13.3" cy="12" r=".9"/>`,
  service: `<path d="M8 1.7l5.4 3.1v6.4L8 14.3l-5.4-3.1V4.8z"/><path d="M6.4 6.7L5 8l1.4 1.3M9.6 6.7L11 8 9.6 9.3"/>`,
  database: `<ellipse cx="8" cy="4" rx="5" ry="2"/><path d="M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4M3 8c0 1.1 2.2 2 5 2s5-.9 5-2"/>`,
  cache: `<path d="M9.2 1.6L3.6 9.1h4L6.8 14.4l5.6-7.5h-4z"/>`,
  queue: `<rect x="1.8" y="4.6" width="2.8" height="6.8" rx=".8"/><rect x="6" y="4.6" width="2.8" height="6.8" rx=".8"/><path d="M10.6 8h3.8M12.8 6.2L14.6 8l-1.8 1.8"/>`,
  storage: `<path d="M2.6 4.6l1.1 8.2c.1.6.6 1 1.2 1h6.2c.6 0 1.1-.4 1.2-1l1.1-8.2"/><ellipse cx="8" cy="4.4" rx="5.4" ry="1.9"/>`,
  worker: `<rect x="4.2" y="4.2" width="7.6" height="7.6" rx="1.5"/><path d="M6.6 1.7v2.5M9.4 1.7v2.5M6.6 11.8v2.5M9.4 11.8v2.5M1.7 6.6h2.5M1.7 9.4h2.5M11.8 6.6h2.5M11.8 9.4h2.5"/>`,
  authz: `<path d="M8 1.6l5 1.9v4c0 3.2-2.1 5.6-5 6.9-2.9-1.3-5-3.7-5-6.9v-4z"/><path d="M5.9 8l1.5 1.5 2.8-3"/>`,

  // --- UI glyphs ---
  select: `<path d="M3.2 2.4l9.6 4.4-4.1 1.5-1.5 4.2z"/>`,
  hand: `<path d="M5.4 8.4V3.8a1 1 0 012 0v3.4M7.4 7V2.9a1 1 0 012 0V7M9.4 7.2V3.8a1 1 0 012 0v5.4c0 3-1.7 4.9-4.1 4.9-1.8 0-2.9-.8-3.8-2.3L2.7 9.6a1 1 0 011.7-1l1 1.3"/>`,
  frame: `<rect x="2.4" y="4.6" width="11.2" height="8.8" rx="1.8" stroke-dasharray="2.3 1.9"/><path d="M2.6 2.2h4.6"/>`,
  text: `<path d="M3.2 4.4V3h9.6v1.4M8 3v10M6.2 13h3.6"/>`,
  pen: `<path d="M1.8 11.6c1.5-4.2 3-6.8 4.3-6.8 1.7 0 .2 5.2 1.9 5.2 1.2 0 1.8-3.1 3-3.1 1 0 1.3 1.7 3.2 1.9"/>`,
  download: `<path d="M8 2.2v7.4M5 6.8l3 3 3-3M2.8 11.2v1.6c0 .6.5 1 1 1h8.4c.6 0 1-.4 1-1v-1.6"/>`,
  image: `<rect x="2.2" y="3" width="11.6" height="10" rx="1.8"/><circle cx="5.8" cy="6.4" r="1.1"/><path d="M2.6 11.4l3.2-3 2.4 2.2 2-1.8 3.2 3"/>`,
  volume: `<path d="M2.4 6.2h2.2L8 3.4v9.2L4.6 9.8H2.4z"/><path d="M10.4 5.9a3.1 3.1 0 010 4.2M12.2 4.2a5.6 5.6 0 010 7.6"/>`,
  mute: `<path d="M2.4 6.2h2.2L8 3.4v9.2L4.6 9.8H2.4z"/><path d="M10.6 6.2l3.4 3.6M14 6.2l-3.4 3.6"/>`,
  wire: `<circle cx="3.4" cy="12.6" r="1.6"/><path d="M4.8 11.2l6.6-6.6M7.4 4.2h4.4v4.4"/>`,
  undo: `<path d="M5.6 3.2L2.6 6.2l3 3"/><path d="M2.8 6.2h6.4a3.6 3.6 0 010 7.2H6.4"/>`,
  redo: `<path d="M10.4 3.2l3 3-3 3"/><path d="M13.2 6.2H6.8a3.6 3.6 0 000 7.2h2.8"/>`,
  sketch: `<path d="M2.6 13.4l.7-3 7.6-7.6 2.3 2.3-7.6 7.6z"/><path d="M9.6 4.1l2.3 2.3"/>`,
  fit: `<path d="M2.4 6V2.4H6M10 2.4h3.6V6M13.6 10v3.6H10M6 13.6H2.4V10"/>`,
  crash: `<path d="M8 1.8v5.4"/><path d="M4.4 4a5.4 5.4 0 107.2 0"/>`,
  slow: `<circle cx="8" cy="8.6" r="5.2"/><path d="M8 5.6v3.2l2 1.2M6.4 1.8h3.2"/>`,
  pause: `<circle cx="8" cy="8" r="6"/><path d="M6.4 5.6v4.8M9.6 5.6v4.8"/>`,
  partition: `<path d="M1.8 8h3.4M10.8 8h3.4M6.6 3.2l-1 9.6M10.4 3.2l-1 9.6"/>`,
  duplicate: `<rect x="5.4" y="5.4" width="8.2" height="8.2" rx="1.6"/><path d="M10.6 5.4V4a1.6 1.6 0 00-1.6-1.6H4A1.6 1.6 0 002.4 4v5a1.6 1.6 0 001.6 1.6h1.4"/>`,
  trash: `<path d="M2.8 4.4h10.4M6.2 4.4V2.8h3.6v1.6M4.2 4.4l.6 8.2c0 .6.5 1 1.1 1h4.2c.6 0 1.1-.4 1.1-1l.6-8.2M6.8 7v4M9.2 7v4"/>`,
  heal: `<path d="M8 13.6S2.2 10.2 2.2 6.2A3.1 3.1 0 018 4.6a3.1 3.1 0 015.8 1.6c0 4-5.8 7.4-5.8 7.4z"/>`,
  play: `<path d="M4.6 2.8l8 5.2-8 5.2z"/>`,
  reset: `<path d="M2.6 8a5.4 5.4 0 109.4-3.6"/><path d="M12.4 1.6v3h-3"/>`,
  book: `<path d="M2.4 3.2c2-.8 3.8-.6 5.6.6 1.8-1.2 3.6-1.4 5.6-.6v9.4c-2-.8-3.8-.6-5.6.6-1.8-1.2-3.6-1.4-5.6-.6z"/><path d="M8 3.8v9.4"/>`,
  sun: `<circle cx="8" cy="8" r="3"/><path d="M8 1.4v1.8M8 12.8v1.8M1.4 8h1.8M12.8 8h1.8M3.3 3.3l1.3 1.3M11.4 11.4l1.3 1.3M3.3 12.7l1.3-1.3M11.4 4.6l1.3-1.3"/>`,
  moon: `<path d="M13.4 9.6A5.8 5.8 0 016.4 2.6a5.8 5.8 0 107 7z"/>`,
  copy: `<rect x="5.4" y="5.4" width="8.2" height="8.2" rx="1.6"/><path d="M10.6 5.4V4a1.6 1.6 0 00-1.6-1.6H4A1.6 1.6 0 002.4 4v5a1.6 1.6 0 001.6 1.6h1.4"/>`,
  bolt: `<path d="M9.2 1.6L3.6 9.1h4L6.8 14.4l5.6-7.5h-4z"/>`,
  burst: `<path d="M1.8 5.2c1.6-1.6 3.2-1.6 4.8 0s3.2 1.6 4.8 0 2.2-1.2 2.8-.8M1.8 9.2c1.6-1.6 3.2-1.6 4.8 0s3.2 1.6 4.8 0 2.2-1.2 2.8-.8M1.8 13.2c1.6-1.6 3.2-1.6 4.8 0s3.2 1.6 4.8 0 2.2-1.2 2.8-.8"/>`,
  target: `<circle cx="8" cy="8" r="5.6"/><circle cx="8" cy="8" r="2"/><path d="M8 .8v2.4M8 12.8v2.4M.8 8h2.4M12.8 8h2.4"/>`,
  eye: `<path d="M1.4 8S3.8 3.4 8 3.4 14.6 8 14.6 8 12.2 12.6 8 12.6 1.4 8 1.4 8z"/><circle cx="8" cy="8" r="2"/>`,
  check: `<path d="M3 8.4l3.2 3.2L13 4.6"/>`,
  cross: `<path d="M4 4l8 8M12 4l-8 8"/>`,
  chevron: `<path d="M4.2 6.2L8 10l3.8-3.8"/>`,
  trophy: `<path d="M4.6 2.4h6.8v3.4a3.4 3.4 0 01-6.8 0z"/><path d="M4.6 3.6H2.4c0 2 .8 3 2.4 3.2M11.4 3.6h2.2c0 2-.8 3-2.4 3.2M8 9.2v2.6M5.4 13.6h5.2"/>`,
  backpack: `<path d="M3.8 6.6a4.2 4.2 0 018.4 0v5.6a1.6 1.6 0 01-1.6 1.6H5.4a1.6 1.6 0 01-1.6-1.6z"/><path d="M6.2 2.9v-.2a1.8 1.8 0 013.6 0v.2M5.8 9h4.4v2.4H5.8zM3.8 8.2h-.9a.9.9 0 00-.9.9v2M12.2 8.2h.9c.5 0 .9.4.9.9v2"/>`,
  lock: `<rect x="3.6" y="7.2" width="8.8" height="6.4" rx="1.4"/><path d="M5.6 7.2V5.2a2.4 2.4 0 014.8 0v2"/>`,
  help: `<circle cx="8" cy="8" r="6"/><path d="M6.2 6.2a1.9 1.9 0 113 1.5c-.7.5-1.2.9-1.2 1.7M8 11.6v.2"/>`,
};

export function icon(name, size = 16, cls = "") {
  const inner = ICON_PATHS[name] || "";
  return `<svg class="ico ${cls}" viewBox="0 0 16 16" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
}
